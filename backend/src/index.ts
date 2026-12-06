import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EngineRegistry } from './app/engineRegistry.js';
import { createServer } from './http/server.js';
import { SimulatedController } from './infra/controller/SimulatedController.js';
import { openDatabase } from './infra/db.js';
import { JunctionRepo } from './infra/repo.js';

const PORT = Number(process.env.PORT ?? 3001);
// backend/data/interlock.db, both from src/ (tsx) and dist/ (node).
const DB_PATH = process.env.DB_PATH ?? fileURLToPath(new URL('../data/interlock.db', import.meta.url));
// The compiled build (npm start, and the deployment) also serves the built console, so one URL
// serves everything. In development (tsx on src/) Vite serves the console instead.
const CONSOLE_DIR = fileURLToPath(new URL('../../frontend/dist', import.meta.url));
const serveConsole = import.meta.url.includes('/dist/') && existsSync(join(CONSOLE_DIR, 'index.html'));

const db = openDatabase(DB_PATH);
const repo = new JunctionRepo(db);
const controller = new SimulatedController();
const registry = new EngineRegistry({ repo, controller });

await registry.boot();
registry.start();

const app = createServer({ registry, controller, staticDir: serveConsole ? CONSOLE_DIR : undefined });
const server = app.listen(PORT, () => {
  console.log(`listening on http://localhost:${PORT} (db: ${DB_PATH})`);
  if (serveConsole) console.log(`serving the Operator Console at http://localhost:${PORT}/`);
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: shutting down`);
  server.close();
  await registry.stop();
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
