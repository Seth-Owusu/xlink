# Phase C2 Implementation Status: Isolated VPS Management Proxy

> **Scope:** Development workspace **only**. No production deployment, GitHub push, Render production, MongoDB Atlas production, Ubuntu VPS, SityLink configuration, WireGuard config, firewall rule, TLS setting, RouterOS script, credential, or physical MikroTik router (`hEX S RB760iGS`) has been accessed or modified.
>
> **Builds on:** Phase A (`server/routerConnectivity.js`), Phase B (`server/routerManagement.js`, `server/simulatedRouterConnector.js`), and Phase C1 (`docs/phase-c1-vps-management-proxy-architecture.md`).

---

## 1. Capability Status Matrix

| Capability | Status | Files / Evidence | Notes |
| --- | --- | --- | --- |
| **Isolated VPS management proxy component** | **Implemented in development** | `server/gatewayManagementProxy.js` | Provides `createGatewayManagementProxy()`, request validation, single-router identity binding, duplicate `operationId` rejection, explicit non-idempotent retry guard, timeout abort enforcement, failure normalization, and deep credential redaction. Zero live network I/O or Express routes. |
| **Injectable proxy connector contract** | **Implemented in development** | `PROXY_REQUIRED_CONNECTOR_METHODS`, `assertProxyConnector()` in `server/gatewayManagementProxy.js` | Requires `isConfigured()`, `getConnectionInfo()`, and `execute(command)`. Reuses `validateRouterCommand()` and `sanitizeRouterCommandResult()` from `server/routerCommands.js`. |
| **Deterministic simulated proxy connector** | **Simulated (dev/test only)** | `createSimulatedGatewayProxyConnector()` in `server/gatewayManagementProxy.js` | Supports `success`, `gateway_unavailable`, `router_unavailable`, `authentication_failed`, `certificate_error`, `timeout`, and `invalid_response`, plus scenario sequences and delays. Blocked in `NODE_ENV=production`. |
| **Single-router integration boundary** | **Implemented in development (disabled in prod)** | `createGatewayProxyRouterConnector()` in `server/gatewayManagementProxy.js`; minimal update to `server/routerManagement.js` | Adds `"vps-proxy"` to `ROUTER_MANAGEMENT_MODES` with an explicit production guard (`NODE_ENV === "production"` throws). Propagates `connector.isSimulated()` truthfully into `isSimulated()` and `getConnectionInfo()`. |
| **Production safety guards** | **Implemented in development** | `server/gatewayManagementProxy.js`, `server/routerManagement.js` | Refuses proxy instantiation, simulated connector instantiation, passing a simulated connector even with `allowInProduction: true`, and `mode: "vps-proxy"` in `createSingleRouterManager()` when `NODE_ENV === "production"`. |
| **C2 automated test suite** | **Implemented in development** | `server/test/gatewayManagementProxy.test.js` | Tests contract validation, success, wrong-router/identity/tunnel/gateway rejection, missing/invalid `operationId`, duplicate `operationId` (in-flight and completed), gateway/router unavailability, auth/TLS failures, timeout + unsafe non-idempotent retry block, invalid envelope/shape, recovery retry, redaction, `createSingleRouterManager()` compatibility, and production guards. |
| **Preserved fallback & Phase B simulator** | **Implemented (unchanged)** | `server/routerAgent.js`, `server/remoteRouter.js`, `server/simulatedRouterConnector.js`, `server/payments.js`, `server/expiryService.js`, `server/index.js` | Default production connector (`remote`) and all billing/expiry/admin code remain untouched. No public simulator route exists in Express. |
| **Live VPS-side proxy process (`xlink-gateway-management-proxy`)** | **Proposed / Not implemented** | `docs/phase-c1-vps-management-proxy-architecture.md` | No outbound HTTPS polling worker, HMAC signing loop, or live `wg0` REST client exists in `server/gatewayManagementProxy.js`. |
| **Read-only `peers.json` ownership snapshot / IPC** | **Not implemented** | See C1 Sec. 8.1 & Sec. 12 | `server/gatewayAgent.js` remains untouched; `createJsonPeerStateStore()` still enforces `0700`/`0600` on every read. |
| **Live backend `/api/router-gateway/management/*` routes & queue** | **Not implemented** | Proposed for C3 | No Express routes or MongoDB schemas were added in C2. |
| **Per-router RouterOS API credentials & TLS pinning** | **Not implemented** | Proposed for C3/hardware phase | Credential custody (VPS secret file vs. encrypted envelope) and CA/cert pinning remain unresolved design decisions. |
| **RouterOS REST API + `www-ssl:8443` + firewall bootstrap** | **Not implemented** | `server/routerInstallationScript.js` unchanged | Still configures `xlink-wg` and WireGuard peer only. |
| **Multi-router management** | **Not implemented (out of scope)** | Single-router only | Strictly bound to one `routerId` (and optional `routerIdentity`, `tunnelAddress`, `gatewayId`). |
| **Physical MikroTik `hEX S RB760iGS` (`RouterOS 7.25.2`) over Starlink & SityLink coexistence** | **Not physically verified** | Zero hardware tests run | No claim of remote or physical connectivity is made. |

---

## 2. Proxy Architecture & Interfaces

