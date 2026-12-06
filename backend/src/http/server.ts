import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import express, { type Express, type RequestHandler } from 'express';
import { makeContext, type ServerDeps } from './context.js';
import { errorHandler, notFound } from './errors.js';
import { controllerRouter } from './routes/controller.js';
import { junctionsRouter } from './routes/junctions.js';
import { telemetryRouter } from './routes/telemetry.js';

export type { ServerDeps } from './context.js';

/** Open CORS: the console is an internal tool; the Vite proxy covers dev anyway. */
const cors: RequestHandler = (req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
};

export function createServer(deps: ServerDeps): Express {
  const ctx = makeContext(deps);
  // Changes on every process start. Clients compare it to notice a restart and reconnect their
  // live stream at once, even if the restart was quicker than their health polling.
  const instance = randomUUID();
  const app = express();
  app.disable('x-powered-by');
  app.use(cors);
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      instance,
      time: new Date(deps.registry.now()).toISOString(),
      junctions: deps.registry.list().map((a) => ({ id: a.id, mode: a.state.mode, stage: a.state.stage })),
    });
  });
  app.use('/api', telemetryRouter(ctx));
  app.use('/api', junctionsRouter(ctx));
  app.use('/api', controllerRouter(ctx));

  app.use('/api', notFound);

  // Production / deployment: one service serves both the API and the built console, so the page
  // and /api share an origin (no CORS, no proxy) and SSE works as in development.
  const staticDir = deps.staticDir;
  if (staticDir) {
    app.use(express.static(staticDir));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) {
        next();
        return;
      }
      res.sendFile(join(staticDir, 'index.html'));
    });
  }

  app.use(errorHandler);
  return app;
}
