import type { JunctionView } from '../api/types';
import { formatSeconds, remainingMs } from '../hooks/useServerClock';
import { dirName, emergencyFocus } from '../lib/emergency';

/** Fault reasons from the engine, in operator language. */
const FAULT_TEXT: Record<string, string> = {
  CONTROLLER_NACK: 'the controller rejected a command',
  CONTROLLER_TIMEOUT: 'the controller did not confirm a command in time',
  CONTROLLER_OFFLINE: 'the controller went offline',
  STATE_DIVERGENCE: 'the lamps differ from what was commanded',
  UNSAFE_ACTUAL_REPORTED: 'the controller reported conflicting greens',
  INVARIANT_VIOLATION: 'an unsafe command was blocked before it reached the lamps',
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="kv">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/**
 * Everything about the junction that isn't on the status strip, shown only when it applies:
 * fault alerts, the pending controller command, a manual override, queued emergencies.
 * Scheduler scores are collapsed; the formula itself is documented in the README.
 */
export function DetailsPanel({ junction, now }: { junction: JunctionView; now: number }) {
  const pending = junction.pending_command;
  const fault = junction.mode === 'DEGRADED' || junction.mode === 'FAIL_SAFE';
  // The domain stays all-red and audits EMERGENCY_DURING_FAULT when an emergency arrives in a fault.
  const emergencyDuringFault = fault && junction.emergency_queue.length > 0;
  const ackLeft = remainingMs(pending?.ack_deadline, now);
  const manualLeft = remainingMs(junction.manual?.expires_at, now);
  const focus = emergencyFocus(junction);
  const nothing = !fault && !pending && !junction.manual && junction.emergency_queue.length === 0;
  const hasRows = pending !== null || junction.manual !== null || (junction.emergency_queue.length > 0 && !focus);

  return (
    <div className="details">
      {emergencyDuringFault ? (
        <div className="alert alert--danger" role="alert">
          <strong>Emergency vehicle waiting during a fault.</strong> The junction stays all-red because its signals cannot be trusted,
          so there is no preemption until the fault is cleared. (Audit: EMERGENCY_DURING_FAULT)
        </div>
      ) : null}
      {fault ? (
        <div className={`alert ${junction.mode === 'FAIL_SAFE' ? 'alert--danger' : 'alert--warn'}`} role="status">
          <strong>{junction.mode === 'FAIL_SAFE' ? 'Fail-safe' : 'Degraded'}:</strong>{' '}
          {FAULT_TEXT[junction.fault_reason ?? ''] ?? junction.fault_reason ?? 'controller fault'}. All lights are held red. To recover,
          the controller must confirm all-red (ACK), then press <em>Return to automatic</em>.
        </div>
      ) : null}
      {focus ? (
        <div className="alert alert--emergency" role="status">
          {focus.holding ? (
            <>
              <strong>Serving the emergency vehicle at {dirName(focus.direction)} first:</strong> {focus.phase} stays green until it is
              cleared.
            </>
          ) : (
            <>
              <strong>Clearing the way for the emergency vehicle at {dirName(focus.direction)}:</strong> switching to {focus.phase} through
              yellow and all-red.
            </>
          )}
          {focus.ahead > 0
            ? ` It has ${focus.ahead} ${focus.ahead === 1 ? 'vehicle' : 'vehicles'} ahead of it on ${dirName(focus.direction)}, which go through first.`
            : ''}
          {focus.next.length > 0 ? ` Next: ${focus.next.map(dirName).join(', then ')}.` : ''}
          {focus.holding ? ` Press Clear on ${dirName(focus.direction)} once it has gone through, or turn on Simulate traffic.` : ''}
        </div>
      ) : null}

      {nothing ? (
        <p className="muted small">Controller in sync. No manual override or emergency.</p>
      ) : !hasRows ? null : (
        <dl className="kvs">
          {pending ? (
            <Row label="Pending command">
              <span className="mono">{pending.command_id}</span> <span className="tag">{pending.kind}</span>{' '}
              <span className={`mono ${ackLeft !== null && ackLeft < 1000 ? 'bad' : 'muted'}`}>timeout in {formatSeconds(ackLeft)}</span>
            </Row>
          ) : null}
          {junction.manual ? (
            <Row label="Manual override">
              <strong>{junction.manual.phase}</strong> by {junction.manual.operator_id}, <span className="mono">expires in {formatSeconds(manualLeft)}</span>
            </Row>
          ) : null}
          {junction.emergency_queue.length > 0 && !focus ? (
            <Row label="Emergency queue">{junction.emergency_queue.map((e) => dirName(e.direction)).join(', then ')}</Row>
          ) : null}
        </dl>
      )}

      <details className="scores">
        <summary>Scheduler details</summary>
        <div className="table-wrap">
          <table className="table table--compact">
            <thead>
              <tr>
                <th>Phase</th>
                <th>Queue</th>
                <th>Priority Σ</th>
                <th>Max wait</th>
                <th>Score</th>
              </tr>
            </thead>
            <tbody>
              {junction.scores.map((s) => (
                <tr key={s.phase} className={s.phase === junction.active_phase ? 'row--active' : ''}>
                  <td>
                    {s.phase}
                    {s.starving ? <span className="tag tag--warn">starving</span> : null}
                  </td>
                  <td className="mono">{s.queue}</td>
                  <td className="mono">{s.priority_sum}</td>
                  <td className="mono">{s.max_wait_s.toFixed(1)} s</td>
                  <td className="mono">{s.score.toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
