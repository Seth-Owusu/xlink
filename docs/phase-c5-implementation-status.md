# XLINK Hotspot — Phase C5 Implementation Status

**Phase:** C5 — Durable Operation Tracking & Retry Correctness  
**Environment:** Development workspace only (zero production, VPS, MongoDB Atlas, or MikroTik traffic)  
**Status:** Complete and verified; paused awaiting review before Phase C6  
**Baseline before C5:** 230 tests (228 passed, 2 skipped, 0 failed, 0 cancelled)  
**Verified after C5:** 242 tests (240 passed, 2 skipped, 0 failed, 0 cancelled)

---

## 1. Executive Summary

Phase C5 replaces ephemeral in-memory-only operation tracking with a durable, repository-backed operation lifecycle that reuses and extends the existing `RouterCommand` collection (Approved C4 Decision **F**). It guarantees intent persistence before execution, atomic single-winner claiming, duplicate operation protection across simulated restarts, strict separation between confirmed router failures and ambiguous/timed-out (`uncertain`) outcomes, mandatory `findHotspotUser` reconciliation before retrying uncertain non-idempotent operations, wrong-router isolation, expired/revoked account guards, and deep credential/payment secret redaction.

No live network I/O, VPS polling daemons, or production Express routes were added. All existing billing, expiry, `remote`, `direct`, and `simulated` connector flows remain intact and verified. Unresolved Decisions **C** (RouterOS TLS trust model) and **E** (Starlink polling cadence) remain intentionally open.

---

## 2. Files Inspected

- `server/models/RouterCommand.js`
- `server/models/Transaction.js`
- `server/remoteRouter.js`
- `server/test/remoteRouter.test.js`
- `server/gatewayManagementProxy.js`
- `server/routerCommands.js`
- `server/test/phaseC3Acceptance.test.js`

---

## 3. Files Created and Modified

### Modified
- `server/models/RouterCommand.js` — Extended with `"uncertain"` status enum value, optional/defaulted router/source/transport/attempt/errorCode/reconciliation/metadata fields, and indexes (including partial unique index `unique_active_router_command_source`), keeping `strict: "throw"` and full backwards compatibility with legacy `remote` commands.
- `server/models/Transaction.js` — Added single optional field `lastCommandId` (`String`, trim, `maxlength: 64`, default `null`) to link a transaction directly to its latest `RouterCommand` without creating a redundant ledger collection.

### Created
- `server/durableRouterOperations.js` — Isolated C5 durable operation tracking module containing:
  - AES-256-GCM payload encryption/decryption bound to AAD (`siteId`, `routerId`, `commandId`, `operation`) using a dedicated `payloadSecret` context (`xlink-gateway-proxy-command-payload-v1`).
  - `createMemoryDurableCommandRepository()` — Atomic in-memory repository mirroring MongoDB uniqueness and state-transition constraints.
  - `createMongoDurableCommandRepository()` — Real Mongoose adapter backed by the extended `RouterCommand` model (not invoked against live Atlas during C5 tests).
  - `createDurableOperationCoordinator()` — Implements intent persistence, atomic claiming, execution, outcome persistence, `findHotspotUser` reconciliation, controlled retry lineage, terminal-account protection, wrong-router guards, and redacted admin summaries.
- `server/test/phaseC5DurableOperations.test.js` — 12 deterministic automated acceptance tests with fixed clocks, fault injection, and zero external network calls.
- `docs/phase-c5-implementation-status.md` — This document.

### Intentionally Untouched
- `server/index.js`, `server/app.js`, `server/gatewayAgent.js`, `server/routerAgent.js`, `server/routerInstallationScript.js`, `deploy/gateway-firewall/xlink-gateway.nft`, `server/payments.js`, `server/expiryService.js`, `server/gatewayManagementProxy.js`, and all frontend files.

---

## 4. Existing Architecture Reused

- **`RouterCommand` collection** (Decision **F**): Reused as the single operation ledger (no second ledger collection created), keeping existing `commandId`, `siteId`, `operation`, `encryptedPayload`, `expiresAt`, `purgeAt` (90-day TTL), and `strict: "throw"` intact.
- **Dedicated secret separation** (Decision **D**): Payload encryption derives its key from `"xlink-gateway-proxy-command-payload-v1"` rather than reusing `ROUTER_CONNECTOR_SHARED_SECRET`.
- **Isolated C2 proxy contract**: Reuses `createGatewayManagementProxy`, `createSimulatedGatewayProxyConnector`, `createGatewayProxyRouterConnector`, `isOperationIdempotent`, and `redactSensitiveData` from `server/gatewayManagementProxy.js`.
- **Command validation & sanitization**: Reuses `validateRouterCommand` and `sanitizeRouterCommandResult` from `server/routerCommands.js`.
- **Strict connectivity honesty** (Decision **H**): Unchanged; tunnel connection alone never implies manageability.
- **Existing billing & expiry flows**: Reused directly via `createPaymentRouter` and `createSingleRouterManager` without redesigning payment handling.

