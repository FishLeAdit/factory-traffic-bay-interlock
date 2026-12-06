# Factory Traffic & Bay Interlock System

Event-driven backend and Operator Console for the CSI Smart Tech backend intern assessment (V3).
It runs the signals at factory-floor junctions shared by trucks, forklifts, employee vehicles and
emergency vehicles. Junction A is seeded on first boot; more junctions can be created at runtime.

**Live demo:** https://factory-traffic-bay-interlock-kaxd.onrender.com (free hosting: after a quiet
spell the first visit takes about a minute to wake up, and the demo data starts fresh).

- **Backend:** Node 22, TypeScript (strict), Express 5, zod, SQLite (`better-sqlite3`), vitest
- **Frontend:** Vite, React 19, TanStack Query, SSE with a polling fallback
- **Tests:** 152 backend tests (domain, persistence, actor concurrency, crash recovery, HTTP)

## Contents

0. [Quick start](#0-quick-start)
1. [Architecture & Concurrency Strategy](#1-architecture--concurrency-strategy)
2. [Scheduling & State Machine](#2-scheduling--state-machine)
3. [Crash Recovery Protocol](#3-crash-recovery-protocol)
4. [Assumptions / Questions / Requirement Issues](#4-assumptions--questions--requirement-issues)
5. [Implementation Status & Next Steps](#5-implementation-status--next-steps)
6. [AI / Tool Usage](#6-ai--tool-usage)

Also: [Operator Console & demo script](#operator-console--demo-script) · [API reference](#api-reference)

---

## 0. Quick start

Requires **Node.js 22+** and npm. No C++ build tools are needed: `better-sqlite3` ships prebuilt
binaries for Windows, macOS and Linux, and the project's `.npmrc` stops npm from trying to compile
it anyway (an npm quirk when installing from a lockfile).

```bash
npm install     # installs both workspaces (backend, frontend)
npm run dev     # API on http://localhost:3001, Operator Console on http://localhost:5173
```

Open **http://localhost:5173**. Vite proxies `/api` to the backend on port 3001.

| Command | What it does |
|---|---|
| `npm run dev` | Backend (tsx watch) and frontend (Vite) together |
| `npm test` | Backend test suite: 152 vitest tests (domain, persistence, concurrency, recovery, HTTP) |
| `npm run typecheck` | TypeScript check of both workspaces |
| `npm run build` | Type-check and build the backend (`backend/dist`) and the frontend (`frontend/dist`) |
| `npm start` | Run the built app (after `npm run build`): API **and** the Operator Console on http://localhost:3001 |
| `npm run db:reset` | Delete the local database (refuses while the server is running) |
| `npm run docs:postman` | Regenerate `docs/postman_collection.json` from `docs/api.http` |

**Database:** SQLite at `backend/data/interlock.db` (gitignored), created on first start. An empty
database is seeded with `junction-a`. Environment variables: `PORT` (default 3001) and `DB_PATH`.
The console's dev proxy expects the API on 3001.

**Starting over:**
- **"Clear all queues"** in the console sends a normal `VEHICLE_CLEARED` event for every queued
  vehicle. Queues empty and an emergency ends, but the history stays.
- **`npm run db:reset`** (with the server stopped) deletes the database, so the next start seeds a
  fresh `junction-a`. It is a developer tool on purpose: inside the running system the audit log is
  immutable, and no API can delete it.

**Calling the API directly:** [`docs/api.http`](docs/api.http) has one request per endpoint,
including malformed, duplicate and out-of-order cases (VS Code REST Client). The same requests
are in [`docs/postman_collection.json`](docs/postman_collection.json) for Postman.

**Deployment:** live at https://factory-traffic-bay-interlock-kaxd.onrender.com. [`render.yaml`](render.yaml) deploys the app to Render as one web service: the
compiled backend serves both the API and the built console on the same origin, so no proxy or
CORS setup is needed and the live stream works as it does locally. On Render's free plan the
service sleeps after about 15 minutes idle (the first visit then takes about a minute), and its
disk is not persistent, so the demo database starts fresh, with `junction-a` seeded, after a
restart or redeploy.

---

## 1. Architecture & Concurrency Strategy

### Layers

The brief asks for four separated layers. Each one is a folder under `backend/src`, and
dependencies only point downwards or into the domain.

```
 Transport     ┌──────────────────────────────────────────────────┐
               │ http/  Express 5 routes, zod schemas, SSE,       │  intents only: no endpoint
               │        one error handler                         │  accepts a signal colour
               └─────────────────────────┬────────────────────────┘
                                         │ actor.enqueue(input)
 Application   ┌─────────────────────────▼────────────────────────┐
               │ app/   EngineRegistry: one actor per junction,   │
               │        boot + recovery, 250 ms TICK loop         │
               │        JunctionActor: FIFO mailbox               │
               └──────────┬─────────────────────────┬─────────────┘
                          │ reduce(state,input,now) │ persist, then send
               ┌──────────▼───────────┐  ┌──────────▼──────────────────────┐
               │ domain/  (pure)      │  │ infra/                          │
               │ reducer, invariants, │  │ db.ts, repo.ts (SQLite)         │  Persistence
               │ scheduler, telemetry,│  │ controller/SignalController     │  Controller adapter
               │ config, types        │  │ controller/SimulatedController  │
               └──────────────────────┘  └─────────────────────────────────┘
 Domain                                   Infrastructure
```

| Brief layer | Where | Notes |
|---|---|---|
| Transport (REST) | `src/http/` | Validation with zod, `{ error: { code, message, details } }` on every error |
| Domain engine | `src/domain/` | Framework-agnostic; testable without HTTP, DB or a browser |
| Persistence | `src/infra/db.ts`, `src/infra/repo.ts` | SQLite, WAL, `synchronous = FULL`, forward-only migrations |
| Controller adapter | `src/infra/controller/` | `SignalController` port; `SimulatedController` stands in for the PLC |

### The domain is a pure function

The entire junction logic is one function:

```ts
reduce(state, input, now) → { state, effects, outcome, changed }
```

- **Inputs:** `TELEMETRY`, `OPERATOR_COMMAND`, `CONTROLLER_RESULT` (ACK / NACK / OFFLINE),
  `TICK`, `RECOVER`. Everything that can happen to a junction is one of these.
- **Effects are data:** `SEND_CONTROLLER_COMMAND` and `AUDIT`. The reducer never performs I/O;
  the actor executes the effects.
- **Time is a parameter.** The domain never reads the clock or sets a timer. Every timing rule
  (yellow, all-red, min/max green, ACK timeout, manual expiry) is a deadline compared against
  `now`, so every safety rule is unit-testable by passing in times.
- The input state is deep-cloned and never mutated. The same inputs always give the same outputs.
- A test (`test/domain/stateMachine.test.ts`, "Architecture") fails if any file in `src/domain`
  imports express, better-sqlite3, `fs`, `http` or any `node:` module.

### Concurrency: one actor per junction

> Requirement: events arriving milliseconds apart must not corrupt the state machine.

Every mutation for a junction (telemetry, operator command, controller reply, timer tick,
recovery) goes through `JunctionActor.enqueue(input)`. The mailbox is a promise chain: each input
starts only after the previous one has finished, in arrival order. HTTP handlers `await` their
input's result.

For each input, `process()` runs these steps **synchronously**, with no `await` in between, so
nothing else can run on that junction until they are all done:

1. **Idempotency check.** A known `event_id` (telemetry) or `command_id` (operator command)
   returns the original outcome and changes nothing.
2. **`reduce(state, input, now)`.** Pure; no I/O.
3. **One SQLite transaction:** the dedup row, the new state (with an optimistic version check)
   and all audit rows. This is the write-ahead step.
4. **Only after the commit:** send controller commands.
5. **Publish** the new snapshot to SSE subscribers.

Why this is safe for events milliseconds apart:

- **No interleaving.** Two requests that arrive 1 ms apart are queued, not run concurrently. Each
  sees the state left by the one before it, so there is no read-modify-write race to lose.
- **Atomic commits.** State, audit rows and the dedup marker are written in one transaction.
  A crash or error mid-input leaves neither half-applied state nor a lost event.
- **Write-ahead to the controller.** The controller is told about a signal change only after the
  database holds it. The database can never be behind what the lamps were told.
- **Failure leaves memory untouched.** If the commit throws, the in-memory state is not replaced,
  nothing is sent, the event is not marked processed (so the sender can retry), and the mailbox
  carries on with the next input.
- **Second safeguard: optimistic locking.** `junctions.version` is bumped on every save with
  `UPDATE … WHERE version = ?`. A lost update throws `VersionConflictError` (HTTP 409
  `CONCURRENT_MODIFICATION`) and the actor reloads from the database. With one process this
  should never fire; it guards against a second writer.
- **Controller replies and ticks use the same mailbox.** A late ACK cannot race an operator
  command. The tick loop skips a junction whose previous TICK is still queued, so ticks never
  pile up behind slow work.
- **Junctions are independent.** Each has its own actor, state, version and audit sequence, so
  Junction B never waits for Junction A.

`audit_log.seq` is assigned inside the commit transaction, per junction, so it is gap-free and
records the exact order in which the actor processed inputs. The Operator Console's stress-test
button fires five conflicting requests in the same tick; the audit log then shows them in one
clean serial order.

Tests: `test/app/concurrency.test.ts` (200 concurrent enqueues: FIFO order, consistent queues,
DB equals memory, gap-free audit; the stress-test scenario; write-ahead ordering; rollback on a
failed write; version conflict; junction independence) and `test/app/dedup.test.ts`.

### Data consistency: telemetry ingestion (`POST /api/telemetry/events`)

| Rule | How |
|---|---|
| Reject malformed payloads | zod schema → 400 with per-field errors. A batch (array) is validated in full, and every junction id resolved (404), before any event is applied |
| Deduplicate by `event_id` | `processed_events(event_id PRIMARY KEY)`, inserted in the same transaction as the state change. A replay returns 200 `{ status: "duplicate" }`, changes nothing and is audited `TELEMETRY_DUPLICATE_IGNORED`. A replay with a *different* payload is still a duplicate; the audit row records `payload_matches: false` |
| Out-of-order `sequence_no` | `last_seq` is kept per vehicle. An event with `sequence_no ≤ last_seq` is ignored (200, `OUT_OF_ORDER`) and audited `TELEMETRY_OUT_OF_ORDER_IGNORED` |
| Queues never below 0 | Queues are **sets of vehicle ids** per direction, not counters. A CLEARED for a vehicle that isn't queued changes nothing and leaves a tombstone, so a later ARRIVED with a lower `sequence_no` cannot bring it back |
| Duplicate arrival | A second ARRIVED for a vehicle already queued is ignored (`ALREADY_QUEUED`) |
| Clearance on red | A CLEARED means the vehicle passed the stop line. It is always applied, but if that approach's confirmed signal is RED it is audited `VEHICLE_CLEARED_ON_RED` (a possible red-light run). Every clearance records the signal it saw |

---

## 2. Scheduling & State Machine

### Stage machine

```
          ┌──────────────── GREEN(P) ────────────────┐
          │  P GREEN, every other approach RED       │
          │  leaves when the mode's rule picks       │
          │  another phase (see "Who picks")         │
          └───────────────────┬──────────────────────┘
                              │ command YELLOW(P), await ACK
          ┌───────────────────▼──────────────────────┐
          │  YELLOW(P)   ≥ 5 s, counted from the ACK  │
          └───────────────────┬──────────────────────┘
                              │ command ALL_RED, await ACK
          ┌───────────────────▼──────────────────────┐
          │  ALL_RED     ≥ 2 s, counted from the ACK  │
          └───────────────────┬──────────────────────┘
                              │ command GREEN(next phase), await ACK
                              └──────────► GREEN(Q)

  Fault path (any stage): command ALL_RED immediately → DEGRADED or FAIL_SAFE, held there.
```

| Stage | Desired signals | Leaves when | Next |
|---|---|---|---|
| `GREEN(P)` | phase P GREEN, all others RED | the mode's rule picks another phase Q (AUTOMATIC also waits for min green) | `YELLOW(P)`, with `next_phase = Q` |
| `YELLOW(P)` | phase P YELLOW, all others RED | ACK received **and** `yellow_ms` (≥ 5000) elapsed since the ACK | `ALL_RED` |
| `ALL_RED` | every approach RED | ACK received **and** `all_red_ms` (≥ 2000) elapsed since the ACK | `GREEN(next_phase)` |

The stage machine is advanced after every input (usually the 250 ms TICK). **Nothing advances
while a command is unacknowledged.** `GREEN → GREEN` is impossible: the only way into GREEN is
from a confirmed ALL_RED that has lasted at least `all_red_ms`.

### Desired vs actual state

- `issue()` in `reducer.ts` is the **only** code that changes signals. It sets `desired_signals`,
  records `pending_command { command_id, signals, sent_at, ack_deadline }` and emits the command.
- `actual_signals` changes **only** when the controller ACKs that `command_id`. Stage timers start
  at the ACK, not at the send, so the junction always shows at least 5 s of yellow and 2 s of
  all-red as confirmed by the controller.
- Command ids are `${junction_id}-c${n}`. An ACK or NACK for anything other than the pending
  command is ignored and audited `STALE_ACK_IGNORED`.

**Faults**

| Event | Result |
|---|---|
| NACK, ACK timeout (3000 ms), or ACK reporting signals different from the command | `DEGRADED` (or `FAIL_SAFE` if already DEGRADED) |
| Controller OFFLINE, or ACK reporting an unsafe state (conflicting greens) | `FAIL_SAFE` immediately; `actual_signals` becomes `UNKNOWN` |
| A command that would break an invariant | Blocked before it reaches the controller: `INVARIANT_VIOLATION_BLOCKED`, then `FAIL_SAFE` |

Entering a fault mode commands ALL_RED at once, cancels any manual override and stops
scheduling. In FAIL_SAFE, ALL_RED is re-sent every `ack_timeout_ms` until the controller
confirms it. Leaving a fault mode requires **both** a confirmed ALL_RED (`actual` = all RED, no
pending command) **and** an operator `RETURN_TO_AUTOMATIC`. Otherwise the command is rejected
with 409 `SIGNALS_NOT_CONFIRMED_SAFE`. There is no automatic recovery.

### Safety invariants, checked before every command

`src/domain/invariants.ts` runs inside `issue()`, before any command can be emitted:

- **`checkSafeSignals`:** at most one phase may show anything other than RED. YELLOW counts as
  active, so a YELLOW on one axis next to a GREEN on the other is also a violation. Approaches not
  served by any phase must stay RED. This check also runs on every state the controller *reports*.
- **`checkLegalTransition`** (normal commands): no command while one is awaiting ACK;
  GREEN → YELLOW only; YELLOW → RED only; RED never goes straight to YELLOW; GREEN only from a
  confirmed ALL_RED of at least `all_red_ms`; YELLOW ends only after at least `yellow_ms`.

A randomized test (`test/domain/property.test.ts`, 20 seeds × 1000 random inputs) asserts after
every step that the signals are safe and that no clearance was skipped.

### Scoring formula (AUTOMATIC mode)

Exactly as implemented in `src/domain/scheduler.ts`:

```
score(phase) = W_Q × queue_count(phase)
             + Σ priority(v) over vehicles in the phase   TRUCK = 3, FORKLIFT = 2, EMPLOYEE_VEHICLE = 1
             + W_T × max_wait_s(phase)
             + (max_wait_s(phase) > STARVATION_S ? STARVATION_BONUS : 0)
```

| Constant | Value | Meaning |
|---|---|---|
| `W_Q` (`queue_weight`) | 1 | weight per queued vehicle |
| priorities | TRUCK 3, FORKLIFT 2, EMPLOYEE_VEHICLE 1 | the brief's order EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE. EMERGENCY has priority 0 here (it still counts in `queue_count`) because it is served by preemption, and EMERGENCY mode bypasses scoring entirely |
| `W_T` (`wait_weight_per_s`) | 0.2 | per second the oldest vehicle in the phase has waited |
| `STARVATION_S` | 60 | wait after which a phase counts as starving |
| `STARVATION_BONUS` | 1000 | large enough that a starving phase always wins |
| `switch_ratio` | 1.2 | hysteresis: a challenger must beat the current phase by 20 % |

- `queue_count` and `max_wait_s` cover all directions in the phase (NS = NORTH + SOUTH).
- Wait time is measured from the **server's receive time**, not the sensor's timestamp, so a
  skewed sensor clock cannot change the score.
- Example: NS has 3 TRUCKs and 2 FORKLIFTs that have waited 20 s, so
  5 + (9 + 4) + 0.2 × 20 = **22**. EW has 1 EMPLOYEE_VEHICLE that has waited 20 s, so
  1 + 1 + 4 = **6**. EW must exceed 22 × 1.2 = 26.4 to win on score. Once its vehicle has
  waited over 60 s, the 1000 bonus makes it win outright.

### Switch rule

Evaluated on every TICK while the junction is in a confirmed GREEN in AUTOMATIC mode. The rules
are checked in this order, and the first that applies decides:

1. Green has lasted less than `min_green_ms` (10 s) → **stay**.
2. No other phase has a waiting vehicle → **stay** (the junction rests on green).
3. The current phase's queue is empty → **switch**.
4. Green has lasted at least `max_green_ms` (60 s) → **switch**.
5. Best challenger's score > current score × 1.2 → **switch**.
6. Otherwise → **stay**.

The challenger is the highest-scoring other phase with at least one waiting vehicle. Ties go to
the phase listed first in the junction's config, so the outcome is deterministic. Every
switch is audited as `PHASE_SWITCH_DECIDED` with the reason and all phase scores.

### Who picks the next green, by mode

| Mode | Next green | Entered by | Left by |
|---|---|---|---|
| `AUTOMATIC` | the switch rule above | default; manual expiry or return; last emergency cleared | manual request, emergency, fault |
| `MANUAL` | the operator's phase (min green ignored; clearance still applies) | `MANUAL_GREEN_REQUEST` while stable on GREEN | `RETURN_TO_AUTOMATIC`, expiry, emergency, fault |
| `EMERGENCY` | the phase of the oldest queued emergency vehicle (FIFO) | an EMERGENCY vehicle arrives | the last emergency vehicle clears → AUTOMATIC |
| `DEGRADED` | none; held at ALL_RED | first NACK, timeout or divergence | confirmed ALL_RED + `RETURN_TO_AUTOMATIC` |
| `FAIL_SAFE` | none; ALL_RED re-sent until confirmed | OFFLINE, unsafe report, blocked invariant, a fault while DEGRADED | confirmed ALL_RED + `RETURN_TO_AUTOMATIC` |

### Emergency preemption & manual override policy

The brief asks for a documented policy on three points: conflicting operator commands, an
emergency arriving during MANUAL mode, and manual override expiry.

**Emergency preemption**
- An `EMERGENCY` vehicle arriving puts the junction in `EMERGENCY` mode, targeting the phase that
  serves its direction.
- If that phase is already GREEN, it is held. If the other phase is GREEN, YELLOW is commanded
  while processing the arrival itself, **ignoring min green**: YELLOW 5 s → ALL_RED 2 s →
  GREEN(target). Clearance is never skipped; "immediately" means "without waiting for min green".
  (If the current GREEN is still awaiting its ACK, the switch starts as soon as that ACK arrives.)
- If a clearance is already under way, its destination is **retargeted** to the emergency phase
  (`EMERGENCY_RETARGETED`).
- Emergencies from conflicting directions are served **first come, first served** by arrival
  order. A later one is audited `EMERGENCY_QUEUED` and served after the first clears.
- When the last emergency vehicle clears, the junction returns to `AUTOMATIC`.
- **Emergency during DEGRADED / FAIL_SAFE:** no preemption. The signals cannot be trusted, so the
  junction stays ALL_RED and audits `EMERGENCY_DURING_FAULT`, and the console shows an alert.

**Emergency during MANUAL:** the emergency wins. The manual override is **cancelled, not
resumed** (`MANUAL_CANCELLED_BY_EMERGENCY`), and after the emergency the junction returns to
AUTOMATIC. An operator who still wants manual control must request it again.

**Conflicting operator commands**
- `MANUAL_GREEN_REQUEST` is accepted only while the junction is stable on GREEN with no command
  awaiting ACK. During YELLOW, ALL_RED or an unconfirmed command it is rejected with
  409 `TRANSITION_IN_PROGRESS`. Of two simultaneous requests, the first through the mailbox is
  applied. If it starts a transition (it asks for the phase that isn't green), the second gets a
  clear 409. If it asks for the phase that is already green, no transition starts and the second
  replaces it, as below.
- Once stable, a newer request from any operator replaces the current one
  (**last writer wins**), audited `MANUAL_OVERRIDE_REPLACED` with both operator ids.
- Rejected with 409 `EMERGENCY_ACTIVE` during an emergency and 409 `JUNCTION_FAULT` during
  DEGRADED or FAIL_SAFE.
- Idempotent by `command_id`: repeating a command id returns the original result, even if it was
  a rejection.

**Manual expiry:** `duration_s` defaults to 120 and is capped at 300. At `manual_expires_at` the
junction returns to AUTOMATIC (`MANUAL_EXPIRED`). `RETURN_TO_AUTOMATIC` ends it early.

**`RETURN_TO_AUTOMATIC` in other modes:** a 200 no-op when already AUTOMATIC; rejected with
409 `EMERGENCY_ACTIVE` during an emergency (the junction leaves EMERGENCY only when the last
emergency vehicle clears); from DEGRADED or FAIL_SAFE see "Faults" above.

---

## 3. Crash Recovery Protocol

### What is persisted

Every input that changes anything is committed in **one SQLite transaction** before any command
reaches the controller. The database runs in WAL mode with `synchronous = FULL`, so a committed
transaction survives a process kill (and a power loss).

| Table | Holds |
|---|---|
| `junctions` | `state_json`: mode, fault reason, stage, active and next phase, stage start time, desired and actual signals, pending command, manual override (with its expiry time), command counter. Also `config_json` and `version` |
| `queue_vehicles` | every queued vehicle: direction, type, sequence number, arrival time and order |
| `vehicle_seq` | last `sequence_no` per vehicle, plus tombstones for cleared vehicles |
| `processed_events`, `processed_commands` | idempotency keys with the original outcome |
| `audit_log` | the append-only history. SQLite triggers abort any `UPDATE` or `DELETE` |

Not persisted: the simulated controller's mode (it restarts as `AUTO_ACK`) and SSE connections
(the console reconnects automatically).

### What a crash can interrupt

Because commits happen before sends, every crash point leaves a consistent database:

| Killed… | Database | Lamps | Effect |
|---|---|---|---|
| before the commit | old state; event not marked processed | unchanged | The sender retries; the retry is applied once |
| after the commit, before the send | new state with a pending command | unchanged | Recovery discards that command (below) |
| after the send | new state with a pending command | may have changed | Recovery discards it; its late ACK is stale |

### Boot sequence

1. Open the database and run migrations. If there are no junctions, seed `junction-a`.
2. Load every junction and create its actor.
3. Put `RECOVER('BOOT')` into each junction's mailbox. The domain then:
   - **discards the pending command.** Command numbering continues from the persisted counter,
     so a late ACK for the old command id is ignored as `STALE_ACK_IGNORED`;
   - sets `actual_signals` to `UNKNOWN` and controller status to `UNKNOWN`;
   - keeps the mode if the junction was DEGRADED or FAIL_SAFE. Otherwise the mode becomes
     EMERGENCY if an emergency vehicle is still queued, MANUAL if a manual override is still
     stored, else AUTOMATIC;
   - **commands ALL_RED** and audits `RECOVERED_AFTER_RESTART` with the state it found.
4. Start the 250 ms tick loop and the HTTP server.
5. Normal rules take over. When the controller ACKs the ALL_RED, the 2 s all-red runs from that
   ACK, then GREEN goes to: the emergency phase, the manual phase, the phase the junction was
   heading to before the crash, or the best-scoring phase, in that order. If the controller does
   not ACK within the 3 s timeout, the junction goes DEGRADED (FAIL_SAFE if it was already
   DEGRADED) and waits for an operator.

### Scenarios

| Killed while… | After restart |
|---|---|
| stable GREEN NS | ALL_RED, then NS GREEN again after ACK + 2 s |
| mid-YELLOW NS (heading to EW) | ALL_RED; the remaining yellow is not resumed. Then EW GREEN after ACK + 2 s |
| mid-ALL_RED (heading to EW) | ALL_RED re-asserted; the 2 s restarts from the new ACK. Then EW GREEN |
| a command awaiting ACK | that command is dead; ALL_RED goes out under a new id; a late ACK for the old id is ignored |
| MANUAL | still MANUAL; green for the manual phase after ALL_RED; expires at the original time (on the first tick if it passed during the downtime) |
| EMERGENCY, vehicle still queued | still EMERGENCY; green for the emergency phase after ALL_RED |
| DEGRADED or FAIL_SAFE | still faulted at ALL_RED; leaving needs a confirmed ALL_RED and an operator `RETURN_TO_AUTOMATIC` |
| any of the above, controller silent | ack timeout → DEGRADED (FAIL_SAFE if it was already DEGRADED; a FAIL_SAFE junction keeps re-sending ALL_RED) |

Queues, sequence numbers, tombstones, idempotency keys and the full audit history are reloaded
unchanged in every case.

### Why everything goes through ALL_RED

After a restart, the system cannot know what the lamps are showing: the process may have died
after sending a command but before hearing the ACK, or the controller may have reset. Resuming
from the persisted state could re-issue a GREEN while the other approach is still green, or cut
a yellow short. ALL_RED is the one state that is safe whatever the lamps show. So recovery always
re-establishes a **confirmed** ALL_RED first and treats the persisted state only as a guide to
which phase should go next. Even a stable GREEN is re-asserted this way; it costs about 2 s plus
the ACK round trip.

### Evidence

- `test/domain/recovery.test.ts`: killed mid-YELLOW comes back through ALL_RED and never straight
  to GREEN; a silent controller after restart leads to DEGRADED; the old command id is dead;
  manual and emergency survive; a faulted junction stays faulted.
- `test/app/recovery.test.ts`: the same through the real database, with queues and audit history
  checked after reload.
- By hand: the backend was killed with `SIGKILL` while NS YELLOW was confirmed, then restarted.
  The audit log showed `RECOVERED_AFTER_RESTART` → ALL_RED confirmed → EW GREEN, with queues
  intact and the audit sequence continuous.

---

## 4. Assumptions / Questions / Requirement Issues

### Requirement issues (gaps in the brief)

- **Telemetry payload has no `junction_id` or `direction`.** The brief lists `event_id`,
  `vehicle_id`, `vehicle_type`, `sequence_no`, `timestamp`, but an event must say which junction
  and which approach it is about. Both fields were added and are required.
- **No AGV vehicle type.** The brief's context mentions material-handling AGVs, but the
  `vehicle_type` list is EMERGENCY, TRUCK, FORKLIFT, EMPLOYEE_VEHICLE. Only those four are
  accepted. An AGV type would need a priority decision.
- **`sequence_no` scope is unspecified.** We scope it **per vehicle**: an event is out of order if
  its number is not higher than the last one applied for that vehicle.
- **ACK timeout is unspecified.** We use 3000 ms, configurable per junction.
- **Divergence cannot be simulated with the brief's reply set.** `POST /api/controller/ack` lists
  ACK, NACK, OFFLINE and delayed ACK, but invariant 4 also requires handling a controller whose
  actual state *diverges* from the command. We added two fault-injection replies: `DIVERGE` (the
  controller ACKs but reports different, safe signals → DEGRADED) and `UNSAFE` (it reports
  conflicting greens → FAIL_SAFE). `DIVERGE` is also a button in the Operator Console.

### Interpretations

- **"NORTH+SOUTH and EAST+WEST must never be GREEN simultaneously"** is read as the NS phase
  versus the EW phase. Read literally, it would also forbid NORTH and SOUTH being green together,
  which would make the normal NS phase impossible. The check is stricter than the wording: YELLOW
  counts as active, so no two phases may be non-RED at once.
- **"YELLOW (5 s) → ALL_RED (2 s)"** is treated as a minimum. Defaults are exactly 5 s and 2 s;
  a junction may be configured longer; shorter values are rejected (400 `INVALID_CONFIG`).
- **Stage timers start on the controller's ACK**, not when the command is sent. This is the safer
  reading of "desired vs actual": the yellow the lamps really show lasts at least 5 s.
- **"Emergency immediately triggers a safe transition"** means without waiting for min green.
  The full YELLOW → ALL_RED clearance still applies.
- **Manual override also ignores min green**, like an emergency. Clearance still applies.
- **Emergency cancels a manual override with no resume afterwards.** Resuming a stale override
  minutes later could surprise the operator who set it.
- **No automatic recovery from DEGRADED or FAIL_SAFE.** A faulty controller needs a human to look
  before traffic resumes.
- **`event_id` is globally unique**, not per junction. A replay with a different payload is still
  a duplicate: the first version wins and the audit row records `payload_matches: false`.
- **A rejected operator command is also recorded under its `command_id`.** Retrying the same id
  returns the same rejection even if the command would now succeed; the client must use a new id.
- **Wait time uses the server's receive time**, not the sensor timestamp, so clock skew cannot
  affect scoring. The sensor timestamp is kept for audit.
- **A clearance on red is accepted, not rejected.** Telemetry reports what physically happened;
  rejecting it would leave a vehicle in the queue that is no longer there. It is audited
  separately as `VEHICLE_CLEARED_ON_RED` so red-light runs can be found. YELLOW and UNKNOWN are not
  flagged.
- **Vehicles never leave by themselves.** The backend removes a vehicle only when a
  `VEHICLE_CLEARED` arrives; it never invents telemetry when a light turns green. The console's
  "Simulate traffic" toggle plays the stop-line sensors instead: it is just another telemetry client.
- **HTTP status for faults:** a command rejected because the junction is in FAIL_SAFE returns
  409 `JUNCTION_FAULT`, like the other state conflicts; 503 is not used.

### Trade-offs

- **Fault path and restart drop straight to ALL_RED, without YELLOW.** The brief forbids
  GREEN → GREEN; a drop to all-red can never create a conflict, and it is what a hardware conflict
  monitor does. Normal operation always uses the full clearance sequence. The cost is that a
  driver approaching on green may see it go red without a yellow when the controller fails or the
  backend restarts.
- **Escalation:** the first NACK, timeout or divergence → DEGRADED; another fault while DEGRADED
  (for example, the fail-safe ALL_RED itself not confirmed) → FAIL_SAFE. OFFLINE, an unsafe
  report or a blocked invariant → FAIL_SAFE directly.
- **Fail-safe retries are not audited one by one.** Entering DEGRADED or FAIL_SAFE is audited,
  and so is the first ALL_RED command. After that, the ALL_RED re-sent every 3 s while the
  controller stays silent (and those retries' timeouts in FAIL_SAFE) writes no audit rows;
  otherwise a long outage would add one row every 3 s. The confirming ACK is audited again
  (`SIGNAL_CONFIRMED`). Tombstone pruning is also unaudited housekeeping.
- **Tombstones for cleared vehicles are kept for 10 minutes.** A very late duplicate ARRIVED after
  that (with a new `event_id`) would be accepted. A second ARRIVED for a vehicle still queued is
  always ignored.
- **One process.** The actor mailbox serialises inputs within one Node process. Running several
  instances would need a per-junction database lock instead (see §5).
- **The phase model is generic:** any number of mutually conflicting phases can be configured
  (a T-junction works). Pedestrian phases and left-turn phases are not modelled.

### Questions we would ask the product owner

1. Should restart recovery show YELLOW before ALL_RED when the last confirmed state was GREEN, or
   is the physical controller expected to handle that itself?
2. Is `sequence_no` per vehicle (our assumption), per sensor, or per junction?
3. Should a manual override resume after an emergency clears?
4. Where do AGVs fit in the priority order?
5. Which protocol will real controllers use (Modbus, OPC UA, MQTT), and do they report actual lamp
   state or only ACK/NACK?

---

## 5. Implementation Status & Next Steps

✅ done · 🟡 done with a stated limitation · ❌ not built

| Brief item | Status | Notes |
|---|---|---|
| §1 Layer separation: REST, pure domain engine, persistence, controller adapter | ✅ | Domain purity is enforced by a test |
| §1 No hardcoded Junction A | ✅ | Everything keyed by `junction_id`; `junction-a` is only seeded on an empty database |
| §2.1 No conflicting greens | ✅ | Checked before every command and on every reported state; randomized test (20 seeds × 1000 steps) |
| §2.2 Clearance GREEN → YELLOW 5 s → ALL_RED 2 s → GREEN | 🟡 | Always used in normal operation, with timers counted from the controller's ACK. Fault and restart paths drop straight to ALL_RED without YELLOW (§4 trade-off) |
| §2.3 Clients send intents, never signal states | ✅ | No endpoint accepts a signal colour |
| §2.4 Desired vs actual; divergence or timeout → DEGRADED / FAIL_SAFE | ✅ | ACK timeout 3 s; `DIVERGE` / `UNSAFE` simulator replies added to demonstrate divergence |
| §3A Telemetry: validation, dedup by `event_id`, out-of-order, queues never below 0 | ✅ | |
| §3B Documented scoring formula; no blocking sleep | ✅ | Timing is deadlines in state plus a 250 ms tick |
| §3C Emergency preemption, manual override, documented policies | ✅ | §2 above |
| §3D Concurrency strategy | 🟡 | Per-junction actor plus optimistic version check. Single process only (see next steps) |
| §3D Controller ACK / NACK / OFFLINE / delayed ACK API | ✅ | Plus `DIVERGE` and `UNSAFE` |
| §3D Filterable immutable history | ✅ | SQLite triggers block UPDATE and DELETE; filters by type, direction, mode, time; cursor paging |
| §3D Create / configure a junction | ✅ | API: id, name, phases, timings. Console form: id, name, timings (custom phases are API-only) |
| §3D Crash recovery: persistence + documented protocol | ✅ | §3 above; tested, and checked by hand with a hard kill |
| §4.1 Live intersection view: desired vs actual, queues, mode, controller status, real-time | ✅ | SSE with 1 s polling fallback |
| §4.2 Simulation panel and 1-click concurrent stress test | ✅ | |
| §4.3 Filterable audit history | ✅ | Server-side filters |
| §4.4 Junction switching and creation; loading, disabled and error states | ✅ | |
| §5 README sections and API collection | ✅ | `docs/api.http` and a generated Postman collection |
| Beyond the brief: red-light audit and traffic simulation | ✅ | `VEHICLE_CLEARED_ON_RED`; a "Simulate traffic" toggle that clears vehicles on confirmed green |
| Deployment (Render, free plan) | 🟡 | One service serves API + console. Free plan: sleeps when idle and has no persistent disk, so the demo database resets on restart (a persistent disk with `DB_PATH` on it would fix that) |
| Console with custom phase layouts | 🟡 | The engine supports any phase layout (for example a T-junction, API-only). The console's floor plan, vehicle buttons and stress test always show four approaches; an arrival at an approach the junction doesn't serve is rejected with a clear 400 `DIRECTION_NOT_SERVED` |
| Frontend automated tests | 🟡 | None. The console was checked in a headless browser (layout, stress test, offline banner, animations, reduced motion); the backend has 152 tests |
| MQTT transport (bonus) | ❌ | Not built |

Cuts from the original plan: only MQTT (an optional bonus).

### Next steps

1. **MQTT transport:** an adapter beside the REST routes that feeds the same `actor.enqueue()`
   (telemetry in, controller commands and replies over topics). The domain would not change.
2. **Several backend instances:** the in-process actor serialises inputs for one process only.
   Across instances, each junction needs a single owner: a per-junction advisory lock or lease in
   PostgreSQL (or row locks with `SELECT … FOR UPDATE`), with the existing version column as the
   backstop.
3. **A real controller adapter** (for example Modbus or OPC UA) behind the `SignalController`
   port, reporting actual lamp state; plus integration with the hardware conflict monitor and a
   flashing-red mode for a lost link.
4. **Authentication and roles:** operators vs viewers, with `operator_id` taken from the
   authenticated identity instead of the request body.
5. **Metrics and alerting:** ACK latency, queue lengths and wait times, time spent in each mode,
   faults (for example a Prometheus endpoint).
6. **Restart recovery with YELLOW** if the product owner confirms it (§4, question 1).
7. **Frontend tests:** component tests for the stream hook, plus a Playwright run of the demo script.
8. **Audit retention:** archive old audit rows to cold storage without breaking immutability.

---

## 6. AI / Tool Usage

**Claude Code** (Anthropic's agentic coding tool, running Claude Sonnet and Opus models) was used
throughout, in the terminal and in VS Code.

**How the work was organised.** The brief was first turned into a written decision record
(architecture rules, policies, interpretations) and a phased plan, each phase with a time box and a
"done when" check. Claude Code then implemented the plan one phase at a time, and each phase was
checked against its "done when" line before being committed. Both documents are kept locally and are
not part of the submission; the decisions that matter are copied into §1–§4 of this README.

**What Claude Code did:**
- Wrote most of the code and tests: the domain engine, persistence, the actor and registry, the
  HTTP API, the simulated controller, the Operator Console, `docs/api.http` and the Postman
  generator.
- Drafted this README from the code, then corrected it against the code line by line.
- Verified each step: the backend test suite (152 tests), type checks and builds, and screenshots
  of the console in a headless browser.
- Cross-checked the brief, the decision record and the code against each other. This found and
  fixed several real gaps:
  - the console left manual-green enabled during transitions, contrary to brief §4.4;
  - controller divergence (invariant 4) could not be triggered from the API, hence `DIVERGE`;
  - the decision record described restart recovery inaccurately (it said YELLOW first; the code
    goes straight to ALL_RED). This README describes the code and lists the behaviour as a
    trade-off and an open question;
  - several draft README claims did not match the code.
- Proposed options where the brief left room, for example how to offer a "reset" without
  breaking the immutable audit log (an audited "Clear all queues" plus a developer-only
  `db:reset`, instead of a delete endpoint).

### My part (author)

Claude Code wrote most of the code. My job was to understand the problem, decide what to build and
in what order, check the results, and steer.

- **Understanding the brief.** I started from the brief and what it says it evaluates: safety,
  data consistency and clean architecture first, then the README, with the dashboard secondary.
  Where the brief was ambiguous or incomplete (the missing `junction_id`, the wording of the
  no-conflicting-greens rule, the scope of `sequence_no`), I wanted a written decision rather than
  a silent guess; those decisions are in §4.
- **Planning with the AI.** Together with Claude Code I turned the brief into a decision record
  (architecture rules, the emergency and manual-override policy, the recovery approach) and a
  phased plan, each phase with a time box, a "done when" check and a cut list, so that even a
  partial submission would be safe and coherent. The order was deliberate: the pure domain engine
  and its tests first, then persistence and crash recovery, then the API, the console and the
  README.
- **Directing the build.** I ran the work one phase at a time and checked each phase against its
  "done when" line before it was committed. I changed the plan as I learned: writing the README's
  core sections before the console revamp, splitting the README into two passes, adding phases
  when testing showed a gap, and keeping optional work out of the way of the mandatory parts.
- **Checking against the brief.** Several times I asked for a fresh comparison of the brief, the
  decision record and the code, and for an explanation of where they differed. Those reviews
  found real gaps that were then fixed (see the list above).
- **Testing it myself.** I ran the test suite and used the console myself, and questioned what I
  saw. Three of those questions became changes:
  - vehicles standing still on a green light, which led to the "Simulate traffic" toggle and to
    explaining that a clearance is a sensor report;
  - clearing a vehicle on a red light with no consequence, which led to the
    `VEHICLE_CLEARED_ON_RED` audit entry;
  - a junction that looked stuck during an emergency, which led to the console explaining which
    emergency vehicle it is serving and what it is waiting for.

  I also asked whether a "reset" button would break the immutable audit log, and chose the
  audited "Clear all queues" plus a developer-only reset instead.
- **Reviewing the result.** I checked the code and the behaviour against the brief, decided what to
  keep, change or cut, and asked for the console to be simplified and made clearer when it got
  too busy.

---

## Operator Console & demo script

### What's on screen

The look follows the "high-performance HMI" practice used in plant control rooms (ISA-101): a calm
grey screen in which colour is reserved for signal state and abnormal conditions, so a red lamp or a
fault is the loudest thing on screen. Normal operation (Automatic, controller online) is deliberately
not green.

- **Header:** whether the API is reachable, and whether updates arrive live over SSE ("Live
  updates", the dot blinks on each update) or by polling every second.
- **Try this first:** a short first-run hint for new users; "Got it" hides it for good.
- **Banners:** backend offline; live stream lost (polling until it reconnects); a rejected command,
  explained in plain language (for example, why a 409 happened and what to do next).
- **Junction bar:** one tab per junction with its mode. **+ New junction** creates one: id, name and
  optional timings. Unsafe timings (yellow under 5 s) are rejected by the server and the reason is
  shown.
- **Intersection card:**
  - a status strip: mode, controller status, signals and the stage timer;
  - per approach, a **Want** light (what the engine ordered) next to an **Actual** light (what the
    controller confirmed; `?` when unknown), a queue-count badge, and the queued vehicles drawn as
    icons (truck, forklift, employee vehicle, emergency vehicle; the guide under the map names them);
  - a ring around the centre counts down the stage timer and spins while a command awaits its ACK;
    a marching outline marks any approach where Want ≠ Actual;
  - in a fault the floor is taped off like an unsafe bay: amber/black tape for DEGRADED, red/white
    for FAIL_SAFE.
- **Details:** only what currently applies: fault alerts (including `EMERGENCY_DURING_FAULT`), the
  pending controller command and its ACK timeout, a manual override and its expiry. During an
  emergency it says which emergency vehicle is being served, what the junction is holding for, who
  is next, and how to move on (the status strip's timer cell says the same in short). Scheduler
  scores are under "Scheduler details".
- **Simulation:**
  - *Vehicles:* each direction has four icon buttons (emergency vehicle, truck, forklift, employee
    vehicle; a guide above them names each icon). One click adds that vehicle to that approach.
    **Clear** reports the front vehicle of the approach as gone past the stop line; on a red
    approach it is shown in amber, because it reports a red-light run. Vehicles stay queued, even
    on green, until something reports them gone. **Clear all queues** empties every queue.
    **Simulate traffic** (off by default) plays the stop-line sensors: every 1.5 s the front
    vehicle on each approach with a confirmed green drives through.
  - *Operator:* **Manual green** per phase and **Return to automatic**. Manual green is disabled while
    the lights are changing, while an emergency vehicle has priority, and during a fault, with a note
    saying why and what to do next.
  - *Controller (simulation):* mode **Auto ACK** (confirms every command after 0.3 s), **Manual** (you
    answer) or **Offline**; replies **ACK**, **NACK**, **Offline**, **Delayed ACK 5 s**, **Diverge**.
- **Concurrent stress test:** fires five conflicting requests in the same tick and lists each
  response with its status and response time.
- **Audit log:** the append-only history, filtered on the server by event type, direction and mode.
  New rows are highlighted as they arrive.

Animations only reflect changes reported by the server, and all of them are switched off when the
operating system asks for reduced motion.

### Demo script

Start from a fresh database: stop the server, `npm run db:reset`, `npm run dev`, open
http://localhost:5173. Junction A starts with NS green.

1. **Scheduling and starvation.** On the North row, click the truck icon 3 times and the forklift
   icon twice. NS stays green. On the East row, click the employee-vehicle icon. NS outscores EW, but max green caps NS at 60 s, so EW gets green
   within at most 60 s of NS turning green. Once a vehicle has waited over 60 s, the starvation
   bonus (+1000) also makes its phase win on score. Scores are under Details → Scheduler details. Vehicles stay queued until cleared, so the junction keeps
   alternating; tidy up with Clear all queues.
2. **Emergency preemption.** With NS green, click the emergency-vehicle icon on the East row. The
   mode becomes EMERGENCY at once; NS YELLOW 5 s → ALL-RED 2 s → EW GREEN, without waiting for min
   green. Press Clear on the East row (the emergency vehicle is the front vehicle there): the mode
   returns to AUTOMATIC.
3. **Manual override.** Press Manual green for the phase that is red: the mode becomes MANUAL and the
   transition starts. During YELLOW and ALL-RED the Manual green buttons are disabled; a request sent
   anyway (stress-test request 4, or `api.http`) gets 409 `TRANSITION_IN_PROGRESS`. Return to
   automatic ends it (or wait 120 s for `MANUAL_EXPIRED`).
4. **NACK → DEGRADED.** Set the controller to MANUAL. Press Manual green for the red phase: the
   YELLOW command now waits for a reply ("awaiting ACK"). Press NACK: the junction goes DEGRADED and
   all-red is commanded. Return to automatic now fails (409, all-red not confirmed). Press ACK, then
   Return to automatic: AUTOMATIC again.
5. **Timeout, divergence, offline.** Still in MANUAL, the next command waits for a reply. Press
   Delayed ACK 5 s: after 3 s with no ACK the junction goes DEGRADED (`CONTROLLER_TIMEOUT`), and the
   late ACK is ignored (`STALE_ACK_IGNORED`). ACK, Return to automatic. On the next pending command
   press **Diverge**: DEGRADED with `STATE_DIVERGENCE`, and the ACTUAL lights show what the
   controller reported. ACK, Return to automatic. Set the controller to OFFLINE: FAIL_SAFE, ACTUAL
   shows `?`. Set it back to AUTO ACK: all-red is re-sent and confirmed, then Return to automatic.
6. **Duplicates and out-of-order telemetry.** The stress test's request 5 resends an `event_id`
   and gets 200 `duplicate`. In `api.http` (or Postman), the duplicate and out-of-order requests show
   a CLEARED arriving before its ARRIVED: the queue never goes negative and the late ARRIVED is
   ignored (`TELEMETRY_OUT_OF_ORDER_IGNORED`).
7. **Concurrent stress test.** Press Run stress test: the duplicate is deduped, the emergency wins,
   and the manual request is rejected with 409 (or accepted and then cancelled, if it is processed
   first). The audit log shows all of it as one serial sequence with consecutive numbers.
8. **Multiple junctions.** + New junction → `junction-b`, `Junction B`. It gets its own tab, mode,
   queues and audit log, and actions on one junction don't affect the other. (Try yellow = 3 s to see
   the safety floor reject it.)
9. **Crash recovery.** During a YELLOW (for example right after step 2's emergency arrival), kill the
   backend hard. Windows: `netstat -ano | findstr :3001`, then `taskkill /F /PID <pid>`. macOS/Linux:
   `kill -9 $(lsof -ti :3001)`. Run `npm run dev` again: the audit log shows
   `RECOVERED_AFTER_RESTART`, a confirmed ALL_RED, then GREEN for the phase it was heading to, with
   queues and history intact. (Ctrl+C also works, but that is a graceful shutdown.)
10. **Traffic flow and red-light runs.** Add a few trucks on North and on East, then turn on Simulate
    traffic: the green approach drains, the junction switches by itself once that queue is empty,
    and the other side drains in turn. Turn it off. Then press Clear on a red approach: the audit
    log shows `VEHICLE_CLEARED_ON_RED`.

## API reference

All endpoints are under `/api`. Errors always have the shape
`{ "error": { "code": "...", "message": "...", "details": ... } }`. Every request below, including
malformed, duplicate and out-of-order cases, is in [`docs/api.http`](docs/api.http) and
[`docs/postman_collection.json`](docs/postman_collection.json).

| Method | Path | Purpose | Success | Errors |
|---|---|---|---|---|
| GET | `/health` | Liveness, plus each junction's mode and stage | 200 | |
| GET | `/junctions` | Snapshots of all junctions | 200 | |
| POST | `/junctions` | Create a junction: `{ id, name, phases?, timings? }` | 201 | 400 invalid or unsafe config, 409 id exists |
| GET | `/junctions/:id` | Snapshot: mode, stage, desired and actual signals, queues, pending command, controller status, scores | 200 | 404 |
| GET | `/junctions/:id/stream` | SSE: `snapshot` on connect and after every change, `audit` rows, `heartbeat` event every 15 s | 200 | 404 |
| POST | `/junctions/:id/commands` | `MANUAL_GREEN_REQUEST { phase, operator_id, duration_s?, command_id? }` or `RETURN_TO_AUTOMATIC { operator_id, command_id? }` | 202 applied, 200 no-op | 400 invalid, 404, 409 conflicts with current state |
| GET | `/junctions/:id/history` | Audit log; `?event_type=&direction=&mode=&from=&to=&limit=&cursor=&order=`, newest first by default | 200 `{ items, next_cursor }` | 400, 404 |
| POST | `/telemetry/events` | One event or an array (below) | 202 accepted; 200 duplicate or ignored; array: 200 `{ results }` | 400 malformed, 404 unknown junction |
| POST | `/controller/ack` | Simulated controller reply: `{ junction_id, result, command_id?, delay_ms? }`, result `ACK`, `NACK`, `OFFLINE`, `DELAYED_ACK`, `DIVERGE` or `UNSAFE` | 202 delivered or scheduled | 400, 404, 409 controller offline |
| POST | `/controller/mode` | Simulated controller mode: `{ junction_id, mode: AUTO_ACK \| MANUAL \| OFFLINE }` | 200 | 400, 404 |

A telemetry event:

```json
{
  "event_id": "evt-123",
  "junction_id": "junction-a",
  "direction": "NORTH",
  "event_type": "VEHICLE_ARRIVED",
  "vehicle_id": "truck-7",
  "vehicle_type": "TRUCK",
  "sequence_no": 1,
  "timestamp": "2026-12-07T08:00:00Z"
}
```

`event_type` is `VEHICLE_ARRIVED` or `VEHICLE_CLEARED`; `vehicle_type` is `EMERGENCY`, `TRUCK`,
`FORKLIFT` or `EMPLOYEE_VEHICLE`. No endpoint accepts a signal colour: clients send intents and the
engine decides the signals.