`server/gatewayManagementProxy.js` exports:
- `PROXY_REQUIRED_CONNECTOR_METHODS`: `["isConfigured", "getConnectionInfo", "execute"]`
- `PROXY_SCENARIOS`: `["success", "gateway_unavailable", "router_unavailable", "authentication_failed", "certificate_error", "timeout", "invalid_response"]`
- `IDEMPOTENT_OPERATIONS` / `NON_IDEMPOTENT_OPERATIONS` / `isOperationIdempotent(operation)`
- `assertProxyConnector(connector)`
- `redactSensitiveData(value)`
- `createGatewayManagementProxy({ connector, routerId, routerIdentity, tunnelAddress, gatewayId, timeoutMs, maxLoggedOperations, idempotencyCacheSize, now, logger, allowInProduction })`
  - Methods: `handleRequest(request)`, `getConnectionInfo()`, `getOperationLog()`, `isConfigured()`, `isSimulated()`, `getBoundRouterId()`, `getBoundRouterIdentity()`, `getBoundTunnelAddress()`, `getBoundGatewayId()`.
- `createSimulatedGatewayProxyConnector({ identity, managementAddress, boardName, routerOsVersion, initialScenario, scenarioSequence, delayMs, now, allowInProduction })`
  - Returns `{ connector, controls }` (no network I/O, no Express routes).
- `createGatewayProxyRouterConnector({ proxy, routerId, routerIdentity, tunnelAddress, gatewayId, generateOperationId, timeoutMs })`
  - Adapter implementing all 9 `REQUIRED_CONNECTOR_METHODS` of `createSingleRouterManager()` plus `getConnectionInfo()` and `isSimulated()`.

### Request / Retry Safety Rules
- **Unique `operationId` required:** Missing or malformed IDs are rejected with `errorCode: "invalid_request"`.
- **Single-router binding:** Requests with mismatched `routerId`, `routerIdentity`, `tunnelAddress`, or `gatewayId` are rejected (`403`) before invoking the connector.
- **Duplicate protection:** Any `operationId` currently in flight or already seen in the bounded history cache returns `duplicate: true`, `errorCode: "duplicate_operation"`, `httpStatus: 409` without executing the connector again.
- **Explicit non-idempotent retry guard:** Retrying a non-idempotent operation (`createHotspotUser`, `activateHotspotUser`, `removeHotspotUser`) with a new `operationId` and `retry: { isRetry: true, previousOperationId }` after an **uncertain** failure (`timeout` or `invalid_response`) is blocked (`errorCode: "unsafe_retry_blocked"`, `409`) unless `allowUnsafeRetry: true` is explicitly supplied. Definite non-execution failures (`gateway_unavailable`, `router_unavailable`) may be explicitly retried with a new `operationId`.
- **Strict redaction:** Sensitive keys (`password`, `secret`, `token`, `privateKey`, `credential`, `authorization`, `cookie`, `apiKey`) are masked in `getOperationLog()`, emitted logger entries, and `getConnectionInfo()`; secret payload values echoed inside error messages are scrubbed; response payloads pass through `sanitizeRouterCommandResult()`.

---

## 3. Minimal Integration Change

`server/routerManagement.js` received a minimal, backwards-compatible change:
- Added `"vps-proxy"` to `ROUTER_MANAGEMENT_MODES` while throwing in `NODE_ENV === "production"` so it cannot be accidentally enabled in production.
- Updated `isSimulated()` and `getConnectionInfo()` to propagate `connector.isSimulated?.() === true`, guaranteeing a simulated proxy connector is always labeled `simulated: true`.

Existing modes (`"remote"`, `"direct"`, `"simulated"`), `server/routerAgent.js`, `server/simulatedRouterConnector.js`, `server/payments.js`, `server/expiryService.js`, `server/adminData.js`, and `server/index.js` were not modified.

---

## 4. Remaining Blockers Before C3 / Live Infrastructure Integration

1. **Finalize C1 architectural decisions (Sec. 12 of C1 doc):**
   - RouterOS API credential custody (VPS-only secret file vs. encrypted command envelope).
   - Read-only peer ownership sharing between `gatewayAgent.js` (`0700`/`0600`) and the proposed unprivileged proxy process (atomic sanitized snapshot vs. Unix socket).
   - TLS trust model for RouterOS `www-ssl:8443` (private CA vs. pinned certificate).
   - Separate HMAC secret for management proxy vs. control plane.
   - Live monitor polling cadence over Starlink (`4s` SSE polling vs. coalesced snapshot / longer interval).
2. **Implement real backend/VPS transport (future C3, after approval):**
   - Encrypted command queue endpoints (`/api/router-gateway/management/*`) reusing `remoteRouter.js` HMAC/nonce/AES-256-GCM patterns.
   - Standalone outbound-polling VPS daemon executing `createMikroTikService` against verified `peers.json` targets with `NoNewPrivileges=true` (no `CAP_NET_ADMIN`).
3. **Production readiness & physical hardware validation:**
   - Confirm `10.88.0.0/24` → `10.89.0.0/24` migration status in MongoDB when approved.
   - Confirm `xlink-gateway.nft` `forward_guard` persistence and `gatewayAgent.js` supervision on the live VPS.
   - Physically validate `hEX S RB760iGS` (`RouterOS 7.25.2`) over Starlink without disrupting existing SityLink configuration.
