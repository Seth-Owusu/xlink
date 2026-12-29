# XLINK Hotspot — Phase C6 Deployment-Readiness Report

**Phase:** C6 — Real Application Integration Preparation  
**Environment:** Development workspace only (zero VPS, Render, Vercel, MongoDB Atlas, or physical MikroTik traffic)  
**Baseline before C6:** 242 tests (240 passed, 2 skipped, 0 failed, 0 cancelled)  
**Verified after C6:** 248 tests (246 passed, 2 skipped, 0 failed, 0 cancelled)

---

## 1. Executive Summary

Phase C6 wires the Phase C5 durable operation coordinator directly into XLINK's real application flows via the existing single-router management boundary (`createSingleRouterManager`), covering payment confirmation webhooks, hotspot account provisioning and activation, recoverable package expiry, and admin-initiated retries, disconnects, blocks, inspection, and reconciliation.

No production deployment, VPS service, live payment request, or physical MikroTik communication was performed. Existing `remote`, `direct`, and `simulated` modes remain fully backwards-compatible, and production `vps-proxy` activation remains explicitly guarded off pending live lab verification and resolution of Decisions **C** and **E**.

---

## 2. Modified-File Inventory

### Modified
- `server/durableRouterOperations.js` — Added `findForTransaction` fallback inside `checkTerminalAccountGuard()` for direct compatibility with `createMongoHotspotAccountRepository()`, and exposed `findOperationsForSource()` on the coordinator return object.
- `server/routerManagement.js` — Added optional `operationCoordinator` support to `createSingleRouterManager()` across `activate()`, `disconnect()`, and `disconnectSession()`, plus `getOperationCoordinator()`. Adds deterministic command lineage matching, mandatory `findHotspotUser` reconciliation before retrying uncertain activations, and structured `HttpError` propagation (`error.uncertain`, `error.errorCode`, `error.commandId`, `error.reconciliationStatus`).
- `server/payments.js` — Extended default `paymentRepository.markActivation()` to accept optional 4th parameter `lastCommandId`. Preserved `errorCode: "activation_uncertain"` (and optional `activationUncertain: true` webhook field) on initial and duplicate webhook paths so uncertain router outcomes are never reported as confirmed active or generic failures.
- `server/expiryService.js` — Passed `sourceType: "hotspot-account"`, `sourceId`, and deterministic per-expiry-window `commandId: exp-<accountId>-<expiresMs>` to `accessProvisioning.disconnect()` so expiry operations are durably tracked, recoverable after outage/timeout, and idempotent across duplicate sweeps.
- `server/adminData.js` — Stopped swallowing activation errors in `POST /api/admin/data/transactions/:id/activation-retry` (now preserves `activation_uncertain` with HTTP `504` vs confirmed `activation_failed` with HTTP `502`, persists `lastCommandId`, and logs `reconciledByCoordinator`). Bound `/connections/:id/disconnect` and `/connections/:id/block` to `hotspot-account` source metadata. Added owner/administrator-only `GET /api/admin/data/router-operations` and `POST /api/admin/data/router-operations/:commandId/reconcile` endpoints.

### Created
- `server/test/phaseC6AppIntegration.test.js` — 6 end-to-end Express integration tests using real `createPaymentRouter`, `createAdminDataRouter`, `createSingleRouterManager`, `runAccountExpiry`, and `createDurableOperationCoordinator` against deterministic simulated connectors.
- `docs/phase-c6-deployment-readiness.md` — This report.

### Intentionally Untouched
- `server/index.js`, `server/app.js`, `server/gatewayAgent.js`, `server/routerAgent.js`, `server/routerInstallationScript.js`, `deploy/gateway-firewall/xlink-gateway.nft`, `server/models/RouterCommand.js`, `server/models/Transaction.js`, `server/hotspotAccounts.js`, and all frontend files.

---

## 3. Comparison Against Existing XLINK Architecture & Integration Summary

| Application Flow | Before C6 | After C6 |
| --- | --- | --- |
| **Payment initialization** (`POST /api/payments/initialize`) | Creates `pending` transaction only | Unchanged — never marks paid, active, or creates router users before webhook verification |
| **Confirmed payment webhook** (`POST /api/payments/webhook`) | Calls `accessProvisioning.activate()` directly; swallows uncertainty as generic `activation_failed` | Calls durable coordinator through `createSingleRouterManager.activate()`; records `lastCommandId`; distinguishes `activation_uncertain` from `activation_failed`; never marks `HotspotAccount` active without router confirmation |
| **Duplicate webhooks** | Protected by `Transaction` and `HotspotAccount` unique indexes | Also protected by durable `RouterCommand` lineage across restarts; uncertain previous commands are reconciled via `findHotspotUser` before any retry |
| **Admin activation retry** (`POST /api/admin/data/transactions/:id/activation-retry`) | Caught and discarded error; always returned `502 activation_failed` | Returns `504` / `activation_uncertain` when ambiguous; auto-reconciles uncertain commands via `findHotspotUser` before retrying; persists `lastCommandId` and audit metadata |
| **Package expiry** (`runAccountExpiry`) | Called `disconnect(username, { routerId })` without durable tracking | Passes `sourceType: "hotspot-account"`, `sourceId`, and deterministic `exp-<accountId>-<expiresMs>`; recovers cleanly across outages, timeouts, and restarts while staying idempotent for the same expiry window |
| **Admin disconnect / block** | Called `disconnect(username, { routerId })` | Passes `sourceType: "hotspot-account"` and `sourceId` for durable `RouterCommand` binding |
| **Admin operation visibility & reconciliation** | No API endpoint | Owner/admin `GET /api/admin/data/router-operations` (redacted summaries) and `POST /api/admin/data/router-operations/:commandId/reconcile` (`403` for `support`, `503` when coordinator unconfigured) |
| **Legacy `remote`, `direct`, `simulated` modes** | Supported | Unchanged when `operationCoordinator` is omitted |

