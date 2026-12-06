import { buildConfig, createJunctionState, type ConfigOverrides } from '../domain/index.js';
import type { ControllerFeedback, SignalController } from '../infra/controller/SignalController.js';
import type { AuditFilter, JunctionRecord, JunctionRepo, StoredAudit } from '../infra/repo.js';
import { InvalidConfigError, JunctionExistsError, JunctionNotFoundError } from './errors.js';
import { JunctionActor, type ActorResult, type Clock } from './junctionActor.js';

export const TICK_MS = 250;
export const SEED_JUNCTION = { id: 'junction-a', name: 'Junction A' } as const;

export interface RegistryDeps {
  repo: JunctionRepo;
  controller: SignalController;
  clock?: Clock;
  tickMs?: number;
  logger?: Pick<Console, 'error' | 'warn' | 'info'>;
}

export interface CreateJunctionRequest {
  id: string;
  name: string;
  config?: ConfigOverrides | undefined;
}

/**
 * Owns one JunctionActor per junction (nothing is hardcoded to junction-a), the boot/recovery
 * sequence, the 250 ms TICK loop, and routing of controller feedback into the right mailbox.
 */
export class EngineRegistry {
  private readonly actors = new Map<string, JunctionActor>();
  /** Junctions with a TICK still in their mailbox: don't pile up more behind it. */
  private readonly ticking = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly clock: Clock;
  private readonly log: Pick<Console, 'error' | 'warn' | 'info'>;

  constructor(private readonly deps: RegistryDeps) {
    this.clock = deps.clock ?? Date.now;
    this.log = deps.logger ?? console;
    deps.controller.onFeedback((junctionId, feedback) => this.routeFeedback(junctionId, feedback));
  }

  /**
   * Loads every junction and runs crash recovery on each: whatever was persisted (mid-YELLOW,
   * mid-ALL_RED, a command in flight, or a stable GREEN), the controller is not trusted until it
   * confirms ALL_RED. The domain's RECOVER('BOOT') does that and audits RECOVERED_AFTER_RESTART.
   * An empty DB gets junction-a seeded instead.
   */
  async boot(): Promise<void> {
    const records = this.deps.repo.listJunctions();
    if (records.length === 0) {
      await this.create({ ...SEED_JUNCTION });
      this.log.info(`seeded ${SEED_JUNCTION.id} (empty database)`);
      return;
    }
    const recovered = records.map((r) => this.spawn(r).enqueue({ type: 'RECOVER', reason: 'BOOT' }));
    await Promise.all(recovered);
    this.log.info(`recovered ${records.length} junction(s) through ALL_RED: ${records.map((r) => r.id).join(', ')}`);
  }

  async create(req: CreateJunctionRequest): Promise<ActorResult> {
    if (this.actors.has(req.id) || this.deps.repo.getJunction(req.id)) throw new JunctionExistsError(req.id);
    const built = buildConfig(req.config);
    if (!built.ok) throw new InvalidConfigError(built.errors);

    const now = this.clock();
    const state = createJunctionState(req.id, built.config, now);
    this.deps.repo.insertJunction(req.id, req.name, state, now);
    const actor = this.spawn({ id: req.id, name: req.name, version: 0, created_at: now, state });
    // A new junction shows nothing confirmed yet: command ALL_RED and start from there.
    return actor.enqueue({ type: 'RECOVER', reason: 'CREATED' });
  }

  /** Read-only audit query for one junction (404s via require). */
  history(id: string, filter: AuditFilter): StoredAudit[] {
    this.require(id);
    return this.deps.repo.queryAudit(id, filter);
  }

  /** The engine's clock (injectable for tests). */
  now(): number {
    return this.clock();
  }

  get(id: string): JunctionActor | undefined {
    return this.actors.get(id);
  }

  require(id: string): JunctionActor {
    const actor = this.actors.get(id);
    if (!actor) throw new JunctionNotFoundError(id);
    return actor;
  }

  list(): JunctionActor[] {
    return [...this.actors.values()];
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tickAll(), this.deps.tickMs ?? TICK_MS);
  }

  /** One TICK per junction; skips a junction whose previous TICK hasn't run yet. */
  async tickAll(): Promise<void> {
    const runs: Promise<unknown>[] = [];
    for (const [id, actor] of this.actors) {
      if (this.ticking.has(id)) continue;
      this.ticking.add(id);
      runs.push(
        actor
          .enqueue({ type: 'TICK' })
          .catch((err: unknown) => this.log.error(`[${id}] tick failed:`, err))
          .finally(() => this.ticking.delete(id)),
      );
    }
    await Promise.all(runs);
  }

  /** Stops the tick loop and controller timers, then waits for every mailbox to drain. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.deps.controller.dispose();
    await Promise.all(this.list().map((a) => a.idle()));
  }

  private spawn(record: JunctionRecord): JunctionActor {
    const actor = new JunctionActor(record, {
      repo: this.deps.repo,
      controller: this.deps.controller,
      clock: this.clock,
      logger: this.log,
    });
    this.actors.set(record.id, actor);
    return actor;
  }

  /** Controller replies re-enter through the junction's mailbox like any other input. */
  private routeFeedback(junctionId: string, fb: ControllerFeedback): void {
    const actor = this.actors.get(junctionId);
    if (!actor) {
      this.log.warn(`controller feedback for unknown junction ${junctionId} dropped`);
      return;
    }
    actor
      .enqueue({
        type: 'CONTROLLER_RESULT',
        result: fb.result,
        ...(fb.command_id !== undefined ? { command_id: fb.command_id } : {}),
        ...(fb.reported_signals ? { reported_signals: fb.reported_signals } : {}),
        ...(fb.reason !== undefined ? { reason: fb.reason } : {}),
      })
      .catch((err: unknown) => this.log.error(`[${junctionId}] controller feedback failed:`, err));
  }
}
