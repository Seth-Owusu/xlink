# Phase C3 Acceptance Report: VPS Management Proxy Integration, Failure & Recovery

> **Scope:** Development workspace **only**. No production backend (Render), production database (MongoDB Atlas), Ubuntu VPS, SityLink configuration, live payment/SMS provider, WireGuard config, firewall rule, TLS setting, RouterOS script, credential, or physical MikroTik router (`hEX S RB760iGS`) was accessed or modified.
>
> **Builds on:** Phase A (`server/routerConnectivity.js`), Phase B (`server/routerManagement.js`, `server/simulatedRouterConnector.js`), Phase C1 (`docs/phase-c1-vps-management-proxy-architecture.md`), and Phase C2 (`server/gatewayManagementProxy.js`, `server/test/gatewayManagementProxy.test.js`, `docs/phase-c2-implementation-status.md`).

---

## 1. Test Scenarios & Exact Results

Targeted suite: `node --test server/test/phaseC3Acceptance.test.js`

| # | Test Scenario | Coverage | Result | Duration |
| :---: | --- | --- | :---: | :---: |
| 1 | `C3 integration: full lifecycle via createSingleRouterManager + simulated VPS proxy` | Router registration, tunnel-only unmanageable state, proxy availability (`simulated: true`), payment initialization, signed Paystack webhook confirmation, hotspot user provisioning (`xlink-daily-c3`, `limit-uptime: 24h`), `HotspotAccount` creation, proxy/billing agreement + password redaction in logs, duplicate webhook idempotency, session disconnect, deterministic-clock expiry & audit log | **PASS** | `141.0 ms` |
| 2 | `C3 failure matrix: honest dashboard states across all injected failures and recovery` | `gateway_unavailable`, `router_unavailable`, `authentication_failed`, `certificate_error`, `timeout` (`40ms`), `invalid_response` — verifying exact `tunnelStatus`, `managementConnectionStatus`, `routerOsStatus`, `manageable: false`, `status: "offline"`, `simulated: true`; checkout refusal (`503`); failed webhook honesty (`activated: false`, `accessStatus: "failed"`, `expiresAt: null`); failed admin retry (`502`); recovery + owner retry (single account); duplicate retry (`alreadyActive: true`, zero extra proxy calls) | **PASS** | `96.3 ms` |
| 3 | `C3 timeout uncertainty, proxy restart, and expiry retry safety` | Proxy-level timeout marks `uncertain: true`, `retriable: false`, blocks blind non-idempotent retry (`unsafe_retry_blocked`); simulated proxy process restart (cleared in-memory op history) leaves duplicate webhook & retry idempotent via billing/`HotspotAccount` guards; expiry during router outage returns `{ expired: 0, pendingRouterRetry: 1 }`, then completes `{ expired: 1, pendingRouterRetry: 0 }` on recovery | **PASS** | `63.8 ms` |
| 4 | `C3 isolation, authorization, and production safety guards` | Wrong `routerId`, `routerIdentity`, `tunnelAddress`, `gatewayId`; missing `operationId`; unauthorized/malformed command; duplicate `operationId`; cross-router `activate`/`disconnect`/`disconnectSession` on `createSingleRouterManager()`; unauthorized `support` role (`403`) on activation retry; `NODE_ENV=production` guards blocking simulated connector, proxy, simulated connector passed even with `allowInProduction: true`, and `mode: "vps-proxy"` in `createSingleRouterManager()` — all invalid requests execute zero router commands | **PASS** | `14.1 ms` |
| 5 | `C3 regression: remote, direct, and simulated connectors work and no public simulator endpoint is exposed` | Existing `mode: "remote"` (`createOnsiteRouterAgent` + `createRemoteMikroTikService` + `createRouterConnectorRouter`, cleanly stopped), `mode: "direct"` (`createMikroTikService` with mocked `fetchImpl`, zero live network I/O), `mode: "simulated"` (`createSimulatedRouterConnector`), and `createApp()` returning `200` on `/api/health` and `/api/packages`, `localSimulation: false` on `/api/public/runtime`, and `404` on `/api/admin/simulation/status`, `/api/simulator`, `/api/vps-proxy`, and `POST /api/router-gateway/management/poll` | **PASS** | `156.0 ms` |

