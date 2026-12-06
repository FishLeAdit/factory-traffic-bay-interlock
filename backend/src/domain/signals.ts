import { getPhase } from './config.js';
import {
  DIRECTIONS,
  type ActualSignalMap,
  type JunctionConfig,
  type PhaseId,
  type Signal,
  type SignalMap,
  type Stage,
} from './types.js';

export function uniformSignals(signal: Signal): SignalMap {
  return { NORTH: signal, SOUTH: signal, EAST: signal, WEST: signal };
}

export function unknownSignals(): ActualSignalMap {
  return { NORTH: 'UNKNOWN', SOUTH: 'UNKNOWN', EAST: 'UNKNOWN', WEST: 'UNKNOWN' };
}

/** Signals are always DERIVED from (stage, phase); clients can never write them directly. */
export function signalsFor(config: JunctionConfig, stage: Stage, phase: PhaseId | null): SignalMap {
  const signals = uniformSignals('RED');
  if (stage === 'ALL_RED' || phase === null) return signals;
  const ph = getPhase(config, phase);
  if (!ph) throw new Error(`unknown phase ${phase}`);
  for (const d of ph.directions) signals[d] = stage === 'GREEN' ? 'GREEN' : 'YELLOW';
  return signals;
}

export function signalsEqual(a: ActualSignalMap, b: ActualSignalMap): boolean {
  return DIRECTIONS.every((d) => a[d] === b[d]);
}

export function isAllRed(signals: ActualSignalMap): boolean {
  return DIRECTIONS.every((d) => signals[d] === 'RED');
}
