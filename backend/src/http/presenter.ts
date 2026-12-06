import type { JunctionActor } from '../app/junctionActor.js';
import {
  DIRECTIONS,
  emergencyVehicles,
  scoreAll,
  type ActualSignalMap,
  type Direction,
  type JunctionState,
  type Mode,
  type PhaseScore,
  type SignalMap,
  type Stage,
  type VehicleType,
} from '../domain/index.js';
import type { SimulatedController } from '../infra/controller/SimulatedController.js';
import type { StoredAudit } from '../infra/repo.js';

/** Epoch ms internally, ISO-8601 at the API boundary. */
export function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

export interface VehicleView {
  vehicle_id: string;
  vehicle_type: VehicleType;
  sequence_no: number;
  arrived_at: string;
  wait_s: number;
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
  /** When the controller confirmed the current stage (null while awaiting ACK). */
  stage_started_at: string | null;
  /** End of YELLOW / ALL_RED, earliest switch for GREEN. Null while awaiting ACK. */
  stage_ends_at: string | null;
  desired_signals: SignalMap;
  actual_signals: ActualSignalMap;
  pending_command: { command_id: string; kind: string; signals: SignalMap; sent_at: string; ack_deadline: string } | null;
  controller_status: string;
  controller_sim: { mode: string; last_command_id: string | null };
  queues: Record<Direction, { count: number; vehicles: VehicleView[] }>;
  queue_total: number;
  emergency_queue: { vehicle_id: string; direction: Direction; arrived_at: string }[];
  manual: { phase: string; operator_id: string; requested_at: string; expires_at: string } | null;
  scores: PhaseScore[];
  config: JunctionState['config'];
  updated_at: string;
}

export function presentJunction(actor: JunctionActor, sim: SimulatedController, now: number): JunctionView {
  const s = actor.state;
  const t = s.config.timings;
  const started = s.stage_started_at;
  const stageEnds =
    started === null ? null : s.stage === 'YELLOW' ? started + t.yellow_ms : s.stage === 'ALL_RED' ? started + t.all_red_ms : started + t.min_green_ms;

  const queues = {} as Record<Direction, { count: number; vehicles: VehicleView[] }>;
  for (const d of DIRECTIONS) {
    queues[d] = {
      count: s.queues[d].length,
      vehicles: s.queues[d].map((v) => ({
        vehicle_id: v.vehicle_id,
        vehicle_type: v.vehicle_type,
        sequence_no: v.sequence_no,
        arrived_at: iso(v.arrived_at)!,
        wait_s: Math.max(0, Math.round((now - v.arrived_at) / 100) / 10),
      })),
    };
  }
  const simStatus = sim.status(actor.id);

  return {
    id: actor.id,
    name: actor.name,
    version: actor.version,
    server_time: iso(now)!,
    mode: s.mode,
    fault_reason: s.fault_reason,
    stage: s.stage,
    active_phase: s.active_phase,
    next_phase: s.next_phase,
    stage_started_at: iso(started),
    stage_ends_at: iso(stageEnds),
    desired_signals: s.desired_signals,
    actual_signals: s.actual_signals,
    pending_command: s.pending_command
      ? {
          command_id: s.pending_command.command_id,
          kind: s.pending_command.kind,
          signals: s.pending_command.signals,
          sent_at: iso(s.pending_command.sent_at)!,
          ack_deadline: iso(s.pending_command.ack_deadline)!,
        }
      : null,
    controller_status: s.controller_status,
    controller_sim: { mode: simStatus.mode, last_command_id: simStatus.last_command?.command_id ?? null },
    queues,
    queue_total: DIRECTIONS.reduce((n, d) => n + s.queues[d].length, 0),
    emergency_queue: emergencyVehicles(s).map((v) => ({ vehicle_id: v.vehicle_id, direction: v.direction, arrived_at: iso(v.arrived_at)! })),
    manual: s.manual
      ? { phase: s.manual.phase, operator_id: s.manual.operator_id, requested_at: iso(s.manual.requested_at)!, expires_at: iso(s.manual.expires_at)! }
      : null,
    scores: scoreAll(s, now),
    config: s.config,
    updated_at: iso(s.updated_at)!,
  };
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

export function presentAudit(a: StoredAudit): AuditView {
  return {
    seq: a.seq,
    ts: iso(a.ts)!,
    junction_id: a.junction_id,
    event_type: a.event_type,
    direction: a.direction,
    mode: a.mode,
    message: a.message,
    data: a.data,
  };
}