- **Targeted C3 suite:** `5 tests, 5 passed, 0 failed, 0 cancelled, 0 skipped` (`1246.5 ms`).
- **Complete Node.js test suite (`node --test`):** `230 tests, 228 passed, 2 skipped, 0 failed, 0 cancelled, 0 todo`.
- **Skipped tests (exact environment opt-ins, unchanged from baseline):**
  1. `gateway address migration against a disposable MongoDB test database` — `SKIP Set XLINK_RUN_MONGO_MIGRATION_INTEGRATION=1 to opt in.`
  2. `nft validates the ruleset syntax when running in Linux with nft installed` — `SKIP Linux nftables validator is unavailable in this environment.`
- **Syntax checks (`node --check`):** Passed (`exit 0`) for `server/gatewayManagementProxy.js`, `server/routerManagement.js`, `server/test/gatewayManagementProxy.test.js`, and `server/test/phaseC3Acceptance.test.js`.
- **Production build (`compile_applet` — `tsc -b && vite build`):** **Succeeded.**
- **Teardown / open handles:** Clean exit on all runs; zero hanging timers or lingering agent loops.

---

## 2. Failures Discovered & Architectural Findings

- **Runtime test failures / code defects found in C3:** **None.** All 5 C3 acceptance scenarios passed on the first run with zero modifications required to application source code (`payments.js`, `expiryService.js`, `adminData.js`, `routerManagement.js`, `gatewayManagementProxy.js`, `routerConnectivity.js`, `app.js`, or `index.js`).
- **Earlier C2 fixes (already resolved prior to C3 baseline):**
  - Removed `timer.unref()` in `server/gatewayManagementProxy.js` so awaited promises resolve deterministically under `node --test`.
  - Kept `isConfigured()` returning `true` on `createSimulatedGatewayProxyConnector()` during `gateway_unavailable` so `classifyRouterConnectivity()` reports `managementConnectionStatus: "disconnected"` rather than `"not_configured"`.
  - Added `Bearer` and key-value credential scrubbing in `scrubMessage()`.
- **Non-blocking architectural observation for C4 review:**
  - `createGatewayProxyRouterConnector` currently generates a fresh random `operationId` on every `dispatch()` call, and `payments.js` / `adminData.js` do not yet pass a persistent `previousOperationId` when retrying a transaction after a timeout. Consequently, **proxy-level** `unsafe_retry_blocked` protects callers that pass `retry: { isRetry: true, previousOperationId }`, while **application-level** duplicate-webhook / admin retries rely on `HotspotAccount` uniqueness and RouterOS username-idempotent `activateHotspotUser` behavior. C4 should decide whether to persist a `lastOperationId` / `lastErrorCode` on `Transaction` (or keep idempotent-by-username retry semantics explicitly documented).
- **Non-blocking observation on `adminData.js` disconnect/block routes:**
  - `adminData.js` `/connections/:id/disconnect` and `/connections/:id/block` pass `{ routerId: account.routerId }`, preserving single-router isolation consistent with `expiryService.js`.

---

## 3. Regression Results

- **Default production connector (`remote` / `server/routerAgent.js`):** Unchanged and verified working through `createSingleRouterManager()`.
- **Direct connector (`direct` / `server/mikrotikService.js`):** Unchanged and verified working through `createSingleRouterManager()` with mocked `fetchImpl`.
- **Phase B simulator (`server/simulatedRouterConnector.js`):** Unchanged and verified compatible.
- **Billing & expiry services (`server/payments.js`, `server/expiryService.js`, `server/hotspotAccounts.js`):** Unchanged; idempotency, failure honesty, and router-scoped expiry all verified.
- **Express route hygiene (`server/app.js`, `server/index.js`):** No existing routes replaced; no simulator or unimplemented VPS-proxy endpoints exposed (`404`).

---

## 4. Capability Status Matrix

