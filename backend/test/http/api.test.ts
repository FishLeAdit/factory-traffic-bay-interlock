import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EngineRegistry } from '../../src/app/engineRegistry.js';
import { createServer } from '../../src/http/server.js';
import { SimulatedController } from '../../src/infra/controller/SimulatedController.js';
import { openDatabase, type Db } from '../../src/infra/db.js';
import { JunctionRepo } from '../../src/infra/repo.js';
import { silentLogger, T0 } from '../app/helpers.js';

interface Api {
  base: string;
  registry: EngineRegistry;
  controller: SimulatedController;
  clock: { now: number };
  /** Advance the fake clock in 250 ms ticks, letting each tick (and any instant ACKs) settle. */
  advance(ms: number): Promise<void>;
  close(): Promise<void>;
}

async function startApi(): Promise<Api> {
  const db: Db = openDatabase(':memory:');
  const repo = new JunctionRepo(db);
  const controller = new SimulatedController({ autoAckDelayMs: 0 });
  const clock = { now: T0 };
  const registry = new EngineRegistry({ repo, controller, clock: () => clock.now, logger: silentLogger });
  await registry.boot();
  const server = createServer({ registry, controller }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const settleAll = () => Promise.all(registry.list().map((a) => a.idle()));
  await settleAll();
  return {
    base,
    registry,
    controller,
    clock,
    async advance(ms) {
      for (let t = 0; t < ms; t += 250) {
        clock.now += 250;
        await registry.tickAll();
        await settleAll();
      }
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await registry.stop();
      db.close();
    },
  };
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- test-only response access

let api: Api;
beforeEach(async () => {
  api = await startApi();
  await api.advance(2_500); // boot ALL_RED confirmed + 2 s -> NS GREEN
});
afterEach(async () => {
  await api.close();
});

async function call(method: 'GET' | 'POST', path: string, body?: unknown, raw?: string): Promise<{ status: number; body: Json }> {
  const res = await fetch(api.base + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Json };
}
const get = (path: string) => call('GET', path);
const post = (path: string, body?: unknown) => call('POST', path, body);

let n = 0;
function ev(over: Partial<Record<string, unknown>> = {}): Json {
  return {
    event_id: `e-${++n}`,
    junction_id: 'junction-a',
    direction: 'EAST',
    event_type: 'VEHICLE_ARRIVED',
    vehicle_id: `v-${n}`,
    vehicle_type: 'FORKLIFT',
    sequence_no: 1,
    timestamp: '2026-12-06T10:00:00.000Z',
    ...over,
  };
}

describe('HTTP API', () => {
  it('health + junction snapshot', async () => {
    expect((await get('/health')).status).toBe(200);
    const { status, body } = await get('/junctions/junction-a');
    expect(status).toBe(200);
    expect(body.junction).toMatchObject({
      id: 'junction-a',
      mode: 'AUTOMATIC',
      stage: 'GREEN',
      active_phase: 'NS',
      actual_signals: { NORTH: 'GREEN', EAST: 'RED' },
      controller_sim: { mode: 'AUTO_ACK' },
    });
    expect(typeof body.junction.stage_started_at).toBe('string'); // ISO at the boundary
  });

  describe('POST /telemetry/events', () => {
    it('202 accepted, then 200 duplicate for the same event_id (even with a different payload)', async () => {
      const e = ev({ event_id: 'dup-1' });
      const first = await post('/telemetry/events', e);
      expect(first).toMatchObject({ status: 202, body: { status: 'accepted', code: 'QUEUED' } });
      const again = await post('/telemetry/events', { ...e, vehicle_id: 'someone-else' });
      expect(again).toMatchObject({ status: 200, body: { status: 'duplicate', code: 'DUPLICATE_EVENT' } });
      expect((await get('/junctions/junction-a')).body.junction.queues.EAST.count).toBe(1);
    });

    it('400 with field details for malformed payloads; 400 for invalid JSON', async () => {
      const bad = await post('/telemetry/events', ev({ sequence_no: -1, vehicle_type: 'BICYCLE', timestamp: 'yesterday' }));
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('VALIDATION_ERROR');
      const paths = (bad.body.error.details as { path: string }[]).map((d) => d.path);
      expect(paths).toEqual(expect.arrayContaining(['sequence_no', 'vehicle_type', 'timestamp']));

      const json = await call('POST', '/telemetry/events', undefined, '{"event_id": ');
      expect(json).toMatchObject({ status: 400, body: { error: { code: 'INVALID_JSON' } } });
    });

    it('404 for an unknown junction, and nothing in the batch is applied', async () => {
      const r = await post('/telemetry/events', [ev({ vehicle_id: 'ok-1' }), ev({ junction_id: 'junction-z' })]);
      expect(r).toMatchObject({ status: 404, body: { error: { code: 'JUNCTION_NOT_FOUND', details: { junction_ids: ['junction-z'] } } } });
      expect((await get('/junctions/junction-a')).body.junction.queue_total).toBe(0);
    });

    it('out-of-order: CLEARED (seq 2) before ARRIVED (seq 1) -> queue never negative, late ARRIVED ignored', async () => {
      const clear = await post('/telemetry/events', ev({ vehicle_id: 'late', event_type: 'VEHICLE_CLEARED', sequence_no: 2 }));
      const arrive = await post('/telemetry/events', ev({ vehicle_id: 'late', sequence_no: 1 }));
      expect(clear).toMatchObject({ status: 200, body: { status: 'ignored', code: 'CLEAR_WITHOUT_ARRIVAL' } });
      expect(arrive).toMatchObject({ status: 200, body: { status: 'ignored', code: 'OUT_OF_ORDER' } });
      expect((await get('/junctions/junction-a')).body.junction.queues.EAST.count).toBe(0);
    });

    it('array: one result per event, in order', async () => {
      const a = ev({ event_id: 'b-1' });
      const r = await post('/telemetry/events', [a, ev({ vehicle_id: 'v-x' }), a]);
      expect(r.status).toBe(200);
      expect((r.body.results as Json[]).map((x) => x.status)).toEqual(['accepted', 'accepted', 'duplicate']);
    });
  });

  describe('junctions', () => {
    it('create, list, get; 409 on duplicate id; 400 on unsafe timings', async () => {
      const created = await post('/junctions', { id: 'junction-b', name: 'Junction B' });
      expect(created).toMatchObject({ status: 201, body: { junction: { id: 'junction-b', stage: 'ALL_RED' } } });
      expect((await get('/junctions')).body.junctions.map((j: Json) => j.id)).toEqual(['junction-a', 'junction-b']);
      expect((await post('/junctions', { id: 'junction-b', name: 'again' })).status).toBe(409);

      const unsafe = await post('/junctions', { id: 'junction-c', name: 'C', timings: { yellow_ms: 3000 } });
      expect(unsafe).toMatchObject({ status: 400, body: { error: { code: 'INVALID_CONFIG' } } });
      expect((await get('/junctions/junction-c')).status).toBe(404);
    });
  });

  describe('POST /junctions/:id/commands', () => {
    it('manual green: 202, then a second request mid-transition is 409 TRANSITION_IN_PROGRESS', async () => {
      const first = await post('/junctions/junction-a/commands', { type: 'MANUAL_GREEN_REQUEST', phase: 'EW', operator_id: 'alice' });
      expect(first).toMatchObject({ status: 202, body: { code: 'MANUAL_GREEN_ACCEPTED', junction: { mode: 'MANUAL' } } });
      await api.advance(250); // the switch to YELLOW is decided on the next tick
      const second = await post('/junctions/junction-a/commands', { type: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'bob' });
      expect(second).toMatchObject({ status: 409, body: { error: { code: 'TRANSITION_IN_PROGRESS', details: { stage: 'YELLOW' } } } });
    });

    it('command_id makes a command idempotent', async () => {
      const cmd = { type: 'MANUAL_GREEN_REQUEST', phase: 'EW', operator_id: 'alice', command_id: 'cmd-42' };
      const a = await post('/junctions/junction-a/commands', cmd);
      const b = await post('/junctions/junction-a/commands', cmd);
      expect(a.body.duplicate).toBe(false);
      expect(b).toMatchObject({ status: 202, body: { duplicate: true, code: 'MANUAL_GREEN_ACCEPTED' } });
    });

    it('400 for unknown phase; 400 for a body that tries to set a signal colour; 404 for unknown junction', async () => {
      const unknownPhase = await post('/junctions/junction-a/commands', { type: 'MANUAL_GREEN_REQUEST', phase: 'XY', operator_id: 'a' });
      expect(unknownPhase).toMatchObject({ status: 400, body: { error: { code: 'UNKNOWN_PHASE' } } });
      const raw = await post('/junctions/junction-a/commands', { type: 'SET_SIGNAL', direction: 'NORTH', signal: 'GREEN' });
      expect(raw).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_ERROR' } } });
      expect((await post('/junctions/nope/commands', { type: 'RETURN_TO_AUTOMATIC', operator_id: 'a' })).status).toBe(404);
    });

    it('emergency wins: manual during EMERGENCY is 409 EMERGENCY_ACTIVE', async () => {
      await post('/telemetry/events', ev({ vehicle_id: 'amb', vehicle_type: 'EMERGENCY' }));
      const r = await post('/junctions/junction-a/commands', { type: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'a' });
      expect(r).toMatchObject({ status: 409, body: { error: { code: 'EMERGENCY_ACTIVE' } } });
    });
  });

  describe('history', () => {
    it('a full NS -> EW switch appears in order; filters and pagination work', async () => {
      await post('/telemetry/events', ev({ vehicle_id: 'f-east' }));
      await api.advance(10_000 + 5_000 + 2_000 + 1_000);
      expect((await get('/junctions/junction-a')).body.junction).toMatchObject({ stage: 'GREEN', active_phase: 'EW' });

      const sent = await get('/junctions/junction-a/history?event_type=SIGNAL_COMMAND_SENT&order=asc');
      expect((sent.body.items as Json[]).map((i) => i.message.replace(/.*: /, ''))).toEqual([
        'ALL_RED',
        'NS GREEN',
        'NS YELLOW',
        'ALL_RED',
        'EW GREEN',
      ]);
      const switchRow = await get('/junctions/junction-a/history?event_type=PHASE_SWITCH_DECIDED');
      expect(switchRow.body.items[0].message).toMatch(/NS -> EW/);

      const east = await get('/junctions/junction-a/history?direction=EAST');
      expect((east.body.items as Json[]).every((i) => i.direction === 'EAST')).toBe(true);

      const page1 = await get('/junctions/junction-a/history?limit=3');
      expect(page1.body.items).toHaveLength(3);
      const page2 = await get(`/junctions/junction-a/history?limit=3&cursor=${page1.body.next_cursor}`);
      expect(page2.body.items[0].seq).toBe(page1.body.items[2].seq - 1);

      expect((await get('/junctions/junction-a/history?event_type=NOT_A_TYPE')).status).toBe(400);
      expect((await get('/junctions/junction-a/history?from=2000-01-01T00:00:00Z&to=2000-01-02T00:00:00Z')).body.items).toEqual([]);
    });
  });

  describe('controller simulation', () => {
    it('MANUAL mode + NACK -> DEGRADED; ACK of the fail-safe ALL_RED -> RETURN_TO_AUTOMATIC succeeds', async () => {
      await post('/controller/mode', { junction_id: 'junction-a', mode: 'MANUAL' });
      await post('/junctions/junction-a/commands', { type: 'MANUAL_GREEN_REQUEST', phase: 'EW', operator_id: 'alice' });
      await api.advance(250);
      const nack = await post('/controller/ack', { junction_id: 'junction-a', result: 'NACK' });
      expect(nack).toMatchObject({ status: 202, body: { status: 'delivered', junction: { mode: 'DEGRADED', stage: 'ALL_RED' } } });

      const early = await post('/junctions/junction-a/commands', { type: 'RETURN_TO_AUTOMATIC', operator_id: 'alice' });
      expect(early).toMatchObject({ status: 409, body: { error: { code: 'SIGNALS_NOT_CONFIRMED_SAFE' } } });

      await post('/controller/ack', { junction_id: 'junction-a', result: 'ACK' });
      const ok = await post('/junctions/junction-a/commands', { type: 'RETURN_TO_AUTOMATIC', operator_id: 'alice' });
      expect(ok).toMatchObject({ status: 202, body: { code: 'RETURNED_TO_AUTOMATIC', junction: { mode: 'AUTOMATIC' } } });
    });

    it('OFFLINE -> FAIL_SAFE; acking an offline controller is 409', async () => {
      const off = await post('/controller/mode', { junction_id: 'junction-a', mode: 'OFFLINE' });
      expect(off.body.junction).toMatchObject({ mode: 'FAIL_SAFE', controller_status: 'OFFLINE', controller_sim: { mode: 'OFFLINE' } });
      const ack = await post('/controller/ack', { junction_id: 'junction-a', result: 'ACK' });
      expect(ack).toMatchObject({ status: 409, body: { error: { code: 'CONTROLLER_OFFLINE' } } });
    });

    it('DELAYED_ACK is scheduled, not applied inline', async () => {
      await post('/controller/mode', { junction_id: 'junction-a', mode: 'MANUAL' });
      const r = await post('/controller/ack', { junction_id: 'junction-a', result: 'DELAYED_ACK', delay_ms: 5000 });
      expect(r).toMatchObject({ status: 202, body: { status: 'scheduled', delay_ms: 5000 } });
    });

    it('DIVERGE: controller ACKs but reports different signals -> DEGRADED, actual shows what was reported', async () => {
      await post('/controller/mode', { junction_id: 'junction-a', mode: 'MANUAL' });
      await post('/junctions/junction-a/commands', { type: 'MANUAL_GREEN_REQUEST', phase: 'EW', operator_id: 'alice' });
      await api.advance(250);
      const r = await post('/controller/ack', { junction_id: 'junction-a', result: 'DIVERGE' });
      expect(r).toMatchObject({
        status: 202,
        body: { status: 'delivered', junction: { mode: 'DEGRADED', fault_reason: 'STATE_DIVERGENCE', stage: 'ALL_RED' } },
      });
      expect(r.body.junction.actual_signals).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
      const h = await get('/junctions/junction-a/history?event_type=STATE_DIVERGENCE');
      expect(h.body.items).toHaveLength(1);
    });

    it('UNSAFE: controller reports conflicting greens -> FAIL_SAFE, actual UNKNOWN', async () => {
      await post('/controller/mode', { junction_id: 'junction-a', mode: 'MANUAL' });
      await post('/junctions/junction-a/commands', { type: 'MANUAL_GREEN_REQUEST', phase: 'EW', operator_id: 'alice' });
      await api.advance(250);
      const r = await post('/controller/ack', { junction_id: 'junction-a', result: 'UNSAFE' });
      expect(r.body.junction).toMatchObject({ mode: 'FAIL_SAFE', fault_reason: 'UNSAFE_ACTUAL_REPORTED' });
      expect(r.body.junction.actual_signals).toEqual({ NORTH: 'UNKNOWN', SOUTH: 'UNKNOWN', EAST: 'UNKNOWN', WEST: 'UNKNOWN' });
    });

    it('validation: unknown result is 400', async () => {
      expect((await post('/controller/ack', { junction_id: 'junction-a', result: 'MAYBE' })).status).toBe(400);
    });
  });

  it('unknown /api route -> 404 JSON error; CORS preflight -> 204', async () => {
    expect(await get('/nope')).toMatchObject({ status: 404, body: { error: { code: 'NOT_FOUND' } } });
    const pre = await fetch(api.base + '/telemetry/events', { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('SSE stream: snapshot on connect, then snapshot + audit after a change', async () => {
    const ac = new AbortController();
    const res = await fetch(api.base + '/junctions/junction-a/stream', { signal: ac.signal });
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const readUntil = async (pred: (s: string) => boolean) => {
      while (!pred(buf)) {
        const { value, done } = await reader.read();
        if (done) throw new Error('stream ended');
        buf += decoder.decode(value, { stream: true });
      }
    };

    await readUntil((s) => s.includes('event: snapshot'));
    expect(buf).toMatch(/"id":"junction-a"/);
    buf = '';
    await post('/telemetry/events', ev({ vehicle_id: 'sse-truck', vehicle_type: 'TRUCK' }));
    await readUntil((s) => s.includes('event: audit'));
    expect(buf).toMatch(/event: snapshot\ndata: .*"sse-truck"/);
    expect(buf).toMatch(/event: audit\ndata: .*VEHICLE_ARRIVED/);
    ac.abort();
  });
});
