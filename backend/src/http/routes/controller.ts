import { Router } from 'express';
import type { HttpContext } from '../context.js';
import { parse } from '../errors.js';
import { ControllerAckSchema, ControllerModeSchema } from '../schemas.js';

/**
 * Controller simulation endpoints (stand-ins for a real PLC's replies).
 * Replies are not applied here: the simulator emits them and they enter the junction's actor
 * mailbox like any other input, so they are serialised with telemetry and operator commands.
 */
export function controllerRouter(ctx: HttpContext): Router {
  const router = Router();
  const { registry, controller } = ctx;

  /**
   * POST /api/controller/ack { junction_id, command_id?, result: ACK|NACK|OFFLINE|DELAYED_ACK|DIVERGE|UNSAFE, delay_ms? }
   * DIVERGE / UNSAFE: the controller ACKs but reports different / conflicting signals (fault injection).
   * Without command_id it answers the last command sent to that junction.
   * Immediate replies are applied before responding (the response shows the effect);
   * delayed ones return 202 { status: "scheduled" }. 409 if the controller is OFFLINE.
   */
  router.post('/controller/ack', async (req, res) => {
    const body = parse(ControllerAckSchema, req.body);
    const actor = registry.require(body.junction_id);
    const sent = controller.respond(body.junction_id, {
      result: body.result,
      command_id: body.command_id,
      delay_ms: body.delay_ms,
    });
    if (sent.delay_ms === 0) await actor.idle();
    res.status(202).json({
      status: sent.delay_ms === 0 ? 'delivered' : 'scheduled',
      result: body.result,
      command_id: sent.command_id,
      delay_ms: sent.delay_ms,
      junction: ctx.present(actor),
    });
  });

  /** POST /api/controller/mode { junction_id, mode: AUTO_ACK|MANUAL|OFFLINE } */
  router.post('/controller/mode', async (req, res) => {
    const body = parse(ControllerModeSchema, req.body);
    const actor = registry.require(body.junction_id);
    controller.setMode(body.junction_id, body.mode);
    await actor.republish(); // ordered after the OFFLINE report (if any) has been applied
    res.json({ junction_id: body.junction_id, mode: body.mode, junction: ctx.present(actor) });
  });

  return router;
}
