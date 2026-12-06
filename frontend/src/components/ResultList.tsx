import type { ResultRow } from '../hooks/useActionRunner';

export function ResultList({ rows, empty = 'Responses appear here.' }: { rows: ResultRow[]; empty?: string }) {
  if (rows.length === 0) return <p className="muted small">{empty}</p>;
  return (
    <ul className="results" aria-live="polite">
      {rows.map((r) => (
        <li key={r.id} className={`result ${r.ok ? (r.http === 200 ? 'result--noop' : 'result--ok') : 'result--fail'}`}>
          <span className="result__http mono">{r.http || 'ERR'}</span>
          {r.ms !== undefined ? <span className="result__ms mono">+{Math.round(r.ms)} ms</span> : null}
          <span className="result__label">{r.label}</span>
          <span className="result__code">{r.code}</span>
          {r.text ? <span className="result__text">{r.text}</span> : null}
        </li>
      ))}
    </ul>
  );
}
