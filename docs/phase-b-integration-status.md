# Phase B Integration Status & Hardware Readiness

> **Scope:** Development workspace only. No production backend (Render), production database (MongoDB Atlas), Ubuntu VPS, SityLink configuration, or physical MikroTik router (`hEX S RB760iGS`) has been accessed, modified, or deployed.

This document distinguishes what is **implemented**, **simulated**, **proposed**, and **physically verified** after Phase B.

---

## 1. Capability Status Matrix

| Capability | Status | Evidence / Files |
| --- | --- | --- |
| **Single-router management interface (`createSingleRouterManager`)** | **Implemented** | `server/routerManagement.js`, wired into `server/index.js`. Decouples `payments.js`, `expiryService.js`, `adminData.js`, and `liveMonitorService.js` from connector transport. |
| **Router binding guard (single-router isolation)** | **Implemented** | `activate`, `disconnect`, and `disconnectSession` reject mismatched `routerId` values and disabled/non-MikroTik profiles. `adminData.js` now passes `{ routerId: account.routerId }` on disconnect and block routes to match `expiryService.js`. |
| **5-state connectivity classification** | **Implemented** | `server/routerConnectivity.js` separates `profileSaved`, `tunnelStatus`, `managementConnectionStatus`, `routerOsStatus`, and `manageable` (plus `simulated` flag). Fixed regression where missing/unknown `connectionInfo` fell back to `"connected"`. |
| **Accurate admin dashboard status (no redesign)** | **Implemented** | `src/App.tsx` (`AdminOverview` & `AdminRouters`) and `src/adminApi.ts` gate green `"RouterOS manageable"` strictly on `manageable === true && status === "online"`, show `"Tunnel connected · not manageable"` when only the tunnel is up, surface `managementReason`, and append `(simulated)` when running against the simulator. |
| **Paid `HotspotAccount` tracking & router-scoped expiry** | **Implemented** | `server/hotspotAccounts.js`, `server/payments.js`, `server/adminData.js`, `server/expiryService.js`. Duplicate webhooks and retries stay idempotent. |
| **On-site outbound connector fallback** | **Implemented** | `server/routerAgent.js`, `server/remoteRouter.js`, `server/routerCommands.js`. Preserved unchanged and verified compatible with `createSingleRouterManager`. |
| **Simulated management connector** | **Simulated (dev/test only)** | `server/simulatedRouterConnector.js` (refuses to instantiate when `NODE_ENV=production` unless explicitly opted in by an isolated unit test). Never mounted on Express routes. |
| **Single-router end-to-end lifecycle & fault injection** | **Simulated (dev/test only)** | `server/test/mikrotikPhaseA.test.js` and `server/test/mikrotikPhaseB.test.js` verify online, tunnel-only, auth failure (`401`), TLS error, timeout (`504`), offline checkout refusal (`503`), failed webhook recording, offline retry (`502`), unauthorized retry (`403`), authorized retry recovery, duplicate webhook/retry idempotency, and wrong-router rejection. |
| **VPS management proxy (`gatewayManagementProxy.js`)** | **Proposed (not built)** | Specified in `docs/vps-management-proxy-spec.md`. The VPS WireGuard gateway currently carries **zero** RouterOS management traffic. |
| **RouterOS `.rsc` REST API + TLS bootstrap** | **Proposed (not built)** | `server/routerInstallationScript.js` currently configures `xlink-wg` and the WireGuard peer only — not the dedicated API user, `www-ssl` port `8443`, or restricted `input` firewall rule. |
| **Per-router credentials & multi-router command routing** | **Proposed (not built)** | Backend remains intentionally single-router (`ROUTER_CONNECTOR_ROUTER_ID` / `ROUTER_CONNECTOR_SITE_ID`). |
| **Physical MikroTik hEX S (`RB760iGS`, RouterOS `7.25.2`) over Starlink** | **Not physically verified** | Zero physical hardware tests have been run yet. |

---

## 2. Remaining External Integration Requirements

Before connecting even **one** real MikroTik router without an on-site computer:

