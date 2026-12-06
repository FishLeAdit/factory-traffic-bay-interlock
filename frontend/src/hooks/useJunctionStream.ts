import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, streamUrl } from '../api/client';
import type { JunctionView } from '../api/types';

export const POLL_FALLBACK_MS = 1000;
/** The server sends a heartbeat every 15 s; silence for this long means the stream is dead. */
export const STALL_MS = 40_000;

export const junctionKey = (id: string | null) => ['junction', id] as const;
export const historyKey = (id: string | null) => ['history', id] as const;

/**
 * Live view of one junction.
 *
 * - SSE `snapshot` events are written straight into the TanStack Query cache, so every component
 *   reads the same `useQuery` data and never knows how it arrived.
 * - SSE `audit` events invalidate the history queries.
 * - If the stream is down (never opened, or errored) the query switches to 1 s polling and
 *   `offline` is true so the UI can say so. EventSource retries on its own (server sends
 *   `retry: 1000`); if the browser gives up entirely we re-create it after 2 s.
 * - A stream can also die *silently* (backend killed, network dropped) while the browser still
 *   thinks it is open. Two guards: no snapshot or heartbeat for STALL_MS -> reconnect; and when the
 *   API comes back after being unreachable (`backendDown` true -> false) -> reconnect at once, so a
 *   restarted backend is picked up within seconds.
 */
export function useJunctionStream(id: string | null, backendDown = false, serverInstance?: string) {
  const qc = useQueryClient();
  const [streamUp, setStreamUp] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const wasDown = useRef(backendDown);
  const lastInstance = useRef(serverInstance);

  // The backend restarted (its instance id changed): reconnect now, even if the restart was so
  // quick that the health check never saw it down.
  useEffect(() => {
    if (serverInstance && lastInstance.current && serverInstance !== lastInstance.current) {
      setStreamUp(false);
      setAttempt((n) => n + 1);
    }
    if (serverInstance) lastInstance.current = serverInstance;
  }, [serverInstance]);

  // Backend reachable again after an outage: whatever connection we hold is suspect, start fresh.
  useEffect(() => {
    if (wasDown.current && !backendDown) setAttempt((n) => n + 1);
    if (backendDown) setStreamUp(false);
    wasDown.current = backendDown;
  }, [backendDown]);

  useEffect(() => {
    if (!id) return;
    setStreamUp(false);
    const source = new EventSource(streamUrl(id));
    let retryTimer: number | undefined;
    let lastSeen = Date.now();
    const seen = () => {
      lastSeen = Date.now();
    };

    source.addEventListener('open', () => {
      seen();
      setStreamUp(true);
    });
    source.addEventListener('snapshot', (e) => {
      seen();
      try {
        qc.setQueryData<JunctionView>(junctionKey(id), JSON.parse((e as MessageEvent<string>).data) as JunctionView);
        setStreamUp(true);
      } catch {
        // A malformed frame is skipped; the next snapshot (or the polling fallback) corrects it.
      }
    });
    source.addEventListener('heartbeat', seen);
    source.addEventListener('audit', () => {
      seen();
      void qc.invalidateQueries({ queryKey: historyKey(id) });
    });
    source.addEventListener('error', () => {
      setStreamUp(false);
      if (source.readyState === EventSource.CLOSED) {
        retryTimer = window.setTimeout(() => setAttempt((n) => n + 1), 2000);
      }
    });
    const watchdog = window.setInterval(() => {
      if (Date.now() - lastSeen > STALL_MS) {
        setStreamUp(false);
        setAttempt((n) => n + 1); // re-runs this effect: closes the dead source, opens a new one
      }
    }, 5000);

    return () => {
      window.clearTimeout(retryTimer);
      window.clearInterval(watchdog);
      source.close();
    };
  }, [id, qc, attempt]);

  const query = useQuery({
    queryKey: junctionKey(id),
    queryFn: () => api.getJunction(id as string),
    enabled: id !== null,
    refetchInterval: streamUp ? false : POLL_FALLBACK_MS,
    retry: false,
  });

  return {
    junction: query.data,
    isPending: query.isPending && id !== null,
    error: query.error,
    /** When the cached snapshot arrived (local epoch ms), used to align the countdown clock. */
    receivedAt: query.dataUpdatedAt,
    /** True while the SSE stream is not connected (we are polling instead). */
    offline: !streamUp,
  };
}
