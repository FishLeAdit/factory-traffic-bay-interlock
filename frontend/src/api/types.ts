// Mirrors the backend response shapes (backend/src/http/presenter.ts). Kept by hand: the API is
// small and stable, and a shared package would add build coupling for little gain.

export const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED', 'FAIL_SAFE'] as const;
export type Mode = (typeof MODES)[number];

export type Stage = 'GREEN' | 'YELLOW' | 'ALL_RED';
export type Signal = 'GREEN' | 'YELLOW' | 'RED';
export type ActualSignal = Signal | 'UNKNOWN';
export type SignalMap = Record<Direction, Signal>;
export type ActualSignalMap = Record<Direction, ActualSignal>;

export type SimControllerMode = 'AUTO_ACK' | 'MANUAL' | 'OFFLINE';
export type SimResponse = 'ACK' | 'NACK' | 'OFFLINE' | 'DELAYED_ACK' | 'DIVERGE' | 'UNSAFE';

export interface VehicleView {
  vehicle_id: string;
  vehicle_type: VehicleType;
  sequence_no: number;
  arrived_at: string;
  wait_s: number;
}

export interface QueueView {
  count: number;
  vehicles: VehicleView[];
}

export interface PhaseScore {
  phase: string;
  queue: number;
  priority_sum: number;
  max_wait_s: number;
  starving: boolean;
  score: number;
}

export interface JunctionView {
  id: string;
  name: string;
  version: number;
  server_time: string;
  mode: Mode;
  fault_reason: string | null;
  stage: Stage;
  active_phase: string | null;
  next_phase: string | null;
  stage_started_at: string | null;
  stage_ends_at: string | null;
  desired_signals: SignalMap;
  actual_signals: ActualSignalMap;
  pending_command: {
    command_id: string;
    kind: string;
    signals: SignalMap;
    sent_at: string;
    ack_deadline: string;
  } | null;
  controller_status: string;
  controller_sim: { mode: SimControllerMode; last_command_id: string | null };
  queues: Record<Direction, QueueView>;
  queue_total: number;
  emergency_queue: { vehicle_id: string; direction: Direction; arrived_at: string }[];
  manual: { phase: string; operator_id: string; requested_at: string; expires_at: string } | null;
  scores: PhaseScore[];
  config: {
    phases: { id: string; directions: Direction[] }[];
    timings: {
      yellow_ms: number;
      all_red_ms: number;
      min_green_ms: number;
      max_green_ms: number;
      ack_timeout_ms: number;
    };
  };
  updated_at: string;
}

export interface AuditView {
  seq: number;
  ts: string;
  junction_id: string;
  event_type: string;
  direction: Direction | null;
  mode: Mode;
  message: string;
  data: Record<string, unknown> | null;
}

export interface HistoryPage {
  junction_id: string;
  items: AuditView[];
  next_cursor: number | null;
}

export interface HealthView {
  /** Changes on every backend start; used to notice a restart. */
  instance: string;
  status: string;
  time: string;
  junctions: { id: string; mode: Mode; stage: Stage }[];
}

export interface TelemetryEventBody {
  event_id: string;
  junction_id: string;
  direction: Direction;
  event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
  vehicle_id: string;
  vehicle_type: VehicleType;
  sequence_no: number;
  timestamp: string;
}

export interface TelemetryResult {
  event_id: string;
  junction_id: string;
  status: 'accepted' | 'ignored' | 'duplicate';
  code: string;
  message: string;
}

export type OperatorCommandBody =
  | { type: 'MANUAL_GREEN_REQUEST'; command_id?: string; phase: string; operator_id: string; duration_s?: number }
  | { type: 'RETURN_TO_AUTOMATIC'; command_id?: string; operator_id: string };

export interface CommandResult {
  status: string;
  code: string;
  message: string;
  command_id: string | null;
  duplicate: boolean;
  junction: JunctionView;
}

export interface TimingOverrides {
  yellow_ms?: number;
  all_red_ms?: number;
  min_green_ms?: number;
  max_green_ms?: number;
}

export interface CreateJunctionBody {
  id: string;
  name: string;
  timings?: TimingOverrides;
}

export interface HistoryFilters {
  event_type?: string;
  direction?: Direction;
  mode?: Mode;
  limit?: number;
}
