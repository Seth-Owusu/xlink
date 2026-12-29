# VPS Management Proxy Specification (Phase C7 / Pre-Lab Blueprint)

This document defines the approved architecture and transport contract for **centralized MikroTik hotspot management through the existing Ubuntu VPS WireGuard gateway**, with **no extra PC or Raspberry Pi required at each hotspot site**.

> **Status:** Approved design and simulated/application integration complete in the development workspace. **Nothing below has been deployed to or verified against the live VPS, physical MikroTik hEX S, or production backend.**

---

## 1. Existing Implemented Functionality (Reuse As-Is)

| Component | Repository Files | What Exists Today |
| --- | --- | --- |
| **Encrypted command queue & HMAC auth** | `server/remoteRouter.js`, `server/routerCommands.js`, `server/models/RouterCommand.js`, `server/models/RouterConnectorStatus.js`, `server/models/ConnectorNonce.js` | Outbound HTTPS polling (`/api/connector/poll`, `/api/connector/commands/:commandId/result`), HMAC-SHA256 + timestamp + replay nonce, AES-256-GCM payload encryption (90-day TTL), allowlisted commands. Legacy `remote` transport remains supported. |
| **Durable operation coordinator & lease recovery** | `server/durableRouterOperations.js`, `server/models/RouterCommand.js` | Reuses `RouterCommand` with `"uncertain"` status, partial unique index `unique_active_router_command_source`, optional `Transaction.lastCommandId`, reconciliation-gated retries, `30s` `leaseExpiresAt` execution leases, `sweepExpiredLeases()`, and stoppable `createLeaseRecoveryWorker()`. |
| **Isolated management proxy (simulated)** | `server/gatewayManagementProxy.js` | Fail-closed proxy contract enforcing `(routerId, routerIdentity, tunnelAddress, gatewayId)` binding, redaction, idempotency classification, and simulated connector acceptance tests. |
| **RouterOS 7 REST client** | `server/mikrotikService.js` | HTTPS REST client (`/rest/...`, port `8443`, TLS required in production, optional `caFile`), typed error states (`authentication_failed`, `certificate_error`, `disconnected`), read/write hotspot user operations. |
| **On-site fallback connector** | `server/routerAgent.js` | Standalone Node.js process wrapping `createOnsiteRouterAgent` + `createMikroTikService`. Remains supported for sites with a LAN host. |
| **VPS WireGuard peer lifecycle** | `server/gatewayAgent.js`, `server/routerGateway.js`, `server/routerGatewayRuntime.js`, `server/routerEnrollment.js` | Polls Render (`/api/router-gateway/agent/poll`, `/status`, `/jobs/:jobId/result`), manages `wg` peers via `execFile("wg", ...)`, uses `/var/lib/xlink-gateway/peers.json` as ownership authority, tracks handshakes and rx/tx counters. |
| **RouterOS 7.x `.rsc` enrollment** | `server/routerInstallationScript.js` | Issues one-command script that creates `xlink-wg`, keeps the WireGuard private key on RouterOS, redeems token over HTTPS, adds VPS peer with `allowed-address=<gatewayTunnelAddress>/32` and `persistent-keepalive=25s`. |
| **Forwarding isolation firewall** | `deploy/gateway-firewall/xlink-gateway.nft` | Dedicated `inet xlink_gateway` `forward_guard` chain dropping all forwarded traffic involving `wg0` (peer-to-peer, ingress, egress). |
| **4-state connectivity model** | `server/routerConnectivity.js`, `server/adminData.js`, `server/hotspotAccounts.js`, `server/expiryService.js` | Separates `profileSaved`, `tunnelStatus`, `managementConnectionStatus`, and `routerOsStatus`, with `manageable: true` only when management connection is up and RouterOS responds. |

---

## 2. Finalized Architectural Decisions (A–H)

All eight Phase C4 decisions are now finalized:

