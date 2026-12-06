import express, { type Express } from 'express';
import type { EngineRegistry } from '../app/engineRegistry.js';
import type { SimulatedController } from '../infra/controller/SimulatedController.js';

export interface ServerDeps {
  registry: EngineRegistry;
  controller: SimulatedController;
}

export function createServer(deps?: ServerDeps): Express {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      time: new Date().toISOString(),
      junctions: deps?.registry.list().map((a) => ({ id: a.id, mode: a.state.mode, stage: a.state.stage })) ?? [],
    });
  });

  return app;
}
