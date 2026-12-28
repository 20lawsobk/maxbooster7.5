// A sealed fixture is deliberately missing ML. This contract cannot establish
// full application readiness and must reject failures in its real dependencies.
export function isExpectedIsolatedReadiness(status, body) {
  // Trend reports are optional, so their absence alone leaves the app ready (200).
  // While MaxCore itself is degraded or down, the aggregate says so (503).
  const answer = `${status} ${body?.status}`;
  if (!["200 ok", "503 degraded", "503 down"].includes(answer) || body?.unifiedAwareness?.ready !== false || !Array.isArray(body.subsystems)) return false;
  const statuses = new Map(body.subsystems.map(value => [value?.name, value?.status]));
  if (!["database", "redis", "routes"].every(name => statuses.get(name) === "ok")) return false;
  return body.subsystems.every(value => value?.name === "maxcore" || ["ok", "unknown"].includes(value?.status));
}
