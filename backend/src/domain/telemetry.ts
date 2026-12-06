import { phaseOfDirection } from './config.js';
import { outcome, type ReduceContext } from './context.js';
import { DIRECTIONS, type Direction, type Outcome, type QueuedVehicle, type TelemetryEvent } from './types.js';

/**
 * Telemetry rules:
 *  - Queues are SETS of vehicle_ids per direction, never counters, so they can't go negative.
 *  - sequence_no is scoped per vehicle. An event whose sequence_no is <= the last one applied
 *    for that vehicle is stale (out-of-order or replayed) and is ignored + audited.
 *  - CLEARED means the vehicle passed the stop line. It is always applied (telemetry reports what
 *    physically happened), but if that approach's confirmed (actual) signal is RED it is audited
 *    as VEHICLE_CLEARED_ON_RED: a possible red-light run. Every clearance records the signal seen.
 *  - CLEARED for a vehicle that isn't queued leaves a tombstone (last_seq), so a late ARRIVED
 *    with a lower sequence_no can't resurrect it.
 *  - Strict event_id dedup is enforced by the persistence layer (processed_events PK) in the
 *    same transaction; a replayed event is also a no-op here because its sequence_no isn't newer.
 *
 * Emergency side effects are reported back via the returned flags; the reducer owns mode changes.
 */
export interface TelemetryApplied {
  outcome: Outcome;
  emergencyArrived: boolean;
  emergencyCleared: boolean;
}

export function applyVehicleEvent(ctx: ReduceContext, ev: TelemetryEvent): TelemetryApplied {
  const { s, now } = ctx;
  const none = (o: Outcome): TelemetryApplied => ({ outcome: o, emergencyArrived: false, emergencyCleared: false });
  const auditData = {
    event_id: ev.event_id,
    vehicle_id: ev.vehicle_id,
    vehicle_type: ev.vehicle_type,
    sequence_no: ev.sequence_no,
  };

  if (!phaseOfDirection(s.config, ev.direction)) {
    ctx.audit('TELEMETRY_REJECTED', `${ev.direction} is not served by any phase`, {
      direction: ev.direction,
      data: auditData,
    });
    return none(outcome('REJECTED', 'DIRECTION_NOT_SERVED', `${ev.direction} is not served by any phase`));
  }

  const seen = s.vehicle_seq[ev.vehicle_id];
  if (seen && ev.sequence_no <= seen.last_seq) {
    ctx.audit(
      'TELEMETRY_OUT_OF_ORDER_IGNORED',
      `${ev.event_type} for ${ev.vehicle_id} seq ${ev.sequence_no} <= last applied seq ${seen.last_seq}`,
      { direction: ev.direction, data: { ...auditData, last_seq: seen.last_seq } },
    );
    return none(outcome('IGNORED', 'OUT_OF_ORDER', `sequence_no ${ev.sequence_no} is not newer than ${seen.last_seq}`));
  }

  if (ev.event_type === 'VEHICLE_ARRIVED') {
    if (seen?.status === 'PRESENT') {
      seen.last_seq = ev.sequence_no;
      seen.updated_at = now;
      ctx.audit('TELEMETRY_ALREADY_QUEUED_IGNORED', `${ev.vehicle_id} is already queued at ${seen.direction}`, {
        direction: ev.direction,
        data: auditData,
      });
      return none(outcome('IGNORED', 'ALREADY_QUEUED', `${ev.vehicle_id} is already queued`));
    }
    s.arrival_counter += 1;
    const vehicle: QueuedVehicle = {
      vehicle_id: ev.vehicle_id,
      vehicle_type: ev.vehicle_type,
      direction: ev.direction,
      sequence_no: ev.sequence_no,
      arrived_at: now,
      arrival_order: s.arrival_counter,
      event_timestamp: ev.timestamp,
    };
    s.queues[ev.direction].push(vehicle);
    s.vehicle_seq[ev.vehicle_id] = { last_seq: ev.sequence_no, status: 'PRESENT', direction: ev.direction, updated_at: now };
    ctx.audit('VEHICLE_ARRIVED', `${ev.vehicle_type} ${ev.vehicle_id} arrived at ${ev.direction}`, {
      direction: ev.direction,
      data: { ...auditData, queue_size: s.queues[ev.direction].length },
    });
    return {
      outcome: outcome('APPLIED', 'QUEUED', `${ev.vehicle_id} queued at ${ev.direction}`),
      emergencyArrived: ev.vehicle_type === 'EMERGENCY',
      emergencyCleared: false,
    };
  }

  // VEHICLE_CLEARED
  if (seen?.status === 'PRESENT') {
    const removed = removeVehicle(s.queues, ev.vehicle_id);
    s.vehicle_seq[ev.vehicle_id] = { last_seq: ev.sequence_no, status: 'CLEARED', direction: seen.direction, updated_at: now };
    const signal = s.actual_signals[seen.direction];
    const onRed = signal === 'RED';
    ctx.audit(
      onRed ? 'VEHICLE_CLEARED_ON_RED' : 'VEHICLE_CLEARED',
      onRed
        ? `${ev.vehicle_id} cleared ${seen.direction} while its signal was RED (possible red-light run)`
        : `${ev.vehicle_id} cleared ${seen.direction}`,
      { direction: seen.direction, data: { ...auditData, queue_size: s.queues[seen.direction].length, signal } },
    );
    return {
      outcome: outcome('APPLIED', 'CLEARED', `${ev.vehicle_id} cleared`),
      emergencyArrived: false,
      emergencyCleared: removed?.vehicle_type === 'EMERGENCY',
    };
  }

  s.vehicle_seq[ev.vehicle_id] = { last_seq: ev.sequence_no, status: 'CLEARED', direction: ev.direction, updated_at: now };
  ctx.audit('TELEMETRY_CLEAR_WITHOUT_ARRIVAL', `${ev.vehicle_id} cleared but was not queued; tombstone recorded`, {
    direction: ev.direction,
    data: auditData,
  });
  return none(outcome('IGNORED', 'CLEAR_WITHOUT_ARRIVAL', `${ev.vehicle_id} was not queued; queue unchanged`));
}

function removeVehicle(queues: Record<Direction, QueuedVehicle[]>, vehicle_id: string): QueuedVehicle | undefined {
  for (const d of DIRECTIONS) {
    const q = queues[d];
    const idx = q.findIndex((v) => v.vehicle_id === vehicle_id);
    if (idx >= 0) return q.splice(idx, 1)[0];
  }
  return undefined;
}

/** Drop old CLEARED tombstones so vehicle_seq doesn't grow forever. */
export function pruneTombstones(ctx: ReduceContext): void {
  const { s, now } = ctx;
  const ttl = s.config.tombstone_ttl_ms;
  for (const [id, entry] of Object.entries(s.vehicle_seq)) {
    if (entry.status === 'CLEARED' && now - entry.updated_at > ttl) delete s.vehicle_seq[id];
  }
}
