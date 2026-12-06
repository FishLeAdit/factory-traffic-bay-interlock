import type { JunctionView } from '../api/types';
import { formatSeconds, remainingMs } from '../hooks/useServerClock';
import { ModePill } from './ui';

const STAGE_HELP: Record<JunctionView['stage'], string> = {
  GREEN: 'Min-green remaining',
  YELLOW: 'Yellow remaining',
  ALL_RED: 'All-red remaining',
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="kv">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function StatusPanel({ junction, now }: { junction: JunctionView; now: number }) {
  const awaitingAck = junction.pending_command !== null;
  const stageLeft = remainingMs(junction.stage_ends_at, now);
  const ackLeft = remainingMs(junction.pending_command?.ack_deadline, now);
  const manualLeft = remainingMs(junction.manual?.expires_at, now);

  const fault = junction.mode === 'DEGRADED' || junction.mode === 'FAIL_SAFE';
  // The domain stays all-red and audits EMERGENCY_DURING_FAULT when an emergency arrives in a fault.
  const emergencyDuringFault = fault && junction.emergency_queue.length > 0;

  let progress = 0;
  if (junction.stage_started_at && junction.stage_ends_at && !awaitingAck) {
    const start = Date.parse(junction.stage_started_at);
    const end = Date.parse(junction.stage_ends_at);
    progress = end > start ? Math.min(1, Math.max(0, (now - start) / (end - start))) : 1;
  }

  const phaseLabel = junction.active_phase
    ? `${junction.active_phase}${junction.next_phase && junction.next_phase !== junction.active_phase ? ` → ${junction.next_phase}` : ''}`
    : junction.next_phase
      ? `→ ${junction.next_phase}`
      : '—';

  return (
    <div className="status">
      {emergencyDuringFault ? (
        <div className="alert alert--danger" role="alert">
          <strong>EMERGENCY_DURING_FAULT</strong> — an emergency vehicle is waiting, but the junction is {junction.mode.replace('_', ' ')} and
          held at ALL-RED because its signals cannot be trusted. No preemption until the fault is cleared.
        </div>
      ) : null}
      {fault ? (
        <div className="alert alert--warn" role="status">
          <strong>{junction.mode.replace('_', ' ')}</strong>
          {junction.fault_reason ? `: ${junction.fault_reason}` : ''}. Recovery needs the controller to confirm ALL-RED, then an operator{' '}
          <em>Return to automatic</em>.
        </div>
      ) : null}

      <dl className="kvs">
        <Row label="Mode">
          <ModePill mode={junction.mode} />
        </Row>
        <Row label="Stage">
          <strong>{junction.stage.replace('_', '-')}</strong> <span className="muted">phase {phaseLabel}</span>
        </Row>
        <Row label={awaitingAck ? 'Timer' : STAGE_HELP[junction.stage]}>
          {awaitingAck ? (
            <span className="muted">paused: stage timers start when the controller ACKs</span>
          ) : (
            <>
              <span className="mono big">{formatSeconds(stageLeft)}</span>
              <div className="bar" aria-hidden="true">
                <div className="bar__fill" style={{ width: `${progress * 100}%` }} />
              </div>
            </>
          )}
        </Row>
        <Row label="Controller">
          <span className={`dot dot--${junction.controller_status.toLowerCase()}`} /> {junction.controller_status}{' '}
          <span className="muted">(sim: {junction.controller_sim.mode})</span>
        </Row>
        <Row label="Pending command">
          {junction.pending_command ? (
            <span>
              <span className="mono">{junction.pending_command.command_id}</span> <span className="tag">{junction.pending_command.kind}</span>
              <div className={`mono ${ackLeft !== null && ackLeft < 1000 ? 'bad' : ''}`}>ACK timeout in {formatSeconds(ackLeft)}</div>
            </span>
          ) : (
            <span className="muted">none: controller is in sync</span>
          )}
        </Row>
        <Row label="Manual override">
          {junction.manual ? (
            <span>
              phase <strong>{junction.manual.phase}</strong> by {junction.manual.operator_id},{' '}
              <span className="mono">expires in {formatSeconds(manualLeft)}</span>
            </span>
          ) : (
            <span className="muted">none</span>
          )}
        </Row>
        <Row label="Emergency queue">
          {junction.emergency_queue.length > 0 ? (
            <span>{junction.emergency_queue.map((e) => `${e.vehicle_id} (${e.direction})`).join(' → ')}</span>
          ) : (
            <span className="muted">none</span>
          )}
        </Row>
        <Row label="Queued vehicles">{junction.queue_total}</Row>
      </dl>

      <h3 className="subhead">Scheduler scores</h3>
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
    </div>
  );
}
