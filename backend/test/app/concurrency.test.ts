import { describe, expect, it, vi } from 'vitest';
import { DIRECTIONS, type Input } from '../../src/domain/index.js';
import { VersionConflictError } from '../../src/infra/repo.js';
import { bootEngine, count, settle, telemetry, tickUntil } from './helpers.js';

describe('JunctionActor: per-junction serial mailbox', () => {
  it('200 concurrent enqueues: FIFO, consistent queues, DB == memory, gap-free audit in input order', async () => {
    const e = await bootEngine();
    const a = e.registry.require('junction-a');
    await settle(e, a);
    const seqBefore = e.repo.lastAuditSeq('junction-a');

    // 160 arrivals spread over 4 directions, then clears for the first 40 vehicles.
    // Fired in the same tick with no awaits: the mailbox must serialise them.
    const inputs: Input[] = [];
    for (let i = 0; i < 160; i++) inputs.push(telemetry(`v${i}`, DIRECTIONS[i % 4]!, 'VEHICLE_ARRIVED', 1));
    for (let i = 0; i < 40; i++) inputs.push(telemetry(`v${i}`, DIRECTIONS[i % 4]!, 'VEHICLE_CLEARED', 2));

    const completion: number[] = [];
    const results = await Promise.all(inputs.map((input, i) => a.enqueue(input).then((r) => (completion.push(i), r))));

    expect(completion).toEqual(inputs.map((_, i) => i)); // strict FIFO
    expect(results.every((r) => r.outcome.status === 'APPLIED')).toBe(true);
    for (const d of DIRECTIONS) expect(a.state.queues[d]).toHaveLength(30);

    // The DB agrees with memory, field for field.
    const loaded = e.repo.getJunction('junction-a')!;
    expect(loaded.version).toBe(a.version);
    expect(loaded.state).toEqual(a.state);
    expect(count(e.db, 'SELECT COUNT(*) AS n FROM queue_vehicles')).toBe(120);
    expect(count(e.db, 'SELECT COUNT(*) AS n FROM processed_events')).toBe(200);

    // Audit: seq 1..N with no gaps, and the vehicle rows appear in exactly the input order.
    const all = e.repo.queryAudit('junction-a', { order: 'asc', limit: 1000 });
    expect(all.map((r) => r.seq)).toEqual(all.map((_, i) => i + 1));
    const vehicleRows = all.filter((r) => r.seq > seqBefore);
    expect(vehicleRows).toHaveLength(200);
    // A clearance on a red approach is audited as VEHICLE_CLEARED_ON_RED; for the ordering check
    // both count as "cleared", and every on-red row must have recorded a RED signal.
    const asCleared = (t: string) => (t === 'VEHICLE_CLEARED_ON_RED' ? 'VEHICLE_CLEARED' : t);
    expect(vehicleRows.map((r) => `${asCleared(r.event_type)}:${String(r.data?.vehicle_id)}`)).toEqual(
      inputs.map((i) => (i.type === 'TELEMETRY' ? `${i.event.event_type}:${i.event.vehicle_id}` : '')),
    );
    expect(vehicleRows.filter((r) => r.event_type === 'VEHICLE_CLEARED_ON_RED').every((r) => r.data?.signal === 'RED')).toBe(true);
  });

  it('stress scenario (the UI stress button): duplicate deduped, emergency wins, manual gets 409-class rejection', async () => {
    const e = await bootEngine();
    const a = e.registry.require('junction-a');
    await settle(e, a);

    const truck = telemetry('truck-1', 'NORTH', 'VEHICLE_ARRIVED', 1, 'TRUCK', 'stress-truck');
    const [r1, r2, r3, r4, r5] = await Promise.all([
      a.enqueue(truck),
      a.enqueue(telemetry('fork-1', 'EAST', 'VEHICLE_ARRIVED', 1, 'FORKLIFT')),
      a.enqueue(telemetry('amb-1', 'EAST', 'VEHICLE_ARRIVED', 1, 'EMERGENCY')),
      a.enqueue({ type: 'OPERATOR_COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'op1' } }),
      a.enqueue(truck),
    ]);

    expect(r1!.outcome.code).toBe('QUEUED');
    expect(r2!.outcome.code).toBe('QUEUED');
    expect(r3!.outcome.code).toBe('QUEUED');
    expect(r4!.outcome).toMatchObject({ status: 'REJECTED', code: 'EMERGENCY_ACTIVE' });
    expect(r5!.duplicate).toBe(true);
    expect(a.state.mode).toBe('EMERGENCY');
    expect(a.state.queues.NORTH).toHaveLength(1);

    const types = e.repo.queryAudit('junction-a', { order: 'asc', limit: 1000 }).map((r) => r.event_type);
    const tail = types.slice(types.indexOf('VEHICLE_ARRIVED'));
    expect(tail).toEqual([
      'VEHICLE_ARRIVED',
      'VEHICLE_ARRIVED',
      'VEHICLE_ARRIVED',
      'EMERGENCY_PREEMPTION_STARTED',
      'PHASE_SWITCH_DECIDED',
      'SIGNAL_COMMAND_SENT',
      'COMMAND_REJECTED',
      'TELEMETRY_DUPLICATE_IGNORED',
    ]);
  });

  it('write-ahead: controller commands are sent only after the state carrying them is committed', async () => {
    const e = await bootEngine();
    const a = e.registry.require('junction-a');
    const checks: boolean[] = [];
    e.controller.onSend = (junctionId, command) => {
      checks.push(e.repo.getJunction(junctionId)!.state.pending_command?.command_id === command.command_id);
    };
    await settle(e, a);
    await a.enqueue(telemetry('f1', 'EAST'));
    await tickUntil(e, a, (s) => s.stage === 'GREEN' && s.active_phase === 'EW');
    // NS GREEN, NS YELLOW, ALL_RED, EW GREEN (the boot ALL_RED went out before the hook was set)
    expect(checks.length).toBe(4);
    expect(checks.every(Boolean)).toBe(true);
  });

  it('a failed DB write rolls back, leaves memory untouched, sends nothing, and the mailbox keeps going', async () => {
    const e = await bootEngine();
    const a = e.registry.require('junction-a');
    await settle(e, a);
    const before = { state: a.state, version: a.version, sent: e.controller.sent.length };

    const spy = vi.spyOn(e.repo, 'appendAudit').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const failed = a.enqueue(telemetry('amb', 'EAST', 'VEHICLE_ARRIVED', 1, 'EMERGENCY'));
    const next = a.enqueue(telemetry('f1', 'NORTH'));
    await expect(failed).rejects.toThrow('disk full');
    await expect(next).resolves.toMatchObject({ outcome: { code: 'QUEUED' } });
    spy.mockRestore();

    expect(e.controller.sent.length).toBe(before.sent); // the emergency's YELLOW was never sent
    expect(a.state.mode).toBe('AUTOMATIC');
    expect(a.state.queues.EAST).toHaveLength(0);
    expect(a.version).toBe(before.version + 1); // only the second input committed
    const db = e.repo.getJunction('junction-a')!;
    expect(db.state).toEqual(a.state);
    // The rolled-back event was not marked processed, so a retry is applied normally.
    await expect(a.enqueue(telemetry('amb', 'EAST', 'VEHICLE_ARRIVED', 1, 'EMERGENCY'))).resolves.toMatchObject({
      outcome: { code: 'QUEUED' },
    });
  });

  it('lost update is detected by the version column; the actor reloads and continues', async () => {
    const e = await bootEngine();
    const a = e.registry.require('junction-a');
    await settle(e, a);
    // Simulate a second writer (e.g. another process) bumping the row behind the actor's back.
    e.db.prepare("UPDATE junctions SET version = version + 1 WHERE id = 'junction-a'").run();

    await expect(a.enqueue(telemetry('f1', 'NORTH'))).rejects.toBeInstanceOf(VersionConflictError);
    expect(a.version).toBe(e.repo.getJunction('junction-a')!.version);
    await expect(a.enqueue(telemetry('f2', 'NORTH'))).resolves.toMatchObject({ outcome: { code: 'QUEUED' } });
  });

  it('junctions are independent: each has its own mailbox, state and audit sequence', async () => {
    const e = await bootEngine();
    await e.registry.create({ id: 'junction-b', name: 'Junction B' });
    const a = e.registry.require('junction-a');
    const b = e.registry.require('junction-b');
    await settle(e, a);
    await settle(e, b);

    await Promise.all([
      a.enqueue(telemetry('amb', 'EAST', 'VEHICLE_ARRIVED', 1, 'EMERGENCY')),
      b.enqueue(telemetry('f1', 'NORTH')),
    ]);
    expect(a.state.mode).toBe('EMERGENCY');
    expect(b.state.mode).toBe('AUTOMATIC');
    expect(b.state.queues.EAST).toHaveLength(0);
    for (const id of ['junction-a', 'junction-b']) {
      const seqs = e.repo.queryAudit(id, { order: 'asc', limit: 1000 }).map((r) => r.seq);
      expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    }
  });
});
