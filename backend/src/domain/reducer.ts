import { getPhase, phaseOfDirection } from './config.js';
import { ReduceContext, outcome } from './context.js';
import { checkLegalTransition, checkSafeSignals } from './invariants.js';
import { bestPhase, decideSwitch, scoreAll } from './scheduler.js';
import { isAllRed, signalsEqual, signalsFor, uniformSignals, unknownSignals } from './signals.js';
import { applyVehicleEvent, pruneTombstones } from './telemetry.js';
import {
  DIRECTIONS,
  FAULT_MODES,
  type CommandKind,
  type Direction,
  type Input,
  type JunctionConfig,
  type JunctionState,
  type Mode,
  type OperatorCommand,
  type Outcome,
  type PhaseId,
  type QueuedVehicle,
  type ReduceResult,
  type Stage,
} from './types.js';

// ===========================================================================
// Public API
// ===========================================================================

/**
 * A brand-new junction. It shows nothing confirmed yet: feed it RECOVER('CREATED')
 * to command ALL_RED and start the cycle.
 */
export function createJunctionState(junction_id: string, config: JunctionConfig, now: number): JunctionState {
  return {
    junction_id,
    config: structuredClone(config),
    mode: 'AUTOMATIC',
    fault_reason: null,
    stage: 'ALL_RED',
    active_phase: null,
    next_phase: null,
    stage_started_at: null,
    desired_signals: uniformSignals('RED'),
    actual_signals: unknownSignals(),
    pending_command: null,
    last_command_at: null,
    controller_status: 'UNKNOWN',
    command_seq: 0,
    queues: { NORTH: [], SOUTH: [], EAST: [], WEST: [] },
    vehicle_seq: {},
    arrival_counter: 0,
    manual: null,
    updated_at: now,
  };
}

/**
 * The whole junction brain: (state, input, now) -> (new state, effects, outcome).
 * Pure: the input state is never mutated, time comes only from `now`, side effects are
 * returned as data (controller commands + audit entries) for the caller to execute.
 */
export function reduce(prev: JunctionState, input: Input, now: number): ReduceResult {
  const ctx = new ReduceContext(structuredClone(prev), now);
  let result: Outcome;

  switch (input.type) {
    case 'TELEMETRY': {
      const applied = applyVehicleEvent(ctx, input.event);
      if (applied.emergencyArrived) onEmergencyArrived(ctx, input.event.direction);
      if (applied.emergencyCleared) onEmergencyCleared(ctx);
      result = applied.outcome;
      break;
    }
    case 'OPERATOR_COMMAND':
      result = handleOperatorCommand(ctx, input.command);
      break;
    case 'CONTROLLER_RESULT':
      result = handleControllerResult(ctx, input);
      break;
    case 'TICK':
      result = handleTick(ctx);
      break;
    case 'RECOVER':
      result = handleRecover(ctx, input.reason);
      break;
  }

  advance(ctx);

  const changed = JSON.stringify(prev) !== JSON.stringify(ctx.s);
  if (changed) ctx.s.updated_at = now;
  return { state: ctx.s, effects: ctx.effects, outcome: result, changed };
}

export function isFaultMode(mode: Mode): boolean {
  return FAULT_MODES.includes(mode);
}

/** Queued EMERGENCY vehicles in strict arrival order (FIFO across all directions). */
export function emergencyVehicles(s: JunctionState): QueuedVehicle[] {
  return DIRECTIONS.flatMap((d) => s.queues[d])
    .filter((v) => v.vehicle_type === 'EMERGENCY')
    .sort((a, b) => a.arrival_order - b.arrival_order);
}

// ===========================================================================
// Emergency
// ===========================================================================

function emergencyTarget(s: JunctionState): PhaseId | null {
  const first = emergencyVehicles(s)[0];
  return first ? (phaseOfDirection(s.config, first.direction)?.id ?? null) : null;
}

function onEmergencyArrived(ctx: ReduceContext, direction: Direction): void {
  const { s } = ctx;
  if (isFaultMode(s.mode)) {
    ctx.audit('EMERGENCY_DURING_FAULT', `Emergency at ${direction} but junction is ${s.mode}: holding ALL_RED, operator attention required`, {
      direction,
    });
    return;
  }
  if (s.mode === 'EMERGENCY') {
    ctx.audit('EMERGENCY_QUEUED', `Emergency at ${direction} queued behind an earlier emergency (FIFO)`, { direction });
    return;
  }
  if (s.mode === 'MANUAL' && s.manual) {
    ctx.audit('MANUAL_CANCELLED_BY_EMERGENCY', `Manual override by ${s.manual.operator_id} cancelled by emergency`, {
      direction,
      data: { manual: s.manual },
    });
    s.manual = null;
  }
  s.mode = 'EMERGENCY';
  ctx.audit('EMERGENCY_PREEMPTION_STARTED', `Emergency preemption for ${direction}`, {
    direction,
    data: { target_phase: emergencyTarget(s) },
  });
}