| Decision | Approved Design | Key Operational Requirements |
| --- | --- | --- |
| **A — Credential custody** | VPS-local credential store owned by the proxy service, keyed by `routerId`. | Restrictive permissions (`0700` dir, `0600` file). RouterOS API credentials never traverse Render responses or browser clients. |
| **B — Peer-state sharing** | Sanitized, atomic, read-only peer-state snapshot written by `gatewayAgent.js`. | Keep `/var/lib/xlink-gateway/peers.json` private (`0600`). Proxy reads only the sanitized snapshot (e.g., `peers-snapshot.json`) containing active `(routerId, tunnelAddress, status)`. |
| **C — TLS trust model (Finalized)** | **Private internal CA signing per-router TLS certificates** for RouterOS `www-ssl:8443`. | CA private key stored offline (never on routers or Render). Proxy loads the CA public cert read-only (`caFile`) to validate leaf certs. Each router leaf cert binds CN/SAN to its assigned `<tunnelAddress>` and `routerIdentity`. No insecure TLS bypass flags permitted. Rotate leaf certs prior to expiry or on router reprovisioning; revoke/replace by issuing a new leaf cert and removing the compromised peer from the snapshot. |
| **D — HMAC authentication** | Dedicated `ROUTER_GATEWAY_PROXY_SHARED_SECRET`. | Separate from WireGuard gateway agent and legacy onsite connector secrets. Supports zero-downtime key rotation via dual-window acceptance on Render during planned rollovers. |
| **E — Starlink polling cadence (Finalized)** | **Adaptive `15s` base poll interval, `10s` per-request timeout, jittered exponential backoff.** | When idle or encountering transient Starlink/CGNAT dropouts, backoff steps: `15s → 22s → 34s → 50s → 60s` cap with `±20%` random jitter, resetting immediately to `15s` on first successful poll. |
| **F — Operation idempotency** | Extend existing `RouterCommand` collection + optional `Transaction.lastCommandId`. | Single durable ledger; no redundant collection. Partial unique index `unique_active_router_command_source` prevents concurrent duplicate execution per `(routerId, sourceType, sourceId, operation)`. |
| **G — Service separation** | Separate systemd services for `gatewayAgent` and `gatewayManagementProxy`. | `gatewayAgent` holds minimal capability for `wg` peer management. The management proxy requires **no Linux capabilities** and no inbound public ports. |
| **H — Connectivity honesty** | Strict connectivity classifier preserved end-to-end. | A healthy WireGuard tunnel handshake alone never reports a router as `manageable: true` or `online`. Failed/uncertain activations never mark hotspot accounts active. |

---

## 3. Render ↔ VPS Management Proxy Transport Contract

### 3.1 Authentication Headers
Every outbound HTTPS request from the VPS management proxy to Render includes:
- `X-XLink-Proxy-Timestamp`: Unix milliseconds (skew window enforced, e.g., `±60s`).
- `X-XLink-Proxy-Nonce`: Unique per-request nonce stored in `ConnectorNonce` for replay rejection.
- `X-XLink-Proxy-Signature`: `HMAC-SHA256(ROUTER_GATEWAY_PROXY_SHARED_SECRET, timestamp + "." + nonce + "." + rawBody)`.

### 3.2 Poll Request & Response (`POST /api/router-gateway/management/poll`)
*Not yet mounted in production Express server.*

Request envelope:
```json
{
  "gatewayId": "gw-vps-01",
  "pollIntervalMs": 15000,
  "routerHealth": [
    {
      "routerId": "607f...",
      "tunnelAddress": "10.89.0.10",
      "managementConnectionStatus": "connected",
      "routerOsStatus": "online",
      "lastCheckedAt": "2026-12-23T18:00:00.000Z"
    }
  ]
}
```

Response envelope:
```json
{
  "nextPollMs": 15000,
  "commands": [
    {
      "commandId": "op-...",
      "routerId": "607f...",
      "routerIdentity": "11111111-...",
      "tunnelAddress": "10.89.0.10",
      "gatewayId": "gw-vps-01",
      "operation": "createHotspotUser",
      "encryptedPayload": { "iv": "...", "authTag": "...", "ciphertext": "..." },
      "leaseExpiresAt": "2026-12-23T18:00:30.000Z",
      "expiresAt": "2026-12-23T18:00:30.000Z"
    }
  ]
}
```

### 3.3 Result Submission (`POST /api/router-gateway/management/commands/:commandId/result`)
Request envelope:
```json
{
  "gatewayId": "gw-vps-01",
  "routerId": "607f...",
  "routerIdentity": "11111111-...",
  "status": "succeeded",
  "uncertain": false,
  "errorCode": null,
  "error": null,
  "result": { "username": "xl_..." }
}
```