| Capability | Status | Evidence |
| --- | --- | --- |
| **Isolated VPS management proxy contract, validation, dedup, retry guard, timeout abort, redaction** | **Implemented in development** | `server/gatewayManagementProxy.js`, `server/test/gatewayManagementProxy.test.js` |
| **Single-router management boundary (`vps-proxy` mode disabled in production)** | **Implemented in development** | `server/routerManagement.js`, `server/test/phaseC3Acceptance.test.js` |
| **5-state connectivity classification & honest dashboard states** | **Implemented** | `server/routerConnectivity.js`, verified across all 6 failure scenarios in C3 |
| **Billing, `HotspotAccount`, admin retry & router-scoped expiry** | **Implemented** | `server/payments.js`, `server/hotspotAccounts.js`, `server/adminData.js`, `server/expiryService.js` |
| **On-site fallback (`remote`) & direct (`direct`) connectors** | **Implemented (preserved)** | `server/routerAgent.js`, `server/remoteRouter.js`, `server/mikrotikService.js` |
| **Simulated VPS proxy & Phase B router simulators** | **Simulated (dev/test only)** | `createSimulatedGatewayProxyConnector()`, `server/simulatedRouterConnector.js` (blocked in `NODE_ENV=production`) |
| **Live backend `/api/router-gateway/management/*` encrypted command queue** | **Proposed / Not implemented** | Target for future live-integration phase after C4 approval |
| **Live VPS outbound-polling daemon (`xlink-gateway-management-proxy`, no `CAP_NET_ADMIN`)** | **Proposed / Not implemented** | Documented in `docs/phase-c1-vps-management-proxy-architecture.md` |
| **Read-only `peers.json` ownership snapshot / Unix socket for `gatewayAgent.js`** | **Proposed / Not implemented** | `server/gatewayAgent.js` untouched (`0700`/`0600`) |
| **Per-router RouterOS API credentials & TLS CA/cert pinning** | **Proposed / Not implemented** | Unresolved design decision from C1 Sec. 12 |
| **RouterOS REST API (`www-ssl:8443`) + firewall rule `.rsc` bootstrap** | **Proposed / Not implemented** | `server/routerInstallationScript.js` unchanged |
| **Multi-router management** | **Not implemented (out of scope)** | Single-router only |
| **Physical `hEX S RB760iGS` (`RouterOS 7.25.2`) over Starlink & SityLink coexistence** | **Not physically verified** | Zero hardware tests run; no remote connectivity claimed |

---

## 5. Remaining Blockers Before Live Infrastructure Integration

1. **Resolve C1 Sec. 12 architectural decisions:**
   - RouterOS API credential custody (VPS-only `0600` secret file vs. encrypted command envelope).
   - Read-only `peers.json` sharing mechanism between `gatewayAgent.js` and the unprivileged proxy daemon (atomic sanitized snapshot vs. Unix domain socket).
   - TLS trust model for RouterOS `www-ssl:8443` (private CA vs. pinned certificate).
   - Separate HMAC secret for the management proxy vs. control plane.
   - Live monitor polling cadence over Starlink (`4s` SSE interval vs. coalesced snapshot / longer interval).
   - Whether `Transaction` should persist `lastOperationId` for cross-retry timeout tracking across the proxy adapter.
2. **Production readiness verification (only when approved):**
   - Confirm `10.88.0.0/24` → `10.89.0.0/24` migration status in production MongoDB.
   - Confirm `xlink-gateway.nft` `forward_guard` persistence and `gatewayAgent.js` supervision on the live Ubuntu VPS.
3. **Physical lab hardware validation (only when approved):**
   - Test `hEX S RB760iGS` (`RouterOS 7.25.2`) over Starlink, preserving existing SityLink configuration.

---

## 6. Recommendation on C4 Readiness Review

**Recommended: Proceed to C4 readiness review (design/checklist/decision sign-off only).**

The application-level contract, single-router isolation, failure honesty, idempotency, restart safety, credential redaction, production guards, and regression compatibility are all verified with deterministic automated tests (`228 passed, 0 failed, 2 environment-skipped`). However, **do not begin live VPS deployment, Render production changes, or physical MikroTik configuration** until the C4 readiness review formally locks the C1 Sec. 12 design decisions and approves a controlled lab hardware validation plan.
