# Phase C1: VPS Management Proxy Architecture

> **Status:** Architecture and design document **only**. No source code, firewall rules, WireGuard configs, RouterOS scripts, TLS settings, or credentials were modified for C1. No external infrastructure (Render production, MongoDB Atlas production, Ubuntu VPS, SityLink, Paystack/Moolre, or physical MikroTik hardware) was accessed.
>
> **Builds on:** Phase A (`server/routerConnectivity.js`, `docs/vps-management-proxy-spec.md`) and Phase B (`server/routerManagement.js`, `server/simulatedRouterConnector.js`, `docs/phase-b-integration-status.md`).

---

## 1. Current Architecture & Capability Classification

Before proposing new components, this matrix maps what exists in the repository today and strictly separates **implemented**, **simulated**, **proposed**, and **physically verified** capabilities.

| Component / Capability | Classification | Repository Evidence | Notes |
| --- | --- | --- | --- |
| **WireGuard gateway peer agent** | **Implemented** | `server/gatewayAgent.js` | Outbound-only HTTPS polling to Render (`5s` interval, backoff to `30s`). Manages `wg0` peers via `execFile("wg", ...)` and owns `/var/lib/xlink-gateway/peers.json`. Carries **zero** RouterOS management traffic today. |
| **Gateway control-plane API & runtime** | **Implemented** | `server/routerGateway.js`, `server/routerGatewayRuntime.js` | HMAC-SHA256 auth (`30s` window, MongoDB `RouterGatewayNonce`), job lease (`60s`, max `5` jobs/poll), revocations (up to `5` retries), tunnel status verification (`agentFresh <= 45s`, `handshakeFresh <= 120s`, exact `/32` AllowedIPs). `ROUTER_GATEWAY_ENABLED` defaults to `false`. |
| **Gateway forwarding guard firewall** | **Implemented (staged, not applied)** | `deploy/gateway-firewall/xlink-gateway.nft`, `deploy/gateway-firewall/install.sh` | Dedicated `table inet xlink_gateway` `forward_guard` hook drops **all forwarded** packets involving `wg0`. Adds **no** `INPUT`/`OUTPUT`/NAT/route rules. Script is manual and not installed or persisted by XLINK. |
| **RouterOS 7 `.rsc` enrollment script** | **Implemented (unverified on hardware)** | `server/routerInstallationScript.js` | Creates `xlink-wg`, keeps WireGuard private key on RouterOS, redeems token over HTTPS (`check-certificate=yes`), adds VPS peer (`allowed-address=<gatewayTunnelAddress>/32`, `persistent-keepalive=25s`). Does **not** configure RouterOS REST API user, `www-ssl:8443`, TLS cert, or `input` firewall rule. |
| **Encrypted command queue & HMAC connector API** | **Implemented** | `server/remoteRouter.js`, `server/routerCommands.js` | Outbound polling (`/api/connector/poll`, `/api/connector/commands/:commandId/result`), AES-256-GCM payload encryption, `30s` command timeout, `45s` heartbeat expiry, `12` allowlisted commands, key redaction via `sanitizeRouterCommandResult`. Bound to one global `siteId` / `sharedSecret`. Reports `vpnStatus: "not-used"`. |
| **RouterOS 7 REST client** | **Implemented** | `server/mikrotikService.js` | HTTPS REST client (`/rest/...`, default port `8443`, TLS enforced in `NODE_ENV=production`, optional `caFile`, `10s` HTTP timeout, `rejectUnauthorized: true`). Typed error states (`authentication_failed`, `certificate_error`, `disconnected`). |
| **On-site outbound connector (fallback)** | **Implemented** | `server/routerAgent.js` | Standalone Node.js process wrapping `createOnsiteRouterAgent` + `createMikroTikService`. Must remain available as a fallback transport. |
| **Single-router management interface** | **Implemented** | `server/routerManagement.js` | `createSingleRouterManager()` decouples billing, expiry, admin actions, and monitoring from connector transport. Enforces single-router `boundRouterId` binding and validates `9` required connector methods. Current modes: `["remote", "direct", "simulated"]`. |
| **5-state connectivity classification** | **Implemented** | `server/routerConnectivity.js` | Separates `profileSaved`, `tunnelStatus`, `managementConnectionStatus`, `routerOsStatus`, and `manageable` (plus `simulated`). Never marks a router manageable from a WireGuard handshake alone. |
| **Billing, `HotspotAccount`, & router-scoped expiry** | **Implemented** | `server/payments.js`, `server/hotspotAccounts.js`, `server/expiryService.js`, `server/adminData.js` | Idempotent activation and retries, router binding checks on disconnect/block/expiry. |
| **Live network monitor & SSE** | **Implemented** | `server/liveMonitorService.js` | Polls `status()`, `activeSessions()`, and `interfaceTraffic()` every `4s` (`cacheTtlMs = 3s`) when SSE clients are attached. |
| **Simulated management connector & fault-injection suites** | **Simulated (dev/test only)** | `server/simulatedRouterConnector.js`, `server/test/mikrotikPhaseA.test.js`, `server/test/mikrotikPhaseB.test.js` | Refuses to instantiate in `NODE_ENV=production` unless explicitly opted in. Not mounted on Express routes. |
| **VPS management proxy (`gatewayManagementProxy.js`)** | **Proposed (not built)** | `docs/vps-management-proxy-spec.md`, this document | Co-located unprivileged Node.js process on the Ubuntu VPS translating encrypted Render management commands into local `OUTPUT -> wg0 -> 10.89.0.x:8443` RouterOS REST calls. |
| **VPS proxy backend transport mode (`vps-proxy`)** | **Proposed (not built)** | Section 6 of this document | Plugs into `createSingleRouterManager()` without altering billing, expiry, or admin workflows. |
| **RouterOS REST API + TLS + firewall bootstrap** | **Proposed (not built)** | Section 11 of this document | Requires hardware validation before extending `server/routerInstallationScript.js`. |
| **Live VPS runtime & production `10.89.0.0/24` migration** | **Unverified** | `docs/production-deployment.md` | Target values (`51.68.205.110:51820`, `wg0`, `10.89.0.0/24`, Ubuntu 24.04, 1GB VPS) come from deployment docs; live VPS state and legacy `10.88.0.0/24` MongoDB migration status are unverified. |
| **MikroTik `hEX S RB760iGS` (RouterOS `7.25.2`) over Starlink** | **Not physically verified** | Section 11 of this document | Zero physical hardware tests executed. Only earlier unauthenticated LAN checks on ports 80/443/8728/8729 were noted in `docs/remote-router-connectivity.md`. |

