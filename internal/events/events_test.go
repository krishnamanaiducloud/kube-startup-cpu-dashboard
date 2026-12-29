package events

import (
	"encoding/json"
	"maps"
	"os"
	"slices"
	"testing"
)

func TestBoostEventMatchesDashboardFixture(t *testing.T) {
	data, err := os.ReadFile("testdata/increase.json")
	if err != nil {
		t.Fatal(err)
	}
	var event BoostEvent
	if err := json.Unmarshal(data, &event); err != nil {
		t.Fatal(err)
	}
	if invalid := event.InvalidFields(); len(invalid) > 0 {
		t.Fatalf("unexpected invalid fields: %v", invalid)
	}

	out, err := json.Marshal(event)
	if err != nil {
		t.Fatal(err)
	}
	var got, want map[string]string
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &want); err != nil {
		t.Fatal(err)
	}
	if !maps.Equal(got, want) {
		t.Fatalf("round trip changed the wire contract: %s", out)
	}
}

func TestBoostEventRequiredFieldsAndOmissions(t *testing.T) {
	event := BoostEvent{EventType: "unknown"}
	want := []string{"boostName", "namespace", "pod", "container", "eventType"}
	if invalid := event.InvalidFields(); !slices.Equal(invalid, want) {
		t.Fatalf("got %v, want %v", invalid, want)
	}
	event = BoostEvent{BoostName: "demo", Namespace: "web", Pod: "api", Container: "*", EventType: "revert"}
	if invalid := event.InvalidFields(); len(invalid) > 0 {
		t.Fatalf("unexpected invalid fields: %v", invalid)
	}
	out, err := json.Marshal(event)
	if err != nil {
		t.Fatal(err)
	}
	const expected = `{"eventUid":"","boostName":"demo","namespace":"web","pod":"api","container":"*","eventType":"revert","timestamp":""}`
	if string(out) != expected {
		t.Fatalf("revert changed the wire contract: %s", out)
	}
}
