# to-do.md — Bay Interlock Assessment

**Hard deadline: Mon 2026-12-07, 12:00.** Aim to have the submission sent by **11:00**.
Architecture and policy decisions are in `CLAUDE.md`. Work through this list top to bottom.

Each phase has a time box. If a phase runs more than 30 min over, cut scope (see the **Cut
list** at the bottom) and keep going. A submission with every phase done to a basic level beats
one with three phases polished and the rest missing.

Using Claude Code: tell it *"Do Phase N of to-do.md"*. Check what it produces against the
phase's **Done when** line, then commit.

---

## Phase 0 — Setup (30 min)
- [x] `git init`, add `.gitignore` (node_modules, dist, backend/data/*.db, .env)
- [x] Root `package.json` with npm workspaces `backend`, `frontend` and `concurrently`
- [x] `backend`: TypeScript strict, express 5, zod, better-sqlite3, tsx (dev), vitest
  - [x] Check `better-sqlite3` installs on Windows/Node 22. If it doesn't, switch to `node:sqlite` (it works, smoke test passes)
- [x] `frontend`: Vite + React + TS (hand-written scaffold), add @tanstack/react-query, proxy `/api` → `http://localhost:3001`
- [x] Scripts: `npm run dev`, `npm test`, `npm run build`, `npm run typecheck`
- [x] Commit: "chore: scaffold backend + frontend"

**Done when:** `npm run dev` starts both, `GET /api/health` returns 200, and the Vite page loads.

## Phase 1 — Domain engine, pure (2 h) ★ most important
- [x] `domain/types.ts`: Direction, PhaseId, Signal, Mode, Stage, VehicleType, JunctionConfig, JunctionState, Input union (TELEMETRY, OPERATOR_COMMAND, CONTROLLER_RESULT, TICK, RECOVER), Effect union, Outcome
- [x] `domain/config.ts`: default timings (yellow 5000, all-red 2000, min green 10000, max green 60000, ack timeout 3000), validation that rejects yellow < 5s / all-red < 2s
- [x] `domain/invariants.ts`: `checkSafeSignals`, `checkLegalTransition` (+ `assertSafeSignals`)
- [x] `domain/telemetry.ts`: set-based queues, per-vehicle last_seq, tombstones (pruned after 10 min), ignore out-of-order
- [x] `domain/scheduler.ts`: `scorePhase`, `decideSwitch` (formula from CLAUDE.md)
- [x] `domain/reducer.ts`: `reduce(state, input, now) → { state, effects, outcome, changed }`
  - [x] Stage machine GREEN → YELLOW → ALL_RED → GREEN, with stage timers starting on ACK
  - [x] pending_command + ack_deadline; ACK updates actual; NACK/timeout → DEGRADED; OFFLINE → FAIL_SAFE; stale ACK ignored
  - [x] Emergency preemption (ignores min_green, retargets mid-clearance, FIFO across directions, cancels manual)
  - [x] MANUAL_GREEN_REQUEST / RETURN_TO_AUTOMATIC rules plus expiry
  - [x] Every emitted controller command passes the invariants first, or the junction goes to FAIL_SAFE
  - [x] AUDIT effect for every meaningful change
  - [x] RECOVER input (boot/new junction): actual UNKNOWN, forced ALL_RED (domain half of crash recovery)
- [x] Tests: 92 passing in `backend/test/domain/` (invariants, stage machine, telemetry, scheduler, emergency, manual, controller faults, recovery, randomized 20 seeds × 1000 steps, architecture purity check)
  - Strict event_id dedup moved to Phase 2 (it needs the DB). The domain already ignores replays because their sequence_no isn't newer.
- [x] Commit: "feat(domain): pure state machine, scheduler, invariants + tests"

**Done when:** `npm test` passes and the domain folder imports nothing from express or sqlite.

## Phase 2 — Persistence + actor + controller sim (1 h 15 min)
- [ ] `infra/db.ts`: schema + migrations, plus append-only triggers on `audit_log`
- [ ] `infra/repo.ts`: load/save state (with `version` check), processed_events, processed_commands, audit insert + filtered query
- [ ] `infra/controller/SignalController.ts` interface + `SimulatedController` (AUTO_ACK / MANUAL / OFFLINE / delayed ack). Acks re-enter through the actor mailbox
- [ ] `app/junctionActor.ts`: FIFO promise-chain mailbox → reduce → one DB transaction (state + audit + dedup row) → send commands → broadcast
- [ ] `app/engineRegistry.ts`: load all junctions on boot, seed `junction-a` if the DB is empty, run a 250 ms TICK per junction, recovery path (go to ALL_RED, audit `RECOVERED_AFTER_RESTART`)
- [ ] Tests: concurrency (200 parallel enqueues), event_id dedup (same id, different payload → still deduped), recovery from mid-YELLOW through the real DB
- [ ] Commit: "feat: sqlite persistence, per-junction actor, simulated PLC"

**Done when:** you can kill the process mid-YELLOW, restart it, and the junction comes back through ALL_RED with queues and the audit log intact.

## Phase 3 — REST API (1 h)
- [ ] zod schemas + a single error handler (`{ error: { code, message, details } }`)
- [ ] `POST /api/telemetry/events` (single or array; 400 / 404 / 200 duplicate / 202 accepted)
- [ ] `GET/POST /api/junctions`, `GET /api/junctions/:id`
- [ ] `POST /api/junctions/:id/commands` (409 handling, command_id idempotency)
- [ ] `GET /api/junctions/:id/history` with filters event_type, direction, mode, from, to, limit
- [ ] `POST /api/controller/ack`, `POST /api/controller/mode`
- [ ] `GET /api/junctions/:id/stream` (SSE: send a snapshot on connect and on every broadcast, with a heartbeat every 15 s)
- [ ] CORS on (the Vite proxy covers dev)
- [ ] `docs/api.http` with one request per endpoint, including the malformed, duplicate, and out-of-order cases
- [ ] Commit: "feat(http): REST API, SSE, api.http"

**Done when:** every request in `api.http` returns what you expect, and a full NS→EW switch appears in `/history`.

> **Checkpoint (end of day 1 if possible):** backend done and committed. Sleep. A rested 3 hours tomorrow is worth more than 3 tired hours tonight.

## Phase 4 — Operator Console (2 h)
- [ ] `api/client.ts` (typed fetch, throws typed errors) + TanStack Query setup
- [ ] `hooks/useJunctionStream(id)`: EventSource, writes into the query cache, falls back to 1 s polling and sets an `offline` flag on error
- [ ] `JunctionSelector` + `CreateJunctionForm` (create "junction-b")
- [ ] `IntersectionView` SVG: each approach shows a desired and an actual light, a queue badge, and the mode pill
- [ ] `StatusPanel`: mode, stage, countdown, controller status, pending command, alert if EMERGENCY_DURING_FAULT
- [ ] `SimulationPanel`: arrive/clear (direction × vehicle type), emergency, manual green NS/EW, return to auto, controller ACK/NACK/OFFLINE/delayed ACK, controller mode
- [ ] `StressTestButton` (the 5 events in CLAUDE.md, fired with Promise.all; shows each response)
- [ ] `AuditLog` table with event_type / direction / mode filters (server-side via query params)
- [ ] `ErrorBanner`: backend offline, 409 reasons shown in plain language
- [ ] Buttons disable while a request is in flight or a transition is running; loading skeletons
- [ ] Responsive layout (grid that stacks on narrow screens)
- [ ] Commit: "feat(ui): operator console"

**Done when:** you can run the demo script below entirely from the UI.

## Phase 5 — README + API collection (1 h), don't skip this
README.md sections. All six are **mandatory**:
- [ ] 0. Quick start (install, `npm run dev`, `npm test`, ports, where the DB lives, how to reset it)
- [ ] 1. Architecture & Concurrency Strategy (layer diagram, actor mailbox, write-ahead order, optimistic version check, why it's safe for ms-apart events)
- [ ] 2. Scheduling & State Machine (exact formula + constants, switch rule, stage diagram, transition table, desired vs actual + ack timing)
- [ ] 3. Crash Recovery Protocol (what's persisted, boot sequence, killed mid-YELLOW / mid-ALL_RED / with a pending command, why everything goes through ALL_RED)
- [ ] 4. Assumptions / Questions / Requirement Issues: at minimum:
  - junction_id + direction added to the telemetry payload (missing from the spec)
  - "NS+EW never green together" read as phase conflict
  - which source sequence_no is scoped to (per vehicle)
  - yellow timer starts on ACK, not on send
  - emergency cancels manual, with no resume afterwards
  - no automatic recovery out of DEGRADED/FAIL_SAFE
  - pedestrian phases and left turns not modelled
- [ ] 5. Implementation Status & Next Steps (✅ / 🟡 / ❌ table; next: MQTT, multi-instance locking, auth, flashing-red hardware mode, metrics)
- [ ] 6. AI / Tool Usage: be honest (Claude Code for scaffolding, X, Y; what you reviewed and changed yourself)
- [ ] API reference table + link to `docs/api.http`; export `docs/postman_collection.json`
- [ ] Commit: "docs: README, API collection"

## Phase 6 — Final check + submit (30 min)
- [ ] Fresh clone into a temp folder → `npm install` → `npm run dev` → `npm test` all work
- [ ] Run the demo script once, end to end
- [ ] No secrets or DB file committed; `npm run build` passes with no type errors
- [ ] Push to GitHub (public, or private with the evaluator invited if they ask for that) and send the link **before 11:30**

---

## Demo script (use it to test, and put it in the README for graders)
1. 3 TRUCK + 2 FORKLIFT arrive NORTH → NS stays/becomes green. 1 EMPLOYEE_VEHICLE arrives EAST and waits; after 60 s starvation forces EW.
2. EMERGENCY arrives EAST while NS is green → YELLOW 5 s → ALL_RED 2 s → EW GREEN, mode EMERGENCY. Clear it → AUTOMATIC.
3. MANUAL_GREEN_REQUEST EW → MANUAL. A second request during YELLOW → 409. Wait for expiry → AUTOMATIC.
4. Controller mode MANUAL → trigger a switch → click NACK → DEGRADED, all red. ACK → RETURN_TO_AUTOMATIC works.
5. DELAYED_ACK 5000 ms → timeout → DEGRADED. Controller OFFLINE → FAIL_SAFE.
6. Send the same event_id twice → second response `duplicate`. Send a CLEARED before its ARRIVED → queue never goes negative.
7. Stress test button → the audit log shows a clean serial order.
8. Create junction-b, switch to it, and check that it runs independently.
9. Kill the backend during YELLOW and restart → recovers through ALL_RED with history intact.

## Cut list (drop from the top when behind; record every cut in README §5)
1. MQTT (bonus): skip by default
2. Postman collection → keep only `api.http`
3. SSE → 1 s polling only
4. Custom phases/timings in the create-junction form → name + id only, default config
5. history `from/to/cursor` → keep only event_type/direction/mode + limit
6. Property-style random test → keep the targeted tests

**Never cut:** the invariant checks, desired-vs-actual + ack timeout, dedup/out-of-order handling, the actor mailbox, persistence + recovery-to-ALL_RED, the six README sections.

## Suggested timeline
| When | What |
|---|---|
| Tonight, block 1 (~2.5 h) | Phase 0 + Phase 1 |
| Tonight, block 2 (~2 h) | Phase 2 + Phase 3, commit, sleep |
| Tomorrow 06:30–09:00 | Phase 4 |
| 09:00–10:15 | Phase 5 |
| 10:15–11:00 | Phase 6, submit |
| 11:00–12:00 | Buffer, don't plan to use it |
