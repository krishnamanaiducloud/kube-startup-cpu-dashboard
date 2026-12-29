package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"sort"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const boostAnnotationKey = "autoscaling.x-k8s.io/startup-cpu-boost"

const (
	increasePodResolutionAttempts = 40
	increasePodResolutionInterval = 250 * time.Millisecond
)

type boostPodAnnotation struct {
	State           string            `json:"state,omitempty"`
	BoostTimestamp  string            `json:"timestamp,omitempty"`
	InitCPURequests map[string]string `json:"initCPURequests,omitempty"`
	InitCPULimits   map[string]string `json:"initCPULimits,omitempty"`
}

func eventKey(namespace, pod, container string) string {
	return namespace + "\x00" + pod + "\x00" + container
}

func cpuValue(resources corev1.ResourceList) string {
	if value, ok := resources[corev1.ResourceCPU]; ok {
		return value.String()
	}
	return ""
}

func controllerOwner(references []metav1.OwnerReference) *metav1.OwnerReference {
	for i := range references {
		if references[i].Controller != nil && *references[i].Controller {
			return &references[i]
		}
	}
	if len(references) > 0 {
		return &references[0]
	}
	return nil
}

func (t *logTailer) workloadOwner(ctx context.Context, pod *corev1.Pod) (string, string) {
	owner := controllerOwner(pod.OwnerReferences)
	if owner == nil {
		return "Pod", pod.Name
	}
	switch owner.Kind {
	case "ReplicaSet":
		rs, err := t.client.AppsV1().ReplicaSets(pod.Namespace).Get(ctx, owner.Name, metav1.GetOptions{})
		if err == nil {
			if parent := controllerOwner(rs.OwnerReferences); parent != nil {
				return parent.Kind, parent.Name
			}
		}
	case "Job":
		job, err := t.client.BatchV1().Jobs(pod.Namespace).Get(ctx, owner.Name, metav1.GetOptions{})
		if err == nil {
			if parent := controllerOwner(job.OwnerReferences); parent != nil {
				return parent.Kind, parent.Name
			}
		}
	}
	return owner.Kind, owner.Name
}

func parseBoostAnnotation(pod *corev1.Pod) *boostPodAnnotation {
	raw := pod.Annotations[boostAnnotationKey]
	if raw == "" {
		return nil
	}
	var annotation boostPodAnnotation
	if json.Unmarshal([]byte(raw), &annotation) != nil {
		return nil
	}
	return &annotation
}

func containerNames(pod *corev1.Pod, annotation *boostPodAnnotation) []string {
	names := make(map[string]struct{})
	if annotation != nil {
		for name := range annotation.InitCPURequests {
			names[name] = struct{}{}
		}
		for name := range annotation.InitCPULimits {
			names[name] = struct{}{}
		}
	}
	if len(names) == 0 {
		for _, container := range pod.Spec.Containers {
			names[container.Name] = struct{}{}
		}
	}
	result := make([]string, 0, len(names))
	for name := range names {
		result = append(result, name)
	}
	sort.Strings(result)
	return result
}

func findContainer(pod *corev1.Pod, name string) *corev1.Container {
	for i := range pod.Spec.Containers {
		if pod.Spec.Containers[i].Name == name {
			return &pod.Spec.Containers[i]
		}
	}
	return nil
}

func increasePodMatch(event *BoostEvent, pod *corev1.Pod) (time.Duration, bool) {
	if event.BoostName != "" && pod.Labels[boostAnnotationKey] != event.BoostName {
		return 0, false
	}
	container := findContainer(pod, event.Container)
	annotation := parseBoostAnnotation(pod)
	if container == nil || annotation == nil || annotation.State != "Active" {
		return 0, false
	}
	if before := annotation.InitCPURequests[event.Container]; before != "" && event.CPURequestsBefore != "" && before != event.CPURequestsBefore {
		return 0, false
	}
	if after := cpuValue(container.Resources.Requests); after != "" && event.CPURequestsAfter != "" && after != event.CPURequestsAfter {
		return 0, false
	}
	eventTime, eventErr := time.Parse(time.RFC3339Nano, event.Timestamp)
	boostTime, boostErr := time.Parse(time.RFC3339Nano, annotation.BoostTimestamp)
	if eventErr != nil || boostErr != nil {
		return 0, true
	}
	delta := boostTime.Sub(eventTime)
	if delta < 0 {
		delta = -delta
	}
	return delta, delta <= 2*time.Minute
}

func increaseAssignmentID(event *BoostEvent) string {
	if event.EventUID != "" {
		return event.EventUID
	}
	// Direct callers and tests may not have assigned the delivery UID yet.
	return eventKey(
		event.Namespace,
		event.Timestamp+"\x00"+event.BoostName+"\x00"+event.CPURequestsBefore+"\x00"+event.CPURequestsAfter,
		event.Container,
	)
}

func (t *logTailer) assignedIncreasePod(event *BoostEvent) string {
	t.eventMu.Lock()
	defer t.eventMu.Unlock()
	return t.increaseAssignments[increaseAssignmentID(event)]
}

func (t *logTailer) claimIncreasePod(event *BoostEvent, pod *corev1.Pod) bool {
	assignmentID := increaseAssignmentID(event)
	claimID := eventKey(event.Namespace, pod.Name, event.Container)

	t.eventMu.Lock()
	defer t.eventMu.Unlock()
	if assigned := t.increaseAssignments[assignmentID]; assigned != "" {
		return assigned == pod.Name
	}
	if owner := t.claimedIncreasePods[claimID]; owner != "" && owner != assignmentID {
		return false
	}
	t.increaseAssignments[assignmentID] = pod.Name
	t.claimedIncreasePods[claimID] = assignmentID
	return true
}

