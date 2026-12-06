import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineRegistry } from '../../src/app/engineRegistry.js';
import { createServer } from '../../src/http/server.js';
import { SimulatedController } from '../../src/infra/controller/SimulatedController.js';
import { openDatabase } from '../../src/infra/db.js';
import { JunctionRepo } from '../../src/infra/repo.js';
import { silentLogger, T0 } from '../app/helpers.js';

let server: Server | undefined;
let registry: EngineRegistry | undefined;

async function start(staticDir?: string): Promise<string> {
  const repo = new JunctionRepo(openDatabase(':memory:'));
  const controller = new SimulatedController({ autoAckDelayMs: 0 });
  registry = new EngineRegistry({ repo, controller, clock: () => T0, logger: silentLogger });
  await registry.boot();
  server = createServer({ registry, controller, staticDir }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  server?.close();
  await registry?.stop();
});

describe('serving the built console (production / deployment)', () => {
  it('serves the console at / and at client-side routes; /api stays JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'console-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
    writeFileSync(join(dir, 'app.js'), 'console.log(1)');
    const base = await start(dir);

    const root = await fetch(`${base}/`);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain('<div id="root">');

    expect(await (await fetch(`${base}/app.js`)).text()).toBe('console.log(1)');
    expect(await (await fetch(`${base}/some/client/route`)).text()).toContain('<div id="root">');

    expect((await fetch(`${base}/api/health`)).status).toBe(200);
    const missing = await fetch(`${base}/api/nope`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('without a console directory, non-API paths are plain 404s (development)', async () => {
    const base = await start();
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
  });
});