function onEmergencyCleared(ctx: ReduceContext): void {
  const { s } = ctx;
  if (s.mode === 'EMERGENCY' && emergencyVehicles(s).length === 0) {
    s.mode = 'AUTOMATIC';
    ctx.audit('EMERGENCY_ENDED', 'Last emergency vehicle cleared; returning to AUTOMATIC');
  }
}

// ===========================================================================
// Operator commands
// ===========================================================================

function handleOperatorCommand(ctx: ReduceContext, cmd: OperatorCommand): Outcome {
  const { s, now } = ctx;
  const reject = (code: string, message: string): Outcome => {
    ctx.audit('COMMAND_REJECTED', `${cmd.type} from ${cmd.operator_id} rejected: ${message}`, {
      data: { command: cmd, code },
    });
    return outcome('REJECTED', code, message);
  };

  if (cmd.type === 'MANUAL_GREEN_REQUEST') {
    if (!getPhase(s.config, cmd.phase)) return reject('UNKNOWN_PHASE', `phase "${cmd.phase}" does not exist`);
    if (s.mode === 'EMERGENCY') return reject('EMERGENCY_ACTIVE', 'an emergency preemption is in progress');
    if (isFaultMode(s.mode)) return reject('JUNCTION_FAULT', `junction is ${s.mode}`);
    if (s.pending_command || s.stage !== 'GREEN') {
      return reject('TRANSITION_IN_PROGRESS', 'signals are changing; retry once the junction is stable on GREEN');
    }
    const { default_duration_s, max_duration_s } = s.config.manual;
    const duration_s = cmd.duration_s ?? default_duration_s;
    if (!(duration_s > 0 && duration_s <= max_duration_s)) {
      return reject('INVALID_DURATION', `duration_s must be in (0, ${max_duration_s}]`);
    }

    const previous = s.manual;
    s.manual = { phase: cmd.phase, operator_id: cmd.operator_id, requested_at: now, expires_at: now + duration_s * 1000 };
    s.mode = 'MANUAL';
    if (previous) {
      ctx.audit('MANUAL_OVERRIDE_REPLACED', `${cmd.operator_id} replaced ${previous.operator_id}'s override: ${cmd.phase} GREEN`, {
        data: { previous, current: s.manual },
      });
    } else {
      ctx.audit('MANUAL_OVERRIDE_STARTED', `${cmd.operator_id} requested ${cmd.phase} GREEN for ${duration_s}s`, {
        data: { manual: s.manual },
      });
    }
    return outcome('APPLIED', 'MANUAL_GREEN_ACCEPTED', `${cmd.phase} GREEN requested for ${duration_s}s`);
  }

  // RETURN_TO_AUTOMATIC
  switch (s.mode) {
    case 'AUTOMATIC':
      return outcome('IGNORED', 'ALREADY_AUTOMATIC', 'junction is already AUTOMATIC');
    case 'EMERGENCY':
      return reject('EMERGENCY_ACTIVE', 'cannot leave EMERGENCY until the emergency vehicle clears');
    case 'MANUAL':
      s.manual = null;
      s.mode = 'AUTOMATIC';
      ctx.audit('RETURNED_TO_AUTOMATIC', `${cmd.operator_id} returned junction to AUTOMATIC`);
      return outcome('APPLIED', 'RETURNED_TO_AUTOMATIC', 'junction is AUTOMATIC');
    case 'DEGRADED':
    case 'FAIL_SAFE': {
      if (s.pending_command || s.stage !== 'ALL_RED' || !isAllRed(s.actual_signals)) {
        return reject('SIGNALS_NOT_CONFIRMED_SAFE', 'controller has not confirmed ALL_RED yet');
      }
      const from = s.mode;
      s.mode = emergencyVehicles(s).length > 0 ? 'EMERGENCY' : 'AUTOMATIC';
      s.fault_reason = null;
      ctx.audit('RETURNED_TO_AUTOMATIC', `${cmd.operator_id} cleared ${from}; resuming ${s.mode}`, { data: { from } });
      return outcome('APPLIED', 'RETURNED_TO_AUTOMATIC', `junction resumed ${s.mode}`);
    }
  }
}

