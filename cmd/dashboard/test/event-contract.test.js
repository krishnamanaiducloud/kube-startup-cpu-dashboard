const assert = require("node:assert/strict");
const test = require("node:test");

const {
  normalizeEvent, hasRequiredFields, eventTypes
} = require("../../../internal/events/events.generated");
const fixture = require("../../../internal/events/testdata/increase.json");

test("Go wire fields and the legacy snake_case aliases normalize to the same event", () => {
  assert.deepEqual(normalizeEvent(fixture), fixture);
  const legacy = Object.fromEntries(Object.entries(fixture).map(([name, value]) => [
    name.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase()), value
  ]));
  assert.deepEqual(normalizeEvent(legacy), fixture);
  assert.deepEqual(normalizeEvent({ ...legacy, boostName: "preferred", boost: "old" }),
    { ...fixture, boostName: "preferred" });
});

test("legacy clients can omit the event UID and time and use the boost alias", () => {
  const event = normalizeEvent({
    boostName: "", boost_name: null, boost: "demo", namespace: "web",
    pod: "api", container: "*", event_type: "revert", source: ""
  });
  assert.equal(event.boostName, "demo");
  assert.equal(event.eventUid, undefined);
  assert.equal(event.timestamp, undefined);
  assert.equal(event.source, "kube-startup-cpu-boost");
  assert.equal(hasRequiredFields(event), true);
  assert.equal(hasRequiredFields({ ...event, container: "" }), false);
  assert.deepEqual(eventTypes, ["increase", "revert"]);
});
