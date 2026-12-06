import type { ReactNode } from 'react';
import type { Mode } from '../api/types';

const MODE_TEXT: Record<Mode, string> = {
  AUTOMATIC: 'Automatic',
  MANUAL: 'Manual',
  EMERGENCY: 'Emergency',
  DEGRADED: 'Degraded',
  FAIL_SAFE: 'Fail-safe',
};

export function ModePill({ mode }: { mode: Mode }) {
  return <span className={`pill pill--${mode.toLowerCase().replace('_', '-')}`}>{MODE_TEXT[mode]}</span>;
}

export function Panel({
  title,
  actions,
  children,
  className = '',
}: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel ${className}`}>
      <header className="panel__head">
        <h2>{title}</h2>
        {actions ? <div className="panel__actions">{actions}</div> : null}
      </header>
      <div className="panel__body">{children}</div>
    </section>
  );
}

export function Skeleton({ height = 16, width = '100%' }: { height?: number; width?: number | string }) {
  return <div className="skeleton" style={{ height, width }} aria-hidden="true" />;
}

export function PanelSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="skeleton-stack" role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} width={`${90 - ((i * 13) % 40)}%`} />
      ))}
    </div>
  );
}

export function shortTime(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