// ===========================================================================
// Controller results: desired vs actual
// ===========================================================================

function handleControllerResult(ctx: ReduceContext, input: Extract<Input, { type: 'CONTROLLER_RESULT' }>): Outcome {
  const { s, now } = ctx;

  if (input.result === 'OFFLINE') {
    s.controller_status = 'OFFLINE';
    ctx.audit('CONTROLLER_OFFLINE', input.reason ?? 'Controller reported OFFLINE');
    enterFault(ctx, 'FAIL_SAFE', 'CONTROLLER_OFFLINE');
    return outcome('APPLIED', 'FAIL_SAFE', 'controller offline; junction is FAIL_SAFE');
  }

  const pending = s.pending_command;
  if (!pending || (input.command_id !== undefined && input.command_id !== pending.command_id)) {
    ctx.audit('STALE_ACK_IGNORED', `${input.result} for ${input.command_id ?? '(no command)'} ignored; pending is ${pending?.command_id ?? 'none'}`, {
      data: { command_id: input.command_id ?? null, pending: pending?.command_id ?? null },
    });
    return outcome('IGNORED', 'STALE_OR_UNKNOWN_COMMAND', 'no matching pending command');
  }

  s.pending_command = null;

  if (input.result === 'NACK') {
    s.controller_status = 'FAULT';
    ctx.audit('CONTROLLER_NACK', `Controller rejected ${pending.command_id}${input.reason ? `: ${input.reason}` : ''}`, {
      data: { command_id: pending.command_id, kind: pending.kind },
    });
    enterFault(ctx, escalate(s.mode), 'CONTROLLER_NACK');
    return outcome('APPLIED', s.mode, `command rejected; junction is ${s.mode}`);
  }

  // ACK
  const reported = input.reported_signals ?? pending.signals;
  if (checkSafeSignals(reported, s.config).length > 0) {
    ctx.audit('STATE_DIVERGENCE', 'Controller reports an UNSAFE signal state', {
      data: { command_id: pending.command_id, commanded: pending.signals, reported },
    });
    enterFault(ctx, 'FAIL_SAFE', 'UNSAFE_ACTUAL_REPORTED');
    return outcome('APPLIED', 'FAIL_SAFE', 'unsafe actual state reported; junction is FAIL_SAFE');
  }
  if (!signalsEqual(reported, pending.signals)) {
    s.actual_signals = { ...reported };
    s.controller_status = 'FAULT';
    ctx.audit('STATE_DIVERGENCE', 'Controller ACKed but actual signals differ from desired', {
      data: { command_id: pending.command_id, commanded: pending.signals, reported },
    });
    enterFault(ctx, escalate(s.mode), 'STATE_DIVERGENCE');
    return outcome('APPLIED', s.mode, `desired/actual diverged; junction is ${s.mode}`);
  }

  s.actual_signals = { ...pending.signals };
  s.stage_started_at = now;
  s.controller_status = 'ONLINE';
  ctx.audit('SIGNAL_CONFIRMED', `Controller confirmed ${describeStage(s.stage, s.active_phase)}`, {
    data: { command_id: pending.command_id, latency_ms: now - pending.sent_at, signals: pending.signals },
  });
  return outcome('APPLIED', 'ACKNOWLEDGED', `${pending.command_id} confirmed`);
}

/** NACK/timeout/divergence: first fault -> DEGRADED; a fault while already faulted -> FAIL_SAFE. */
function escalate(mode: Mode): Mode {
  return isFaultMode(mode) ? 'FAIL_SAFE' : 'DEGRADED';
}

function enterFault(ctx: ReduceContext, mode: Mode, reason: string): void {
  const { s } = ctx;
  if (s.manual) {
    ctx.audit('MANUAL_CANCELLED_BY_FAULT', `Manual override by ${s.manual.operator_id} cancelled: ${reason}`, {
      data: { manual: s.manual },
    });
    s.manual = null;
  }
  const previous = s.mode;
  s.mode = mode;
  s.fault_reason = reason;
  if (mode === 'FAIL_SAFE') s.actual_signals = unknownSignals();
  if (previous !== mode) {
    ctx.audit(mode === 'FAIL_SAFE' ? 'ENTERED_FAIL_SAFE' : 'ENTERED_DEGRADED', `${previous} -> ${mode}: ${reason}`, {
      data: { previous_mode: previous, reason },
    });
  }
  issue(ctx, 'ALL_RED', null, null, 'FAIL_SAFE');
}