---

## 4. Automated Test Results

- **Syntax checks (`node --check`):** Passed with exit code `0` for `server/durableRouterOperations.js`, `server/routerManagement.js`, `server/payments.js`, `server/expiryService.js`, `server/adminData.js`, and `server/test/phaseC6AppIntegration.test.js`.
- **Phase C6 integration suite (`server/test/phaseC6AppIntegration.test.js`):** `6` tests, `6` passed, `0` failed, `0` cancelled, `0` skipped.
  1. Payment initialization pending-only + confirmed webhook durable activation + redacted `/router-operations` + duplicate/concurrent webhooks across restart.
  2. Uncertain activation where user was actually applied → stays `failed`/`activation_uncertain` until admin retry reconciles (`found_succeeded`) without creating a duplicate user.
  3. Uncertain activation where user was absent + `support` role RBAC (`403`) + failed probe (`504`) + recovery controlled retry with `retryOfCommandId` lineage.
  4. Recoverable expiry across router outage, timeout, and restart with full `disableHotspotUser` lineage and same-window duplicate suppression.
  5. Confirmed `router_unavailable` failure records `activation_failed` (not uncertain) and recovers cleanly with retry lineage.
  6. Backwards compatibility when `operationCoordinator` is omitted (`503` on `/router-operations`, legacy `createSingleRouterManager` works identically).
- **Full repository test suite (`node --test`):**
  - `248` total tests
  - `246` passed
  - `0` failed
  - `0` cancelled
  - `2` skipped (pre-existing environment-gated MongoDB migration integration test and Linux `nft` ruleset validation test)
  - `0` todo (`14203 ms`)
- **Frontend build:** Not rerun because no frontend files were modified.

---

## 5. Remaining Integration Gaps

1. **Production `server/index.js` wiring:** `server/index.js` still defaults strictly to `remote` (production) or `direct` (dev without Mongo) and does not yet instantiate `createDurableOperationCoordinator` with `createMongoDurableCommandRepository` or mount the live VPS management proxy transport.
2. **Live VPS management proxy transport:** `server/gatewayManagementProxy.js` remains isolated with a simulated connector only; no live HTTP/HMAC client from Render → VPS or HTTPS RouterOS client from VPS → WireGuard tunnel (`10.89.0.x:8443`) exists yet.
3. **Disposable MongoDB integration verification:** Live MongoDB testing of `RouterCommand` indexes (`unique_active_router_command_source`), atomic `findOneAndUpdate`, and `E11000` conflict behavior has not yet been executed against a real MongoDB instance.
4. **In-flight `running` crash sweep:** No background lease-expiry sweeper yet moves crashed mid-execution `running` commands to `uncertain`.
5. **Unresolved design decisions:**
   - **Decision C:** RouterOS TLS trust model (`www-ssl:8443` — pinned per-router CA/cert vs private internal CA).
   - **Decision E:** Starlink polling cadence, jitter, timeout thresholds, and retry backoff budgets.
6. **Admin UI views:** No frontend UI yet displays `activation_uncertain`, `lastCommandId`, or `/api/admin/data/router-operations` reconciliation controls.

---

## 6. Exact Next Steps for First Controlled Physical-Router Integration

1. **Resolve Decisions C and E** in writing (TLS certificate custody for RouterOS `www-ssl:8443`, and Starlink timeout/backoff budgets).
2. **Run disposable MongoDB integration test** covering `RouterCommand` index creation, `createMongoDurableCommandRepository` atomic claim/complete/reconcile, and duplicate-key conflict handling.
3. **Implement the isolated VPS management proxy service** (separate process/user from `gatewayAgent`, zero Linux capabilities, `0600` credential store keyed by `routerId`, sanitized read-only peer-state snapshot, dedicated `ROUTER_GATEWAY_PROXY_SHARED_SECRET`).
4. **Wire `createDurableOperationCoordinator` into `server/index.js`** behind an explicit feature flag (keeping existing `remote` on-site connector intact as instant fallback) once the live proxy transport passes contract tests.
5. **Lab-test one isolated physical MikroTik hEX/RB router** over WireGuard (no live customers, test Paystack sandbox only):
   - Verify honest 5-state connectivity classification (tunnel up without RouterOS auth must stay unmanageable).
   - Verify real RouterOS status, interface traffic, and hotspot user creation/disable/disconnect.
   - Verify forced timeout/cable-pull produces `uncertain`, then reconciles cleanly via `findHotspotUser`.
   - Verify package expiry disables the real hotspot account and recovers after reconnection.
6. **Add stuck-`running` lease recovery** and minimal admin UI status display for `activation_uncertain` / reconciliation before allowing real customer traffic.
