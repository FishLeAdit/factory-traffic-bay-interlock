// Pure domain types. No framework, DB or clock dependencies live in src/domain.

export const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];
export type NonEmergencyVehicleType = Exclude<VehicleType, 'EMERGENCY'>;

export type Signal = 'GREEN' | 'YELLOW' | 'RED';
/** What the controller has confirmed. UNKNOWN = not confirmed since boot / controller lost. */
export type ActualSignal = Signal | 'UNKNOWN';
export type SignalMap = Record<Direction, Signal>;
export type ActualSignalMap = Record<Direction, ActualSignal>;

export const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED', 'FAIL_SAFE'] as const;
export type Mode = (typeof MODES)[number];
export const FAULT_MODES: readonly Mode[] = ['DEGRADED', 'FAIL_SAFE'];

export type Stage = 'GREEN' | 'YELLOW' | 'ALL_RED';
export type PhaseId = string;

export type ControllerStatus = 'UNKNOWN' | 'ONLINE' | 'FAULT' | 'OFFLINE';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface PhaseConfig {
  id: PhaseId;
  directions: Direction[];
}

export interface Timings {
  yellow_ms: number;
  all_red_ms: number;
  min_green_ms: number;
  max_green_ms: number;
  ack_timeout_ms: number;
}

export interface SchedulerWeights {
  queue_weight: number;
  wait_weight_per_s: number;
  starvation_s: number;
  starvation_bonus: number;
  /** Challenger must beat current phase score by this factor (hysteresis). */
  switch_ratio: number;
  priority: Record<NonEmergencyVehicleType, number>;
}

export interface ManualPolicy {
  default_duration_s: number;
  max_duration_s: number;
}

export interface JunctionConfig {
  /** Phases are mutually conflicting: at most one phase may show non-RED at a time. */
  phases: PhaseConfig[];
  timings: Timings;
  scheduler: SchedulerWeights;
  manual: ManualPolicy;
  /** How long CLEARED tombstones are kept for out-of-order protection. */
  tombstone_ttl_ms: number;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface QueuedVehicle {
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: Direction;
  sequence_no: number;
  /** Server receive time (epoch ms). Used for wait time so client clock skew can't game scoring. */
  arrived_at: number;
  /** Monotonic per-junction arrival counter: strict FIFO even for same-millisecond arrivals. */
  arrival_order: number;
  /** Timestamp reported by the sensor, kept for audit only. */
  event_timestamp: string;
}

export interface VehicleSeqEntry {
  last_seq: number;
  status: 'PRESENT' | 'CLEARED';
  direction: Direction;
  updated_at: number;
}

export type CommandKind = 'NORMAL' | 'FAIL_SAFE' | 'RECOVERY';

export interface ControllerCommand {
  command_id: string;
  kind: CommandKind;
  signals: SignalMap;
  sent_at: number;
  ack_deadline: number;
}

export interface ManualOverride {
  phase: PhaseId;
  operator_id: string;
  requested_at: number;
  expires_at: number;
}

export interface JunctionState {
  junction_id: string;
  config: JunctionConfig;
  mode: Mode;
  /** Why we are DEGRADED / FAIL_SAFE. */
  fault_reason: string | null;

  stage: Stage;
  /** Phase showing GREEN/YELLOW. Null during ALL_RED. */
  active_phase: PhaseId | null;
  /** Phase that will get GREEN after the current clearance. */
  next_phase: PhaseId | null;
  /** When the controller CONFIRMED the current stage. Null while awaiting ACK. Stage timers count from here. */
  stage_started_at: number | null;

  desired_signals: SignalMap;
  actual_signals: ActualSignalMap;
  pending_command: ControllerCommand | null;
  last_command_at: number | null;
  controller_status: ControllerStatus;
  command_seq: number;

  queues: Record<Direction, QueuedVehicle[]>;
  vehicle_seq: Record<string, VehicleSeqEntry>;
  arrival_counter: number;
  manual: ManualOverride | null;

