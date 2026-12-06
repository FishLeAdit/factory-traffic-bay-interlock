import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { DIRECTIONS, type JunctionView } from '../api/types';
import { clearance } from '../lib/events';

export const TRAFFIC_INTERVAL_MS = 1500;

/**
 * "Simulate traffic": plays the stop-line sensors. Every TRAFFIC_INTERVAL_MS, for each approach
 * whose ACTUAL (controller-confirmed) signal is GREEN, it reports the front vehicle as gone by
 * sending a normal VEHICLE_CLEARED through POST /api/telemetry/events.
 *
 * Frontend only, on purpose: the backend never invents telemetry. These events are validated,
 * deduplicated, serialised and audited exactly like a real sensor's. Using ACTUAL (not WANT) means
 * vehicles only move once the controller has confirmed the green.
 */
export function useTrafficSimulation(junction: JunctionView, enabled: boolean, paused: boolean) {
  const latest = useRef(junction);
  latest.current = junction;
  const inFlight = useRef(new Set<string>());
  const [cleared, setCleared] = useState(0);
  const [lastError, setLastError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled || paused) return;
    const timer = window.setInterval(() => {
      const j = latest.current;
      for (const d of DIRECTIONS) {
        if (j.actual_signals[d] !== 'GREEN') continue;
        const front = j.queues[d].vehicles[0];
        if (!front || inFlight.current.has(front.vehicle_id)) continue;
        inFlight.current.add(front.vehicle_id);
        api
          .sendTelemetry(clearance(j.id, front, d))
          .then((r) => {
            if (r.data.status === 'accepted') setCleared((n) => n + 1);
            setLastError(null);
          })
          .catch((err: unknown) => setLastError(err instanceof Error ? err.message : 'request failed'))
          .finally(() => inFlight.current.delete(front.vehicle_id));
      }
    }, TRAFFIC_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, paused]);

  return { cleared, lastError };
}