---

## 2. Target Single-Router Architecture Diagram

Both VPS processes make **outbound-only HTTPS** requests to Render. Neither listens on a public inbound port, and **IP forwarding stays disabled** because RouterOS REST traffic originates locally on the VPS host (`OUTPUT -> wg0 -> 10.89.0.x:8443`).

```text
+-------------------------------------------------------------------------+
|  Customer / Admin Browser  --->  Vercel Frontend (React / Vite)         |
+------------------------------------+------------------------------------+
                                     | HTTPS API / SSE
                                     v
+-------------------------------------------------------------------------+
|  Render Backend (Node.js / Express)                                     |
|  ---------------------------------------------------------------------  |
|  Billing / Expiry / Admin / Live Monitor                                |
|         |                                                               |
|         v                                                               |
|  createSingleRouterManager()  [server/routerManagement.js]              |
|    - Single bound routerId                                              |
|    - Modes: "remote" (fallback) | "direct" | "simulated" | "vps-proxy"* |
|         |                                    |                          |
|         v                                    v                          |
|  MongoDB Atlas                        Router Connectivity Classifier    |
|  - Router, Transaction,               [server/routerConnectivity.js]    |
|    HotspotAccount, AuditLog           - profileSaved                    |
|  - RouterGatewayRegistration          - tunnelStatus (WG handshake)     |
|  - RouterGatewayNonce                 - managementConnectionStatus      |
|  - RouterCommand* (AES-256-GCM)       - routerOsStatus (REST auth/TLS)  |
|  - RouterConnectorStatus*             - manageable (strict AND gate)    |
+-------+-------------------------+------------------------+--------------+
        ^                         ^                        ^
        | Outbound HTTPS          | Outbound HTTPS         | Outbound HTTPS
        | HMAC + Nonce            | HMAC + Nonce           | HMAC + Nonce
        | /api/router-gateway/    | /api/router-gateway/   | /api/connector/
        | agent/{poll,status,     | management/{poll,      | {poll,commands/
        | jobs/:id/result}        | commands/:id/result}*  | :id/result}
        |                         |                        |
+-------+-------------------------+--------------+   +-----+--------------------+
|  Ubuntu VPS (1GB RAM, existing WireGuard host) |   | Fallback On-Site Host    |
|                                                |   | [server/routerAgent.js]  |
|  [Control Plane — EXISTING]                    |   | (Existing sites w/ LAN   |
|  gatewayAgent.js                               |   |  PC; preserved unchanged)|
|   - User: xlink-gateway                        |   +-----+--------------------+
|   - Caps: CAP_NET_ADMIN                        |         | LAN HTTPS :8443
|   - RW: /var/lib/xlink-gateway/peers.json      |         v
|   - Writes kernel wg0 peers                    |   (Alternative path for a
|               |                                |    site using an on-site PC)
|               | read-only snapshot / IPC*      |
|               v                                |
|  [Data Plane — PROPOSED*]                      |   [Dev / Test Only — ISOLATED]
|  gatewayManagementProxy.js*                    |   simulatedRouterConnector.js
|   - User: xlink-proxy (NO CAP_NET_ADMIN)       |   - Never mounted on Express
|   - RO access to verified peer registry        |   - Blocked in production
|   - Reuses routerCommands.js + mikrotikService |
|   - Fail-closed routerId/identity/IP check     |
|   - Per-router API creds (custody TBD, Sec.12) |
|               |                                |
|               | Host-originated OUTPUT socket  |
|               v                                |
|  Linux Kernel: wg0 (10.89.0.1)                 |
|  nftables: inet xlink_gateway forward_guard    |
|   - Drops ALL forwarded wg0 <-> wg0 / in / out |
|   - Permits host-local OUTPUT -> wg0           |
+---------------+--------------------------------+
                | WireGuard UDP (51820) over Starlink / CGNAT
                | Peer keepalive: 25s (router -> VPS)
                | AllowedIPs: VPS=<tunnelIp>/32, Router=<10.89.0.1>/32
                v
+-------------------------------------------------------------------------+
|  Single Enrolled MikroTik hEX S RB760iGS (RouterOS 7.25.2 — unverified) |
|   - Interface: xlink-wg (<10.89.0.x>/32)                                |
|   - REST API: www-ssl TCP 8443 (TLS required, proposed*)                |
|   - Input rule: allow xlink-wg src 10.89.0.1/32 dst TCP 8443 (proposed*)|
|   - Dedicated least-privilege API user (proposed*)                      |
|   - Existing SityLink config untouched                                  |
+-------------------------------------------------------------------------+

* Items marked with an asterisk are proposed for C2/later phases and do not exist yet.
```

---

## 3. Component Responsibilities