func (t *logTailer) resolveIncreasePod(ctx context.Context, event *BoostEvent) *corev1.Pod {
	if podName := t.assignedIncreasePod(event); podName != "" {
		pod, err := t.client.CoreV1().Pods(event.Namespace).Get(ctx, podName, metav1.GetOptions{})
		if err == nil {
			return pod
		}
		return nil
	}
	selector := ""
	if event.BoostName != "" {
		selector = boostAnnotationKey + "=" + event.BoostName
	}
	for attempt := 0; attempt < increasePodResolutionAttempts; attempt++ {
		pods, err := t.client.CoreV1().Pods(event.Namespace).List(ctx, metav1.ListOptions{LabelSelector: selector})
		if err == nil {
			type candidate struct {
				pod   *corev1.Pod
				delta time.Duration
			}
			candidates := make([]candidate, 0, len(pods.Items))
			for i := range pods.Items {
				if delta, ok := increasePodMatch(event, &pods.Items[i]); ok {
					candidates = append(candidates, candidate{pod: &pods.Items[i], delta: delta})
				}
			}
			sort.Slice(candidates, func(i, j int) bool {
				if candidates[i].delta == candidates[j].delta {
					return candidates[i].pod.Name < candidates[j].pod.Name
				}
				return candidates[i].delta < candidates[j].delta
			})
			for _, candidate := range candidates {
				if t.claimIncreasePod(event, candidate.pod) {
					return candidate.pod
				}
			}
		} else {
			log.Printf("WARN: listing candidate pods for increase enrichment in %s: %v", event.Namespace, err)
			return nil
		}
		if attempt+1 < increasePodResolutionAttempts {
			timer := time.NewTimer(increasePodResolutionInterval)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil
			case <-timer.C:
			}
		}
	}
	return nil
}

func (t *logTailer) rememberIncrease(event *BoostEvent) {
	t.eventMu.Lock()
	t.increases[eventKey(event.Namespace, event.Pod, event.Container)] = *event
	t.eventMu.Unlock()
}

func (t *logTailer) correlateRevert(event *BoostEvent) {
	t.eventMu.Lock()
	increase, ok := t.increases[eventKey(event.Namespace, event.Pod, event.Container)]
	t.eventMu.Unlock()
	if !ok {
		return
	}
	event.CPURequestsBefore = firstNonEmpty(event.CPURequestsBefore, increase.CPURequestsAfter)
	event.CPULimitsBefore = firstNonEmpty(event.CPULimitsBefore, increase.CPULimitsAfter)
	event.CPURequestsAfter = firstNonEmpty(event.CPURequestsAfter, increase.CPURequestsBefore)
	event.CPULimitsAfter = firstNonEmpty(event.CPULimitsAfter, increase.CPULimitsBefore)
	event.Image = firstNonEmpty(event.Image, increase.Image)
	event.OwnerKind = firstNonEmpty(event.OwnerKind, increase.OwnerKind)
	event.OwnerName = firstNonEmpty(event.OwnerName, increase.OwnerName)
}

func (t *logTailer) enrichEvent(ctx context.Context, event *BoostEvent) []*BoostEvent {
	var pod *corev1.Pod
	var err error
	if event.EventType == "increase" && event.Pod == "" {
		pod = t.resolveIncreasePod(ctx, event)
		if pod == nil {
			err = fmt.Errorf("matching newly boosted pod not found")
		} else {
			event.Pod = pod.Name
			log.Printf("Resolved admission increase to pod %s/%s container=%s", event.Namespace, event.Pod, event.Container)
		}
	} else {
		pod, err = t.client.CoreV1().Pods(event.Namespace).Get(ctx, event.Pod, metav1.GetOptions{})
	}
	if err != nil {
		if event.EventType == "revert" && event.Container != "*" {
			t.correlateRevert(event)
		}
		log.Printf("WARN: pod enrichment unavailable for %s/%s: %v", event.Namespace, event.Pod, err)
		return []*BoostEvent{event}
	}

	ownerKind, ownerName := t.workloadOwner(ctx, pod)
	annotation := parseBoostAnnotation(pod)
	names := []string{event.Container}
	if event.Container == "*" {
		names = containerNames(pod, annotation)
	}
	result := make([]*BoostEvent, 0, len(names))
	for _, name := range names {
		copy := *event
		copy.Container = name
		copy.Source = "kube-startup-cpu-boost"
		copy.PodUID = string(pod.UID)
		copy.NodeName = pod.Spec.NodeName
		copy.OwnerKind = ownerKind
		copy.OwnerName = ownerName
		copy.PodPhase = string(pod.Status.Phase)
		if annotation != nil {
			copy.BoostTimestamp = annotation.BoostTimestamp
		}
		if container := findContainer(pod, name); container != nil {
			copy.Image = container.Image
			if copy.EventType == "revert" {
				copy.CPURequestsAfter = firstNonEmpty(copy.CPURequestsAfter, cpuValue(container.Resources.Requests))
				copy.CPULimitsAfter = firstNonEmpty(copy.CPULimitsAfter, normalizeLimit(cpuValue(container.Resources.Limits)))
			}
		}
		if copy.EventType == "increase" {
			t.rememberIncrease(&copy)
		} else {
			t.correlateRevert(&copy)
		}
		result = append(result, &copy)
	}
	return result
}
