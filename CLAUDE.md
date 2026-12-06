# CLAUDE.md — Factory Traffic & Bay Interlock System

CSI Smart Tech backend intern assessment (V3). The brief is in
`Factory_Traffic_Bay_Interlock_Assessment.docx.pdf`; this file holds the decisions made from it.
**Deadline: 2026-12-07 12:00.** Partial submissions are accepted, so build a correct and safe core
first, then widen it. Work through `to-do.md` in order and tick boxes as you finish them.

Graders look at, in order: **safety invariants → data consistency/concurrency → clean
architecture → README quality → dashboard.** If a choice comes down to a feature versus safety
and correctness, choose safety and correctness.

---

## Stack (decided, don't re-litigate)

| Layer | Choice |
|---|---|
| Language | TypeScript everywhere (strict mode) |
| Backend | Node 22 + Express 5 + zod (validation) |
| DB | SQLite via `better-sqlite3` (sync, so transactions are simple). Fallback if it won't install on Windows: built-in `node:sqlite` |
| Tests | vitest (domain tests run with no HTTP and no DB) |
| Frontend | Vite + React + TypeScript + TanStack Query; plain CSS or CSS modules |
| Realtime | SSE (`GET /api/junctions/:id/stream`), with 1s polling as the fallback |
| API docs | `docs/api.http` (VS Code REST Client) + Postman collection `docs/postman_collection.json` |
| Dev runner | root `package.json` with `concurrently` → `npm run dev` starts both |

Installed versions (Phase 0): TypeScript 7, Express 5.3, zod 4 (use the v4 API, e.g.
`z.iso.datetime()`, `error.issues`), better-sqlite3 13 (confirmed working on this Windows box),
vitest 5, Vite 8, React 19, TanStack Query 5. Backend is ESM (`"type": "module"`, NodeNext), so
relative imports need the `.js` extension.

## Repo layout

```
backend/
  src/
    domain/          # PURE. No express, no sqlite, no Date.now(), no setTimeout.
      types.ts       # Direction, Phase, Signal, Mode, VehicleType, JunctionState, events, effects
      invariants.ts  # assertSafeSignals(), assertLegalTransition()
      scheduler.ts   # scorePhase(), chooseNextPhase(), the documented formula
      reducer.ts     # reduce(state, input, now) => { state, effects[] }
      telemetry.ts   # applyVehicleEvent(): dedup/out-of-order/queue logic
      config.ts      # default timings + JunctionConfig validation
    app/
      junctionActor.ts   # per-junction serial mailbox; runs reducer, persists, executes effects
      engineRegistry.ts  # Map<junctionId, JunctionActor>; boot/recovery; tick loop
    infra/
      db.ts              # better-sqlite3 setup + migrations
      repo.ts            # load/save junction state, queue, processed events, audit
      controller/
        SignalController.ts      # interface (adapter port)
        SimulatedController.ts   # AUTO_ACK / MANUAL / OFFLINE behaviour, delayed acks
    http/
      server.ts, routes/*.ts, schemas.ts (zod), sse.ts, errors.ts
    index.ts
  test/              # vitest: domain/*.test.ts, app/concurrency.test.ts
  data/              # interlock.db (gitignored)
frontend/
  src/ api/, hooks/, components/, App.tsx
docs/ api.http, postman_collection.json
README.md  CLAUDE.md  to-do.md
```

## Commands

```
npm install            # root (installs workspaces)
npm run dev            # backend :3001 + frontend :5173 (Vite proxies /api → 3001)
npm test               # backend vitest
npm run build          # type-check + build both
```
(Update this section if scripts change.)

---

## Architecture rules (non-negotiable)

1. **The domain is pure.** `reduce(state, input, now)` returns a new state plus a list of effects.
   Time is passed in as `now`. Domain code never imports express, sqlite, or fs, and never calls
   timers. Every safety rule must be unit-testable through `reduce` alone.
2. **Effects are data.** The reducer emits `SEND_CONTROLLER_COMMAND`, `AUDIT`, and `BROADCAST`
   effects, and the actor executes them. Order: persist state + audit rows in **one SQLite
   transaction** (write-ahead), *then* send the controller commands, *then* broadcast over SSE.
3. **Concurrency = per-junction actor.** Every mutation (telemetry, operator command, controller
   ack, tick) goes through `actor.enqueue(input)`, a promise-chained FIFO mailbox. Only one input
   per junction runs at a time and each runs to completion. HTTP handlers `await` the result. As a
   second safeguard, the `junctions` table has a `version` column and saves use
   `WHERE version = ?` (optimistic check, so a lost update throws).
4. **No blocking sleep anywhere.** Timing is driven by deadlines stored in state
   (`stage_deadline`, `ack_deadline`, `manual_expires_at`), plus a 250 ms `TICK` input per
   junction from `setInterval`. Because deadlines are persisted, they survive a restart.
