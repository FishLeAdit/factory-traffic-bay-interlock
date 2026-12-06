import { useEffect, useRef, useState } from 'react';

export interface Presence<T> {
  key: string;
  item: T;
  /** Position in the list (for a leaving item: its last position). */
  index: number;
  leaving: boolean;
}

/**
 * Keeps items that just disappeared from `items` for `exitMs`, flagged `leaving`, so they can
 * play an exit animation. Purely presentational: the source list is always the server's state.
 */
export function usePresence<T>(items: readonly T[], keyOf: (t: T) => string, exitMs: number): Presence<T>[] {
  const [leaving, setLeaving] = useState<Presence<T>[]>([]);
  const previous = useRef<Map<string, Presence<T>>>(new Map());
  const current: Presence<T>[] = items.map((item, index) => ({ key: keyOf(item), item, index, leaving: false }));
  const signature = current.map((c) => c.key).join('|');

  useEffect(() => {
    const present = new Set(current.map((c) => c.key));
    const gone: Presence<T>[] = [];
    for (const [key, p] of previous.current) if (!present.has(key)) gone.push({ ...p, leaving: true });
    previous.current = new Map(current.map((c) => [c.key, c]));
    if (gone.length === 0) return;
    setLeaving((list) => [...list.filter((l) => !present.has(l.key) && !gone.some((g) => g.key === l.key)), ...gone]);
    // Not cleared on re-render on purpose: each batch of leavers removes itself after exitMs.
    window.setTimeout(() => setLeaving((list) => list.filter((l) => !gone.some((g) => g.key === l.key))), exitMs);
  }, [signature, exitMs]);

  const presentKeys = new Set(current.map((c) => c.key));
  return [...current, ...leaving.filter((l) => !presentKeys.has(l.key))];
}
