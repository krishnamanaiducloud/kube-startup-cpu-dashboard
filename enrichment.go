package main

import (
	"context"
	"encoding/json"
	"log"
	"sort"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const boostAnnotationKey = "autoscaling.x-k8s.io/startup-cpu-boost"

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
	pod, err := t.client.CoreV1().Pods(event.Namespace).Get(ctx, event.Pod, metav1.GetOptions{})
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
