import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { ApiError, describeError } from '../api/client';

export interface ErrorItem {
  id: number;
  code: string;
  title: string;
  text: string;
}

interface ErrorsApi {
  errors: ErrorItem[];
  /** Records an error for the banner. `title` says what the operator was trying to do. */
  report: (err: unknown, title: string) => void;
  dismiss: (id: number) => void;
}

const ErrorsContext = createContext<ErrorsApi | null>(null);
const AUTO_DISMISS_MS = 15_000;
const MAX_ITEMS = 4;
let nextId = 1;

export function ErrorsProvider({ children }: { children: ReactNode }) {
  const [errors, setErrors] = useState<ErrorItem[]>([]);

  const dismiss = useCallback((id: number) => setErrors((list) => list.filter((e) => e.id !== id)), []);

  const report = useCallback(
    (err: unknown, title: string) => {
      const code = err instanceof ApiError ? err.code : 'ERROR';
      // "Backend offline" has its own banner; don't pile a request error on top of it.
      if (err instanceof ApiError && err.isNetwork) return;
      const item: ErrorItem = { id: nextId++, code, title, text: describeError(err) };
      setErrors((list) => [item, ...list.filter((e) => !(e.code === code && e.title === title))].slice(0, MAX_ITEMS));
      window.setTimeout(() => dismiss(item.id), AUTO_DISMISS_MS);
    },
    [dismiss],
  );

  const value = useMemo(() => ({ errors, report, dismiss }), [errors, report, dismiss]);
  return <ErrorsContext.Provider value={value}>{children}</ErrorsContext.Provider>;
}

export function useErrors(): ErrorsApi {
  const ctx = useContext(ErrorsContext);
  if (!ctx) throw new Error('useErrors must be used inside <ErrorsProvider>');
  return ctx;
}
