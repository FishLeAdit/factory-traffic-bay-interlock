import { z } from 'zod';
import { AUDIT_EVENT_TYPES, DIRECTIONS, MODES, VEHICLE_TYPES } from '../domain/index.js';
import { SIM_CONTROLLER_MODES, SIM_RESPONSES } from '../infra/controller/SimulatedController.js';

/**
 * Request schemas. Note what is NOT here: no endpoint accepts a signal colour for a direction.
 * Clients send intents (MANUAL_GREEN_REQUEST { phase }) and the engine decides the signals.
 */

const id = z.string().trim().min(1).max(128);
const junctionId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/i, 'letters, digits, "-" or "_", starting with a letter/digit, max 64 chars');

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

export const MAX_BATCH = 500;

export const TelemetryEventSchema = z.object({
  event_id: id,
  /** Not in the brief, but an event must say which junction and approach it is about. */
  junction_id: junctionId,
  direction: z.enum(DIRECTIONS),
  event_type: z.enum(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED']),
  vehicle_id: id,
  vehicle_type: z.enum(VEHICLE_TYPES),
  sequence_no: z.number().int().nonnegative(),
  timestamp: z.iso.datetime({ offset: true }),
});
export type TelemetryEventBody = z.infer<typeof TelemetryEventSchema>;

/**
 * A batch. The route picks this or TelemetryEventSchema by body shape rather than z.union, so
 * validation errors point at the bad fields ("sequence_no", "1.sequence_no") instead of a vague
 * root-level "invalid union".
 */
export const TelemetryBatchSchema = z.array(TelemetryEventSchema).min(1).max(MAX_BATCH);

// ---------------------------------------------------------------------------
// Junctions
// ---------------------------------------------------------------------------

export const CreateJunctionSchema = z.object({
  id: junctionId,
  name: z.string().trim().min(1).max(100),
  phases: z
    .array(z.object({ id: z.string().trim().min(1).max(32), directions: z.array(z.enum(DIRECTIONS)).min(1) }))
    .min(2)
    .optional(),
  // Safety floors (yellow >= 5000, all_red >= 2000) are enforced by domain config validation.
  timings: z
    .object({
      yellow_ms: z.number().int().positive(),
      all_red_ms: z.number().int().positive(),
      min_green_ms: z.number().int().positive(),
      max_green_ms: z.number().int().positive(),
      ack_timeout_ms: z.number().int().positive(),
    })
    .partial()
    .optional(),
});

// ---------------------------------------------------------------------------
// Operator commands
// ---------------------------------------------------------------------------

const commandId = id.optional();
const operatorId = id;

export const OperatorCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('MANUAL_GREEN_REQUEST'),
    command_id: commandId,
    phase: z.string().trim().min(1),
    operator_id: operatorId,
    duration_s: z.number().positive().optional(),
  }),
  z.object({
    type: z.literal('RETURN_TO_AUTOMATIC'),
    command_id: commandId,
    operator_id: operatorId,
  }),
]);

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export const HistoryQuerySchema = z.object({
  event_type: z.enum(AUDIT_EVENT_TYPES).optional(),
  direction: z.enum(DIRECTIONS).optional(),
  mode: z.enum(MODES).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  cursor: z.coerce.number().int().nonnegative().optional(),
  order: z.enum(['asc', 'desc']).optional(),
});

// ---------------------------------------------------------------------------
// Controller simulation
// ---------------------------------------------------------------------------

export const ControllerAckSchema = z.object({
  junction_id: junctionId,
  command_id: id.optional(),
  result: z.enum(SIM_RESPONSES),
  delay_ms: z.number().int().min(0).max(60_000).optional(),
});

export const ControllerModeSchema = z.object({
  junction_id: junctionId,
  mode: z.enum(SIM_CONTROLLER_MODES),
});
