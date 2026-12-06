import type { JunctionView } from '../api/types';
import { formatSeconds, remainingMs, stageProgress } from '../hooks/useServerClock';
import { dirName, emergencyFocus } from '../lib/emergency';
import { ModePill } from './ui';

const CONTROLLER_TEXT: Record<string, string> = {
  ONLINE: 'Online',
  FAULT: 'Fault',
  OFFLINE: 'Offline',
  UNKNOWN: 'Not confirmed',
};
const SIM_TEXT: Record<string, string> = { AUTO_ACK: 'auto ACK', MANUAL: 'manual replies', OFFLINE: 'offline' };
const STAGE_TEXT: Record<JunctionView['stage'], string> = { GREEN: 'Green', YELLOW: 'Yellow', ALL_RED: 'All-red' };

/**
 * The status bar on the intersection card (brief §4.1: the visual intersection shows the active
 * mode and controller status). Four ruled cells, each fact once: mode, controller, signals, timer.
 */
export function StatusStrip({ junction, now }: { junction: JunctionView; now: number }) {
  const pending = junction.pending_command;
  const stageLeft = remainingMs(junction.stage_ends_at, now);
  const ackLeft = remainingMs(pending?.ack_deadline, now);

  const phase =
    junction.stage === 'ALL_RED'
      ? junction.next_phase
        ? `next ${junction.next_phase}`
        : ''
      : `${junction.active_phase ?? ''}${junction.next_phase && junction.next_phase !== junction.active_phase ? `, next ${junction.next_phase}` : ''}`;

  const focus = emergencyFocus(junction);
  let timer: string;
  if (pending) timer = `Waiting for ACK, timeout in ${formatSeconds(ackLeft)}`;
  else if (focus?.holding) timer = `Holding green for the emergency at ${dirName(focus.direction)}`;
  else if (junction.stage === 'GREEN') timer = stageLeft && stageLeft > 0 ? `Min green ${formatSeconds(stageLeft)}` : 'Min green done';
  else timer = `${formatSeconds(stageLeft)} left`;

  const progress = stageProgress(junction, now) ?? 0;

  return (
    <div className="strip">
      <dl className="strip__cells">
        <div className="strip__cell">
          <dt>Mode</dt>
          {/* keyed by mode: remounts (and flashes once) whenever the mode changes */}
          <dd key={junction.mode} className="flash-once">
            <ModePill mode={junction.mode} />
          </dd>
        </div>
        <div className="strip__cell">
          <dt>Controller</dt>
          <dd>
            <span className={`dot dot--${junction.controller_status.toLowerCase()}`} /> {CONTROLLER_TEXT[junction.controller_status] ?? junction.controller_status}
            <span className="muted"> ({SIM_TEXT[junction.controller_sim.mode] ?? junction.controller_sim.mode})</span>
          </dd>
        </div>
        <div className="strip__cell">
          <dt>Signals</dt>
          <dd>
            <strong className={`stage stage--${junction.stage.toLowerCase()}`}>{STAGE_TEXT[junction.stage]}</strong>
            {phase ? ` ${phase}` : ''}
          </dd>
        </div>
        <div className="strip__cell strip__cell--timer">
          <dt>Timer</dt>
          <dd className={`num ${pending ? 'warn' : ''}`}>{timer}</dd>
        </div>
      </dl>
      <div className="bar" aria-hidden="true">
        <div className={`bar__fill ${pending ? 'bar__fill--waiting' : ''}`} style={{ width: `${pending ? 100 : progress * 100}%` }} />
      </div>
    </div>
  );
}
