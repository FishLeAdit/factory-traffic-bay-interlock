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
