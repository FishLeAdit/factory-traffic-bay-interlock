import { useState } from 'react';
import { ApiError, api } from '../api/client';
import type { JunctionView } from '../api/types';
import { errorRow, row, type ResultRow } from '../hooks/useActionRunner';
import { arrival, newCommandId, phaseFor } from '../lib/events';
import { useErrors } from '../hooks/useErrors';
import { ResultList } from './ResultList';

/**
 * Fires the five conflicting inputs from CLAUDE.md in the same tick. The backend's per-junction
 * actor serialises them, so the audit log should show one clean order:
 * the duplicate is deduped, the emergency wins, and manual gets a 409 or is cancelled.
 */
export function StressTestButton({ junction }: { junction: JunctionView }) {
  const [running, setRunning] = useState(false);
  const [rows, setRows] = useState<ResultRow[]>([]);
  const { report } = useErrors();

  const fire = async () => {
    setRunning(true);
    const id = junction.id;
    const truck = arrival(id, 'NORTH', 'TRUCK');
    const requests: { label: string; send: () => Promise<ResultRow> }[] = [
      { label: '1. TRUCK arrives NORTH', send: async () => row('1. TRUCK arrives NORTH', await api.sendTelemetry(truck)) },
      {
        label: '2. FORKLIFT arrives EAST',
        send: async () => row('2. FORKLIFT arrives EAST', await api.sendTelemetry(arrival(id, 'EAST', 'FORKLIFT'))),
      },
      {
        label: '3. EMERGENCY arrives EAST',
        send: async () => row('3. EMERGENCY arrives EAST', await api.sendTelemetry(arrival(id, 'EAST', 'EMERGENCY'))),
      },
      {
        label: '4. MANUAL_GREEN_REQUEST NS',
        send: async () =>
          row(
            '4. MANUAL_GREEN_REQUEST NS',
            await api.sendCommand(id, {
              type: 'MANUAL_GREEN_REQUEST',
              command_id: newCommandId(),
              phase: phaseFor(junction, 'NORTH'),
              operator_id: 'stress-test',
            }),
          ),
      },
      { label: '5. TRUCK event resent (same event_id)', send: async () => row('5. TRUCK event resent (same event_id)', await api.sendTelemetry(truck)) },
    ];

    // Start every request before awaiting any of them: same tick, truly concurrent on the wire.
    // Each row records its real response time; rows are listed in the order responses arrived.
    const t0 = performance.now();
    const out = await Promise.all(
      requests.map((r) =>
        r.send().then(
          (ok): ResultRow => ({ ...ok, ms: performance.now() - t0 }),
          (err: unknown): ResultRow => {
            if (!(err instanceof ApiError && err.isNetwork)) report(err, r.label);
            return { ...errorRow(r.label, err), ms: performance.now() - t0 };
          },
        ),
      ),
    );
    setRows(out.sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0)));
    setRunning(false);
  };

  return (
    <div className="stress">
      <p className="small muted">
        Sends five requests at once: truck NORTH, forklift EAST, <strong>emergency</strong> EAST, manual green NS, and the truck event again
        with the same event_id. Expect: duplicate deduped, emergency wins, manual rejected (409) or cancelled. Then check the audit log for a
        clean serial order.
      </p>
      <button type="button" className="btn-primary" disabled={running} onClick={() => void fire()}>
        {running ? 'Firing…' : 'Run stress test'}
      </button>
      <ResultList rows={rows} empty="Run it to see each response." />
    </div>
  );
}
