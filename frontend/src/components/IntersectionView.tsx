import type { CSSProperties } from 'react';
import { DIRECTIONS, type ActualSignal, type Direction, type JunctionView, type VehicleView } from '../api/types';
import { usePresence } from '../hooks/usePresence';
import { stageProgress } from '../hooks/useServerClock';
import { VEHICLE_LABEL, VehicleGuide, VehicleIcon } from './VehicleIcon';

const dirName = (d: Direction) => d.charAt(0) + d.slice(1).toLowerCase();
const stageName = (stage: JunctionView['stage']) => (stage === 'ALL_RED' ? 'All-red' : stage === 'YELLOW' ? 'Yellow' : 'Green');

/*
 * Geometry (viewBox 560 × 560): roads are the bands x 220–340 and y 220–340.
 * Each approach has a light block in its corner (WANT + ACTUAL heads), a numeric queue badge at
 * the far end of its arm, and vehicle tokens in its inbound lane between the badge and the stop line.
 * Every animation is driven by a change in the server's snapshot; nothing is simulated locally.
 */

const BLOCKS: Record<Direction, { x: number; y: number }> = {
  NORTH: { x: 70, y: 70 },
  EAST: { x: 370, y: 70 },
  SOUTH: { x: 370, y: 370 },
  WEST: { x: 70, y: 370 },
};
/** Queue-count badge, at the outer end of each arm. Always shown (brief §4.1: queue counts). */
const BADGES: Record<Direction, { x: number; y: number }> = {
  NORTH: { x: 280, y: 44 },
  EAST: { x: 516, y: 280 },
  SOUTH: { x: 280, y: 516 },
  WEST: { x: 44, y: 280 },
};
const STOP_LINES: Record<Direction, { x: number; y: number; w: number; h: number }> = {
  NORTH: { x: 224, y: 211, w: 112, h: 6 },
  SOUTH: { x: 224, y: 343, w: 112, h: 6 },
  EAST: { x: 343, y: 224, w: 6, h: 112 },
  WEST: { x: 211, y: 224, w: 6, h: 112 },
};
/** Upstream unit vector per approach: where queued vehicles come from. */
const UPSTREAM: Record<Direction, { x: number; y: number }> = {
  NORTH: { x: 0, y: -1 },
  SOUTH: { x: 0, y: 1 },
  EAST: { x: 1, y: 0 },
  WEST: { x: -1, y: 0 },
};
/** Inbound lane centre line (traffic keeps right). */
const LANE: Record<Direction, { x: number; y: number }> = {
  NORTH: { x: 250, y: 220 },
  SOUTH: { x: 310, y: 340 },
  EAST: { x: 340, y: 250 },
  WEST: { x: 220, y: 310 },
};
const MAX_TOKENS = 6;
const RING_R = 58;
const RING_C = 2 * Math.PI * RING_R;

function tokenPos(d: Direction, index: number): { x: number; y: number } {
  const dist = 26 + index * 20;
  return { x: LANE[d].x + UPSTREAM[d].x * dist, y: LANE[d].y + UPSTREAM[d].y * dist };
}

