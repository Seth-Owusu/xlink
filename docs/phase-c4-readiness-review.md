# Phase C4 Readiness Review & Design Sign-Off

> **Status:** Readiness review and design sign-off **only**. No application source files, firewall rules, WireGuard configs, RouterOS scripts, TLS settings, or credentials were modified. No external infrastructure (Render production, MongoDB Atlas production, Ubuntu VPS, SityLink, live Paystack/Moolre, or physical MikroTik hardware) was accessed.
>
> **Baseline:** `230` automated tests (`228` passed, `2` environment-skipped, `0` failed); `5/5` C3 acceptance tests passed; production build (`tsc -b && vite build`) succeeded. **Zero physical MikroTik or live VPS management proxy tests have occurred.**

---

## 1. Executive Summary

XLINK's **application-level contract** for single-router management is verified in simulation: `createSingleRouterManager()`, `createGatewayManagementProxy()`, `classifyRouterConnectivity()`, `HotspotAccount` idempotency, and router-scoped expiry agree on outcomes, report failures honestly, redact secrets, block unsafe cross-router calls, and stay disabled in production.

However, **live VPS management proxy integration is NOT ready to deploy to production or connect to a customer-facing MikroTik today**. Six concrete gaps remain before live traffic can be safely authorized:
1. Unfinalized design decisions on credential custody, `peers.json` sharing, TLS pinning, HMAC secret separation, Starlink polling cadence, and durable operation tracking (Section 3).
2. No live encrypted backend command queue for `vps-proxy` (existing `RouterCommand` is still bound to one `siteId`).
3. No live outbound-polling VPS daemon (`xlink-gateway-management-proxy`) or read-only peer ownership feed from `gatewayAgent.js`.
4. No RouterOS `www-ssl:8443` / least-privilege REST user / `input` firewall rule bootstrap in `server/routerInstallationScript.js`.
5. Unverified production VPS state (`xlink-gateway.nft` persistence, `gatewayAgent.js` supervision, and `10.88.0.0/24` → `10.89.0.0/24` MongoDB migration status).
6. Zero physical hardware validation on the **MikroTik hEX S (`RB760iGS`, RouterOS `7.25.2`)** over **Starlink** alongside the existing **SityLink** installation.

**Recommendation:** Keep `vps-proxy` **disabled in production**. Authorize **design sign-off + isolated dev/lab preparation** (Section 7), gated strictly by the prerequisites in Section 8.

---

## 2. Architecture Review & Inconsistencies Found

Inspection of Phases A, B, C1, C2, and C3 documents plus live source files (`gatewayManagementProxy.js`, `routerManagement.js`, `routerConnectivity.js`, `routerCommands.js`, `gatewayAgent.js`, `routerAgent.js`, `remoteRouter.js`, `routerInstallationScript.js`, `payments.js`, `expiryService.js`, `liveMonitorService.js`, `models/RouterCommand.js`, `models/Transaction.js`, `models/HotspotAccount.js`, `index.js`) identified the following inconsistencies, assumptions, and missing acceptance criteria:

| # | Area | Finding | Impact / Required Clarification |
| :---: | --- | --- | --- |
| 1 | **`peers.json` permissions** (`server/gatewayAgent.js:85–90`) | `createJsonPeerStateStore()` runs `chmod(dirname, 0o700)` and `chmod(filePath, 0o600)` on **every read**. | A separate unprivileged `xlink-proxy` user cannot read `peers.json` directly. Must be resolved in Decision B before implementing the VPS daemon. |
| 2 | **Operation ID & retry tracking** (`server/gatewayManagementProxy.js`, `payments.js`, `adminData.js`) | `createGatewayProxyRouterConnector` generates a fresh random `operationId` per call, and `proxy.handleRequest()` stores history only in memory (`idempotencyCacheSize = 512`). | Proxy-level `unsafe_retry_blocked` only triggers when a caller passes `retry: { isRetry: true, previousOperationId }`. Billing-level duplicate protection works via `HotspotAccount` uniqueness, not durable `operationId` continuity (Section 4). |
| 3 | **REST port doc drift** (`docs/remote-router-connectivity.md` vs `server/mikrotikService.js`) | One troubleshooting bullet mentions TCP `443`, while `mikrotikService.js` defaults to `8443` and the RouterOS snippet configures `www-ssl` on `8443`. | Standardize all VPS-proxy specs and lab checklists on **TCP `8443`** (`www-ssl`, TLS required). |
| 4 | **`server/index.js` vs `server/routerManagement.js` modes** | `routerManagement.js` allows `"vps-proxy"` in non-production, whereas `server/index.js:101` strictly accepts `["direct", "remote"]`. | Intentional safety boundary for C2–C4. Explicitly note that `ROUTER_CONNECTOR_MODE=vps-proxy` is **not** wired in `server/index.js` yet. |
| 5 | **Enrollment script scope** (`server/routerInstallationScript.js`) | Configures `xlink-wg` + WireGuard peer only. Does **not** create the RouterOS REST API user/group, enable `www-ssl:8443`, install a TLS cert, or add an `input` firewall rule. | Physical lab testing must manually apply and validate those steps before any `.rsc` automation is considered. |
| 6 | **Live monitor polling load** (`server/liveMonitorService.js`) | Polls `status()`, `activeSessions()`, and `interfaceTraffic()` every `4s` (`cacheTtlMs = 3s`) when an admin SSE client is attached (~`7` RouterOS REST HTTP calls every `4s`). | Acceptable on LAN; unverified and likely noisy over Starlink + WireGuard. Needs telemetry coalescing or a longer `vps-proxy` cadence. |
| 7 | **`RouterCommand` single-site binding** (`server/models/RouterCommand.js`) | Schema stores `siteId` (not `routerId`, `routerIdentity`, `gatewayId`, `tunnelAddress`, `transport`, `errorCode`, `uncertain`, or `retryOfCommandId`). | Extending `RouterCommand` (rather than creating a duplicate collection) is needed before live `vps-proxy` command queueing. |
| 8 | **Missing physical acceptance criteria** | None of the automated suites test RouterOS `7.25.2` JSON serialization quirks, `www-ssl` TLS handshake under Starlink CGNAT, or wall-clock expiry vs. `limit-uptime` after reconnect. | Addressed explicitly in the Hardware Lab Checklist (Section 5). |

**Unresolved environmental assumptions (not verified):**
- Live VPS OS/RAM/disk, whether `xlink-gateway.nft` is installed and persists across reboot, whether `gatewayAgent.js` runs under systemd with `peers.json` intact.
- Whether production MongoDB still holds legacy `10.88.0.0/24` address reservations.
- Which interfaces, hotspot servers, pools, and firewall chains belong to **SityLink** on the physical router.

---

## 3. Architectural Decision Register

Statuses: **`proposed`** = recommended direction awaiting operator sign-off; **`unresolved`** = requires experimental data or explicit policy approval before committing. *(None of these decisions have been physically validated on hardware or the live VPS.)*

### Decision A — RouterOS API Credential Custody
- **Options:**
  1. *VPS-local secret file (`0600`, owned by `xlink-proxy`, keyed by `routerId`)* — credentials never touch MongoDB or Render command envelopes.
  2. *Centralized encrypted storage in MongoDB, delivered per command inside AES-256-GCM envelope* — simplifies UI rotation from Render, enlarges database/secret blast radius.
- **Recommendation:** **Option 1 (VPS-local protected secret file)** for single-router phase.
- **Trade-offs:** Stronger blast-radius isolation (compromised MongoDB or Render read access cannot expose RouterOS write passwords), at the cost of updating one VPS file during credential rotation.
- **Must verify experimentally:** File permission checks under systemd (`LoadCredentialEncrypted` vs. `0600` file), reload behavior on password rotation, and exact least-privilege RouterOS `7.25.2` user policy flags.
- **Status:** **`proposed`**