5. **No hardcoded Junction A.** Everything is keyed by `junction_id`. `junction-a` is only seeded
   on first boot when the DB is empty. The UI lists junctions from the API.
6. **Clients send intents, never signal states.** No endpoint accepts `GREEN`/`RED` for a
   direction. Commands are `MANUAL_GREEN_REQUEST { phase }` and `RETURN_TO_AUTOMATIC`.
7. **The audit log is append-only.** Add SQLite triggers that `RAISE(ABORT)` on UPDATE/DELETE of
   `audit_log`. Every state change writes an audit row with `event_type`, `direction`, `mode`,
   `payload`, and `ts`.

## Domain model

- Directions: `NORTH | SOUTH | EAST | WEST`. Phases come from config, defaulting to
  `NS = [NORTH, SOUTH]` and `EW = [EAST, WEST]`. Phases conflict pairwise. The brief's wording
  "NORTH+SOUTH and EAST+WEST never GREEN simultaneously" is read as **NS phase vs EW phase**;
  record this in the README Assumptions.
- Signal per direction: `GREEN | YELLOW | RED`. `actual_signals` can also be `UNKNOWN` (after boot
  or once the controller is OFFLINE).
- Modes: `AUTOMATIC | MANUAL | EMERGENCY | DEGRADED | FAIL_SAFE`.
- Stage machine: `GREEN(phase) → YELLOW(phase) [5s] → ALL_RED [2s] → GREEN(next_phase)`.
  `yellow_ms` must be ≥ 5000 and `all_red_ms` ≥ 2000, and config validation rejects lower values.
  `min_green_ms` defaults to 10000 and `max_green_ms` to 60000.
- **Desired vs actual:** every stage change sets `desired_signals` and records
  `pending_command { command_id, signals, sent_at, ack_deadline (sent_at + 3000ms) }`.
  `actual_signals` changes **only on ACK** of that command_id. The stage timer (5s yellow, 2s
  all-red) starts **when the ACK arrives**, not when the command is sent, which is the safer reading.
  - NACK or ack timeout → `DEGRADED`: desired = ALL_RED, command sent, scheduling halts.
  - OFFLINE → `FAIL_SAFE`: desired = ALL_RED and actual = UNKNOWN.
  - Leaving DEGRADED/FAIL_SAFE requires actual == ALL_RED confirmed by ACK **and** an operator
    `RETURN_TO_AUTOMATIC`. There is no automatic recovery.
  - Late ACKs for old command_ids are ignored and audited as `STALE_ACK`.
- `invariants.ts` runs before **every** controller command is emitted:
  `assertSafeSignals` (no two conflicting phases with any green) and
  `assertLegalTransition` (GREEN→YELLOW→RED only, and RED→GREEN only from ALL_RED). If either
  fails, the reducer switches to FAIL_SAFE instead of sending the command.

## Telemetry (`POST /api/telemetry/events`)

Payload: `{ event_id, junction_id, direction, event_type: VEHICLE_ARRIVED|VEHICLE_CLEARED,
vehicle_id, vehicle_type: EMERGENCY|TRUCK|FORKLIFT|EMPLOYEE_VEHICLE, sequence_no, timestamp }`.
`junction_id` and `direction` are **not in the brief** but are needed; record that in the
Assumptions. Accept one event or an array.

- zod validation → 400 with field errors. Unknown junction → 404.
- **Dedup:** `processed_events(event_id PRIMARY KEY)`. A duplicate returns 200
  `{ status: "duplicate" }` with no state change. The insert happens in the same transaction as
  the state change.
- **Queues are sets of vehicle_ids per direction, not counters**, so the count can't go below 0.
- **Out-of-order:** keep `last_seq` per `(junction, vehicle_id)`. An event whose sequence_no is ≤
  last_seq for that vehicle is ignored and audited as `OUT_OF_ORDER_IGNORED`. A CLEARED event for
  a vehicle not in the queue leaves a tombstone `(vehicle_id, seq)`, so a later ARRIVED with a
  lower seq is ignored.
- Each queued vehicle stores `vehicle_type` and `arrived_at` for scoring.

## Scheduling formula (document in the README exactly as implemented)

```
score(phase) = W_Q * queue_count(phase)
             + Σ priority(v)            TRUCK=3, FORKLIFT=2, EMPLOYEE_VEHICLE=1
             + W_T * max_wait_s(phase)  W_T = 0.2
             + (max_wait_s(phase) > STARVATION_S ? STARVATION_BONUS : 0)
W_Q = 1, STARVATION_S = 60, STARVATION_BONUS = 1000
```
EMERGENCY does not go through scoring; it triggers preemption. Switch rule, evaluated on each
TICK while in GREEN in AUTOMATIC mode: once `min_green` has elapsed, switch if
`score(other) > score(current) * 1.2`, if the current queue is empty and the other isn't, or if
`max_green` has been exceeded and the other queue is non-empty. Ties go to config phase order, so
results are deterministic.