| Component | Status | Core Responsibilities | Explicit Non-Responsibilities (Boundaries) |
| --- | --- | --- | --- |
| **Render backend** (`server/index.js`, `app.js`, `payments.js`, `expiryService.js`, `adminData.js`, `routerGatewayRuntime.js`, `remoteRouter.js`) | Implemented (needs C2 `vps-proxy` route/adapter) | Authenticates users/admins; owns MongoDB billing & `HotspotAccount` state; validates and encrypts allowlisted commands; verifies HMAC + timestamps + replay nonces; computes 5-state connectivity via `classifyRouterConnectivity()`; enforces audit logging and redaction. | Cannot host WireGuard/TUN interfaces or dial `10.89.0.x` directly; never accepts raw RouterOS CLI strings or unallowlisted REST paths; never trusts WireGuard handshake as proof of management availability. |
| **VPS management proxy** (`server/gatewayManagementProxy.js`) | **Proposed** | Runs as an unprivileged process (no `CAP_NET_ADMIN`); polls Render outbound over HTTPS for management commands bound to the enrolled router; validates command schema via `routerCommands.js`; verifies `(routerId, routerIdentity, tunnelAddress)` against read-only gateway peer ownership state; opens local `OUTPUT -> wg0` TLS connections via `createMikroTikService`; sanitizes results before posting back; reports its own `managementConnectionStatus` independently of WireGuard handshakes. | Does **not** modify `wg0`, nftables, or `peers.json`; does **not** hold `CAP_NET_ADMIN`; does **not** listen on public inbound ports; does **not** store billing state or MongoDB credentials; does **not** automatically retry timed-out/uncertain write commands; does **not** proxy arbitrary URLs or multi-router fan-out. |
| **Existing WireGuard gateway** (`server/gatewayAgent.js` + `wg0` + `deploy/gateway-firewall/xlink-gateway.nft`) | Implemented (firewall staged) | Control plane only. Polls Render for peer provision/revoke jobs; maintains `/var/lib/xlink-gateway/peers.json` as single-writer ownership authority (`0700`/`0600`, max `512` peers); updates kernel `wg0`; reports peer `allowedIps`, `latestHandshakeSeconds`, `rxBytes`, `txBytes`; enforces `forward_guard` dropping all forwarded traffic involving `wg0`. | Does **not** speak HTTP/REST to RouterOS; does **not** hold RouterOS API credentials; does **not** execute hotspot user commands; does **not** prove RouterOS REST health. |
| **Router management interface** (`createSingleRouterManager()` in `server/routerManagement.js`) | Implemented (needs `"vps-proxy"` mode in C2) | Single contract decoupling `payments.js`, `expiryService.js`, `adminData.js`, and `liveMonitorService.js` from transport; enforces single-router `boundRouterId` check, `enabled !== false`, and `vendor === "mikrotik"`; maps packages to RouterOS profiles and computes `limitUptime`. | Does **not** know about WireGuard keys, `peers.json`, HTTP signing, or TLS certs; does **not** route across multiple routers in this phase. |
| **Single enrolled MikroTik** (`hEX S RB760iGS`, RouterOS `7.25.2`) | Hardware **unverified** | Terminates `xlink-wg` WireGuard tunnel (`persistent-keepalive=25s`, `allowed-address=<gatewayTunnelAddress>/32`); serves authenticated REST API over `www-ssl` TCP `8443` restricted strictly to `xlink-wg` from `<gatewayTunnelAddress>/32`; executes hotspot user CRUD/disconnect; preserves existing SityLink services. | Never initiates connections to Render for ongoing hotspot commands (only one-time enrollment token redemption); never sends its WireGuard private key off-device; never exposes REST API on WAN or plaintext HTTP. |
| **Fallback on-site connector** (`server/routerAgent.js`) | Implemented (preserved) | Outbound HTTPS polling via `/api/connector/*` to manage a router over local LAN HTTPS (`192.168.x.x:8443`). | Unchanged by C1/C2; remains selectable via `ROUTER_CONNECTOR_MODE=remote`. |
| **Simulated connector** (`server/simulatedRouterConnector.js`) | Simulated (isolated) | Deterministic in-memory fake for dev/automated tests and fault injection. | Never mounted on Express; throws in `NODE_ENV=production` unless explicitly opted in. |

---

## 4. Request and Response Lifecycle (Proposed `vps-proxy` Path)

1. **Management request creation (Render):**
   - Triggered by payment confirmation (`payments.js`), scheduled expiry (`expiryService.js`), authorized admin action/retry (`adminData.js`), or status/live-monitor poll (`liveMonitorService.js`).
   - `createSingleRouterManager()` checks `boundRouterId`, `enabled !== false`, and `vendor === "mikrotik"`.
   - Builds an allowlisted command (`operation`, validated `payload`) checked by `validateRouterCommand()` in `server/routerCommands.js`.
   - Looks up the active `RouterGatewayRegistration` for `boundRouterId` to obtain the pinned `{ gatewayId, routerIdentity, tunnelAddress }`. Fails closed (`503`) if the registration is missing, unprovisioned, or revoked — **even before** checking whether a command can be queued.
   - Persists an encrypted command document (`AES-256-GCM`, AAD bound to `${gatewayId}\n${routerId}\n${routerIdentity}\n${commandId}\n${operation}`, status `queued`, `expiresAt = now + 30s`, `purgeAt = now + 90d`) using the existing `remoteRouter.js` pattern.
   - **Never** logs plaintext Hotspot passwords or RouterOS credentials.

2. **Router identification & command dispatch (VPS polls Render):**
   - `gatewayManagementProxy.js` sends outbound `POST /api/router-gateway/management/poll` signed with HMAC-SHA256 (`timestamp` within `30s`, single-use `nonce`, body SHA-256).
   - Render verifies the signature, checks nonce uniqueness in MongoDB, updates the proxy's heartbeat (`lastSeenAt`, `connectorStatus: "connected"`), and atomically transitions **one or more** eligible `queued` commands (`queued -> running`, scoped strictly to `gatewayId` and the configured `routerId`).
   - Render returns the encrypted command envelope plus explicit routing identity: `{ commandId, gatewayId, routerId, routerIdentity, tunnelAddress, operation, encryptedPayload }`.
   - Note: If the proxy has not polled within `45s`, Render treats `managementConnectionStatus` as `"disconnected"` regardless of WireGuard handshake age.

