import { useState } from 'react';
import { api } from '../api/client';
import {
  DIRECTIONS,
  VEHICLE_TYPES,
  type Direction,
  type JunctionView,
  type SimControllerMode,
  type SimResponse,
  type VehicleType,
} from '../api/types';
import { row, useActionRunner } from '../hooks/useActionRunner';
import { TRAFFIC_INTERVAL_MS, useTrafficSimulation } from '../hooks/useTrafficSimulation';
import { arrival, clearance, newCommandId } from '../lib/events';
import { ResultList } from './ResultList';

const OPERATOR_ID = 'operator-1';
const DELAYED_ACK_MS = 5000;
const SIM_MODES: SimControllerMode[] = ['AUTO_ACK', 'MANUAL', 'OFFLINE'];
const TYPE_LABEL: Record<VehicleType, string> = {
  TRUCK: 'Truck',
  FORKLIFT: 'Forklift',
  EMPLOYEE_VEHICLE: 'Employee vehicle',
  EMERGENCY: 'Emergency vehicle',
};
const sentenceCase = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();

/**
 * Operator Control & Simulation (brief §4.2): vehicle arrivals/clearances (incl. emergency),
 * manual overrides, controller replies. Every button maps to a brief line; nothing else is here.
 * The panel's buttons are disabled while one of its requests is in flight.
 */
