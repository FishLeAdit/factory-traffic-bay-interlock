import { Router } from 'express';
import type { TelemetryEvent } from '../../domain/index.js';
import type { HttpContext } from '../context.js';
import { errorBody, HttpError, parse } from '../errors.js';
import { httpStatusFor, statusWord } from '../outcomes.js';
import { TelemetryBatchSchema, TelemetryEventSchema, type TelemetryEventBody } from '../schemas.js';

/**
 * POST /api/telemetry/events   one event or an array (max 500)
 *
 * The whole request is validated (400) and every junction_id resolved (404) BEFORE anything is
 * applied, so a bad batch changes nothing. Events are then enqueued in array order; each
 * junction's mailbox keeps that order.
 *
 * Single event:  202 accepted | 200 duplicate | 200 ignored (out-of-order, ...) | 400 rejected
 * Array:         200 { results: [...] } with one entry per event, in order
 */
export function telemetryRouter(ctx: HttpContext): Router {
  const router = Router();

  router.post('/telemetry/events', async (req, res) => {
    const isBatch = Array.isArray(req.body);
    const events: TelemetryEventBody[] = isBatch
      ? parse(TelemetryBatchSchema, req.body)
      : [parse(TelemetryEventSchema, req.body)];

    const unknown = [...new Set(events.map((e) => e.junction_id).filter((id) => !ctx.registry.get(id)))];
    if (unknown.length > 0) {
      throw new HttpError(404, 'JUNCTION_NOT_FOUND', `unknown junction(s): ${unknown.join(', ')}`, { junction_ids: unknown });
    }

    const results = await Promise.all(
      events.map((e) => ctx.registry.require(e.junction_id).enqueue({ type: 'TELEMETRY', event: toDomainEvent(e) })),
    );
    const items = results.map((r, i) => {
      const e = events[i]!;
      return {
        event_id: e.event_id,
        junction_id: e.junction_id,
        status: statusWord(r.outcome, r.duplicate),
        code: r.outcome.code,
        message: r.outcome.message,
        ...(r.duplicate ? { original: r.original } : {}),
      };
    });

    if (isBatch) {
      res.status(200).json({ results: items });
      return;
    }
    const item = items[0]!;
    const r = results[0]!;
    if (r.outcome.status === 'REJECTED') {
      res.status(httpStatusFor(r.outcome)).json(errorBody(r.outcome.code, r.outcome.message, { event_id: item.event_id }));
      return;
    }
    res.status(r.duplicate ? 200 : httpStatusFor(r.outcome)).json(item);
  });

  return router;
}

function toDomainEvent(e: TelemetryEventBody): TelemetryEvent {
  return {
    event_id: e.event_id,
    event_type: e.event_type,
    vehicle_id: e.vehicle_id,
    vehicle_type: e.vehicle_type,
    direction: e.direction,
    sequence_no: e.sequence_no,
    timestamp: e.timestamp,
  };
}