3. **VPS fail-closed verification & RouterOS dispatch:**
   - Before decrypting or dialing, the proxy verifies:
     1. `gatewayId` matches its configured gateway ID.
     2. `routerId` matches its single allowed enrolled `routerId` (single-router guard).
     3. Decrypts payload with `AES-256-GCM` using the exact AAD tuple; rejects tampered envelopes.
     4. Re-validates `operation` and `payload` with `validateRouterCommand()`.
     5. Checks the read-only peer ownership view of `/var/lib/xlink-gateway/peers.json`: an entry **must** exist matching **all three** of `routerIdentity`, `tunnelAddress`, and `allowedIps: ["${tunnelAddress}/32"]`.
     6. Confirms `tunnelAddress` is a valid IPv4 address strictly inside the configured tunnel subnet (`10.89.0.2`–`10.89.0.254`, never `.1`, loopback, link-local, or LAN).
   - Calls `createMikroTikService({ host: tunnelAddress, port: 8443, useTls: true, ... })` via `executeRouterCommand()`. The Linux kernel routes the locally originated socket (`OUTPUT`) directly into `wg0`; `forward_guard` does **not** apply to host-local output.
   - Timeout budget: RouterOS HTTP request timeout is `10s` (`mikrotikService.js`), nested comfortably inside the command queue's `30s` deadline so the proxy can return an explicit `CONNECTION_TIMEOUT` result before the backend times out the command.

4. **Router response & sanitization:**
   - Proxy parses and checks the HTTP response (RouterOS REST returns `200`/`204`, `401`/`403`, `404`, or `5xx`).
   - For mutations (`activateHotspotUser`, `disableHotspotUser`, `disconnectHotspotUser`), `mikrotikService.js` performs its existing read-back verification (`findHotspotUser` / `getActiveHotspotUsers`) before reporting success.
   - Proxy passes the result through `sanitizeRouterCommandResult()` to strip any key matching `password|secret|token|private.?key|credential|authorization`.
   - Posts `{ status: "succeeded" | "failed", result | error: { status, routerState, diagnosticCode, message } }` to `POST /api/router-gateway/management/commands/:commandId/result` using a fresh HMAC signature and nonce.

5. **Completion, timeout & failure reporting (Render):**
   - Render verifies HMAC + nonce and updates the command **only if** it is still in `running` state (`204` on success, `409` if already expired/completed — preventing stale late results from overwriting a timed-out state).
   - On `CONNECTION_TIMEOUT` or proxy disconnect, Render leaves the command marked `failed` / `timed_out` and **does not auto-retry** potentially side-effecting write commands.
   - Callers behave honestly:
     - `payments.js`: records `Transaction` activation failure and leaves `HotspotAccount` unactivated/failed for authorized retry.
     - `expiryService.js`: keeps account due for expiry retry on the next sweep rather than marking it removed.
     - `routerConnectivity.js`: updates `routerOsStatus` (`authenticated` / `authentication_failed` / `certificate_error` / `timeout` / `disconnected` / `unavailable`).

6. **Audit and redaction requirements:**
   - Every command records metadata in MongoDB (`commandId`, `gatewayId`, `routerId`, `routerIdentity`, `operation`, `status`, `diagnosticCode`, `durationMs`, `createdAt`, `completedAt`) and admin/lifecycle events write to `AuditLog` with `actorId` and source IP where applicable.
   - **Never** persisted in logs, audit metadata, or API responses: RouterOS API passwords, Hotspot customer passwords (in command logs), WireGuard private keys, HMAC shared secrets, AES payload keys, `Authorization` headers, or raw TLS private keys.
   - Note on `sanitizeRouterCommandResult()`: keep applying it on **both** the VPS (before transmission) and Render (before storage/response).

---

## 5. Single-Router Routing Model

### 5.1 Explicit Identity Binding (No Cross-Router Routing)

Every management command binds four fields together across MongoDB, Render, and the VPS:

| Identifier | Source | Purpose |
| --- | --- | --- |
| `routerId` | MongoDB `Router._id` (ObjectId) | Application/billing identity used by `Transaction`, `HotspotAccount`, `createSingleRouterManager()`, and admin APIs. |
| `routerIdentity` | `RouterGatewayRegistration.routerIdentity` (UUID) | Gateway peer ownership key stored in `/var/lib/xlink-gateway/peers.json` and `gatewayAgent.js`. |
| `tunnelAddress` | `RouterGatewayRegistration.tunnelAddress` (IPv4, e.g. `10.89.0.x`) | Unique WireGuard peer IP; `allowedIps` **must** equal `["<tunnelAddress>/32"]`. |
| `gatewayId` | `RouterGatewayRegistration.gatewayId` | Identifies the owning VPS gateway instance and HMAC authentication domain. |

**Cross-router isolation guarantees (fail-closed at 3 layers):**
1. **`createSingleRouterManager()`** rejects any `activate`, `disconnect`, or `disconnectSession` where `targetRouterId !== boundRouterId`.
2. **Render command queue** stores `(gatewayId, routerId, routerIdentity, tunnelAddress)` and only dispatches commands to the matching `gatewayId` when the router registration is `active === true && provisioningStatus === "provisioned"`.
3. **VPS management proxy** checks the configured single `allowedRouterId` **and** confirms the `(routerIdentity, tunnelAddress, allowedIps)` triple exists uniquely in the read-only `peers.json` snapshot. Any mismatch, duplicate, missing entry, or revoked peer fails closed with `peer_ownership_unverified` and **zero network packets sent**.

*(Note: Expanding this model to multiple routers requires a dedicated future phase after one real router is verified end-to-end.)*

### 5.2 WireGuard Handshake ≠ Management Availability

`classifyRouterConnectivity()` in `server/routerConnectivity.js` remains the single source of truth:

