import { useRef, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { DIRECTIONS, MODES, type Direction, type Mode } from '../api/types';
import { historyKey } from '../hooks/useJunctionStream';
import { PanelSkeleton, shortTime } from './ui';

// Keep in sync with AUDIT_EVENT_TYPES in backend/src/domain/types.ts (the server validates the filter).
const EVENT_TYPES = [
  'JUNCTION_INITIALISED', 'RECOVERED_AFTER_RESTART', 'VEHICLE_ARRIVED', 'VEHICLE_CLEARED', 'VEHICLE_CLEARED_ON_RED',
  'TELEMETRY_OUT_OF_ORDER_IGNORED', 'TELEMETRY_ALREADY_QUEUED_IGNORED', 'TELEMETRY_CLEAR_WITHOUT_ARRIVAL',
  'TELEMETRY_REJECTED', 'TELEMETRY_DUPLICATE_IGNORED', 'COMMAND_DUPLICATE_IGNORED',
  'EMERGENCY_PREEMPTION_STARTED', 'EMERGENCY_QUEUED', 'EMERGENCY_RETARGETED', 'EMERGENCY_ENDED', 'EMERGENCY_DURING_FAULT',
  'MANUAL_OVERRIDE_STARTED', 'MANUAL_OVERRIDE_REPLACED', 'MANUAL_EXPIRED', 'MANUAL_CANCELLED_BY_EMERGENCY',
  'MANUAL_CANCELLED_BY_FAULT', 'RETURNED_TO_AUTOMATIC', 'COMMAND_REJECTED', 'PHASE_SWITCH_DECIDED',
  'SIGNAL_COMMAND_SENT', 'SIGNAL_CONFIRMED', 'CONTROLLER_NACK', 'CONTROLLER_TIMEOUT', 'CONTROLLER_OFFLINE',
  'STATE_DIVERGENCE', 'STALE_ACK_IGNORED', 'ENTERED_DEGRADED', 'ENTERED_FAIL_SAFE', 'INVARIANT_VIOLATION_BLOCKED',
] as const;

function tone(eventType: string): string {
  if (/DEGRADED|FAIL_SAFE|NACK|TIMEOUT|OFFLINE|DIVERGENCE|INVARIANT|DURING_FAULT|ON_RED/.test(eventType)) return 'fault';
  if (/EMERGENCY/.test(eventType)) return 'emergency';
  if (/MANUAL|RETURNED/.test(eventType)) return 'manual';
  if (/IGNORED|REJECTED|WITHOUT_ARRIVAL/.test(eventType)) return 'ignored';
  return '';
}

export function AuditLog({ junctionId, offline }: { junctionId: string; offline: boolean }) {
  const [eventType, setEventType] = useState('');
  const [direction, setDirection] = useState<Direction | ''>('');
  const [mode, setMode] = useState<Mode | ''>('');
  const [limit, setLimit] = useState(100);

  // Filters are applied by the server (query params), not in the browser.
  const filters = {
    ...(eventType ? { event_type: eventType } : {}),
    ...(direction ? { direction } : {}),
    ...(mode ? { mode } : {}),
    limit,
  };
  const history = useQuery({
    queryKey: [...historyKey(junctionId), filters],
    queryFn: () => api.history(junctionId, filters),
    placeholderData: keepPreviousData,
    // Live updates arrive as SSE `audit` events (which invalidate this query); poll only as a fallback.
    refetchInterval: offline ? 2000 : false,
    retry: false,
  });

  const filtered = eventType !== '' || direction !== '' || mode !== '';

  // Rows newer than what was on screen at first load get a one-off highlight. Rows are keyed by
  // seq, so the animation runs once, when the row mounts.
  const baseline = useRef<number | null>(null);
  if (history.data && baseline.current === null) {
    baseline.current = history.data.items.reduce((m, a) => Math.max(m, a.seq), 0);
  }
  const isNew = (seq: number) => baseline.current !== null && seq > baseline.current;

  return (
    <div className="audit">
      <div className="filters">
        <label className="field">
          <span>Event type</span>
          <select value={eventType} onChange={(e) => setEventType(e.target.value)}>
            <option value="">All</option>
            {EVENT_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Direction</span>
          <select value={direction} onChange={(e) => setDirection(e.target.value as Direction | '')}>
            <option value="">All</option>
            {DIRECTIONS.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Mode</span>
          <select value={mode} onChange={(e) => setMode(e.target.value as Mode | '')}>
            <option value="">All</option>
            {MODES.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Show</span>
          <select value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
            {[50, 100, 250, 500].map((n) => (
              <option key={n} value={n}>
                latest {n}
              </option>
            ))}
          </select>
        </label>
        {filtered ? (
          <button
            type="button"
            className="btn-quiet"
            onClick={() => {
              setEventType('');
              setDirection('');
              setMode('');
            }}
          >
            Clear filters
          </button>
        ) : null}
      </div>

      {history.isPending ? (
        <PanelSkeleton rows={6} />
      ) : history.isError ? (
        <p className="bad">Could not load history: {history.error.message}</p>
      ) : (
        <div className="table-wrap table-wrap--tall">
          <table className="table">
            <thead>
              <tr>
                <th>#</th>
                <th>Time</th>
                <th>Event</th>
                <th>Dir</th>
                <th>Mode</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {history.data.items.map((a) => (
                <tr key={a.seq} className={`tone-${tone(a.event_type)} ${isNew(a.seq) ? 'row--new' : ''}`}>
                  <td className="mono">{a.seq}</td>
                  <td className="mono nowrap">{shortTime(a.ts)}</td>
                  <td className="mono small">{a.event_type}</td>
                  <td>{a.direction ?? '—'}</td>
                  <td className="nowrap">{a.mode}</td>
                  <td>{a.message}</td>
                </tr>
              ))}
              {history.data.items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="muted">
                    No entries match these filters. Clear the filters to see everything.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
