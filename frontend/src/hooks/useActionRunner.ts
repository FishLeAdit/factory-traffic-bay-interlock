import { useCallback, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ApiError, type HttpResult } from '../api/client';
import { useErrors } from './useErrors';

/** One line in a "recent responses" list. */
export interface ResultRow {
  id: number;
  label: string;
  ok: boolean;
  /** HTTP status (0 = never reached the server). */
  http: number;
  code: string;
  text: string;
  /** Milliseconds from firing to the response (stress test only). */
  ms?: number;
}

export interface Job {
  /** What the operator pressed, e.g. "TRUCK arrives NORTH". */
  label: string;
  /** Runs one or more requests and returns a row per request. Throw an ApiError to fail the job. */
  run: () => Promise<ResultRow[]>;
}

let rowId = 1;
const MAX_ROWS = 3;

/** Summarises a successful response. Reads status/code/message defensively: bodies differ per endpoint. */
export function row(label: string, res: HttpResult<unknown>): ResultRow {
  const d = (typeof res.data === 'object' && res.data !== null ? res.data : {}) as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  return {
    id: rowId++,
    label,
    ok: true,
    http: res.status,
    code: str(d.status) || 'ok',
    text: [str(d.code), str(d.message)].filter(Boolean).join(': '),
  };
}

export function errorRow(label: string, err: unknown): ResultRow {
  if (err instanceof ApiError) return { id: rowId++, label, ok: false, http: err.status, code: err.code, text: err.message };
  return { id: rowId++, label, ok: false, http: 0, code: 'ERROR', text: err instanceof Error ? err.message : String(err) };
}

/**
 * Runs one job at a time. `busy` is true while a request is in flight (the panel disables its
 * buttons), results are kept in `rows`, and failures also go to the ErrorBanner.
 */
export function useActionRunner() {
  const { report } = useErrors();
  const [rows, setRows] = useState<ResultRow[]>([]);
  const push = useCallback((incoming: ResultRow[]) => setRows((r) => [...incoming.slice().reverse(), ...r].slice(0, MAX_ROWS)), []);

  const mutation = useMutation<ResultRow[], Error, Job>({
    mutationFn: (job) => job.run(),
    onSuccess: (result) => push(result),
    onError: (err, job) => {
      push([errorRow(job.label, err)]);
      report(err, job.label);
    },
  });

  return { run: (job: Job) => mutation.mutate(job), busy: mutation.isPending, rows };
}