| `profileSaved` | `tunnelStatus` | `managementConnectionStatus` | `routerOsStatus` | `manageable` | Dashboard Meaning |
| :---: | :---: | :---: | :---: | :---: | --- |
| `true` | `connected` | `not_configured` / `disconnected` | `unavailable` | **`false`** | Tunnel handshake is fresh, **but proxy is offline or not configured** — not manageable. |
| `true` | `connected` | `connected` | `timeout` / `disconnected` | **`false`** | Proxy is polling Render, **but RouterOS TCP `8443` did not answer**. |
| `true` | `connected` | `connected` | `certificate_error` | **`false`** | RouterOS TLS handshake failed cert/CA verification. |
| `true` | `connected` | `connected` | `authentication_failed` | **`false`** | RouterOS answered `401`/`403`; API credentials rejected. |
| `true` | `connected` | `connected` | `authenticated` | **`true`** (if `enabled`) | Verified end-to-end RouterOS REST response for the bound router. |
| `true` | `offline` | `connected` | `authenticated` | **`true`** (edge case) | Possible only if the fallback on-site LAN connector is active while WireGuard is down — accurately distinguished by `tunnelStatus: "offline"`. |

---

## 6. Connector Integration Design

### 6.1 Fitting into `createSingleRouterManager()`

`server/routerManagement.js` currently checks `ROUTER_MANAGEMENT_MODES = ["remote", "direct", "simulated"]` and validates `REQUIRED_CONNECTOR_METHODS`:
`isConfigured`, `isReady`, `getRouterStatus`, `getActiveHotspotUsers`, `getInterfaceTraffic`, `detectNetworkConfiguration`, `activateHotspotUser`, `disableHotspotUser`, `disconnectHotspotUser`.

In **C2**, the proposed VPS proxy transport integrates as a **drop-in connector**:
- Add `"vps-proxy"` to `ROUTER_MANAGEMENT_MODES`.
- Create a small backend adapter (e.g., `createVpsProxyConnector()` reusing the encrypted command-queue logic from `server/remoteRouter.js`) that implements all `9` required methods plus `getConnectionInfo()` returning:
  - `transport: "vps-proxy"`
  - `vpnStatus`: derived strictly from `RouterGatewayRegistration` (`"connected" | "offline" | "revoked" | "not_configured"`) — **never** overwritten to `"connected"` by proxy heartbeat alone.
  - `connectorStatus`: derived strictly from the proxy's heartbeat freshness (`<= 45s`).
  - `lastSuccessfulCommunicationAt`: updated only when RouterOS returns a verified response.
- **Zero changes** required to `server/payments.js`, `server/hotspotAccounts.js`, `server/expiryService.js`, or `src/App.tsx` (beyond optionally displaying transport label `"vps-proxy"` where `"remote"` is shown today).

### 6.2 Preserving `server/routerAgent.js` (On-Site Fallback)

- `ROUTER_CONNECTOR_MODE=remote` continues to wire `createRemoteRouterConnector()` paired with the existing `server/routerAgent.js` on-site process.
- `/api/connector/poll` and `/api/connector/commands/:commandId/result` stay intact with their existing `X-XLINK-Site` HMAC auth and `ConnectorNonce` collection.
- Sites with an existing LAN host can switch back without database migration or frontend changes.

### 6.3 Isolating `server/simulatedRouterConnector.js`

- Remains dev/test-only: throws on instantiation when `NODE_ENV === "production"` unless explicitly opted in by an isolated unit test.
- Never imported by production routes or Express middleware.
- `isSimulated()` continues to return `true` only when `mode === "simulated"`, keeping UI `(simulated)` badges accurate.

---

## 7. Failure Handling Matrix

