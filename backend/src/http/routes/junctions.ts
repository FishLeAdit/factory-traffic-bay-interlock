import { Router } from 'express';
import type { OperatorCommand } from '../../domain/index.js';
import type { HttpContext } from '../context.js';
import { errorBody, parse } from '../errors.js';
import { httpStatusFor, statusWord } from '../outcomes.js';
import { presentAudit } from '../presenter.js';
import { CreateJunctionSchema, HistoryQuerySchema, OperatorCommandSchema } from '../schemas.js';
import { streamJunction } from '../sse.js';

export function junctionsRouter(ctx: HttpContext): Router {
  const router = Router();
  const { registry } = ctx;

  /** GET /api/junctions -> every junction's snapshot (none is special; junction-a is just seeded). */
  router.get('/junctions', (_req, res) => {
    res.json({ junctions: registry.list().map((a) => ctx.present(a)) });
  });

  /** POST /api/junctions { id, name, phases?, timings? } -> 201; 409 if the id exists; 400 on unsafe timings. */
  router.post('/junctions', async (req, res) => {
    const body = parse(CreateJunctionSchema, req.body);
    await registry.create({
      id: body.id,
      name: body.name,
      config: {
        ...(body.phases ? { phases: body.phases } : {}),
        ...(body.timings ? { timings: body.timings } : {}),
      },
    });
    res.status(201).json({ junction: ctx.present(registry.require(body.id)) });
  });

  router.get('/junctions/:id', (req, res) => {
    res.json({ junction: ctx.present(registry.require(req.params.id)) });
  });

  /**
   * POST /api/junctions/:id/commands   MANUAL_GREEN_REQUEST | RETURN_TO_AUTOMATIC
   * Intents only: there is no way to set a signal colour directly.
   * 202 accepted | 200 no-op | 400 invalid (unknown phase, bad duration) | 409 conflicts with state.
   * Same command_id again -> the original response, with duplicate: true.
   */
  router.post('/junctions/:id/commands', async (req, res) => {
    const actor = registry.require(req.params.id);
    const { command_id, ...command } = parse(OperatorCommandSchema, req.body);
    const operatorCommand: OperatorCommand = command;
    const r = await actor.enqueue({ type: 'OPERATOR_COMMAND', command: operatorCommand }, { command_id });
    const status = httpStatusFor(r.outcome);
    if (r.outcome.status === 'REJECTED') {
      res.status(status).json(
        errorBody(r.outcome.code, r.outcome.message, {
          command_id: command_id ?? null,
          duplicate: r.duplicate,
          mode: actor.state.mode,
          stage: actor.state.stage,
        }),
      );
      return;
    }
    res.status(status).json({
      status: statusWord(r.outcome, false),
      code: r.outcome.code,
      message: r.outcome.message,
      command_id: command_id ?? null,
      duplicate: r.duplicate,
      junction: ctx.present(actor),
    });
  });

  /**
   * GET /api/junctions/:id/history?event_type=&direction=&mode=&from=&to=&limit=&cursor=&order=
   * Newest first by default. next_cursor (a seq) fetches the next page; null when exhausted.
   */
  router.get('/junctions/:id/history', (req, res) => {
    const actor = registry.require(req.params.id);
    const q = parse(HistoryQuerySchema, req.query);
    const limit = q.limit ?? 100;
    const rows = registry.history(actor.id, {
      event_type: q.event_type,
      direction: q.direction,
      mode: q.mode,
      from: q.from ? Date.parse(q.from) : undefined,
      to: q.to ? Date.parse(q.to) : undefined,
      cursor: q.cursor,
      limit,
      order: q.order,
    });
    res.json({
      junction_id: actor.id,
      items: rows.map(presentAudit),
      next_cursor: rows.length === limit ? rows[rows.length - 1]!.seq : null,
    });
  });

  router.get('/junctions/:id/stream', (req, res) => {
    const actor = registry.require(req.params.id);
    streamJunction(req, res, actor, () => ctx.present(actor));
  });

  return router;
}
