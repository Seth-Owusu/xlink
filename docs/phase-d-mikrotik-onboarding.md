# Phase D: Fresh XLINK-Only MikroTik hEX S (RB760iGS / RouterOS 7.25.2) Onboarding

> **Honesty notice:** Everything implemented in this workspace is verified by automated unit and integration tests using simulated/in-memory backends. **No physical MikroTik hEX S, live VPS, Render deployment, or production MongoDB instance has been connected or modified.**

---

## 1. Architecture Gap Assessment (Before vs. After Phase D)

| Area | Before Phase D | Built in Phase D |
| --- | --- | --- |
| **Generated `.rsc` script** | Created WireGuard `xlink-wg` + peer only; no API user, no `www-ssl:8443`, no firewall rule, no verification callback. | Added `createFreshXlinkRouterConfiguration()` for **fresh XLINK-only** RouterOS 7.25.2 routers (zero SityLink dependency). Configures `xlink-wg`, least-privilege `xlink-api-group`/`xlink-api`, disables legacy plaintext services (`telnet`, `ftp`, `www`, `api`), prepares `www-ssl:8443` restricted to `<gatewayTunnelAddress>/32`, adds scoped `/ip/firewall/filter` input rule on `in-interface=xlink-wg`, and reports bootstrap status via Stage 6 callback. |
| **Peer-state sharing (Decision B)** | `gatewayAgent.js` wrote only private `0600` `peers.json` (which excluded `routerId`). | Added atomic `createSanitizedPeerSnapshotWriter()` writing `peers-snapshot.json` with `{ routerId, routerIdentity, tunnelAddress, status, lastHandshakeSeconds }` and **zero** WireGuard public/private keys. Added `peerDirectory` to `pollAgent()` without altering existing `managedPeers` schema. |
| **VPS management proxy daemon (Decisions A, C, D, E, G)** | `gatewayManagementProxy.js` was simulated-only with no runnable daemon. | Created `server/vpsManagementProxyAgent.js`: loads `0600` local credential store, reads sanitized snapshot (fails closed on unverified/revoked peers), verifies RouterOS `www-ssl:8443` with internal CA (`caFile`), signs Render requests with dedicated `ROUTER_GATEWAY_PROXY_SHARED_SECRET`, and polls with adaptive `15s` interval, `10s` timeout, and jittered exponential backoff (`15s → 60s` cap). |
| **Render proxy transport routes** | No HMAC-authenticated endpoints existed for the management proxy. | Created `server/gatewayProxyTransport.js` mounted at `/api/router-gateway/management` (`POST /poll` and `POST /commands/:commandId/result`), backed by `claimForGateway()` with `30s` leases, nonce replay protection, strict `routerId`/`routerIdentity`/`gatewayId` checks, and late-result rejection (`409`). |
| **Bootstrap self-verification & 6-stage onboarding status** | Enrollment and WireGuard status were separate; no self-verification callback or unified checklist existed. | Added `POST /api/router-enrollment/verify` (one-time SHA-256-hashed token), `GET /api/admin/routers/:id/onboarding-status`, and mode selector + **Verify Connection Status** checklist in the Admin Router Installation panel. A router's self-report **never** marks it `online` or `manageable`. |

---

## 2. Generated Fresh-XLINK Onboarding Flow

1. **Admin creates router profile** (`vendor: mikrotik`, `deviceModel: RB760iGS`, `firmwareVersion: 7.25.2`) and chooses **Fresh XLINK-only** mode.
2. **Admin generates one-time command** (`POST /api/admin/routers/:id/installation-script` with `{ mode: "fresh-xlink" }`). Fails closed (`503`) unless the VPS WireGuard gateway agent has a fresh authenticated heartbeat.
3. **Router executes bootstrap** over WinBox Terminal:
   - Downloads personalized `.rsc` from `GET /api/router-installation/:routerId/config` using the 15-min one-time bearer token (`check-certificate=yes`).
   - **Preflight:** Checks RouterOS `7.x`, board/architecture, WireGuard support, and enables NTP client.
   - **Stage 1–4:** Creates `xlink-wg` (private key stays on RouterOS), redeems enrollment token + device public key at `POST /api/router-enrollment/redeem`, validates response bounds, adds `<tunnelAddress>/32` and VPS peer (`persistent-keepalive=25s`).
   - **Stage 5:** Creates `xlink-api-group` (`rest-api,read,write,test,!sensitive`) and `xlink-api` user with an ephemeral CSPRNG password (never stored in MongoDB), disables plaintext services (`telnet`, `ftp`, `www`, `api`), configures `www-ssl:8443` scoped to `<gatewayTunnelAddress>/32`, and inserts a scoped firewall `input` accept rule on `in-interface=xlink-wg`.
   - **Stage 6:** Sends one-time bootstrap self-report to `POST /api/router-enrollment/verify`.
   - **Stage 7:** Adds XLINK API walled-garden rule if hotspot is present.