## Emergency & manual-override policy (implement these, then copy into the README)

- **Emergency arrival** (ARRIVED with vehicle_type EMERGENCY): mode becomes EMERGENCY and the
  target is the phase containing that direction. If the target is already GREEN, hold it. If the
  other phase is GREEN, go YELLOW → ALL_RED → GREEN(target) and **ignore min_green**. If the
  junction is already mid-clearance, **retarget next_phase**; clearance is never skipped.
  Emergencies in conflicting directions are served FIFO by arrival. When the last emergency
  CLEARS → AUTOMATIC.
- **Emergency during MANUAL:** the emergency wins. The manual override is **cancelled** (not
  resumed) and audited `MANUAL_CANCELLED_BY_EMERGENCY`. After the emergency → AUTOMATIC.
- **Emergency during DEGRADED/FAIL_SAFE:** stay ALL_RED (signals can't be trusted), audit
  `EMERGENCY_DURING_FAULT`, and show a UI alert. No preemption.
- **MANUAL_GREEN_REQUEST** `{ command_id?, phase, operator_id, duration_s (default 120, max 300) }`:
  - Rejected with 409 in EMERGENCY, DEGRADED, or FAIL_SAFE.
  - Rejected with 409 `TRANSITION_IN_PROGRESS` while YELLOW/ALL_RED or awaiting ACK. This is how
    conflicting operator commands are handled: one wins, the other gets a clear 409.
  - Once stable, a newer request from any operator replaces the old one (last-writer-wins) and is
    audited with both operator_ids.
  - Expires at `manual_expires_at` → AUTOMATIC, audited `MANUAL_EXPIRED`.
  - Idempotent by `command_id`: a repeat returns the original result.
- **RETURN_TO_AUTOMATIC:** MANUAL → AUTOMATIC. From DEGRADED/FAIL_SAFE it only succeeds when
  actual is a confirmed ALL_RED; otherwise 409.

## HTTP API

```
GET    /api/health
GET    /api/junctions                         list
POST   /api/junctions                         create { id, name, phases?, timings? }
GET    /api/junctions/:id                     snapshot (mode, stage, desired/actual, queues, pending cmd, controller status)
GET    /api/junctions/:id/stream              SSE snapshots
POST   /api/junctions/:id/commands            MANUAL_GREEN_REQUEST | RETURN_TO_AUTOMATIC
GET    /api/junctions/:id/history             ?event_type=&direction=&mode=&from=&to=&limit=&cursor=
POST   /api/telemetry/events                  single or array
POST   /api/controller/ack                    { junction_id, command_id?, result: ACK|NACK|OFFLINE|DELAYED_ACK, delay_ms? }
POST   /api/controller/mode                   { junction_id, mode: AUTO_ACK|MANUAL|OFFLINE }
```
Error shape: `{ error: { code, message, details? } }`. Status codes: 400 validation, 404 unknown,
409 state conflict, 503 junction FAIL_SAFE where relevant.

`SimulatedController`: `AUTO_ACK` (default) acks after 300 ms through the actor mailbox.
`MANUAL` waits for `/api/controller/ack`. `OFFLINE` never acks. `DELAYED_ACK` schedules the ack
after `delay_ms`, so a delay over 3000 ms shows the timeout leading to DEGRADED.

## Persistence & crash recovery

Tables: `junctions(id, name, config_json, state_json, version, updated_at)`,
`queue_vehicles`, `vehicle_seq`, `processed_events`, `processed_commands`, `audit_log`.
State is saved after every input in a single transaction.

On boot, load every junction. If `pending_command` exists, the stage is YELLOW/ALL_RED, or
actual != desired, the system **does not trust the controller**: set actual = UNKNOWN,
desired = ALL_RED, send ALL_RED, wait for the ACK, then resume (AUTOMATIC from ALL_RED, or keep
EMERGENCY if an emergency vehicle is still queued). A stable GREEN with no pending command is
also re-asserted through ALL_RED: it costs 7 s and is always safe. Audit `RECOVERED_AFTER_RESTART`.

## Frontend (Operator Console)

Components: `JunctionSelector` + `CreateJunctionForm`, `IntersectionView` (SVG cross, each
approach shows a **desired** and an **actual** light side by side, plus a queue badge),
`StatusPanel` (mode, stage, countdown, controller status, pending command),
`SimulationPanel` (arrive/clear per direction and type, emergency, manual green NS/EW, return to
auto, controller ACK/NACK/OFFLINE/delayed, controller mode), `StressTestButton`, `AuditLog`
(filters: event_type, direction, mode), `ErrorBanner` (backend offline / 409 messages).
Buttons disable while a request is in flight or a transition is running. A lost SSE connection
shows an "offline, retrying" banner and falls back to polling.

**Stress test button** fires these with `Promise.all` in the same tick: TRUCK arrives NORTH,
FORKLIFT arrives EAST, EMERGENCY arrives EAST, MANUAL_GREEN_REQUEST NS, and the TRUCK event resent
with the same event_id. It shows each response inline. Expected: the duplicate is deduped, the
emergency wins, and manual gets 409 or is cancelled. The audit log shows a clean serial order.

## Tests that must exist (backend/test)

- Conflicting greens are impossible: a property-style loop of random inputs × 1000 asserts
  `assertSafeSignals` after every reduce.
- No GREEN→GREEN; yellow ≥ 5s and all-red ≥ 2s measured from ACK.
- Dedup by event_id; out-of-order seq is ignored; a CLEAR before ARRIVE never goes negative.
- Emergency preempts from the other phase's GREEN; retargets mid-clearance; cancels manual.
- NACK/timeout → DEGRADED, OFFLINE → FAIL_SAFE, stale ACK ignored.
- Manual expiry; 409 during transition.
- Concurrency: 200 concurrent `enqueue` calls on one actor give consistent queue counts and
  audit rows with no gaps.
- Recovery: save mid-YELLOW, reload, and the junction goes to ALL_RED.

## Domain implementation notes (Phase 1, built)

- Entry point: `reduce(state, input, now)` in `src/domain/reducer.ts`. It returns
  `{ state, effects, outcome, changed }`. It deep-clones the input and mutates only the private
  copy. `changed=false` for idle ticks, so the actor can skip the DB write.
- Inputs: `TELEMETRY`, `OPERATOR_COMMAND`, `CONTROLLER_RESULT` (ACK/NACK/OFFLINE, optional
  `command_id` and `reported_signals`), `TICK`, `RECOVER` ('BOOT' | 'CREATED').
  A new junction = `createJunctionState()` followed by `RECOVER('CREATED')`.
- `outcome.status`: APPLIED | IGNORED | REJECTED, plus a `code`. HTTP mapping for Phase 3:
  REJECTED with UNKNOWN_PHASE / INVALID_DURATION / DIRECTION_NOT_SERVED → 400; other REJECTED
  codes (TRANSITION_IN_PROGRESS, EMERGENCY_ACTIVE, JUNCTION_FAULT, SIGNALS_NOT_CONFIRMED_SAFE) → 409;
  IGNORED → 200 with the code; APPLIED → 202/200.
- `issue()` in the reducer is the only place signals change. Command ids are deterministic:
  `${junction_id}-c${command_seq}`.
- Dedup: the domain ignores any event whose per-vehicle sequence_no isn't newer, so replays are
  no-ops. **Strict event_id dedup must be done by the actor/DB (Phase 2)**, in the same
  transaction as the state save.

## Decisions to copy into README §4 (Assumptions)

- The fault path (NACK, timeout, OFFLINE, divergence, invariant violation) drops **straight to
  ALL_RED without YELLOW**. The brief forbids GREEN→GREEN; a fail-safe drop to all-red can never
  create a conflict, and it is what a hardware conflict monitor does. Normal operation always
  uses the full clearance sequence.
- Escalation: the first NACK/timeout/divergence → DEGRADED. A fault while already DEGRADED (for
  example, the fail-safe ALL_RED itself is not confirmed) → FAIL_SAFE. OFFLINE or an unsafe
  reported state → FAIL_SAFE straight away. In FAIL_SAFE, ALL_RED is re-sent every
  ack_timeout_ms until confirmed.
- After a restart, if the controller doesn't confirm the recovery ALL_RED within ack_timeout,
  the junction goes DEGRADED.
- Wait time uses the **server receive time**, not the sensor timestamp, so clock skew can't
  affect scoring. The sensor timestamp is kept for audit.
- A second ARRIVED for a vehicle that's already queued is ignored. Tombstones for cleared
  vehicles are pruned after 10 min, so a very late duplicate after that would be accepted.
- Manual override ignores min_green, as emergencies do. Clearance still always applies.
- The phase model is generic (any number of mutually conflicting phases from config), so a
  T-junction or 3-phase junction works. No pedestrian or left-turn phases.

## Conventions

- Small commits with clear messages after each to-do phase (graders may read the history).
- No `any`. Domain functions are pure and return new objects.
- Timestamps are ISO strings in the API and epoch ms internally.
- Before saying something works, run `npm test` and the typecheck.
- When something is cut or only half-done, add it to README "Implementation Status" right away.
- README must include an honest **AI / Tool Usage** section (Claude Code was used; say for what).

## Out of scope unless everything else is done

MQTT (bonus), auth, Docker, multi-instance deployment (mention in Next Steps: a DB row lock or an
advisory lock per junction would replace the in-process actor).
