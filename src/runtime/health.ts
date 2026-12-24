// Observation only. No claim, lock, provider hold or unresolved effect is repaired by this watchdog.
export { OUTCOME_CLOCK_SKEW_MS, REPEATED_FAILURE_THRESHOLD, parseHealthConfig } from "./health-types";
export type { HealthConfig, HealthFinding, HealthPorts, HealthResult } from "./health-types";
export { checkHealth } from "./health-probes";
export { executeHealth } from "./health-delivery";
