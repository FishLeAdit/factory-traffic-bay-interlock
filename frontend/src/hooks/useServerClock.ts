import { useEffect, useState } from 'react';
import type { JunctionView } from '../api/types';

/**
 * Server "now" as epoch ms, re-rendering every `intervalMs`. The browser clock may be skewed, so
 * we take the offset between the snapshot's `server_time` and the moment we received it, and
 * apply it to the local clock. Countdowns then agree with the server's deadlines.
 */
export function useServerNow(junction: JunctionView | undefined, receivedAt: number, intervalMs = 200): number {
  const [local, setLocal] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setLocal(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  const skew = junction && receivedAt ? Date.parse(junction.server_time) - receivedAt : 0;
  return local + skew;
}

/** Milliseconds from `now` to an ISO deadline (never negative); null when there is no deadline. */
export function remainingMs(deadline: string | null | undefined, now: number): number | null {
  if (!deadline) return null;
  return Math.max(0, Date.parse(deadline) - now);
}

export function formatSeconds(ms: number | null): string {
  return ms === null ? '—' : `${(ms / 1000).toFixed(1)} s`;
}

/**
 * Fraction (0..1) of the current stage timer that has elapsed: YELLOW / ALL_RED duration, or
 * GREEN's min-green. Null while a command awaits its ACK (timers start at the ACK) or when the
 * stage has no running timer.
 */
export function stageProgress(
  j: { stage_started_at: string | null; stage_ends_at: string | null; pending_command: unknown },
  now: number,
): number | null {
  if (j.pending_command || !j.stage_started_at || !j.stage_ends_at) return null;
  const start = Date.parse(j.stage_started_at);
  const end = Date.parse(j.stage_ends_at);
  return end > start ? Math.min(1, Math.max(0, (now - start) / (end - start))) : 1;
}