| Failure Scenario | Detection Point | Status / Error Code | `HotspotAccount` & Billing Impact | Automatic Retry Policy | Recovery Path |
| --- | --- | --- | --- | --- | --- |
| **Gateway / VPS proxy unavailable** | Render proxy heartbeat stale (`> 45s`) | `managementConnectionStatus: "disconnected"`, `routerOsStatus: "unavailable"`, HTTP `503` | New checkout blocked or activation marked failed; no fake success. | None on uncertain commands; polling resumes automatically when proxy restarts (backoff `5s..30s`). | Restart `gatewayManagementProxy` service; confirm heartbeat returns; run authorized retry if a paid transaction failed. |
| **WireGuard tunnel offline / router unreachable** | `gatewayAgent` reports stale/no handshake; proxy dial hits `EHOSTUNREACH`/`ENETUNREACH`/`ECONNREFUSED` | `tunnelStatus: "offline"`, `routerOsStatus: "disconnected"`, `diagnosticCode: HOST_UNREACHABLE \| CONNECTION_REFUSED` | Paid transaction recorded with failed activation; expiry sweep leaves account pending removal. | Read-only status checks retry on next poll; **no** auto-retry of write mutations. | Restore Starlink / router power / `xlink-wg`; verify `tunnelStatus` then `routerOsStatus`; execute authorized retry. |
| **Peer missing or revoked in `peers.json`** | Proxy read-only ownership check | `peer_ownership_unverified` (zero packets sent to `wg0`) | Command immediately failed; no cross-router execution possible. | Never auto-retries. | Reconcile `RouterGatewayRegistration` and `gatewayAgent.js` peer provisioning before retrying. |
| **Render ↔ VPS HMAC auth failure** | Render gateway middleware | HTTP `401`/`403` (bad signature, stale timestamp `> 30s`, or reused nonce) | Proxy cannot claim commands; heartbeat goes stale after `45s`. | Proxy backs off up to `30s`; **does not** hammer Render. | Sync VPS NTP clock; verify shared gateway secret rotation. |
| **RouterOS API authentication failure** | `mikrotikService.js` receives HTTP `401`/`403` from `:8443` | `managementConnectionStatus: "connected"`, `routerOsStatus: "authentication_failed"`, HTTP `502` | Command fails cleanly; dashboard explicitly shows auth failure (not "offline tunnel"). | No auto-retry (avoids lockouts). | Verify RouterOS user group (`read,write,rest-api`), allowed source IP, and rotated API password. |
| **RouterOS TLS / certificate error** | Node `https.request` with `rejectUnauthorized: true` | `routerOsStatus: "certificate_error"`, `CERT_HAS_EXPIRED \| ERR_TLS_CERT_ALTNAME_INVALID \| DEPTH_ZERO_SELF_SIGNED_CERT \| CA_FILE_UNREADABLE`, HTTP `503` | Command fails closed; plaintext HTTP fallback is forbidden in production. | No auto-retry. | Install/renew valid RouterOS cert matching tunnel IP or update pinned CA file on VPS. |
| **Command or REST timeout** | RouterOS `10s` timeout or Render `30s` queue timeout | `routerOsStatus: "timeout"`, `CONNECTION_TIMEOUT`, HTTP `503`/`504` | Write mutation outcome treated as **uncertain**; payment stays failed/pending retry; late proxy results receive `409`. | **Never auto-retry** timed-out write commands (prevents double-mutating state after partial success). | Wait for RouterOS responsiveness; run idempotent authorized retry (`activateHotspotUser` reuses existing user by username). |
| **Invalid RouterOS response** | `mikrotikService.js` JSON parse failure, HTTP `404` (`REST_NOT_FOUND`), or failed read-back check | HTTP `502` (`REST_NOT_FOUND` or invalid response message) | Command fails; account is not falsely marked active or expired. | No auto-retry. | Confirm `/rest` is enabled on `www-ssl:8443` and RouterOS `7.25.2` schema matches expectations. |
| **Duplicate command / webhook / replay** | MongoDB unique nonce index, atomic `queued -> running` claim, `Transaction`/`HotspotAccount` idempotency | Replayed HTTP request rejected; duplicate webhook returns existing record; stale result gets `409` | Zero duplicate `HotspotAccount` records and zero unintended expiry extensions. | Idempotent no-op. | No operator action required. |
| **Recovery after outage** | Proxy reconnects, handshake fresh, RouterOS REST `200` | `manageable: true`, `status: "online"` | Authorized admin retry activates pending paid transactions; next expiry sweep clears overdue accounts. | Safe manual/scheduled retry only after connectivity returns. | Confirm audit log records both original failure and retry success. |

---

## 8. Operational Requirements (Including 1GB VPS Constraints)

### 8.1 Two-Process Separation & Privilege Boundary

Run the control plane and data plane as **two separate systemd services** on the Ubuntu VPS:

| Service | Linux User | Linux Capabilities | Network Scope | `peers.json` Access |
| --- | --- | --- | --- | --- |
| `xlink-gateway-agent` (existing) | `xlink-gateway` | `CAP_NET_ADMIN` (for `wg0`) | Outbound HTTPS to Render + netlink to `wg0` | **Single writer** (`0700` dir, `0600` file) |
| `xlink-gateway-management-proxy` (proposed) | `xlink-proxy` | **None** (`NoNewPrivileges=true`) | Outbound HTTPS to Render + local `OUTPUT` TCP `8443` to `10.89.0.x` over `wg0` | **Read-only** (mechanism to finalize in Sec. 12) |

**Important implementation finding (`server/gatewayAgent.js` lines 85–90):**
`createJsonPeerStateStore()` currently runs `await chmod(dirname(resolvedPath), 0o700)` and `await chmod(resolvedPath, 0o600)` on **every read**. Therefore, the proposed proxy **cannot** share `createJsonPeerStateStore()` directly under a different Linux user. C2 must choose between:
- Option A: `gatewayAgent.js` atomically publishes a sanitized read-only peer snapshot (e.g., group-readable `0640` in a separate dir) containing only `{ routerIdentity, tunnelAddress, allowedIps }`, leaving `peers.json` strictly `0600`/`0700`.
- Option B: A local Unix domain socket (`0660`) owned by `gatewayAgent.js` answering read-only ownership queries from `xlink-proxy`.
- *(Option A is simpler and uses less runtime plumbing on a 1GB VPS; Option B eliminates filesystem permission changes.)*

### 8.2 Configuration & Secret Ownership

| Setting / Secret | Owner Host | Notes |
| --- | --- | --- |
| `ROUTER_GATEWAY_ENABLED`, `ROUTER_GATEWAY_ID`, `ROUTER_GATEWAY_SHARED_SECRET` | Render + VPS (`gatewayAgent`) | Separate secret from `ROUTER_CONNECTOR_SHARED_SECRET`; rotate in coordinated window. |
| Management proxy HMAC secret | Render + VPS (`gatewayManagementProxy`) | Prefer a **distinct** secret from `gatewayAgent`'s secret (TBD in Sec. 12) so compromising the proxy cannot inject peer-management jobs. |
| AES-256-GCM payload encryption key | Derived via `HMAC-SHA256(secret, domain)` | Domain-separated from control-plane signing. |
| RouterOS API credentials (`username`, `password`) | TBD (Sec. 12) | Recommended: VPS-only protected secret file (`0600`, owned by `xlink-proxy`), keyed by `routerId`. |
| RouterOS TLS CA / pinned cert | VPS (`xlink-proxy`) | `0644`/`0600` public PEM file; **no** `rejectUnauthorized: false`. |
| `peers.json` | VPS (`xlink-gateway`) | Never synced to Render or edited manually; fails closed on corruption. |

### 8.3 Logging, Redaction & Health Monitoring

