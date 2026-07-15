function eventValues(overrides = {}) {
  const event = {
    eventUid: "event-1",
    boostName: "example-boost",
    namespace: "default",
    pod: "example-pod",
    container: "app",
    eventType: "increase",
    cpuRequestsBefore: "100m",
    cpuLimitsBefore: "200m",
    cpuRequestsAfter: "500m",
    cpuLimitsAfter: "1",
    source: "test",
    podUid: "pod-uid",
    nodeName: "node-1",
    ownerKind: "Deployment",
    ownerName: "example",
    podPhase: "Running",
    image: "example:v1",
    boostTimestamp: "2026-07-15T00:00:00.000Z",
    reason: "test",
    rawEvent: "{}",
    timestamp: "2026-07-15T00:00:00.000Z",
    ...overrides
  };

  return [
    event.eventUid,
    event.boostName,
    event.namespace,
    event.pod,
    event.container,
    event.eventType,
    event.cpuRequestsBefore,
    event.cpuLimitsBefore,
    event.cpuRequestsAfter,
    event.cpuLimitsAfter,
    event.source,
    event.podUid,
    event.nodeName,
    event.ownerKind,
    event.ownerName,
    event.podPhase,
    event.image,
    event.boostTimestamp,
    event.reason,
    event.rawEvent,
    event.timestamp
  ];
}

module.exports = { eventValues };
