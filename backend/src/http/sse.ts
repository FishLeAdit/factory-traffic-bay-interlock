import type { Request, Response } from 'express';
import type { JunctionActor } from '../app/junctionActor.js';
import { presentAudit, type JunctionView } from './presenter.js';

export const HEARTBEAT_MS = 15_000;

/**
 * Server-Sent Events for one junction:
 *   event: snapshot   full JunctionView, on connect and after every committed change
 *   event: audit      the audit rows that change wrote (array)
 *   : heartbeat       comment line every 15 s so proxies don't close an idle stream
 * The client falls back to polling GET /api/junctions/:id if the stream drops.
 */
export function streamJunction(req: Request, res: Response, actor: JunctionActor, present: () => JunctionView): void {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  const send = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  res.write('retry: 1000\n\n');
  send('snapshot', present());

  const unsubscribe = actor.subscribe((_snapshot, audits) => {
    send('snapshot', present());
    if (audits.length > 0) send('audit', audits.map(presentAudit));
  });
  const heartbeat = setInterval(() => res.write(`: heartbeat ${new Date().toISOString()}\n\n`), HEARTBEAT_MS);
  heartbeat.unref?.();

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}