  updated_at: number;
}

// ---------------------------------------------------------------------------
// Inputs (everything that can happen to a junction)
// ---------------------------------------------------------------------------

export interface TelemetryEvent {
  event_id: string;
  event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: Direction;
  sequence_no: number;
  timestamp: string;
}

export type OperatorCommand =
  | {
      type: 'MANUAL_GREEN_REQUEST';
      phase: PhaseId;
      operator_id: string;
      duration_s?: number;
    }
  | {
      type: 'RETURN_TO_AUTOMATIC';
      operator_id: string;
    };

export type ControllerResult = 'ACK' | 'NACK' | 'OFFLINE';

export type Input =
  | { type: 'TELEMETRY'; event: TelemetryEvent }
  | { type: 'OPERATOR_COMMAND'; command: OperatorCommand }
  | {
      type: 'CONTROLLER_RESULT';
      result: ControllerResult;
      /** Defaults to the pending command. */
      command_id?: string;
      /** What the controller says it is actually showing. Defaults to the commanded signals. */
      reported_signals?: SignalMap;
      reason?: string;
    }
  | { type: 'TICK' }
  | { type: 'RECOVER'; reason: 'BOOT' | 'CREATED' };

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

export const AUDIT_EVENT_TYPES = [
  'JUNCTION_INITIALISED',
  'RECOVERED_AFTER_RESTART',
  'VEHICLE_ARRIVED',
  'VEHICLE_CLEARED',
  /** A vehicle passed the stop line while its approach showed a confirmed RED (possible red-light run). */
  'VEHICLE_CLEARED_ON_RED',
  'TELEMETRY_OUT_OF_ORDER_IGNORED',
  'TELEMETRY_ALREADY_QUEUED_IGNORED',
  'TELEMETRY_CLEAR_WITHOUT_ARRIVAL',
  'TELEMETRY_REJECTED',
  /** Written by the app layer: event_id already processed (strict dedup lives with the DB). */
  'TELEMETRY_DUPLICATE_IGNORED',
  /** Written by the app layer: operator command_id already processed; original result returned. */
  'COMMAND_DUPLICATE_IGNORED',
  'EMERGENCY_PREEMPTION_STARTED',
  'EMERGENCY_QUEUED',
  'EMERGENCY_RETARGETED',
  'EMERGENCY_ENDED',
  'EMERGENCY_DURING_FAULT',
  'MANUAL_OVERRIDE_STARTED',
  'MANUAL_OVERRIDE_REPLACED',
  'MANUAL_EXPIRED',
  'MANUAL_CANCELLED_BY_EMERGENCY',
  'MANUAL_CANCELLED_BY_FAULT',
  'RETURNED_TO_AUTOMATIC',
  'COMMAND_REJECTED',
  'PHASE_SWITCH_DECIDED',
  'SIGNAL_COMMAND_SENT',
  'SIGNAL_CONFIRMED',
  'CONTROLLER_NACK',
  'CONTROLLER_TIMEOUT',
  'CONTROLLER_OFFLINE',
  'STATE_DIVERGENCE',
  'STALE_ACK_IGNORED',
  'ENTERED_DEGRADED',
  'ENTERED_FAIL_SAFE',
  'INVARIANT_VIOLATION_BLOCKED',
] as const;
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

export interface AuditEntry {
  ts: number;
  event_type: AuditEventType;
  direction: Direction | null;
  /** Mode at the moment the entry was written. */
  mode: Mode;
  message: string;
  data?: Record<string, unknown>;
}

export type Effect =
  | { type: 'SEND_CONTROLLER_COMMAND'; command: ControllerCommand }
  | { type: 'AUDIT'; entry: AuditEntry };

export type OutcomeStatus = 'APPLIED' | 'IGNORED' | 'REJECTED';

export interface Outcome {
  status: OutcomeStatus;
  /** Machine-readable reason, e.g. TRANSITION_IN_PROGRESS. HTTP layer maps REJECTED codes to 4xx. */
  code: string;
  message: string;
}

export interface ReduceResult {
  state: JunctionState;
  effects: Effect[];
  outcome: Outcome;
  /** False when the input had no observable effect (e.g. an idle TICK); lets callers skip persistence. */
  changed: boolean;
}
