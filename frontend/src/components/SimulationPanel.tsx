import { useState } from 'react';
import { api } from '../api/client';
import { DIRECTIONS, type Direction, type JunctionView, type SimControllerMode, type SimResponse, type VehicleType } from '../api/types';
import { row, useActionRunner } from '../hooks/useActionRunner';
import { TRAFFIC_INTERVAL_MS, useTrafficSimulation } from '../hooks/useTrafficSimulation';
import { arrival, clearance, newCommandId } from '../lib/events';
import { ResultList } from './ResultList';
import { VEHICLE_LABEL, VEHICLE_ORDER, VehicleGuide, VehicleIcon } from './VehicleIcon';

const OPERATOR_ID = 'operator-1';
const DELAYED_ACK_MS = 5000;
const SIM_MODES: { mode: SimControllerMode; label: string }[] = [
  { mode: 'AUTO_ACK', label: 'Auto ACK' },
  { mode: 'MANUAL', label: 'Manual' },
  { mode: 'OFFLINE', label: 'Offline' },
];
const dirName = (d: Direction) => d.charAt(0) + d.slice(1).toLowerCase();

/**
 * Operator Control & Simulation (brief §4.2): vehicle arrivals/clearances (incl. emergency),
 * manual overrides, controller replies. Every button maps to a brief line; nothing else is here.
 * The panel's buttons are disabled while one of its requests is in flight.
 */