---

## 3. Exact Prerequisites for First Physical hEX S Test

1. **Backend (Render):**
   - Set `PUBLIC_API_URL` (HTTPS origin), `ROUTER_GATEWAY_ENABLED=true`, `ROUTER_GATEWAY_ID`, `ROUTER_GATEWAY_SHARED_SECRET`, `ROUTER_GATEWAY_PROXY_SHARED_SECRET` (distinct 32+ char secret), `ROUTER_GATEWAY_TUNNEL_CIDR`, `ROUTER_GATEWAY_TUNNEL_ADDRESS`, `ROUTER_GATEWAY_PUBLIC_KEY`, `ROUTER_GATEWAY_ENDPOINT_ADDRESS`, `ROUTER_GATEWAY_ENDPOINT_PORT`, and `ACCESS_CREDENTIAL_ENCRYPTION_KEY`.
2. **VPS WireGuard gateway (`gatewayAgent.js`):**
   - Confirm `wg0` interface matches `ROUTER_GATEWAY_PUBLIC_KEY`, `xlink-gateway.nft` `forward_guard` is active and persistent across reboot.
   - Set `ROUTER_GATEWAY_PEER_SNAPSHOT_PATH=/var/lib/xlink-gateway/peers-snapshot.json` and confirm `gatewayAgent` heartbeat shows `available` in XLINK Admin.
3. **Internal CA & leaf certificate (Decision C):**
   - Generate offline XLINK internal CA keypair. Place the **public** CA cert on the VPS (`ROUTER_GATEWAY_PROXY_CA_FILE`).
   - Issue a leaf cert + key bound to the router's assigned `<tunnelAddress>` (`10.89.0.x`) and import it on RouterOS as `xlink-router-tls`, then enable `www-ssl`.
4. **VPS management proxy daemon (`server/vpsManagementProxyAgent.js`):**
   - Run as a separate unprivileged systemd service (zero Linux capabilities).
   - Store the router's `xlink-api` password in `/var/lib/xlink-proxy/router-credentials.json` (mode `0600`) keyed by `routerId`.
   - Start with `ROUTER_GATEWAY_BACKEND_URL`, `ROUTER_GATEWAY_ID`, `ROUTER_GATEWAY_PROXY_SHARED_SECRET`, `ACCESS_CREDENTIAL_ENCRYPTION_KEY`, `ROUTER_GATEWAY_PEER_SNAPSHOT_PATH`, `ROUTER_GATEWAY_PROXY_CREDENTIALS_FILE`, and `ROUTER_GATEWAY_PROXY_CA_FILE`.
5. **Physical MikroTik hEX S (`RB760iGS`, RouterOS `7.25.2`):**
   - Internet connectivity on WAN port (Starlink/DHCP), correct NTP clock, trusted root CA certificates for Render HTTPS.
   - Paste the generated one-command bootstrap into WinBox Terminal, then click **Verify Connection Status** in XLINK Admin to confirm all 6 stages reach `manageable` / `hardwareVerified: true`.

---

## 4. Simulated vs. Hardware-Verified Status

- **Verified in development workspace (automated tests):** Script syntax invariants, fresh XLINK-only onboarding flow, one-time token replay rejection, 6-stage honest status classifier, sanitized peer snapshot stripping keys, `0600` credential enforcement, adaptive `15s` jittered backoff, HMAC transport auth/replay/lease rejection, and frontend build.
- **NOT yet verified on real hardware:** RouterOS 7.25.2 live `.rsc` execution, Starlink/CGNAT WireGuard handshake persistence, offline internal-CA TLS handshake on `www-ssl:8443`, VPS `gatewayAgent` + `vpsManagementProxyAgent` systemd services, and captive portal CHAP login.
