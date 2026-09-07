package main

import (
	"context"
	"fmt"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
)

func controller(value bool) *bool { return &value }

func TestEnrichEventAddsMetadataAndCorrelatesPerContainerRevert(t *testing.T) {
	objects := []runtime.Object{
		&appsv1.ReplicaSet{
			ObjectMeta: metav1.ObjectMeta{
				Name: "web-7d9f", Namespace: "apps",
				OwnerReferences: []metav1.OwnerReference{{Kind: "Deployment", Name: "web", Controller: controller(true)}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "web-7d9f-abc", Namespace: "apps", UID: types.UID("pod-uid"),
				OwnerReferences: []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "web-7d9f", Controller: controller(true)}},
			},
			Spec: corev1.PodSpec{
				NodeName: "worker-1",
				Containers: []corev1.Container{{
					Name: "app", Image: "registry.example/app:1",
					Resources: corev1.ResourceRequirements{
						Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("100m")},
						Limits:   corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("200m")},
					},
				}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning},
		},
	}
	tailer := newLogTailer(Config{}, fake.NewSimpleClientset(objects...), nil)
	increase := &BoostEvent{
		BoostName: "startup", Namespace: "apps", Pod: "web-7d9f-abc", Container: "app", EventType: "increase",
		CPURequestsBefore: "100m", CPULimitsBefore: "200m", CPURequestsAfter: "500m", CPULimitsAfter: "unlimited",
	}
	gotIncrease := tailer.enrichEvent(context.Background(), increase)
	if len(gotIncrease) != 1 {
		t.Fatalf("increase events = %d, want 1", len(gotIncrease))
	}
	if gotIncrease[0].OwnerKind != "Deployment" || gotIncrease[0].OwnerName != "web" ||
		gotIncrease[0].Image != "registry.example/app:1" || gotIncrease[0].NodeName != "worker-1" ||
		gotIncrease[0].PodUID != "pod-uid" {
		t.Fatalf("increase metadata not enriched: %#v", gotIncrease[0])
	}

	revert := &BoostEvent{BoostName: "startup", Namespace: "apps", Pod: "web-7d9f-abc", Container: "*", EventType: "revert"}
	gotRevert := tailer.enrichEvent(context.Background(), revert)
	if len(gotRevert) != 1 || gotRevert[0].Container != "app" {
		t.Fatalf("revert was not expanded per container: %#v", gotRevert)
	}
	if gotRevert[0].CPURequestsBefore != "500m" || gotRevert[0].CPULimitsBefore != "unlimited" ||
		gotRevert[0].CPURequestsAfter != "100m" || gotRevert[0].CPULimitsAfter != "200m" {
		t.Fatalf("revert CPU values not correlated: %#v", gotRevert[0])
	}
}

func TestContainerNamesUsesBoostAnnotation(t *testing.T) {
	pod := &corev1.Pod{
		Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}, {Name: "sidecar"}}},
	}
	annotation := &boostPodAnnotation{InitCPURequests: map[string]string{"app": "100m"}}
	names := containerNames(pod, annotation)
	if len(names) != 1 || names[0] != "app" {
		t.Fatalf("container names = %#v, want app only", names)
	}
}

func TestEnrichIncreaseResolvesGeneratedPodName(t *testing.T) {
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: "web-abc", Namespace: "apps", UID: types.UID("generated-pod-uid"),
			Labels:      map[string]string{boostAnnotationKey: "startup"},
			Annotations: map[string]string{boostAnnotationKey: `{"state":"Active","timestamp":"2026-09-07T17:31:07Z","initCPURequests":{"app":"100m"}}`},
		},
		Spec: corev1.PodSpec{Containers: []corev1.Container{{
			Name: "app", Image: "registry.example/app:2",
			Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("500m")}},
		}}},
	}
	tailer := newLogTailer(Config{}, fake.NewSimpleClientset(pod), nil)
	event := &BoostEvent{
		BoostName: "startup", Namespace: "apps", Container: "app", EventType: "increase",
		CPURequestsBefore: "100m", CPURequestsAfter: "500m", Timestamp: "2026-09-07T17:31:07Z",
	}
	got := tailer.enrichEvent(context.Background(), event)
	if len(got) != 1 || got[0].Pod != "web-abc" || got[0].PodUID != "generated-pod-uid" || got[0].Image != "registry.example/app:2" {
		t.Fatalf("generated pod was not resolved and enriched: %#v", got)
	}
}

func TestEnrichIncreaseAssignsBurstEventsToDistinctPodsAndReplaysSafely(t *testing.T) {
	objects := make([]runtime.Object, 0, 3)
	for i, name := range []string{"web-abc", "web-def", "web-ghi"} {
		objects = append(objects, &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: name, Namespace: "apps", UID: types.UID("uid-" + name),
				Labels: map[string]string{boostAnnotationKey: "startup"},
				Annotations: map[string]string{boostAnnotationKey: fmt.Sprintf(
					`{"state":"Active","timestamp":"2026-09-07T17:31:07.%dZ","initCPURequests":{"app":"100m"}}`,
					i+1,
				)},
			},
			Spec: corev1.PodSpec{Containers: []corev1.Container{{
				Name: "app", Image: "registry.example/app:2",
				Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("500m")}},
			}}},
		})
	}

	tailer := newLogTailer(Config{}, fake.NewSimpleClientset(objects...), nil)
	resolved := make(map[string]struct{})
	var firstPod string
	for i := 0; i < 3; i++ {
		event := &BoostEvent{
			EventUID: fmt.Sprintf("event-%d", i), BoostName: "startup", Namespace: "apps",
			Container: "app", EventType: "increase", CPURequestsBefore: "100m",
			CPURequestsAfter: "500m", Timestamp: "2026-09-07T17:31:07Z",
		}
		got := tailer.enrichEvent(context.Background(), event)
		if len(got) != 1 || got[0].Pod == "" {
			t.Fatalf("event %d was not resolved: %#v", i, got)
		}
		if _, duplicate := resolved[got[0].Pod]; duplicate {
			t.Fatalf("pod %q was assigned to more than one admission event", got[0].Pod)
		}
		resolved[got[0].Pod] = struct{}{}
		if i == 0 {
			firstPod = got[0].Pod
		}
	}

	replay := &BoostEvent{
		EventUID: "event-0", BoostName: "startup", Namespace: "apps", Container: "app",
		EventType: "increase", CPURequestsBefore: "100m", CPURequestsAfter: "500m",
		Timestamp: "2026-09-07T17:31:07Z",
	}
	gotReplay := tailer.enrichEvent(context.Background(), replay)
	if len(gotReplay) != 1 || gotReplay[0].Pod != firstPod {
		t.Fatalf("replayed event resolved to %q, want original pod %q", gotReplay[0].Pod, firstPod)
	}
}
