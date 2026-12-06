import { DIRECTIONS, type Direction, type JunctionConfig, type PhaseConfig } from './types.js';

/** Hard floors from the safety spec. Config may lengthen these, never shorten them. */
export const MIN_YELLOW_MS = 5000;
export const MIN_ALL_RED_MS = 2000;

export const DEFAULT_PHASES: PhaseConfig[] = [
  { id: 'NS', directions: ['NORTH', 'SOUTH'] },
  { id: 'EW', directions: ['EAST', 'WEST'] },
];

export const DEFAULT_CONFIG: JunctionConfig = {
  phases: DEFAULT_PHASES,
  timings: {
    yellow_ms: MIN_YELLOW_MS,
    all_red_ms: MIN_ALL_RED_MS,
    min_green_ms: 10_000,
    max_green_ms: 60_000,
    ack_timeout_ms: 3_000,
  },
  scheduler: {
    queue_weight: 1,
    wait_weight_per_s: 0.2,
    starvation_s: 60,
    starvation_bonus: 1000,
    switch_ratio: 1.2,
    priority: { TRUCK: 3, FORKLIFT: 2, EMPLOYEE_VEHICLE: 1 },
  },
  manual: { default_duration_s: 120, max_duration_s: 300 },
  tombstone_ttl_ms: 10 * 60_000,
};

export type ConfigOverrides = {
  phases?: PhaseConfig[];
  timings?: Partial<JunctionConfig['timings']>;
  scheduler?: Partial<Omit<JunctionConfig['scheduler'], 'priority'>> & {
    priority?: Partial<JunctionConfig['scheduler']['priority']>;
  };
  manual?: Partial<JunctionConfig['manual']>;
  tombstone_ttl_ms?: number;
};

/** Returns a list of human-readable problems; empty means valid. */
export function validateConfig(config: JunctionConfig): string[] {
  const errors: string[] = [];
  const { phases, timings, manual } = config;

  if (phases.length < 2) errors.push('at least two phases are required');
  const ids = new Set<string>();
  const seen = new Map<Direction, string>();
  for (const phase of phases) {
    if (!phase.id) errors.push('phase id must be non-empty');
    if (ids.has(phase.id)) errors.push(`duplicate phase id "${phase.id}"`);
    ids.add(phase.id);
    if (phase.directions.length === 0) errors.push(`phase "${phase.id}" has no directions`);
    for (const d of phase.directions) {
      if (!DIRECTIONS.includes(d)) errors.push(`phase "${phase.id}" has unknown direction "${d}"`);
      const owner = seen.get(d);
      if (owner) errors.push(`direction ${d} is in both "${owner}" and "${phase.id}"`);
      seen.set(d, phase.id);
    }
  }

  if (timings.yellow_ms < MIN_YELLOW_MS) errors.push(`yellow_ms must be >= ${MIN_YELLOW_MS}`);
  if (timings.all_red_ms < MIN_ALL_RED_MS) errors.push(`all_red_ms must be >= ${MIN_ALL_RED_MS}`);
  if (timings.min_green_ms <= 0) errors.push('min_green_ms must be > 0');
  if (timings.max_green_ms < timings.min_green_ms) errors.push('max_green_ms must be >= min_green_ms');
  if (timings.ack_timeout_ms <= 0) errors.push('ack_timeout_ms must be > 0');
  if (manual.default_duration_s <= 0 || manual.default_duration_s > manual.max_duration_s) {
    errors.push('manual.default_duration_s must be in (0, max_duration_s]');
  }
  return errors;
}

export function buildConfig(
  overrides: ConfigOverrides = {},
): { ok: true; config: JunctionConfig } | { ok: false; errors: string[] } {
  const base = DEFAULT_CONFIG;
  const config: JunctionConfig = {
    phases: structuredClone(overrides.phases ?? base.phases),
    timings: { ...base.timings, ...overrides.timings },
    scheduler: {
      ...base.scheduler,
      ...overrides.scheduler,
      priority: { ...base.scheduler.priority, ...overrides.scheduler?.priority },
    },
    manual: { ...base.manual, ...overrides.manual },
    tombstone_ttl_ms: overrides.tombstone_ttl_ms ?? base.tombstone_ttl_ms,
  };
  const errors = validateConfig(config);
  return errors.length ? { ok: false, errors } : { ok: true, config };
}

export function phaseOfDirection(config: JunctionConfig, direction: Direction): PhaseConfig | undefined {
  return config.phases.find((p) => p.directions.includes(direction));
}

export function getPhase(config: JunctionConfig, id: string): PhaseConfig | undefined {
  return config.phases.find((p) => p.id === id);
}