- Use structured single-line JSON logs to `journald` (bounded by `SystemMaxUse` / default journal rotation on the 1GB VPS).
- Log fields allowed: `ts`, `service`, `level`, `event`, `commandId`, `routerId`, `routerIdentity`, `operation`, `diagnosticCode`, `httpStatus`, `durationMs`.
- Log fields **forbidden**: passwords, shared secrets, tokens, private keys, `Authorization` headers, decrypted command payloads, customer phone numbers.
- **Health reporting:** Proxy sends heartbeat on every poll cycle (`5s` normal, up to `30s` backoff). Render monitors:
  - Control-plane freshness (`gatewayAgent` `lastSeenAt <= 45s`).
  - Tunnel freshness (`latestHandshakeSeconds <= 120s`).
  - Data-plane freshness (proxy `lastSeenAt <= 45s`).
  - RouterOS reachability (last verified REST response timestamp & error class).
- **Polling load caution (`server/liveMonitorService.js`):** Currently polls `status()`, `activeSessions()`, and `interfaceTraffic()` every `4s` while an admin SSE stream is open. Over `wg0` + Starlink, `3` parallel commands every `4s` triggers `7` RouterOS REST requests every `4s` (`~105 req/min`). C2 should either coalesce `getRouterStatus` + `activeSessions` + `interfaceTraffic` into one proxy snapshot command or relax the default `vps-proxy` SSE interval (e.g., `10s`–`15s`).

### 8.4 Resource Budget for the Existing 1GB VPS (Planning Estimates — Not Measured)

| Process / Component | Estimated RSS RAM | CPU Impact | Disk / I/O |
| --- | --- | --- | --- |
| Linux kernel + OS + `systemd` + `journald` + `sshd` | ~180–260 MB | Low idle | OS baseline |
| Kernel WireGuard (`wg0`) + `nftables` (`forward_guard`) | < 20 MB (kernel) | Negligible for 1 router | None |
| `xlink-gateway-agent` (Node.js 22, `--max-old-space-size=96`, `MemoryMax=160M`) | ~55–95 MB | Minimal (`5s` poll) | Tiny `peers.json` (< 16 KB) |
| `xlink-gateway-management-proxy` (Node.js 22, `--max-old-space-size=128`, `MemoryMax=192M`) | ~60–115 MB | Low (`1` active router, bounded TLS) | Zero local DB; stdout to journald |
| **Estimated total** | **~315–490 MB** | **Well within 1 vCPU** | **Minimal (no MongoDB/Redis)** |
| **Headroom remaining** | **~510–700 MB** | High headroom | Keep 512MB–1GB swap optional safety net |

*Design constraints to stay within this budget:* zero external databases/brokers on the VPS, no heavy npm dependencies, hard cap on encrypted command payload & response size (`<= 64 KB`), single concurrency per router (avoid opening dozens of parallel HTTPS sockets to a `hEX S`).

---

## 9. Testing Strategy for Phase C2 (No Real Hardware Required)

All C2 development verification runs locally in Node.js using mocked HTTPS endpoints, a temporary directory for `peers.json`, and an in-process mock RouterOS REST server:

1. **Unit tests:**
   - Proxy ownership verifier: matches valid `(routerIdentity, tunnelAddress, allowedIps: ["<ip>/32"])`; fails closed on missing file, invalid JSON, duplicate entries, revoked router, or mismatched `routerId`/`tunnelAddress`.
   - Single-router guard: rejects commands targeting any `routerId` other than the configured router.
   - Tunnel subnet validator: rejects `.1`, loopback, RFC1918 LAN IPs, IPv6, and malformed host strings.
   - Payload encryption/AAD binding: rejects ciphertext replayed with a different `commandId`, `routerId`, `routerIdentity`, or `operation`.
   - Redaction tests: confirms passwords/tokens/secrets are stripped before upload and in logs.
   - `createSingleRouterManager()` `"vps-proxy"` mode validation & error propagation.
2. **Simulated integration tests (local loopback HTTPS mock RouterOS + Express test app):**
   - Full lifecycle: `gatewayAgent` provisions peer -> proxy reads ownership snapshot -> customer payment succeeds -> encrypted command dispatched -> mock RouterOS `:8443` accepts TLS & auth -> `HotspotAccount` activated -> expiry disables & disconnects user.
   - Verify `vpnStatus` stays truthful when tunnel is connected but proxy is stopped, and when proxy is running but mock RouterOS fails.
3. **Failure injection tests:**
   - Proxy stopped (`managementConnectionStatus: "disconnected"`, checkout/retry rejected honestly).
   - Mock RouterOS returns `401` (`authentication_failed`), `404` (`REST_NOT_FOUND`), invalid JSON, expired/untrusted TLS cert (`certificate_error`), slow response (`> 10s` → `CONNECTION_TIMEOUT`), and late response after `30s` deadline (`409` on result post).
   - Duplicate webhook & replayed HMAC nonce (`401`/`409`, zero duplicate accounts).
   - Verify `HotspotAccount` recovery via authorized retry after mock RouterOS returns online.
4. **Single-router isolation tests:**
   - Enqueue a command for a second fake `routerId` / `routerIdentity` and assert both `createSingleRouterManager()` and the proxy refuse it with zero requests sent to the mock RouterOS server.
5. **Non-regression tests:**
   - Confirm `server/routerAgent.js` (`mode: "remote"`), `server/simulatedRouterConnector.js`, and existing Phase A/B tests continue to pass unchanged.

---

## 10. Phased Implementation Sequence for C2

Each step ends in a verified checkpoint inside the development workspace. **Hard stop gate:** nothing touches the live VPS, Render production, MongoDB Atlas, or the physical MikroTik until C2 dev tests pass and explicit approval is given.