export function SimulationPanel({ junction, paused = false }: { junction: JunctionView; paused?: boolean }) {
  const { run, busy, rows } = useActionRunner();
  // Off by default so the demo script behaves as written. Resets when the junction changes
  // (the panel is keyed by junction id) and pauses while the backend is offline.
  const [simulateTraffic, setSimulateTraffic] = useState(false);
  const traffic = useTrafficSimulation(junction, simulateTraffic, paused);

  const id = junction.id;
  // Brief §4.4: disabled button states during transitions. Manual green is also refused (409) while
  // an emergency has priority or the junction is faulted, so it is disabled then too, with the reason.
  const transition = junction.stage !== 'GREEN' || junction.pending_command !== null;
  const emergency = junction.mode === 'EMERGENCY';
  const faulted = junction.mode === 'DEGRADED' || junction.mode === 'FAIL_SAFE';
  const manualBlocked = transition || emergency || faulted;
  const manualNote = emergency
    ? 'Unavailable while an emergency vehicle has priority. Clear the emergency vehicles, or turn on Simulate traffic, to continue.'
    : faulted
      ? 'Unavailable while the junction is in a fault. Recover first: the controller confirms all-red, then Return to automatic.'
      : transition
        ? 'Manual green is unavailable while the lights are changing. It comes back once the junction settles on a green.'
        : `Manual green holds that phase green for 120 s, acting as ${OPERATOR_ID}. An emergency vehicle cancels it.`;
  const controllerOffline = junction.controller_sim.mode === 'OFFLINE';
  const noPending = junction.pending_command === null;

  const sendJob = (label: string, send: () => ReturnType<typeof api.sendTelemetry> | ReturnType<typeof api.sendCommand> | ReturnType<typeof api.controllerReply>) =>
    run({ label, run: async () => [row(label, await send())] });

  const arrive = (d: Direction, type: VehicleType) =>
    sendJob(`${VEHICLE_LABEL[type]} arrives ${dirName(d)}`, () => api.sendTelemetry(arrival(id, d, type)));

  /** Clears the front vehicle of the approach, whatever its type. */
  const clear = (d: Direction) => {
    const v = junction.queues[d].vehicles[0];
    if (v) sendJob(`${VEHICLE_LABEL[v.vehicle_type]} clears ${dirName(d)}`, () => api.sendTelemetry(clearance(id, v, d)));
  };

  /**
   * Clears every queued vehicle by sending a normal VEHICLE_CLEARED event for each one, through the
   * same validation, dedup, mailbox and audit as real telemetry. No state is reset directly and no
   * history is removed; clearing the last emergency vehicle ends EMERGENCY by the normal rule.
   */
  const clearAll = () =>
    run({
      label: 'Clear all queues',
      run: async () => {
        const queued = DIRECTIONS.flatMap((d) => junction.queues[d].vehicles.map((v) => ({ d, v })));
        const results = await Promise.all(queued.map(({ d, v }) => api.sendTelemetry(clearance(id, v, d))));
        const cleared = results.filter((r) => r.data.status === 'accepted').length;
        return [
          {
            ...row('Clear all queues', { status: 202, data: { status: 'accepted' } }),
            text: `${cleared} of ${queued.length} queued vehicles cleared`,
          },
        ];
      },
    });

  const manualGreen = (phase: string) =>
    sendJob(`Manual green ${phase}`, () =>
      api.sendCommand(id, { type: 'MANUAL_GREEN_REQUEST', command_id: newCommandId(), phase, operator_id: OPERATOR_ID }),
    );

  const returnToAutomatic = () =>
    sendJob('Return to automatic', () =>
      api.sendCommand(id, { type: 'RETURN_TO_AUTOMATIC', command_id: newCommandId(), operator_id: OPERATOR_ID }),
    );

  const reply = (result: SimResponse, label: string) =>
    sendJob(label, () =>
      api.controllerReply({ junction_id: id, result, ...(result === 'DELAYED_ACK' ? { delay_ms: DELAYED_ACK_MS } : {}) }),
    );

  const setControllerMode = (mode: SimControllerMode, label: string) =>
    run({ label: `Controller mode: ${label}`, run: async () => [row(`Controller mode: ${label}`, await api.controllerMode({ junction_id: id, mode }))] });

  const anyRedWithQueue = DIRECTIONS.some((d) => junction.actual_signals[d] === 'RED' && junction.queues[d].count > 0);

  return (
    <div className="sim">
      <fieldset className="group" disabled={busy}>
        <legend>Vehicles</legend>
        <VehicleGuide />
        <div className="vgrid" role="group" aria-label="Vehicle arrivals and clearances">
          {DIRECTIONS.map((d) => {
            const front = junction.queues[d].vehicles[0];
            const onRed = front !== undefined && junction.actual_signals[d] === 'RED';
            return (
              <div key={d} className="vgrid__row">
                <span className="vgrid__dir">{dirName(d)}</span>
                <span className="vgrid__arrive">
                  {VEHICLE_ORDER.map((t) => (
                    <button
                      key={t}
                      type="button"
                      className={`icon-btn ${t === 'EMERGENCY' ? 'icon-btn--emergency' : ''}`}
                      aria-label={`${VEHICLE_LABEL[t]} arrives ${dirName(d)}`}
                      title={`${VEHICLE_LABEL[t]} arrives ${dirName(d)}`}
                      onClick={() => arrive(d, t)}
                    >
                      <VehicleIcon type={t} size={20} />
                    </button>
                  ))}
                </span>
                <button
                  type="button"
                  className={onRed ? 'btn-warn' : 'btn-quiet'}
                  disabled={!front}
                  aria-label={front ? `Clear the front vehicle at ${dirName(d)}` : `Nothing queued at ${dirName(d)}`}
                  title={
                    !front
                      ? `Nothing queued at ${dirName(d)}`
                      : onRed
                        ? `${VEHICLE_LABEL[front.vehicle_type]} leaves on red (red-light run)`
                        : `${VEHICLE_LABEL[front.vehicle_type]} drives through`
                  }
                  onClick={() => clear(d)}
                >
                  Clear
                </button>
              </div>
            );
          })}
        </div>
        <p className="hint">
          An icon adds that vehicle to the queue. Clear reports the front vehicle as gone past the stop line
          {anyRedWithQueue ? '; amber means its light is red, so it counts as a red-light run.' : '.'}
        </p>
        <div className="btn-row">
          <button type="button" className="btn-quiet" disabled={junction.queue_total === 0} onClick={clearAll}>
            Clear all queues ({junction.queue_total})
          </button>
          <label className="toggle">
            <input type="checkbox" checked={simulateTraffic} onChange={(e) => setSimulateTraffic(e.target.checked)} />
            <span>Simulate traffic</span>
          </label>
        </div>
        <p className="hint">
          Simulate traffic plays the stop-line sensors: every {TRAFFIC_INTERVAL_MS / 1000} s the front vehicle on each approach with a
          confirmed green drives through.
          {simulateTraffic ? ` ${traffic.cleared} driven through so far.` : ''}
          {simulateTraffic && paused ? ' Paused while the backend is offline.' : ''}
          {simulateTraffic && traffic.lastError ? ` Last error: ${traffic.lastError}.` : ''}
        </p>
      </fieldset>

      <fieldset className="group" disabled={busy}>
        <legend>Operator</legend>
        <div className="btn-row">
          {junction.config.phases.map((p) => (
            <button key={p.id} type="button" disabled={manualBlocked} onClick={() => manualGreen(p.id)}>
              Manual green {p.id}
            </button>
          ))}
          <button type="button" className="btn-quiet" disabled={junction.mode === 'AUTOMATIC'} onClick={returnToAutomatic}>
            Return to automatic
          </button>
        </div>
        <p className="hint">{manualNote}</p>
      </fieldset>

      <fieldset className="group" disabled={busy}>
        <legend>Controller (simulation)</legend>
        <div className="seg" role="group" aria-label="Controller mode">
          {SIM_MODES.map(({ mode, label }) => (
            <button
              key={mode}
              type="button"
              className={junction.controller_sim.mode === mode ? 'seg__on' : ''}
              aria-pressed={junction.controller_sim.mode === mode}
              onClick={() => setControllerMode(mode, label)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="btn-row">
          <button type="button" disabled={noPending || controllerOffline} onClick={() => reply('ACK', 'Controller ACK')}>
            ACK
          </button>
          <button type="button" className="btn-fault" disabled={noPending || controllerOffline} onClick={() => reply('NACK', 'Controller NACK')}>
            NACK
          </button>
          <button type="button" className="btn-fault" disabled={controllerOffline} onClick={() => reply('OFFLINE', 'Controller OFFLINE')}>
            Offline
          </button>
          <button type="button" disabled={noPending || controllerOffline} onClick={() => reply('DELAYED_ACK', `Controller ACK after ${DELAYED_ACK_MS / 1000} s`)}>
            Delayed ACK 5 s
          </button>
          <button type="button" className="btn-fault" disabled={noPending || controllerOffline} onClick={() => reply('DIVERGE', 'Controller DIVERGE')}>
            Diverge
          </button>
        </div>
        <p className="hint">
          {controllerOffline
            ? 'The controller is offline and cannot reply. Switch to Auto ACK or Manual to continue.'
            : junction.controller_sim.mode === 'AUTO_ACK'
              ? 'Auto ACK confirms every command after 0.3 s. Choose Manual to answer commands yourself.'
              : noPending
                ? 'Manual: the next command will wait here for your reply.'
                : 'Manual: a command is waiting. No reply within 3 s puts the junction in DEGRADED. Diverge confirms it with different lamps.'}
        </p>
      </fieldset>

      <div className="group group--plain">
        <h3 className="subhead">Last responses {busy ? <span className="muted small">sending…</span> : null}</h3>
        <ResultList rows={rows} empty="Press any button above. The server's answer appears here." />
      </div>
    </div>
  );
}