/** One vertical three-lamp head. Only the lamp matching `signal` is lit; UNKNOWN lights nothing. */
function SignalHead({ x, y, signal, caption }: { x: number; y: number; signal: ActualSignal; caption: string }) {
  const lamps = [
    { name: 'RED', cy: y + 15 },
    { name: 'YELLOW', cy: y + 36 },
    { name: 'GREEN', cy: y + 57 },
  ] as const;
  return (
    <g>
      <rect className="head" x={x - 14} y={y} width={28} height={72} rx={7} />
      {lamps.map((l) => (
        <circle key={l.name} className={`lamp lamp--${l.name.toLowerCase()} ${signal === l.name ? 'on' : ''}`} cx={x} cy={l.cy} r={8} />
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
  const hasEmergency = q.vehicles.some((v) => v.vehicle_type === 'EMERGENCY');
  return (
    <g className={`badge ${hasEmergency ? 'badge--emergency' : ''} ${q.count === 0 ? 'badge--empty' : ''}`}>
      <rect x={x - 32} y={y - 20} width={64} height={40} rx={9} />
      <text className="badge__count" x={x} y={y + 4} textAnchor="middle">
        {q.count}
      </text>
      <text className="badge__types" x={x} y={y + 15} textAnchor="middle">
        queued
      </text>
    </g>
  );
}

/** Vehicle tokens: slide in on arrival, slide into the junction and fade on clearance. */
function Tokens({ direction, vehicles }: { direction: Direction; vehicles: VehicleView[] }) {
  const overflow = vehicles.length > MAX_TOKENS;
  const shown = overflow ? vehicles.slice(0, MAX_TOKENS - 1) : vehicles;
  const presence = usePresence(shown, (v) => v.vehicle_id, 450);
  const up = UPSTREAM[direction];
  const motion = { '--ux': `${up.x * 26}px`, '--uy': `${up.y * 26}px` } as CSSProperties;
  const morePos = tokenPos(direction, MAX_TOKENS - 1);

  return (
    <g>
      {presence.map((p) => {
        const pos = tokenPos(direction, p.index);
        const type = p.item.vehicle_type.toLowerCase().replace('_', '-');
        return (
          <g key={p.key} className="token-slot" style={{ transform: `translate(${pos.x}px, ${pos.y}px)` }}>
            <g className={`token token--${type} ${p.leaving ? 'token--leave' : 'token--enter'}`} style={motion}>
              <title>{VEHICLE_LABEL[p.item.vehicle_type]}</title>
              <circle r={9.5} />
              <VehicleIcon type={p.item.vehicle_type} size={13} x={-6.5} y={-6.5} />
            </g>
          </g>
        );
      })}
      {overflow ? (
        <g className="token-more" transform={`translate(${morePos.x} ${morePos.y})`}>
          <rect x={-13} y={-9} width={26} height={18} rx={9} />
          <text y={3.5} textAnchor="middle">
            +{vehicles.length - shown.length}
          </text>
        </g>
      ) : null}
    </g>
  );
}

export function IntersectionView({ junction, now }: { junction: JunctionView; now: number }) {
  const summary = DIRECTIONS.map(
    (d) => `${d}: wants ${junction.desired_signals[d]}, shows ${junction.actual_signals[d]}, ${junction.queues[d].count} queued`,
  ).join('. ');
  const progress = stageProgress(junction, now);
  const awaitingAck = junction.pending_command !== null;
  const minGreenDone = junction.stage === 'GREEN' && progress === 1;
  const fault = junction.mode === 'DEGRADED' ? 'degraded' : junction.mode === 'FAIL_SAFE' ? 'fail-safe' : null;

  return (
    <div className="intersection">
      <svg viewBox="0 0 560 560" role="img" aria-label={`Intersection ${junction.name}. Mode ${junction.mode}, stage ${junction.stage}. ${summary}`}>
        <defs>
          {/* Hazard tape, as taped around an unsafe bay on a factory floor: amber/black when
              DEGRADED, red/white when FAIL_SAFE. The one loud element; shown only in a fault. */}
          <pattern id="tape-degraded" width="24" height="24" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="24" height="24" fill="#F0B000" />
            <rect width="12" height="24" fill="#22282E" />
          </pattern>
          <pattern id="tape-fail-safe" width="24" height="24" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="24" height="24" fill="#FFFFFF" />
            <rect width="12" height="24" fill="#D62E2E" />
          </pattern>
        </defs>
        <rect className="ground" x={0} y={0} width={560} height={560} rx={6} />
        {fault ? (
          <rect className="hazard" x={7} y={7} width={546} height={546} rx={3} fill="none" stroke={`url(#tape-${fault})`} strokeWidth={14} />
        ) : null}
        <rect className="road" x={220} y={0} width={120} height={560} />
        <rect className="road" x={0} y={220} width={560} height={120} />
        <line className="lane" x1={280} y1={0} x2={280} y2={210} />
        <line className="lane" x1={280} y1={350} x2={280} y2={560} />
        <line className="lane" x1={0} y1={280} x2={210} y2={280} />
        <line className="lane" x1={350} y1={280} x2={560} y2={280} />

        {DIRECTIONS.map((d) => (
          <rect key={`stop-${d}`} className={`stopline stopline--${junction.actual_signals[d].toLowerCase()}`} {...STOP_LINES[d]} rx={2} />
        ))}

        {DIRECTIONS.map((d) => {
          const { x, y } = BLOCKS[d];
          const want = junction.desired_signals[d];
          const actual = junction.actual_signals[d];
          return (
            <g key={d}>
              <rect className={`block ${want !== actual ? 'block--pending' : ''}`} x={x} y={y - 4} width={120} height={132} rx={10} />
              <text className="dir-label" x={x + 60} y={y + 12} textAnchor="middle">
                {dirName(d)}
              </text>
              <SignalHead x={x + 32} y={y + 22} signal={want} caption="Want" />
              <SignalHead x={x + 88} y={y + 22} signal={actual} caption="Actual" />
            </g>
          );
        })}

        {DIRECTIONS.map((d) => (
          <Tokens key={`t-${d}`} direction={d} vehicles={junction.queues[d].vehicles} />
        ))}
        {DIRECTIONS.map((d) => (
          <QueueBadge key={`q-${d}`} direction={d} view={junction} />
        ))}

        {/* countdown ring: remaining stage time; dashed and spinning while the ACK is awaited */}
        <circle className="ring-track" cx={280} cy={280} r={RING_R} />
        <circle
          className={`ring ring--${junction.stage.toLowerCase()} ${awaitingAck ? 'ring--waiting' : ''} ${minGreenDone ? 'ring--idle' : ''}`}
          cx={280}
          cy={280}
          r={RING_R}
          strokeDasharray={awaitingAck ? '6 8' : RING_C}
          strokeDashoffset={awaitingAck || progress === null ? 0 : RING_C * progress}
          transform="rotate(-90 280 280)"
        />

        <rect className="centre" x={236} y={246} width={88} height={68} rx={10} />
        <text className="centre__stage" x={280} y={272} textAnchor="middle">
          {stageName(junction.stage)}
        </text>
        <text className="centre__phase" x={280} y={292} textAnchor="middle">
          {junction.active_phase ? junction.active_phase : junction.next_phase ? `next ${junction.next_phase}` : ''}
        </text>
        {awaitingAck ? (
          <text className="centre__ack" x={280} y={307} textAnchor="middle">
            awaiting ACK
          </text>
        ) : null}
      </svg>
      <div className="map-key">
        <p>
          <strong>Want</strong> is the light the engine ordered. <strong>Actual</strong> is what the controller confirmed; a
          question mark means it has not confirmed anything yet.
        </p>
        <VehicleGuide />
      </div>
    </div>
  );
}