Fail-closed rules:
- Mismatched `routerId`, `routerIdentity`, or `gatewayId` is rejected with `403` and cannot overwrite the command record.
- Invalid or unparsable proxy responses transition the command to `uncertain` (`reconciliationStatus: "pending"`).
- Responses arriving after lease expiry transition (`status: "uncertain"`, `errorCode: "lease_expired"`) are rejected (`409 invalid_state`).

### 3.4 Command Lease & Recovery Semantics
- On atomic `claim()`, `leaseExpiresAt` is set to `now + 30_000ms` (3× the `10s` per-request HTTP timeout).
- On normal completion, `leaseExpiresAt` is cleared to `null`.
- `createLeaseRecoveryWorker` runs `sweepExpiredLeases()` periodically (default `15s`) and atomically transitions any `status: "running"` document with `leaseExpiresAt <= now` to:
  - `status: "uncertain"`
  - `uncertain: true`
  - `errorCode: "lease_expired"`
  - `reconciliationStatus: "pending"`
  - `leaseExpiresAt: null`
- Non-idempotent commands in `uncertain` state **cannot** be retried until `reconcileOperation` runs `findHotspotUser` and records `not_found_retryable` (or resolves as `found_succeeded`).

---

## 4. Security Boundaries & Non-Negotiables
- WireGuard private keys are generated on RouterOS and **never** leave the router.
- No inbound ports opened at Starlink hotspot sites; no public IP required per site.
- `forward_guard` in `xlink-gateway.nft` stays enabled (no peer-to-peer forwarding, no router-to-internet transit via VPS).
- Fail closed on missing/revoked ownership in the read-only peer snapshot, TLS certificate/SAN mismatch, expired lease, or replay nonce collision.
- Existing `server/routerAgent.js` (`remote`), `direct`, and `simulated` modes remain supported.

---

## 5. Lab Rollout & Hardware Validation Sequence

Before enabling live `vps-proxy` traffic for a real MikroTik hEX S (`RB760iGS`, RouterOS `7.25.2`):

1. **Disposable MongoDB verification (dev/CI):**
   - Run `XLINK_RUN_MONGO_DURABLE_OPS_INTEGRATION=1 node --test server/test/durableRouterOperations.mongo.integration.test.js` against a disposable local MongoDB instance to confirm partial unique indexes, lease sweeps, and router-bound reconciliation.
2. **Internal CA & leaf certificate provisioning:**
   - Generate offline internal XLINK CA keypair; distribute only the public CA cert to the VPS proxy directory (read-only).
   - Issue a test leaf cert with CN/SAN matching the lab router's `<tunnelAddress>` (`10.89.0.x`) and `routerIdentity`.
3. **RouterOS 7.25.2 `.rsc` & REST API verification:**
   - Verify `:deserialize from=json ... options=json.no-string-conversion` and `:onerror err,attrs` behavior on `/api/router-enrollment/redeem`.
   - Confirm NTP/clock sync and CA trust store for `check-certificate=yes`.
   - Configure dedicated non-admin `rest-api` group, `www-ssl` on port `8443` with the leaf cert, and input firewall rule strictly for `in-interface=xlink-wg src-address=<gatewayTunnelAddress>/32 dst-port=8443 protocol=tcp`.
   - Confirm `/rest/system/resource`, `/rest/system/identity`, `/rest/interface`, `/rest/ip/hotspot`, `/rest/ip/hotspot/user`, and `/rest/ip/hotspot/active` work with zero plaintext HTTP.
4. **VPS gateway & Starlink endurance test:**
   - Confirm `xlink-gateway.nft` matches the live WireGuard interface name and persists across reboot.
   - Verify `gatewayAgent.js` writes the sanitized read-only peer snapshot atomically while keeping `peers.json` `0600` inside `0700`.
   - Verify `15s` adaptive polling, `10s` timeout, and `15s→60s` jittered backoff during simulated Starlink dropouts.
   - Verify `30s` lease sweep recovers a forcibly terminated proxy/app process without duplicate hotspot users.
5. **Wall-clock expiry & captive portal auto-connect:**
   - Validate RouterOS `limit-uptime` behavior versus `expiryService.js` wall-clock `expiresAt`.
   - Verify CHAP login (`chapId` + `chapChallenge`) against `/api/payments/auto-connect/:reference`.
