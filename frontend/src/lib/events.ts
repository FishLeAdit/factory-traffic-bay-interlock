import type { Direction, JunctionView, TelemetryEventBody, VehicleType } from '../api/types';

const uid = (): string => crypto.randomUUID();
const short = (): string => Math.random().toString(36).slice(2, 7);

/** Builds a telemetry event. Server dedups by event_id, so every event gets a fresh one. */
export function makeEvent(
  junctionId: string,
  e: Pick<TelemetryEventBody, 'direction' | 'event_type' | 'vehicle_id' | 'vehicle_type' | 'sequence_no'> & { event_id?: string },
): TelemetryEventBody {
  return { event_id: e.event_id ?? uid(), junction_id: junctionId, timestamp: new Date().toISOString(), ...e };
}

export function newVehicleId(type: VehicleType): string {
  return `ui-${type.toLowerCase()}-${short()}`;
}

export function arrival(junctionId: string, direction: Direction, type: VehicleType): TelemetryEventBody {
  return makeEvent(junctionId, {
    direction,
    event_type: 'VEHICLE_ARRIVED',
    vehicle_id: newVehicleId(type),
    vehicle_type: type,
    sequence_no: 1,
  });
}

/** Clears a vehicle that is in the server's queue; sequence_no continues from its last one. */
export function clearance(
  junctionId: string,
  v: { vehicle_id: string; vehicle_type: VehicleType; sequence_no: number },
  direction: Direction,
): TelemetryEventBody {
  return makeEvent(junctionId, {
    direction,
    event_type: 'VEHICLE_CLEARED',
    vehicle_id: v.vehicle_id,
    vehicle_type: v.vehicle_type,
    sequence_no: v.sequence_no + 1,
  });
}

export function oldestIn(junction: JunctionView, direction: Direction) {
  return junction.queues[direction].vehicles[0];
}

/** The phase that serves `direction`, falling back to the first phase. */
export function phaseFor(junction: JunctionView, direction: Direction): string {
  return junction.config.phases.find((p) => p.directions.includes(direction))?.id ?? junction.config.phases[0]?.id ?? 'NS';
}

export const newCommandId = uid;