1. **VPS Management Proxy (`server/gatewayManagementProxy.js`)**
   - Build and deploy the outbound-polling proxy on the Ubuntu VPS (co-located with `gatewayAgent.js`, no inbound public ports).
   - Keep `forward_guard` drop rules in `deploy/gateway-firewall/xlink-gateway.nft` intact; management traffic originates locally from the VPS (`OUTPUT -> wg0 -> 10.89.0.x:8443`).
   - Enforce fail-closed ownership verification against `/var/lib/xlink-gateway/peers.json` before contacting any tunnel IP.
2. **RouterOS API Bootstrap & Credentials**
   - Provision a dedicated least-privilege RouterOS API group and unique password for XLINK (never reuse the admin account or plaintext HTTP).
   - Enable `www-ssl` on port `8443` with verified TLS and restrict the RouterOS `input` firewall rule to `in-interface=xlink-wg src-address=<gatewayTunnelAddress>/32 dst-port=8443`.
   - Finalize whether RouterOS API credentials live solely in an encrypted VPS secret store keyed by `routerId` or in encrypted command envelopes.
3. **Production Gateway & Database Readiness**
   - Confirm `xlink-gateway.nft` matches the live WireGuard interface and survives reboot.
   - Confirm `gatewayAgent.js` runs supervised with `/var/lib/xlink-gateway/peers.json` (`0600` in `0700` dir).
   - Verify whether production MongoDB still holds legacy `10.88.0.0/24` reservations requiring `migrate:gateway-addresses`.
   - Configure live Paystack webhook secrets and Moolre SMS only during controlled staging/production rollout.

---

## 3. Unresolved Hardware Compatibility Questions

The following require physical validation on a lab **MikroTik hEX S (`RB760iGS`, RouterOS `7.25.2`)** connected via **Starlink**, without disturbing any existing **SityLink** configuration:

1. **SityLink coexistence:** Verify which interfaces, hotspot servers, firewall chains, address pools, and ports belong to SityLink so XLINK objects (`xlink-wg`, API user, firewall rule, hotspot profiles) cannot conflict or disrupt active SityLink service.
2. **RouterOS `7.25.2` script compatibility:** Confirm `:deserialize from=json ... options=json.no-string-conversion`, `:onerror err,attrs` HTTP status capture on `/tool fetch`, and subnet-overlap preflight on existing addresses.
3. **Clock / NTP & CA trust roots:** Verify accurate system time and CA roots on `RB760iGS` so `check-certificate=yes` validates Render's HTTPS certificate during enrollment.
4. **Starlink / CGNAT tunnel resilience:** Verify WireGuard handshake persistence with `persistent-keepalive=25s` through Starlink IP changes and brief satellite dropouts.
5. **Least-privilege REST API permissions & TLS:** Confirm exact RouterOS `7.25.2` permission flags needed for `/rest/system/resource`, `/rest/system/identity`, `/rest/interface`, `/rest/ip/hotspot`, `/rest/ip/hotspot/user`, and `/rest/ip/hotspot/active` over `www-ssl:8443` with certificate pinning or CA verification.
6. **Wall-clock expiry vs. `limit-uptime`:** Confirm behavior when a customer disconnects and reconnects before `expiresAt` versus enforcement by `expiryService.js`.
7. **Captive portal CHAP auto-connect:** Verify live `chapId` + `chapChallenge` submission from the hEX S login page to `/api/payments/auto-connect/:reference`.

---

## 4. Non-Regression Summary

- **No changes** were made to `server/routerAgent.js`, `server/routerInstallationScript.js`, `server/gatewayAgent.js`, `deploy/gateway-firewall/xlink-gateway.nft`, or any SityLink configuration.
- **No simulation API route** is mounted on Express (`GET /api/admin/simulation/status` remains `404`).
- **Production guard preserved:** `ROUTER_CONNECTOR_MODE` in production still requires `"remote"`, and `createSimulatedRouterConnector` throws if instantiated with `NODE_ENV=production` unless explicitly opted in by tests.
- **Existing behavior change (intentional bug fixes):**
  - `server/routerConnectivity.js` no longer reports `managementConnectionStatus: "connected"` when `connectionInfo` is missing/unknown and a generic error occurs.
  - `server/adminData.js` now passes `{ routerId: account.routerId }` on admin disconnect and block routes so wrong-router isolation matches expiry.
  - `src/App.tsx` `AdminOverview` now requires `manageable === true && status === "online"` before counting/displaying a router as manageable.
