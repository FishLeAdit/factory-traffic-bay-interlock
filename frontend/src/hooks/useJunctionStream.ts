import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, streamUrl } from '../api/client';
import type { JunctionView } from '../api/types';

export const POLL_FALLBACK_MS = 1000;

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
 */
export function useJunctionStream(id: string | null) {
  const qc = useQueryClient();
  const [streamUp, setStreamUp] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!id) return;
    setStreamUp(false);
    const source = new EventSource(streamUrl(id));
    let retryTimer: number | undefined;

    source.addEventListener('open', () => setStreamUp(true));
    source.addEventListener('snapshot', (e) => {
      try {
        qc.setQueryData<JunctionView>(junctionKey(id), JSON.parse((e as MessageEvent<string>).data) as JunctionView);
        setStreamUp(true);
      } catch {
        // A malformed frame is skipped; the next snapshot (or the polling fallback) corrects it.
      }
    });
    source.addEventListener('audit', () => void qc.invalidateQueries({ queryKey: historyKey(id) }));
    source.addEventListener('error', () => {
      setStreamUp(false);
      if (source.readyState === EventSource.CLOSED) {
        retryTimer = window.setTimeout(() => setAttempt((n) => n + 1), 2000);
      }
    });

    return () => {
      window.clearTimeout(retryTimer);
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