---

## 5. Operation Lifecycle & State Transitions

```text
[intent created]
       │
       ▼
    queued ──(expiresAt <= now)──► expired
       │
  (atomic claim: attempts += 1, claimedAt = now)
       ▼
    running
       ├──(router confirmed success)──────────────► succeeded  (uncertain=false, reconciliationStatus="not_needed")
       ├──(confirmed failure: auth/cert/unavail)──► failed     (uncertain=false, reconciliationStatus="not_needed")
       └──(timeout / invalid_response / mismatch)─► uncertain  (uncertain=true,  reconciliationStatus="pending")
                                                        │
                                        (findHotspotUser probe)
                                                        ├──(user found)────► succeeded  (uncertain=false, reconciliationStatus="found_succeeded")
                                                        ├──(user absent)───► uncertain  (uncertain=true,  reconciliationStatus="not_found_retryable") ──► [controlled retry w/ retryOfCommandId]
                                                        └──(probe failed)──► uncertain  (uncertain=true,  reconciliationStatus="failed")
```

**Admin-visible status summary** (`getOperationSummary` / `listOperations`): Exposes command metadata, status, attempts, `uncertain`, `reconciliationStatus`, `reconciledAt`, `reconciledByOperationId`, `retryOfCommandId`, scrubbed `operationMeta`, and scrubbed `result`/`error`. Never exposes `encryptedPayload`, passwords, tokens, private keys, API keys, or payment details.

---

## 6. Idempotency & Reconciliation Behavior

- **Stable operation IDs:** Validated (`1–64` chars matching `[A-Za-z0-9._:-]`), generated deterministically or via `op-<uuid>`.
- **Intent persisted before execution:** `enqueueIntent()` writes `status: "queued"` with AES-256-GCM encrypted payload before the proxy is invoked.
- **Duplicate `commandId`:** Returns the existing persisted status/outcome with `duplicate: true` without re-executing, even across fresh coordinator and proxy instances with wiped in-memory caches.
- **Idempotent vs non-idempotent operations:**
  - Idempotent operations (e.g., `getRouterStatus`, `findHotspotUser`) may be retried cleanly after timeout with explicit `retryOfCommandId` lineage.
  - Non-idempotent operations (`createHotspotUser`, `activateHotspotUser`, `removeHotspotUser`) that end in `uncertain` **cannot** be blindly retried.
- **`findHotspotUser` reconciliation workflow:**
  - User already exists on router → marks original command `succeeded` (`reconciliationStatus: "found_succeeded"`), records `reconciledAt` and `reconciledByOperationId`, creates no duplicate user.
  - User does not exist on router → keeps original command honestly `uncertain` and marks `reconciliationStatus: "not_found_retryable"`, allowing one controlled retry linked via `retryOfCommandId`.
  - Reconciliation probe fails or times out → retains `status: "uncertain"`, `uncertain: true`, `reconciliationStatus: "failed"`, continuing to block blind retries.
- **Already-succeeded commands:** Always reject retry with `409` / `already_succeeded`.

---

## 7. Duplicate, Concurrency, Isolation & Safety Protections

1. **Atomic claim protection:** `claim()` performs a conditional `queued -> running` transition (and increments `attempts` atomically). Concurrent callers racing on the same `commandId` result in exactly one execution.
2. **Active source uniqueness:** Partial unique index `unique_active_router_command_source` on `(routerId, sourceType, sourceId, operation)` for `status in ["queued", "running"]` prevents two different `commandId`s from mutating the same router resource concurrently.
3. **Wrong-router isolation:**
   - `claim()`, `complete()`, `recordReconciliation()`, and `reconcileOperation()` independently enforce `routerId` (and `siteId` / `routerIdentity` / `gatewayId` where present).
   - Coordinator verifies `proxyResponse.routerId === expectedRouterId`; a mismatched response cannot mark a command `succeeded` (recorded as `uncertain` with `errorCode: "router_mismatch"`).
