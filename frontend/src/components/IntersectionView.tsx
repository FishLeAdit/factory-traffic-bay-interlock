import { DIRECTIONS, type ActualSignal, type Direction, type JunctionView, type VehicleType } from '../api/types';
import { ModePill } from './ui';

type Lamp = ActualSignal;

/** Top-left corner of each direction's "want / actual" light block. */
const BLOCKS: Record<Direction, { x: number; y: number }> = {
  NORTH: { x: 70, y: 70 },
  EAST: { x: 370, y: 70 },
  SOUTH: { x: 370, y: 370 },
  WEST: { x: 70, y: 370 },
};
/** Centre of the queue badge, drawn on the approach road. */
const BADGES: Record<Direction, { x: number; y: number }> = {
  NORTH: { x: 280, y: 118 },
  EAST: { x: 462, y: 280 },
  SOUTH: { x: 280, y: 442 },
  WEST: { x: 98, y: 280 },
};
const STOP_LINES: Record<Direction, { x: number; y: number; w: number; h: number }> = {
  NORTH: { x: 224, y: 211, w: 112, h: 6 },
  SOUTH: { x: 224, y: 343, w: 112, h: 6 },
  EAST: { x: 343, y: 224, w: 6, h: 112 },
  WEST: { x: 211, y: 224, w: 6, h: 112 },
};

const TYPE_LETTER: Record<VehicleType, string> = { TRUCK: 'T', FORKLIFT: 'F', EMPLOYEE_VEHICLE: 'V', EMERGENCY: '!' };

/** One vertical three-lamp head. Only the lamp matching `signal` is lit; UNKNOWN lights nothing. */
function SignalHead({ x, y, signal, caption }: { x: number; y: number; signal: Lamp; caption: string }) {
  const lamps: { name: 'RED' | 'YELLOW' | 'GREEN'; cy: number }[] = [
    { name: 'RED', cy: y + 15 },
    { name: 'YELLOW', cy: y + 36 },
    { name: 'GREEN', cy: y + 57 },
  ];
  const lit = (name: string) => signal === name;
  return (
    <g>
      <rect className="head" x={x - 14} y={y} width={28} height={72} rx={7} />
      {lamps.map((l) => (
        <circle key={l.name} className={`lamp lamp--${l.name.toLowerCase()} ${lit(l.name) ? 'on' : ''}`} cx={x} cy={l.cy} r={8} />
      ))}
      {signal === 'UNKNOWN' ? (
        <text className="unknown-mark" x={x} y={y + 41} textAnchor="middle">
          ?
        </text>
      ) : null}
      <text className="caption" x={x} y={y + 90} textAnchor="middle">
        {caption}
      </text>
    </g>
  );
}

function QueueBadge({ direction, view }: { direction: Direction; view: JunctionView }) {
  const { x, y } = BADGES[direction];
  const q = view.queues[direction];
  const counts = new Map<VehicleType, number>();
  for (const v of q.vehicles) counts.set(v.vehicle_type, (counts.get(v.vehicle_type) ?? 0) + 1);
  const breakdown = (['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const)
    .filter((t) => counts.has(t))
    .map((t) => `${TYPE_LETTER[t]}${counts.get(t)}`)
    .join(' ');
  const hasEmergency = counts.has('EMERGENCY');
  return (
    <g className={`badge ${hasEmergency ? 'badge--emergency' : ''} ${q.count === 0 ? 'badge--empty' : ''}`}>
      <rect x={x - 40} y={y - 24} width={80} height={48} rx={9} />
      <text className="badge__count" x={x} y={y + 4} textAnchor="middle">
        {q.count}
      </text>
      <text className="badge__types" x={x} y={y + 18} textAnchor="middle">
        {breakdown || 'empty'}
      </text>
    </g>
  );
}

export function IntersectionView({ junction }: { junction: JunctionView }) {
  const summary = DIRECTIONS.map(
    (d) => `${d}: wants ${junction.desired_signals[d]}, shows ${junction.actual_signals[d]}, ${junction.queues[d].count} queued`,
  ).join('. ');

  return (
    <div className="intersection">
      <svg viewBox="0 0 560 560" role="img" aria-label={`Intersection ${junction.name}. Mode ${junction.mode}, stage ${junction.stage}. ${summary}`}>
        <rect className="ground" x={0} y={0} width={560} height={560} rx={14} />
        {/* roads */}
        <rect className="road" x={220} y={0} width={120} height={560} />
        <rect className="road" x={0} y={220} width={560} height={120} />
        <line className="lane" x1={280} y1={0} x2={280} y2={210} />
        <line className="lane" x1={280} y1={350} x2={280} y2={560} />
        <line className="lane" x1={0} y1={280} x2={210} y2={280} />
        <line className="lane" x1={350} y1={280} x2={560} y2={280} />

        {DIRECTIONS.map((d) => {
          const stop = STOP_LINES[d];
          const actual = junction.actual_signals[d];
          return <rect key={`stop-${d}`} className={`stopline stopline--${actual.toLowerCase()}`} {...stop} rx={2} />;
        })}

        {DIRECTIONS.map((d) => {
          const { x, y } = BLOCKS[d];
          const want = junction.desired_signals[d];
          const actual = junction.actual_signals[d];
          const diverged = want !== actual;
          return (
            <g key={d}>
              <rect className={`block ${diverged ? 'block--pending' : ''}`} x={x} y={y - 4} width={120} height={132} rx={10} />
              <text className="dir-label" x={x + 60} y={y + 12} textAnchor="middle">
                {d}
              </text>
              <SignalHead x={x + 32} y={y + 22} signal={want} caption="WANT" />
              <SignalHead x={x + 88} y={y + 22} signal={actual} caption="ACTUAL" />
            </g>
          );
        })}

        {DIRECTIONS.map((d) => (
          <QueueBadge key={`q-${d}`} direction={d} view={junction} />
        ))}

        {/* centre: stage + phase */}
        <rect className="centre" x={236} y={246} width={88} height={68} rx={10} />
        <text className="centre__stage" x={280} y={272} textAnchor="middle">
          {junction.stage.replace('_', '-')}
        </text>
        <text className="centre__phase" x={280} y={292} textAnchor="middle">
          {junction.active_phase ? junction.active_phase : junction.next_phase ? `→ ${junction.next_phase}` : 'ALL RED'}
        </text>
        {junction.pending_command ? (
          <text className="centre__ack" x={280} y={307} textAnchor="middle">
            awaiting ACK
          </text>
        ) : null}
      </svg>
      <div className="intersection__foot">
        <ModePill mode={junction.mode} />
        <span className="legend">
          WANT = signal the engine ordered · ACTUAL = signal the controller confirmed · queue letters: T truck, F forklift, V employee vehicle, ! emergency
        </span>
      </div>
    </div>
  );
}