1. **C2.1 — Finalize unresolved design decisions (Sec. 12):** Lock credential custody, `peers.json` read-sharing (Option A snapshot vs. Option B socket), proxy HMAC secret separation, and TLS cert pinning model.
2. **C2.2 — Backend `"vps-proxy"` transport contract (dev only):** Add `vps-proxy` command-queue endpoints/adapter reusing `server/remoteRouter.js` and `server/routerCommands.js`, with explicit `{ gatewayId, routerId, routerIdentity, tunnelAddress }` binding and `"vps-proxy"` mode in `server/routerManagement.js`. Preserve `remote` and `simulated` untouched.
3. **C2.3 — Implement `server/gatewayManagementProxy.js` (dev only):** Outbound polling worker, fail-closed ownership verifier, `createMikroTikService` TLS client, sanitization, bounded payload sizes, and clean shutdown handling (`SIGTERM`/`SIGINT`).
4. **C2.4 — Automated C2 test suite (dev only):** Unit, loopback TLS integration, failure injection, single-router isolation, replay nonce, and non-regression tests (`server/test/`).
5. **C2.5 — Full build & lint check + deployment runbook:** Document systemd units (no `CAP_NET_ADMIN` for proxy), secret placement, and rollback steps.
6. **STOP GATE — Hardware & Staging Approval:** No VPS deployment, firewall activation, or RouterOS `.rsc` changes until explicitly approved after physical lab verification (Sec. 11).

---

## 11. Hardware Validation Checklist (hEX S RB760iGS, RouterOS 7.25.2)

**Zero hardware compatibility claims are made yet.** All items below must be physically verified on a lab **MikroTik hEX S (`RB760iGS`, RouterOS `7.25.2`)** over **Starlink**, without disturbing any existing **SityLink** configuration:

1. **SityLink coexistence audit:** Inventory existing interfaces, bridges, hotspot servers, DHCP pools, firewall filter/NAT chains, and listening ports (`www`, `www-ssl`, `api`, `api-ssl`) so XLINK objects (`xlink-wg`, API user, firewall rule, hotspot profiles) cannot collide.
2. **RouterOS `7.25.2` enrollment script syntax:** Verify `:deserialize from=json ... options=json.no-string-conversion`, `:onerror err,attrs` HTTP error capture on `/tool fetch`, and subnet-overlap detection against all `/ip/address` records.
3. **NTP clock & CA trust store:** Confirm accurate router time and trusted CA roots so `check-certificate=yes` validates Render's HTTPS certificate during one-time enrollment.
4. **WireGuard over Starlink / CGNAT:** Verify `xlink-wg` establishes a handshake to the VPS UDP port with `persistent-keepalive=25s` and recovers automatically after Starlink IP changes or brief dropouts.
5. **Least-privilege RouterOS REST API over `www-ssl:8443`:**
   - Confirm exact policy flags needed for `/rest/system/resource`, `/rest/system/identity`, `/rest/interface`, `/rest/ip/hotspot`, `/rest/ip/hotspot/user`, and `/rest/ip/hotspot/active` without granting full `admin` / `sensitive` policies if avoidable.
   - Verify TLS certificate validation from the VPS (private CA or pinned cert) and confirm plaintext HTTP is disabled on `xlink-wg`.
   - Confirm `/ip/firewall/filter` `input` accepts TCP `8443` **only** from `in-interface=xlink-wg src-address=<gatewayTunnelAddress>/32`, while WAN management remains blocked.
6. **Host-local VPS routing with `forward_guard` active:** Confirm on the VPS that `OUTPUT -> wg0 -> 10.89.0.x:8443` succeeds **with IP forwarding off** and `inet xlink_gateway` `forward_guard` loaded and persisted across reboot.
7. **Live read/write & load checks:** Confirm hotspot user create/activate/disable/disconnect read-back checks match RouterOS `7.25.2` JSON field names (`.id`, `disabled`, `limit-uptime`, `rx-byte`, `tx-byte`), and measure CPU/RAM impact under live monitor polling.
8. **Wall-clock expiry vs. `limit-uptime`:** Verify reconnect behavior before `expiresAt` versus enforcement by `expiryService.js`.
9. **Captive portal CHAP auto-connect:** Verify live `chapId` + `chapChallenge` submission from the hEX S login page to `/api/payments/auto-connect/:reference`.

---

## 12. Unresolved Architectural Questions (Decisions Needed Before C2)

1. **RouterOS API credential custody:** Keep least-privilege RouterOS API passwords exclusively in a VPS-local protected secret file (`0600`, keyed by `routerId`), or store them encrypted in MongoDB and deliver inside the command envelope? *(VPS-local minimizes MongoDB blast radius; central storage simplifies automated rotation.)*
2. **`peers.json` read-sharing mechanism:** Because `createJsonPeerStateStore()` enforces `chmod 0700/0600` on every read, should `gatewayAgent.js` publish an atomic sanitized read-only snapshot (`0640` in a separate dir) for `xlink-proxy`, or serve ownership lookups over a local Unix socket (`0660`)?
3. **RouterOS TLS trust model on `www-ssl:8443`:** Private XLINK CA signing per-router certs matching `10.89.0.x` (SAN IP), vs. self-signed per-router cert with fingerprint/PEM pinning on the VPS?
4. **Proxy HMAC secret separation:** Use a dedicated `ROUTER_GATEWAY_PROXY_SHARED_SECRET` (recommended for least privilege) or share `ROUTER_GATEWAY_SHARED_SECRET`?
5. **Live monitor polling cadence:** Coalesce `status()`, `activeSessions()`, and `interfaceTraffic()` into one proxy telemetry command and/or raise the `vps-proxy` SSE interval above `4s` to protect `hEX S` CPU and Starlink bandwidth?
6. **Production `10.88.0.0/24` → `10.89.0.0/24` migration status:** Confirm (when staging/production inspection is approved) whether production MongoDB still contains legacy `10.88.0.0/24` reservations requiring `migrate:gateway-addresses`.
7. **`siteId` vs. `routerId` coexistence:** Confirm whether the proposed `vps-proxy` mode gets its own `RouterCommand` namespace / `transport` field or generalizes the existing `RouterCommand` / `RouterConnectorStatus` schema while keeping `siteId` compatible for `server/routerAgent.js`.