4. **Expired & revoked account guard:** Before enqueueing, executing, or retrying `createHotspotUser`/`activateHotspotUser` tied to a `hotspot-account` or `transaction`, checks `hotspotAccountRepository` and refuses (`409`, `account_terminal_state`) if `accessStatus` is `"expired"` or `"revoked"`.
5. **Duplicate Paystack webhooks:** Concurrent identical webhooks against `createPaymentRouter` + `createSingleRouterManager` + durable coordinator create exactly one `HotspotAccount`, one router user, and one durable activation command.
6. **Secret & payment-detail redaction:** Plaintext payloads are only stored AES-256-GCM encrypted with AAD. `operationMeta`, `result`, `error`, logs, and admin summaries scrub passwords, secrets, tokens, private keys, API keys, authorization headers, PINs, CVVs, card numbers, and payment detail blobs.

---

## 8. Test Results

- **Syntax checks (`node --check`):** Passed with exit code `0` for:
  - `server/models/RouterCommand.js`
  - `server/models/Transaction.js`
  - `server/durableRouterOperations.js`
  - `server/test/phaseC5DurableOperations.test.js`
- **Targeted C5 suite (`node --test server/test/phaseC5DurableOperations.test.js`):**
  - `12` tests, `12` passed, `0` failed, `0` skipped, `0` cancelled (`1069 ms`)
- **Full repository test suite (`node --test`):**
  - `242` total tests
  - `240` passed
  - `0` failed
  - `0` cancelled
  - `2` skipped (pre-existing environment-gated tests: MongoDB migration integration test and Linux `nft` ruleset validation test)
  - `0` todo (`13705 ms`)
- **Optional live MongoDB integration tests:** Not executed in this environment; `createMongoDurableCommandRepository()` is implemented and `RouterCommand`/`Transaction` schemas were validated via Mongoose model validation without requiring a live MongoDB server.

---

## 9. Build Results

- No frontend files were modified in Phase C5; frontend build was not required and was not rerun. Backend syntax checks and the full `node --test` suite passed completely.

---

## 10. Known Limitations and Risks

- **No live MongoDB concurrency test executed yet:** While `createMongoDurableCommandRepository()` mirrors the exact atomic `findOneAndUpdate` filters and partial unique index, live MongoDB replica-set validation (including index creation and `E11000` conflict behavior) remains pending.
- **No live VPS/RouterOS traffic:** All executions and reconciliations ran against deterministic simulated connectors.
- **Transaction correlation wiring:** `Transaction.lastCommandId` is added to the schema and tested in the C5 harness, but `server/payments.js` is not yet wired to persist it because production `vps-proxy` activation remains disabled pending C6+.
- **Reconciliation probe scope:** Current reconciliation covers hotspot user existence (`findHotspotUser`) for provisioning operations. `removeHotspotUser` / `disableHotspotUser` reconciliation rules should be explicitly verified when live command execution is introduced.
- **In-flight crash recovery:** A command left in `running` if a worker crashes mid-execution is not yet automatically swept to `uncertain` by a lease-expiry background worker (intentional — no daemon was added in C5).

---

## 11. Unresolved Design Decisions (Not Silently Decided)

- **Decision C — RouterOS TLS trust model (`www-ssl:8443`):** Still open. Options (per-router pinned CA/cert vs private internal CA) require selection and validation against target RouterOS hardware before live VPS proxy transport is implemented.
- **Decision E — Starlink polling cadence:** Still open. Exact poll intervals, jitter, timeout thresholds, and retry backoff budgets for Starlink CGNAT links require tuning against real latency/loss characteristics.

---

## 12. Exact Prerequisites for Phase C6

Before authorizing Phase C6 (or any live VPS management proxy work):
1. Review and sign off on this Phase C5 status document and the durable `RouterCommand` state machine.
2. Run an opt-in disposable MongoDB integration test verifying `RouterCommand` index creation (`unique_active_router_command_source`), atomic `claim`/`complete`/`recordReconciliation`, and `E11000` duplicate-key handling.
3. Explicitly resolve **Decision C** (TLS trust model for `www-ssl:8443`) and **Decision E** (Starlink polling cadence and backoff budget).
4. Define the worker lease/stuck-`running` recovery sweep rule before introducing any background queue processor.
5. Keep `createDurableOperationCoordinator` and `createGatewayManagementProxy` disabled in production until live hardware lab testing on an isolated test router is authorized.