// ===========================================================================
// Tick: timeouts, expiries, housekeeping
// ===========================================================================

function handleTick(ctx: ReduceContext): Outcome {
  const { s, now } = ctx;
  const pending = s.pending_command;

  if (pending && now >= pending.ack_deadline) {
    s.pending_command = null;
    if (s.mode !== 'FAIL_SAFE') {
      s.controller_status = 'FAULT';
      ctx.audit('CONTROLLER_TIMEOUT', `No ACK for ${pending.command_id} within ${s.config.timings.ack_timeout_ms}ms`, {
        data: { command_id: pending.command_id, kind: pending.kind },
      });
      enterFault(ctx, escalate(s.mode), 'CONTROLLER_TIMEOUT');
    }
    // In FAIL_SAFE the ALL_RED command is simply retried by advance().
  }

  if (s.manual && now >= s.manual.expires_at) {
    const expired = s.manual;
    s.manual = null;
    if (s.mode === 'MANUAL') s.mode = 'AUTOMATIC';
    ctx.audit('MANUAL_EXPIRED', `Manual override by ${expired.operator_id} expired; AUTOMATIC`, { data: { manual: expired } });
  }

  pruneTombstones(ctx);
  return outcome('APPLIED', 'TICK', 'tick processed');
}

// ===========================================================================
// Recovery (boot / new junction)
// ===========================================================================

/**
 * After a restart nothing about the physical controller can be trusted, whatever was persisted.
 * Mark actual UNKNOWN, drop the pending command, command ALL_RED and only resume once the
 * controller confirms it (all_red_ms then runs from that ACK). Mode/queues/manual survive.
 */
function handleRecover(ctx: ReduceContext, reason: 'BOOT' | 'CREATED'): Outcome {
  const { s } = ctx;
  const before = {
    mode: s.mode,
    stage: s.stage,
    active_phase: s.active_phase,
    desired_signals: s.desired_signals,
    pending_command: s.pending_command?.command_id ?? null,
  };
  s.pending_command = null;
  s.actual_signals = unknownSignals();
  s.controller_status = 'UNKNOWN';
  if (!isFaultMode(s.mode)) {
    s.mode = emergencyVehicles(s).length > 0 ? 'EMERGENCY' : s.manual ? 'MANUAL' : 'AUTOMATIC';
  }
  const resumePhase = s.next_phase ?? s.active_phase;

  if (reason === 'BOOT') {
    ctx.audit('RECOVERED_AFTER_RESTART', `Restart recovery: was ${describeStage(before.stage, before.active_phase)}; forcing ALL_RED until controller confirms`, {
      data: { before },
    });
  } else {
    ctx.audit('JUNCTION_INITIALISED', 'Junction initialised; commanding ALL_RED');
  }
  issue(ctx, 'ALL_RED', null, resumePhase, 'RECOVERY');
  return outcome('APPLIED', 'RECOVERING', 'ALL_RED commanded; waiting for controller confirmation');
}

// ===========================================================================
// Stage machine
// ===========================================================================

/**
 * Moves the stage machine forward if its timer has elapsed. Runs after every input.
 * Nothing moves while a command is unacknowledged: stage timers count from the ACK.
 */
function advance(ctx: ReduceContext): void {
  const { s, now } = ctx;
  const t = s.config.timings;

  if (isFaultMode(s.mode)) {
    // Fault modes only ever want ALL_RED. Keep re-sending it until the controller confirms.
    const due = s.last_command_at === null || now - s.last_command_at >= t.ack_timeout_ms;
    if (!s.pending_command && !isAllRed(s.actual_signals) && due) {
      issue(ctx, 'ALL_RED', null, null, 'FAIL_SAFE', { silent: true });
    }
    return;
  }
  if (s.pending_command || s.stage_started_at === null) return;

  const elapsed = now - s.stage_started_at;
  switch (s.stage) {
    case 'GREEN': {
      const active = s.active_phase;
      if (active === null) return;
      const decision = decideFromGreen(ctx, active, elapsed);
      if (decision) {
        ctx.audit('PHASE_SWITCH_DECIDED', `${active} -> ${decision.to} (${decision.reason})`, {
          data: { from: active, to: decision.to, reason: decision.reason, green_ms: elapsed, ...decision.data },
        });
        issue(ctx, 'YELLOW', active, decision.to, 'NORMAL');
      }
      return;
    }
    case 'YELLOW':
      retarget(ctx);
      if (elapsed >= t.yellow_ms) issue(ctx, 'ALL_RED', null, s.next_phase, 'NORMAL');
      return;
    case 'ALL_RED':
      retarget(ctx);
      if (elapsed >= t.all_red_ms) issue(ctx, 'GREEN', greenTarget(ctx), null, 'NORMAL');
      return;
  }
}

