import type { Direction, JunctionView } from '../api/types';

export interface EmergencyFocus {
  /** Approach of the emergency vehicle being served (the oldest; emergencies are first come, first served). */
  direction: Direction;
  /** Phase that serves it. */
  phase: string;
  /** Vehicles queued in front of it on its approach. */
  ahead: number;
  /** The phase it needs is green and confirmed: the junction is holding, waiting for it to clear. */
  holding: boolean;
  /** Approaches of the emergencies waiting after it, in order. */
  next: Direction[];
}

export const dirName = (d: Direction) => d.charAt(0) + d.slice(1).toLowerCase();

/** What the junction is doing for its emergency queue, derived from the snapshot alone. */
export function emergencyFocus(j: JunctionView): EmergencyFocus | null {
  if (j.mode !== 'EMERGENCY') return null;
  const first = j.emergency_queue[0];
  if (!first) return null;
  const phase = j.config.phases.find((p) => p.directions.includes(first.direction))?.id ?? '';
  const ahead = Math.max(0, j.queues[first.direction].vehicles.findIndex((v) => v.vehicle_id === first.vehicle_id));
  const holding = j.stage === 'GREEN' && j.active_phase === phase && j.pending_command === null;
  return { direction: first.direction, phase, ahead, holding, next: j.emergency_queue.slice(1).map((e) => e.direction) };
}
