import type { JunctionView } from '../api/types';
import { formatSeconds, remainingMs } from '../hooks/useServerClock';
import { ModePill } from './ui';

/**
 * The line above the intersection (brief §4.1: the visual intersection shows the active mode and
 * controller status). Mode, controller, stage and the stage countdown, each shown once.
 */
export function StatusStrip({ junction, now }: { junction: JunctionView; now: number }) {
  const pending = junction.pending_command;
  const stageLeft = remainingMs(junction.stage_ends_at, now);
  const ackLeft = remainingMs(pending?.ack_deadline, now);

  const phase =
    junction.stage === 'ALL_RED'
      ? junction.next_phase
        ? `→ ${junction.next_phase}`
        : ''
      : `${junction.active_phase ?? ''}${junction.next_phase && junction.next_phase !== junction.active_phase ? ` → ${junction.next_phase}` : ''}`;

  let timer: string;
  if (pending) timer = `awaiting ACK · timeout in ${formatSeconds(ackLeft)}`;
  else if (junction.stage === 'GREEN') timer = stageLeft && stageLeft > 0 ? `min green ${formatSeconds(stageLeft)}` : 'min green done';
  else timer = formatSeconds(stageLeft);

  let progress = 0;
  if (junction.stage_started_at && junction.stage_ends_at && !pending) {
    const start = Date.parse(junction.stage_started_at);
    const end = Date.parse(junction.stage_ends_at);
    progress = end > start ? Math.min(1, Math.max(0, (now - start) / (end - start))) : 1;
  }

  return (
    <div className="strip">
      <div className="strip__row">
        <ModePill mode={junction.mode} />
        <span className="strip__item" title="Signal controller status (simulator mode in brackets)">
          <span className={`dot dot--${junction.controller_status.toLowerCase()}`} /> Controller {junction.controller_status}
          <span className="muted"> ({junction.controller_sim.mode.replace('_', ' ')})</span>
        </span>
        <span className="strip__item strip__stage">
          <strong className={`stage stage--${junction.stage.toLowerCase()}`}>{junction.stage.replace('_', '-')}</strong>
          {phase ? <span> {phase}</span> : null}
          <span className={`mono ${pending ? 'warn' : 'muted'}`}> · {timer}</span>
        </span>
      </div>
      <div className="bar" aria-hidden="true">
        <div className={`bar__fill ${pending ? 'bar__fill--waiting' : ''}`} style={{ width: `${pending ? 100 : progress * 100}%` }} />
      </div>
    </div>
  );
}