function decideFromGreen(
  ctx: ReduceContext,
  active: PhaseId,
  elapsed: number,
): { to: PhaseId; reason: string; data?: Record<string, unknown> } | null {
  const { s, now } = ctx;
  switch (s.mode) {
    case 'EMERGENCY': {
      // Preemption ignores min_green; the clearance sequence still applies.
      const target = emergencyTarget(s);
      return target && target !== active ? { to: target, reason: 'EMERGENCY_PREEMPTION' } : null;
    }
    case 'MANUAL': {
      const target = s.manual?.phase;
      return target && target !== active ? { to: target, reason: 'MANUAL_OVERRIDE' } : null;
    }
    case 'AUTOMATIC': {
      const d = decideSwitch(s, active, elapsed, now);
      return d.switch && d.to ? { to: d.to, reason: d.reason, data: { scores: d.scores } } : null;
    }
    default:
      return null;
  }
}

/** Mid-clearance, EMERGENCY/MANUAL may change where we're heading. Clearance is never skipped. */
function retarget(ctx: ReduceContext): void {
  const { s } = ctx;
  const target = s.mode === 'EMERGENCY' ? emergencyTarget(s) : s.mode === 'MANUAL' ? (s.manual?.phase ?? null) : null;
  if (target && target !== s.next_phase) {
    if (s.mode === 'EMERGENCY') {
      ctx.audit('EMERGENCY_RETARGETED', `Clearance in progress; next GREEN retargeted ${s.next_phase ?? '-'} -> ${target}`, {
        data: { from: s.next_phase, to: target },
      });
    }
    s.next_phase = target;
  }
}

function greenTarget(ctx: ReduceContext): PhaseId {
  const { s, now } = ctx;
  if (s.mode === 'EMERGENCY') {
    const t = emergencyTarget(s);
    if (t) return t;
  }
  if (s.mode === 'MANUAL' && s.manual) return s.manual.phase;
  if (s.next_phase) return s.next_phase;
  return bestPhase(scoreAll(s, now))?.phase ?? s.config.phases[0]!.id;
}

/**
 * The ONLY place signals change. Derives signals from (stage, phase), checks the safety
 * invariants (and, for NORMAL commands, the clearance sequence + timers), then records the
 * new desired state and emits the controller command. A violation never reaches the
 * controller: the junction goes FAIL_SAFE instead.
 */
function issue(
  ctx: ReduceContext,
  stage: Stage,
  active: PhaseId | null,
  next: PhaseId | null,
  kind: CommandKind,
  opts: { silent?: boolean } = {},
): boolean {
  const { s, now } = ctx;
  const signals = signalsFor(s.config, stage, active);
  const violations = [
    ...checkSafeSignals(signals, s.config),
    ...(kind === 'NORMAL' ? checkLegalTransition(s, signals, now) : []),
  ];
  if (violations.length > 0) {
    ctx.audit('INVARIANT_VIOLATION_BLOCKED', `Blocked unsafe command: ${violations.join('; ')}`, {
      data: { attempted: signals, stage, active, violations },
    });
    if (kind !== 'NORMAL') throw new Error(`ALL_RED failed safety checks: ${violations.join('; ')}`);
    enterFault(ctx, 'FAIL_SAFE', 'INVARIANT_VIOLATION');
    return false;
  }

  s.command_seq += 1;
  const command = {
    command_id: `${s.junction_id}-c${s.command_seq}`,
    kind,
    signals,
    sent_at: now,
    ack_deadline: now + s.config.timings.ack_timeout_ms,
  };
  s.stage = stage;
  s.active_phase = active;
  s.next_phase = next;
  s.desired_signals = signals;
  s.pending_command = command;
  s.stage_started_at = null;
  s.last_command_at = now;

  ctx.effects.push({ type: 'SEND_CONTROLLER_COMMAND', command });
  if (!opts.silent) {
    ctx.audit('SIGNAL_COMMAND_SENT', `${kind === 'NORMAL' ? '' : `${kind} `}command ${command.command_id}: ${describeStage(stage, active)}`, {
      data: { command_id: command.command_id, kind, signals, next_phase: next },
    });
  }
  return true;
}

function describeStage(stage: Stage, phase: PhaseId | null): string {
  return stage === 'ALL_RED' ? 'ALL_RED' : `${phase} ${stage}`;
}