export function SimulationPanel({ junction, paused = false }: { junction: JunctionView; paused?: boolean }) {
  const { run, busy, rows } = useActionRunner();
  const [vehicleType, setVehicleType] = useState<VehicleType>('TRUCK');
  // Off by default so the demo script behaves as written. Resets when the junction changes
  // (the panel is keyed by junction id) and pauses while the backend is offline.
  const [simulateTraffic, setSimulateTraffic] = useState(false);
  const traffic = useTrafficSimulation(junction, simulateTraffic, paused);

  const id = junction.id;
  // Brief §4.4: disabled button states during transitions.
  const transition = junction.stage !== 'GREEN' || junction.pending_command !== null;
  const controllerOffline = junction.controller_sim.mode === 'OFFLINE';
  const noPending = junction.pending_command === null;

  const oldestOfType = (d: Direction) => junction.queues[d].vehicles.find((v) => v.vehicle_type === vehicleType);

  const sendJob = (label: string, send: () => ReturnType<typeof api.sendTelemetry> | ReturnType<typeof api.sendCommand> | ReturnType<typeof api.controllerReply>) =>
    run({ label, run: async () => [row(label, await send())] });

  const arrive = (d: Direction) => sendJob(`${TYPE_LABEL[vehicleType]} arrives ${d}`, () => api.sendTelemetry(arrival(id, d, vehicleType)));

  const clear = (d: Direction) => {
    const v = oldestOfType(d);
    if (v) sendJob(`${TYPE_LABEL[v.vehicle_type]} clears ${d}`, () => api.sendTelemetry(clearance(id, v, d)));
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
            text: `${cleared} of ${queued.length} queued vehicle(s) cleared via VEHICLE_CLEARED events`,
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

  const setControllerMode = (mode: SimControllerMode) =>
    run({ label: `Controller mode ${mode}`, run: async () => [row(`Controller mode ${mode}`, await api.controllerMode({ junction_id: id, mode }))] });

  const manualTitle = transition
    ? 'Disabled during a transition (yellow, all-red, or waiting for the controller ACK)'
    : undefined;
  const replyTitle = controllerOffline ? 'The controller is OFFLINE and cannot reply' : noPending ? 'Nothing is waiting for a controller reply' : undefined;

  return (
    <div className="sim">
      <fieldset className="group" disabled={busy}>
        <legend>Vehicles</legend>
        <label className="field">
          <span>Vehicle type</span>
          <select value={vehicleType} onChange={(e) => setVehicleType(e.target.value as VehicleType)}>
            {VEHICLE_TYPES.map((t) => (
              <option key={t} value={t}>
                {TYPE_LABEL[t]}
              </option>
            ))}
          </select>
        </label>
        <div className="dir-grid">
          {DIRECTIONS.map((d) => (
            <div key={d} className="dir-row">
              <span className="dir-row__name">{sentenceCase(d)}</span>
              <button type="button" className={vehicleType === 'EMERGENCY' ? 'btn-danger' : ''} onClick={() => arrive(d)}>
                Arrive
              </button>
              <button
                type="button"
                className={oldestOfType(d) && junction.actual_signals[d] === 'RED' ? 'btn-warn' : 'btn-quiet'}
                disabled={!oldestOfType(d)}
                title={
                  !oldestOfType(d)
                    ? `No ${TYPE_LABEL[vehicleType].toLowerCase()} queued at ${d}`
                    : junction.actual_signals[d] === 'RED'
                      ? 'Reports the vehicle leaving on red (red-light run)'
                      : 'Reports the vehicle as gone past the stop line'
                }
                onClick={() => clear(d)}
              >
                Clear
              </button>
            </div>
          ))}
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn-quiet"
            disabled={junction.queue_total === 0}
            title="Sends a VEHICLE_CLEARED event for every queued vehicle (audited like real telemetry)"
            onClick={clearAll}
          >
            Clear all queues ({junction.queue_total})
          </button>
        </div>
        <label className="toggle">
          <input type="checkbox" checked={simulateTraffic} onChange={(e) => setSimulateTraffic(e.target.checked)} />
          <span>Simulate traffic</span>
        </label>
        <p className="hint hint--plain">
          Acts as the stop-line sensors: every {TRAFFIC_INTERVAL_MS / 1000} s, the front vehicle on each approach whose ACTUAL
          light is green drives through (a normal VEHICLE_CLEARED event). Clear on a red approach reports a red-light run.
          {simulateTraffic ? ` ${traffic.cleared} vehicle(s) driven through so far.` : ''}
          {simulateTraffic && paused ? ' Paused while the backend is offline.' : ''}
          {simulateTraffic && traffic.lastError ? ` Last error: ${traffic.lastError}.` : ''}
        </p>
      </fieldset>

      <fieldset className="group" disabled={busy}>
        <legend>Operator ({OPERATOR_ID})</legend>
        <div className="btn-row">
          {junction.config.phases.map((p) => (
            <button key={p.id} type="button" disabled={transition} title={manualTitle ?? `Green for ${p.directions.join(' + ')}, 120 s`} onClick={() => manualGreen(p.id)}>
              Manual green {p.id}
            </button>
          ))}
          <button type="button" className="btn-quiet" disabled={junction.mode === 'AUTOMATIC'} onClick={returnToAutomatic}>
            Return to automatic
          </button>
        </div>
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
        <div className="btn-row" title={replyTitle}>
          <button type="button" className="btn-ok" disabled={noPending || controllerOffline} onClick={() => reply('ACK', 'Controller ACK')}>
            ACK
          </button>
          <button type="button" className="btn-danger" disabled={noPending || controllerOffline} onClick={() => reply('NACK', 'Controller NACK')}>
            NACK
          </button>
          <button type="button" className="btn-danger" disabled={controllerOffline} onClick={() => reply('OFFLINE', 'Controller OFFLINE')}>
            OFFLINE
          </button>
          <button type="button" disabled={noPending || controllerOffline} onClick={() => reply('DELAYED_ACK', `Controller ACK after ${DELAYED_ACK_MS / 1000} s`)}>
            Delayed ACK 5 s
          </button>
          <button type="button" className="btn-danger" disabled={noPending || controllerOffline} onClick={() => reply('DIVERGE', 'Controller DIVERGE')}>
            Diverge
          </button>
        </div>
        <p className="hint">
          {controllerOffline
            ? 'OFFLINE: the controller cannot reply. Switch to AUTO ACK or MANUAL to continue.'
            : junction.controller_sim.mode === 'AUTO_ACK'
              ? 'AUTO ACK confirms every command after 0.3 s. Choose MANUAL to answer commands yourself.'
              : noPending
                ? 'MANUAL: waiting for the next command to answer.'
                : 'MANUAL: answer the pending command. No reply within 3 s means DEGRADED. Diverge = ACK with different lamps.'}
        </p>
      </fieldset>

      <div className="group group--plain">
        <h3 className="subhead">Last responses {busy ? <span className="muted small">sending…</span> : null}</h3>
        <ResultList rows={rows} />
      </div>
    </div>
  );
}
