import { useRef, useState } from 'react';
import { api } from '../api/client';
import {
  DIRECTIONS,
  VEHICLE_TYPES,
  type Direction,
  type JunctionView,
  type SimControllerMode,
  type SimResponse,
  type TelemetryEventBody,
  type VehicleType,
} from '../api/types';
import { row, useActionRunner } from '../hooks/useActionRunner';
import { arrival, clearance, makeEvent, newCommandId, newVehicleId, oldestIn } from '../lib/events';
import { ResultList } from './ResultList';

const SIM_MODES: SimControllerMode[] = ['AUTO_ACK', 'MANUAL', 'OFFLINE'];
const sentenceCase = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();

export function SimulationPanel({ junction }: { junction: JunctionView }) {
  const { run, busy, rows } = useActionRunner();
  const [vehicleType, setVehicleType] = useState<VehicleType>('TRUCK');
  const [operatorId, setOperatorId] = useState('operator-1');
  const [durationS, setDurationS] = useState('');
  const [delayMs, setDelayMs] = useState('5000');
  const lastEvent = useRef<TelemetryEventBody | null>(null);
  const [hasLast, setHasLast] = useState(false);

  const id = junction.id;
  const transition = junction.stage !== 'GREEN' || junction.pending_command !== null;
  const controllerOffline = junction.controller_sim.mode === 'OFFLINE';
  const nothingToAck = junction.pending_command === null;
  const canReturn = junction.mode !== 'AUTOMATIC';

  const send = (label: string, event: TelemetryEventBody) =>
    run({
      label,
      run: async () => {
        lastEvent.current = event;
        setHasLast(true);
        return [row(label, await api.sendTelemetry(event))];
      },
    });

  const clearOldest = (d: Direction) => {
    const v = oldestIn(junction, d);
    if (!v) return;
    send(`${v.vehicle_type} clears ${d}`, clearance(id, v, d));
  };

  const clearEmergency = () => {
    const first = junction.emergency_queue[0];
    const v = first ? junction.queues[first.direction].vehicles.find((x) => x.vehicle_id === first.vehicle_id) : undefined;
    if (first && v) send(`EMERGENCY clears ${first.direction}`, clearance(id, v, first.direction));
  };

  const clearAll = () =>
    run({
      label: 'Clear all queues',
      run: async () => {
        const jobs = DIRECTIONS.flatMap((d) => junction.queues[d].vehicles.map((v) => ({ d, v })));
        const results = await Promise.all(jobs.map(({ d, v }) => api.sendTelemetry(clearance(id, v, d))));
        return [row(`Cleared ${results.length} queued vehicle(s)`, { status: 200, data: { status: 'accepted' } })];
      },
    });

  /** Demo step 6: the same event_id twice -> second answer is "duplicate". */
  const resendLast = () => {
    const ev = lastEvent.current;
    if (!ev) return;
    run({ label: 'Resend last event (same event_id)', run: async () => [row('Resend last event (same event_id)', await api.sendTelemetry(ev))] });
  };

  /** Demo step 6: CLEARED arrives before its ARRIVED. The queue must never go negative. */
  const clearBeforeArrive = () => {
    const direction: Direction = 'NORTH';
    const vehicle_id = newVehicleId('TRUCK');
    const base = { direction, vehicle_id, vehicle_type: 'TRUCK' as const };
    run({
      label: 'CLEARED before ARRIVED',
      run: async () => {
        const cleared = await api.sendTelemetry(makeEvent(id, { ...base, event_type: 'VEHICLE_CLEARED', sequence_no: 2 }));
        const arrived = await api.sendTelemetry(makeEvent(id, { ...base, event_type: 'VEHICLE_ARRIVED', sequence_no: 1 }));
        return [row('CLEARED (seq 2) first', cleared), row('then late ARRIVED (seq 1)', arrived)];
      },
    });
  };

  const manualGreen = (phase: string) => {
    const duration = Number(durationS);
    run({
      label: `Manual green ${phase}`,
      run: async () => [
        row(
          `Manual green ${phase}`,
          await api.sendCommand(id, {
            type: 'MANUAL_GREEN_REQUEST',
            command_id: newCommandId(),
            phase,
            operator_id: operatorId.trim() || 'operator-1',
            ...(durationS !== '' && Number.isFinite(duration) ? { duration_s: duration } : {}),
          }),
        ),
      ],
    });
  };

  const returnToAutomatic = () =>
    run({
      label: 'Return to automatic',
      run: async () => [
        row(
          'Return to automatic',
          await api.sendCommand(id, { type: 'RETURN_TO_AUTOMATIC', command_id: newCommandId(), operator_id: operatorId.trim() || 'operator-1' }),
        ),
      ],
    });

  const reply = (result: SimResponse) => {
    const delay = Number(delayMs);
    const label = result === 'DELAYED_ACK' ? `Controller DELAYED_ACK ${delay} ms` : `Controller ${result}`;
    run({
      label,
      run: async () => [
        row(label, await api.controllerReply({ junction_id: id, result, ...(result === 'DELAYED_ACK' ? { delay_ms: delay } : {}) })),
      ],
    });
  };

  const setControllerMode = (mode: SimControllerMode) =>
    run({
      label: `Controller mode ${mode}`,
      run: async () => [row(`Controller mode ${mode}`, await api.controllerMode({ junction_id: id, mode }))],
    });

  const phases = junction.config.phases;

  return (
    <div className="sim">
      <fieldset className="group" disabled={busy}>
        <legend>Vehicles</legend>
        <label className="field">
          <span>Vehicle type</span>
          <select value={vehicleType} onChange={(e) => setVehicleType(e.target.value as VehicleType)}>
            {VEHICLE_TYPES.filter((t) => t !== 'EMERGENCY').map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <div className="dir-grid">
          {DIRECTIONS.map((d) => (
            <div key={d} className="dir-row">
              <span className="dir-row__name">{sentenceCase(d)}</span>
              <button type="button" onClick={() => send(`${vehicleType} arrives ${d}`, arrival(id, d, vehicleType))}>
                Arrive
              </button>
              <button type="button" className="btn-quiet" disabled={!oldestIn(junction, d)} onClick={() => clearOldest(d)}>
                Clear oldest
              </button>
            </div>
          ))}
        </div>
      </fieldset>

      <fieldset className="group" disabled={busy}>
        <legend>Emergency</legend>
        <div className="btn-row">
          {DIRECTIONS.map((d) => (
            <button key={d} type="button" className="btn-danger" onClick={() => send(`EMERGENCY arrives ${d}`, arrival(id, d, 'EMERGENCY'))}>
              Emergency {sentenceCase(d)}
            </button>
          ))}
        </div>
        <div className="btn-row">
          <button type="button" className="btn-quiet" disabled={junction.emergency_queue.length === 0} onClick={clearEmergency}>
            Clear first emergency
          </button>
        </div>
      </fieldset>

      <fieldset className="group" disabled={busy}>
        <legend>Operator commands</legend>
        <div className="field-row">
          <label className="field">
            <span>Operator id</span>
            <input value={operatorId} onChange={(e) => setOperatorId(e.target.value)} maxLength={64} />
          </label>
          <label className="field">
            <span>Duration (s)</span>
            <input value={durationS} onChange={(e) => setDurationS(e.target.value)} inputMode="numeric" placeholder="default 120, max 300" />
          </label>
        </div>
        <div className="btn-row">
          {phases.map((p) => (
            <button key={p.id} type="button" onClick={() => manualGreen(p.id)} title={`Request green for ${p.directions.join(' + ')}`}>
              Manual green {p.id}
            </button>
          ))}
          <button type="button" className="btn-quiet" disabled={!canReturn} onClick={returnToAutomatic}>
            Return to automatic
          </button>
        </div>
        {transition ? (
          <p className="hint">Transition in progress: a new manual request will be rejected with 409 until the junction settles.</p>
        ) : null}
      </fieldset>

      <fieldset className="group" disabled={busy}>
        <legend>Simulated controller</legend>
        <div className="seg" role="group" aria-label="Controller mode">
          {SIM_MODES.map((m) => (
            <button
              key={m}
              type="button"
              className={junction.controller_sim.mode === m ? 'seg__on' : ''}
              aria-pressed={junction.controller_sim.mode === m}
              onClick={() => setControllerMode(m)}
            >
              {m.replace('_', ' ')}
            </button>
          ))}
        </div>
        <div className="btn-row">
          <button type="button" className="btn-ok" disabled={nothingToAck || controllerOffline} onClick={() => reply('ACK')}>
            ACK
          </button>
          <button type="button" className="btn-danger" disabled={nothingToAck || controllerOffline} onClick={() => reply('NACK')}>
            NACK
          </button>
          <button type="button" className="btn-danger" disabled={controllerOffline} onClick={() => reply('OFFLINE')}>
            Report OFFLINE
          </button>
        </div>
        <div className="btn-row">
          <button type="button" disabled={nothingToAck || controllerOffline} onClick={() => reply('DELAYED_ACK')}>
            Delayed ACK
          </button>
          <label className="field field--inline">
            <span>after (ms)</span>
            <input value={delayMs} onChange={(e) => setDelayMs(e.target.value)} inputMode="numeric" />
          </label>
        </div>
        <p className="hint">
          {controllerOffline
            ? 'Controller is OFFLINE: it cannot reply. Switch the mode back to continue.'
            : nothingToAck
              ? 'Nothing is awaiting a controller reply right now.'
              : 'Delays above the ack timeout (3000 ms) end in DEGRADED. Use mode MANUAL to hold replies.'}
        </p>
      </fieldset>

      <fieldset className="group" disabled={busy}>
        <legend>Edge cases</legend>
        <div className="btn-row">
          <button type="button" disabled={!hasLast} onClick={resendLast}>
            Resend last event (duplicate)
          </button>
          <button type="button" onClick={clearBeforeArrive}>
            CLEARED before ARRIVED
          </button>
          <button type="button" className="btn-quiet" disabled={junction.queue_total === 0} onClick={clearAll}>
            Clear all queues
          </button>
        </div>
      </fieldset>

      <div className="group">
        <h3 className="subhead">Responses {busy ? <span className="muted small">sending…</span> : null}</h3>
        <ResultList rows={rows} />
      </div>
    </div>
  );
}