### Decision B — Read-Only `peers.json` Snapshot vs. Local Unix Socket
- **Options:**
  1. *Atomic sanitized read-only snapshot* — `gatewayAgent.js` writes `{ version: 1, peers: [{ routerIdentity, tunnelAddress, allowedIps }] }` atomically to a separate directory (`0750` dir, `0640` file, group `xlink-peer-read`) while keeping `peers.json` strictly `0700`/`0600`.
  2. *Local Unix domain socket (`0660`)* — `gatewayAgent.js` serves read-only ownership lookups to `xlink-proxy`.
- **Recommendation:** **Option 1 (atomic sanitized read-only snapshot)** for the 1GB VPS single-router phase.
- **Trade-offs:** Zero long-lived IPC listener, zero deadlock risk if `gatewayAgent.js` restarts briefly, trivial unit testing with temp files, and no publicKey exposed to `xlink-proxy`. Slightly higher stale-read window (bounded by one write cycle; mitigated by fail-closed timestamp/revocation check).
- **Must verify experimentally:** Atomic rename + `fsync` permissions across `xlink-gateway` and `xlink-proxy` Linux users, plus ensuring `gatewayAgent.js` removes revoked peers from the snapshot immediately on revocation.
- **Status:** **`proposed`**

### Decision C — RouterOS `www-ssl:8443` Certificate Trust & Pinning Model
- **Options:**
  1. *Private XLINK CA signing per-router leaf certs (SAN = `IP:10.89.0.x`)* — VPS trusts only that private CA via `MIKROTIK_CA_FILE`; `rejectUnauthorized: true`.
  2. *Per-router self-signed certificate pinned by PEM/SHA-256 fingerprint on VPS*.
  3. *Public CA (ACME/Let's Encrypt)* — requires public DNS/HTTP-01 or DNS-01 automation.
- **Recommendation:** **Option 1 (Private XLINK CA, SAN matching tunnel IP)** — or Option 2 only if RouterOS `7.25.2` lab testing shows simpler cert import/renewal for a single site. Never disable TLS verification (`rejectUnauthorized: false` is forbidden).
- **Trade-offs:** Option 1 scales cleanly without manual fingerprint churn and avoids exposing internal tunnel IPs to public CT logs; requires keeping the CA private key strictly offline (never on Render or VPS). Option 3 adds unnecessary DNS/ACME failure modes for a private WireGuard IP.
- **Must verify experimentally:** Whether Node.js `https.request` with `caFile` validates a RouterOS `7.25.2` imported cert with `IP:10.89.0.x` SAN cleanly (including expiry warning & rotation test).
- **Status:** **`unresolved`** (depends on lab RouterOS `7.25.2` cert import test)

### Decision D — Separate Proxy HMAC Authentication Secret & Rotation Ownership
- **Options:**
  1. *Dedicated `ROUTER_GATEWAY_PROXY_SHARED_SECRET`* (distinct from `ROUTER_GATEWAY_SHARED_SECRET` used by `gatewayAgent.js` and `ROUTER_CONNECTOR_SHARED_SECRET` used by `routerAgent.js`).
  2. *Reuse `ROUTER_GATEWAY_SHARED_SECRET`* across both control-plane and data-plane endpoints.
- **Recommendation:** **Option 1 (dedicated secret per process/domain)** with domain-separated HKDF/HMAC AES payload key derivation and distinct endpoint prefixes (`/api/router-gateway/agent/*` vs. `/api/router-gateway/management/*`).
- **Trade-offs:** One extra environment variable on Render + VPS, in exchange for preventing a compromised management proxy from injecting `provision`/`revoke` WireGuard peer jobs. Rotation owner: platform operator during a coordinated maintenance window (single active secret initially, matching `gatewayAgent.js`).
- **Must verify experimentally:** Coordinated rotation runbook, NTP clock drift tolerance (`<= 30s` auth window), and replay nonce isolation in MongoDB.
- **Status:** **`proposed`**

### Decision E — Starlink / CGNAT Polling Cadence & Keepalive Expectations
- **Options:**
  1. *Conservative baseline:* WireGuard `persistent-keepalive=25s` (already in `routerInstallationScript.js`), proxy command poll `2s`–`5s` idle (backoff to `30s` on errors), live-monitor telemetry **coalesced** into one snapshot command every `10s`–`15s` when an admin SSE viewer is open (zero RouterOS polling when no admin is viewing!).
  2. *Aggressive `4s` uncoalesced polling* (current `liveMonitorService.js` default with 3 separate commands).
- **Recommendation:** **Option 1 (coalesced `10s`–`15s` telemetry when SSE clients exist; `25s` WG keepalive)**.
- **Trade-offs:** Modest delay in dashboard sparklines (`10s`–`15s` instead of `4s`), sharply lower Starlink latency jitter impact, fewer REST calls on the `hEX S` CPU, and smaller proxy RAM/TLS churn.
- **Must verify experimentally:** Actual RTT, jitter, packet loss, and CGNAT NAT-mapping timeout on the real Starlink link over 24+ hours (including forced WAN IP change / brief dish obstruction dropout).
- **Status:** **`unresolved`** (requires real Starlink measurements)

### Decision F — Operation ID Persistence Across Application Retries & Timeouts
- **Options:**
  1. *Extend existing `RouterCommand` collection* with `routerId`, `routerIdentity`, `gatewayId`, `tunnelAddress`, `transport`, `errorCode`, `uncertain`, `sourceType/sourceId`, and `retryOfCommandId`, plus add `lastCommandId` (optional) on `Transaction` — no separate redundant ledger collection.
  2. *Keep ephemeral in-memory `operationHistory` only.*
  3. *Create a brand-new standalone `OperationLedger` collection.*
- **Recommendation:** **Option 1 (extend `RouterCommand` + optional `Transaction.lastCommandId`)** before live integration.
- **Trade-offs:** Avoids duplicating MongoDB collections and TTL policies while making uncertain timeouts, admin retries, and duplicate webhooks durably auditable across Render/VPS restarts.
- **Must verify experimentally:** Partial-index/TTL sizing (`90d` purge already in `RouterCommand`), atomic `queued -> running` claim under concurrent retries, and recovery lookup semantics.
- **Status:** **`proposed`** (detailed in Section 4)

### Decision G — VPS Service Ownership & Least-Privilege Process Separation
- **Options:**
  1. *Two separate systemd services:* `xlink-gateway-agent` (`User=xlink-gateway`, `CAP_NET_ADMIN`, RW `peers.json`, publishes sanitized snapshot) and `xlink-gateway-management-proxy` (`User=xlink-proxy`, **zero** Linux capabilities, `NoNewPrivileges=true`, `ProtectSystem=strict`, `MemoryMax=192M`).
  2. *Single combined Node.js process holding `CAP_NET_ADMIN` + RouterOS API credentials.*
- **Recommendation:** **Option 1 (two separate systemd services)** with `MemoryMax` bounds (`160M` + `192M` planning estimates on the 1GB VPS).
- **Trade-offs:** ~55–95 MB additional Node.js RSS baseline vs. hard OS-level isolation between kernel WireGuard administration (`CAP_NET_ADMIN`) and network-facing HTTP/TLS parsing + RouterOS credentials.
- **Must verify experimentally:** Actual measured RSS/CPU/restart behavior on the 1GB VPS alongside existing OS services and `journald` log caps.
- **Status:** **`proposed`**

### Decision H — Monitoring & Truthful Connectivity State
- **Options:**
  1. *Retain strict 5-state classification* (`profileSaved`, `tunnelStatus`, `managementConnectionStatus`, `routerOsStatus`, `manageable` + `simulated`), adding `lastProxyHeartbeatAt`, `lastRouterOsSuccessAt`, and `lastErrorCode` in API responses while requiring **all** of: saved+enabled profile, fresh proxy heartbeat (`<= 45s`), and verified RouterOS REST response (`authenticated`).
  2. *Treat fresh WireGuard handshake as online/manageable.* (**Rejected** — violates core honesty requirement.)
- **Recommendation:** **Option 1** — keep existing `server/routerConnectivity.js` semantics unchanged.
- **Trade-offs:** Slightly stricter UI status (admins may see `"Tunnel connected · not manageable"` during setup or outages), eliminating false positives where payments would fail after checkout starts.
- **Must verify experimentally:** Real transition timings when Starlink drops, when `www-ssl` is stopped on the `hEX S`, and when credentials expire/rotate.
- **Status:** **`proposed`** (core classifier already implemented and test-verified)

---

## 4. Operation Idempotency & Durable Ledger Assessment

### 4.1 Investigation of the C3 Finding
In C3, `createGatewayProxyRouterConnector` generates a fresh random `operationId` (`op-${randomUUID()}`) on every `dispatch()`, and `createGatewayManagementProxy` keeps `operationHistory` strictly in memory. Therefore:
- **Within one direct proxy call:** duplicate `operationId`s are blocked (`409`, `duplicate_operation`) and unsafe non-idempotent retries are blocked when the caller passes `previousOperationId`.
- **Across billing/admin workflows & restarts today:**
  - `Transaction.reference` (unique) prevents duplicate payment verification.
  - `HotspotAccount` unique indexes (`unique_hotspot_account_transaction` on `transactionId`, and unique `{ routerId, usernameReference }`) prevent duplicate account records and unintended expiry extensions.
  - `mikrotikService.activateHotspotUser()` checks `findHotspotUser(username)` first and updates in place instead of creating duplicates.
- **Gap for live integration:** When a `POST`/write times out between Render ↔ VPS ↔ RouterOS, the operator/backend cannot durably tell whether the previous attempt is still `running`, `expired` with uncertain execution, or `failed` before reaching the router — nor can it prevent two overlapping admin clicks from racing each other in flight across restarts.

### 4.2 Is a Durable Operation Ledger Needed Before Live Integration?
**Yes — via extending `RouterCommand`, NOT a separate redundant collection.**
Before enabling live `vps-proxy` traffic:
1. Extend `RouterCommand` with `routerId`, `routerIdentity`, `gatewayId`, `tunnelAddress`, `transport`, `errorCode`, `uncertain` (boolean), `sourceType` (`"transaction" | "hotspot-account" | "admin" | "monitor"`), `sourceId`, and `retryOfCommandId`.
2. Add optional `lastCommandId` (string/ObjectId) on `Transaction` for quick audit correlation.
3. Enforce a short-lived **partial unique index** (or atomic check) so only one `"queued"`/`"running"` mutation command exists at a time for the same `(routerId, sourceId, operation)`.

*(Not implemented in C4 — documentation assessment only.)*

### 4.3 Lifecycle Behavior & Safe Retry Matrix

| Scenario / Operation | Idempotent on RouterOS? | Safe Behavior on Duplicate / Retry |
| --- | :---: | --- |
| **Duplicate Paystack webhook (`charge.success`)** | N/A (billing check first) | If `Transaction.activationStatus === "active"` or `HotspotAccount.accessStatus === "active"`: **no-op**, zero router command sent, `expiresAt` preserved. If `failed`: retry only if no command is currently `queued`/`running`, and reconcile via `findHotspotUser` first after any prior uncertain timeout. |
| **Admin `activation-retry`** | Uses `activateHotspotUser` | Reject `409` if `HotspotAccount` is `expired`/`revoked` or linked to another transaction; return `alreadyActive: true` without router call if already active; reject `409` if another command is in flight; record `retryOfCommandId`. |
| **`createHotspotUser`** | **No** (returns `409` if exists) | **Never blindly retry** after `timeout`/`invalid_response`. Run `findHotspotUser(username)` first; only create if confirmed absent. |
| **`activateHotspotUser`** | **Conditionally** (upsert by username, read-back verified) | Safe **only** for the same transaction's immutable credentials + `limitUptime` after confirming `HotspotAccount` is still `failed`/`pending` (never `expired`/`revoked`). Never extend `expiresAt` on retry. |
| **`disconnectHotspotUser`** | **Yes** | Removes active sessions for username and verifies none remain. Safe to retry with a new `commandId`. |
| **`disableHotspotUser`** | **Yes** | Sets `disabled=true` and disconnects active sessions; verified via read-back. Safe to retry (used by `expiryService.js`). |
| **`removeHotspotUser`** | **No** (destructive) | **Never blindly retry** after uncertain outcome; verify absence with `findHotspotUser(username)` first. |
| **Timeout with uncertain RouterOS outcome** | Depends on op | Mark command `expired`/`failed` with `uncertain: true`. Do **not** auto-retry writes. Late proxy results hitting Render after expiry receive `409` so stale state never overwrites newer state. |

**Avoiding duplicate customer accounts and conflicting router state:**
- Single source of truth for expiry/status remains MongoDB `HotspotAccount` (enforced by unique indexes on `transactionId` and `{ routerId, usernameReference }`).
- Username generated per paid transaction (`createAccessCredentials()`) is immutable and bound to one `routerId`.
- Before retrying a timed-out provisioning command, reconcile RouterOS state read-only (`findHotspotUser`) instead of guessing.

---

## 5. Physical Hardware Lab Validation Checklist

**Target hardware (UNVERIFIED — do NOT touch until explicitly approved):**
- MikroTik **hEX S (`RB760iGS`)**, **RouterOS `7.25.2`**
- Existing **Starlink** internet connection
- Existing **SityLink** installation (**must remain undisturbed**)

### 5.1 Prerequisites (Before Changing Anything)
- [ ] Written approval to begin lab validation during a low-traffic window.
- [ ] Full encrypted/offline backup (`/system/backup/save` + `/export show-sensitive` stored **offline**, never committed to git or pasted into chat) verified readable.
- [ ] Physical/local LAN console access available (WinBox/MAC-WinBox/serial) independent of Starlink and WireGuard.
- [ ] Complete read-only inventory of existing SityLink objects (interfaces, bridges, hotspot servers/profiles, DHCP pools, IP addresses, `/ip/service` ports, firewall filter/NAT chains, and existing WireGuard peers).
- [ ] Confirm Ubuntu VPS readiness in an isolated window (`xlink-gateway.nft` loaded, matches `wg0`, persists across reboot; `10.89.0.0/24` migration status confirmed; `gatewayAgent.js` healthy).
- [ ] Decide temporary lab test credentials/CA (never reuse production admin password).

### 5.2 Validation Steps & Expected Observations
1. **NTP & CA trust roots:** Verify accurate router clock and root CA certificates so `/tool fetch check-certificate=yes` trusts the test API HTTPS origin.
2. **RouterOS `7.25.2` script dry-run / enrollment:** Confirm `:deserialize from=json ... options=json.no-string-conversion`, `:onerror err,attrs` HTTP status capture, and IPv4 subnet-overlap preflight on all existing `/ip/address` entries.
   - *Expected:* `xlink-wg` created with `comment="xlink:<routerId>"`; private key stays on device; peer `allowed-address=10.89.0.1/32` and `persistent-keepalive=25s`; **zero** SityLink objects touched.
3. **WireGuard tunnel over Starlink / CGNAT:** Observe fresh handshake on VPS `wg0` (`latestHandshakeSeconds < 120s`), measure RTT/jitter, simulate brief disconnect/IP change.
   - *Expected:* Handshake recovers automatically without manual restart; `forward_guard` blocks peer-to-peer and forwarded transit traffic; VPS **host-local** `OUTPUT -> wg0` remains reachable with IP forwarding OFF.
4. **Least-privilege REST API & TLS (`www-ssl:8443`):** Create dedicated API group/user (avoid full `admin`/`sensitive` where not required), restrict `/ip/service www-ssl` port `8443` and firewall `input` strictly to `in-interface=xlink-wg src-address=10.89.0.1/32 dst-port=8443`.
   - *Expected:* Authenticated HTTPS GET to `/rest/system/resource`, `/rest/system/identity`, `/rest/interface`, `/rest/ip/hotspot`, `/rest/ip/hotspot/user`, `/rest/ip/hotspot/active` succeeds via `caFile`; WAN port `8443` and plaintext HTTP fail closed; wrong credentials return `401`.
5. **Provisioning / disconnect / expiry cycle (test account only):** Create, verify read-back (`.id`, `disabled`, `limit-uptime`), connect a test Wi-Fi client, disconnect session, disable on expiry, verify wall-clock vs `limit-uptime` behavior on reconnect.
6. **Captive portal CHAP auto-connect:** Confirm `chapId` + `chapChallenge` flow works from the hEX S login page against `/api/payments/auto-connect/:reference`.
7. **24-hour stability & load check:** Measure `hEX S` CPU/RAM and VPS RSS/CPU under the chosen coalesced polling cadence (Decision E).

### 5.3 Rollback Requirements
- Keep pre-change `/system/backup` ready on local laptop.
- Remove only XLINK-owned objects (`comment="xlink:<routerId>"`, `xlink-wg`, test API user/group, XLINK `input` TCP `8443` rule) and restore `/ip/service www-ssl` to prior state if reverting.
- Revoke the lab router registration on the test gateway (`peers.json` removes peer).
- Never flush firewall tables or reset router config wholesale.

### 5.4 Explicit Stop Conditions (Abort Immediately)
- **Any** disruption to SityLink hotspot clients, DHCP, DNS, or WAN routing.
- **Any** IP subnet overlap between `10.89.0.0/24` and existing router/LAN/SityLink routes.
- RouterOS `7.25.2` script throws unexpected error modifying or failing to isolate unmarked objects.
- TLS verification cannot be made strict (`rejectUnauthorized: true`) without disabling certificate checks.
- WireGuard traffic causes unexpected forwarding across `wg0` (`forward_guard` violated).
- `hEX S` CPU spikes persistently above safe threshold or memory drops critically under telemetry polling.

---

## 6. Risk Register

| ID | Risk | Likelihood | Impact | Mitigation | Status |
| :---: | --- | :---: | :---: | --- | --- |
| R1 | Accidental disruption of existing **SityLink** service on `RB760iGS` | Medium | **Critical** | Local console access, full offline backup, inventory preflight, `xlink:` marker ownership, strict stop conditions | Open (pre-lab) |
| R2 | Unverified **RouterOS `7.25.2`** `.rsc`/REST JSON behavior breaks enrollment or read-back | Medium | High | Manual lab dry-run before extending `.rsc`; strict read-back verification in `mikrotikService.js` | Open (pre-lab) |
| R3 | Cross-router command misrouting (future multi-router or wrong config) | Low | **Critical** | Single-router binding at 3 layers + `peers.json` `(routerIdentity, tunnelAddress, /32)` verification | Mitigated in dev |
| R4 | Uncertain timeout on write leaves RouterOS and MongoDB out of sync | Medium | High | Extend `RouterCommand` ledger, `uncertain: true`, block blind retry, reconcile via `findHotspotUser` | Open (C5 design) |
| R5 | Self-signed / expiring TLS cert causes silent outage or pressure to disable TLS | Medium | High | Hard prohibition on `rejectUnauthorized: false`; Private CA + cert expiry monitoring | Open (Decision C) |
| R6 | `peers.json` permission conflict (`0700`/`0600`) breaks unprivileged proxy | High (if ignored) | Medium | Resolve via atomic sanitized snapshot (Decision B) before writing daemon | Open (Decision B) |
| R7 | Unbounded polling over **Starlink** degrades router CPU or dashboard accuracy | Medium | Medium | Coalesce telemetry, poll only with active SSE viewers, `10s`–`15s` cadence (Decision E) | Open (Decision E) |
| R8 | Credential leak via logs, MongoDB, or shared HMAC secret | Low | **Critical** | VPS-local `0600` creds (Decision A), distinct proxy HMAC secret (Decision D), deep redaction verified in C2/C3 | Mitigated in dev |
| R9 | 1GB VPS OOM if Node services/logs run unbounded | Low–Medium | High | Two separate lightweight daemons, `MemoryMax` limits, zero local DB/broker, journald rotation | Open (verify live) |
| R10 | Legacy `10.88.0.0/24` reservations remain in production MongoDB | Unknown | Medium | Check read-only before any live rollout; run `migrate:gateway-addresses` only if approved | Unverified |

---

## 7. Final Go / No-Go Matrix

Each scope is evaluated independently. Passing simulated tests **never** grants a Go for live infrastructure or hardware.

| Scope | Decision | Rationale |
| --- | :---: | --- |
| **Continued simulated development** (dev workspace only) | **GO** | `228/230` tests pass (`2` env-skipped, `0` failed), clean build, strict production guards verified, zero live risk. |
| **Live VPS development in an isolated test environment** | **CONDITIONAL NO-GO** | Do **not** start until Decisions A–G are signed off, `RouterCommand` is extended (durable ledger), and the isolated VPS daemon + snapshot reader pass dev tests (including Linux `nft --check` and disposable Mongo tests). |
| **Physical MikroTik lab integration (`hEX S RB760iGS`, `7.25.2`)** | **NO-GO (pending lab approval)** | Requires explicit operator authorization, offline backup, SityLink inventory, local console access, and adherence to Section 5 stop conditions. |
| **Production VPS deployment** | **NO-GO** | Blocked on isolated VPS testing, physical lab validation, TLS pinning/rotation validation, 1GB VPS memory measurements, `10.88→10.89` migration audit, and `xlink-gateway.nft` reboot persistence. |
| **Multi-router support** | **NO-GO** | Intentionally out of scope until **one** real MikroTik router is proven end-to-end in production-like stability testing. |

---

## 8. Exact Prerequisites to Begin the Next Phase (C5 — Proposed Live-Proxy Dev Implementation)

Before starting any C5 implementation (still isolated from production and physical hardware until separately approved):

1. **Operator sign-off on Decisions A–H** (confirming any overrides to the recommendations in Section 3, especially Decision A credential custody, Decision B snapshot vs. socket, Decision D separate HMAC secret, and Decision F `RouterCommand` extension).
2. **Written scope approval for C5 (dev/test only):**
   - Extend `RouterCommand` schema (durable ledger + optional `Transaction.lastCommandId`) without breaking existing `remote` `siteId` compatibility.
   - Add sanitized read-only peer snapshot writer option to `server/gatewayAgent.js` (leaving `peers.json` strictly `0700`/`0600`).
   - Build the outbound-polling VPS proxy worker + `/api/router-gateway/management/*` backend endpoints with distinct HMAC secret + replay nonces + AES-256-GCM AAD binding.
   - Verify with loopback HTTPS mock RouterOS + real `nft --check` (on Linux) + disposable MongoDB integration test.
3. **Separate explicit approval gate** before touching **any** live VPS host, Render production environment, production MongoDB Atlas, or the physical **MikroTik `hEX S RB760iGS`** / **SityLink** installation.
