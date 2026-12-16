# Remote MikroTik connectivity

## Feasibility and architecture decision

XLINK preserves its existing on-site Node.js connector on the router's
management LAN. It initiates signed HTTPS requests to the API and executes a
fixed set of MikroTik operations through the existing `createMikroTikService`
REST client. Phase 2 adds a separate, optional VPS WireGuard gateway agent for
peer lifecycle and actual handshake reporting. It does not replace the
on-site connector, route customer traffic through the VPS, or yet provide a
RouterOS management proxy.

### Render and direct WireGuard

Render documents outbound IP ranges and optional dedicated outbound IPs, but
does not document support for a service creating a privileged TUN/WireGuard
interface or installing routes in its hosting network namespace. A WireGuard
userspace package or CLI alone cannot provide the required host routing
capabilities. Direct Render-to-router WireGuard is therefore not a supported
or verified design for this project. A fixed Render egress IP would help with
allowlisting, but it does not create a VPN route and dedicated IPs require a
paid Render workspace plan.

Render's outbound-IP documentation describes egress addresses, not a guarantee
of arbitrary UDP transport, privileged network-interface creation, or route
management. Even if a particular service can send UDP packets, that alone is
not enough to route application traffic into a WireGuard tunnel. The connector
architecture uses documented HTTPS egress and does not need a static source IP.

Render's regions are in the United States, Germany, and Singapore; choose the
region closest to the API's other services, not as a substitute for a tunnel.
Outbound traffic from the connector works through Starlink CGNAT because the
connector starts the HTTPS connection. No public inbound IP or port mapping at
the hotspot is needed.

### Options compared

| Option | Cost | Reliability | Complexity | Security and maintenance |
| --- | --- | --- | --- | --- |
| A. Router WireGuard directly to Render | No extra VPS, but Render network capability is not documented | Not a production-safe assumption | High: requires TUN, routes, UDP and platform privileges | Cannot be verified on Render; not selected |
| B. VPS WireGuard gateway (optional Phase 2 foundation) | Existing VPS and operating costs | Adds a VPS and tunnel dependency | High: peer lifecycle, firewall, routing and monitoring | HMAC-authenticated outbound agent; management proxy and isolation policy remain deployment prerequisites |
| C. On-site outbound connector (existing) | Existing host/service costs | Recovers automatically after WAN/router interruptions; requires local power and a working host | Lowest: one Node process | Small attack surface: HTTPS only outbound, typed commands, signed requests, restricted LAN access |

The estimate for an on-site computer is a planning range, not a quotation.
Using an existing always-on computer avoids that purchase. A small Linux
computer with 1 vCPU, 512 MB RAM, 1 GB free disk and a UPS is ample for this
connector. The existing connector remains the only implemented RouterOS
command path. The optional VPS gateway currently manages WireGuard peers and
reports handshakes only.
Incremental cloud cost for this design is approximately USD $0/month beyond
the existing Render and Atlas subscriptions; allow roughly USD $1–5/month for
the on-site host's power, depending on local electricity costs. Render plan
and MongoDB charges remain unchanged.

### Communication and command safety

1. The agent polls `POST /api/connector/poll` over HTTPS. Every request is
   HMAC-signed with a timestamp, unique nonce, site ID, method, URL and body
   hash. The backend rejects stale, invalid and replayed requests.
2. The backend stores commands in MongoDB. Only the server creates allowlisted
   operations; the agent cannot supply RouterOS URLs or arbitrary commands.
   The command payload is encrypted at rest in the queue.
3. MongoDB atomically claims each command once (`queued` to `running`); repeat
   polls cannot execute it twice. The agent acknowledges success or failure,
   which is stored with the command record. An uncertain command times out and
   is not reissued automatically. Check the router before manually retrying an
   operation whose acknowledgement was lost. Command result records are
   retained for 90 days.
4. The agent calls the existing RouterOS REST service locally over HTTPS.
   Router credentials exist only on the on-site host. The router is not
   reachable from Render, the Vercel frontend, or the public internet.
5. Polling retries with exponential backoff (up to 30 seconds) after
   interruptions. The admin Network page reports the on-site connector and
   its router metrics. The Routers page separately reports gateway peer and
   handshake status from the WireGuard agent.

## Router enrollment and gateway peer lifecycle

The existing short-lived router enrollment endpoints remain separate from
WireGuard peer registration. Enrollment alone does not configure a router or
prove connectivity. For gateway registration, an administrator supplies only
the public key generated on that router. XLINK assigns a UUID and an unused
host address from the configured subnet. A private key is never requested or
accepted as a separate field.

The admin API supports:

- `GET /api/admin/routers/:id/gateway-registration` and
  `GET /api/admin/router-gateway/registrations` for safe peer status.
- `POST /api/admin/routers/:id/gateway-registration` to register a router
  public key.
- `POST /api/admin/routers/:id/gateway-provisioning` to queue peer creation.
- `DELETE /api/admin/routers/:id/gateway-registration` to deactivate the
  registration and queue peer removal.

The Linux agent calls HMAC-authenticated
`POST /api/router-gateway/agent/poll`, `/status`, and
`/jobs/:jobId/result` endpoints over HTTPS. Request nonces are stored in
MongoDB and replayed requests are rejected. The agent uses `execFile` argument
arrays for a fixed set of `wg` operations, verifies the configured interface
public key before acting, and stores only peer public keys and `/32` routes in
its protected state file. It does not modify `wg0.conf`, read a private-key
dump, or expose a management listener.

**Connected** is derived only from a fresh authenticated agent status, the
expected public key and exact assigned `/32`, and a fresh actual
`wg show ... latest-handshakes` value. Provisioning success or a legacy
heartbeat claim is insufficient. The legacy heartbeat endpoint returns 410.

The Router Profiles admin flow generates one short-lived command for an enabled
MikroTik profile. Its router-specific download authorization is sent in an
HTTPS `Authorization` header and stored only as a hash; the actual enrollment
token is not placed in the download URL. The download authorization is
atomically consumed by the first valid configuration request, is bound to the
router profile, and expires after 15 minutes. Regeneration invalidates the
previous authorization. If a download response is interrupted, generate a
fresh command rather than replaying the old one. The command checks for an active default route and
reachability of the XLINK API without assuming a WAN interface or changing WAN
configuration. It retries a certificate-validated HTTPS Fetch to
`/api/health` up to 30 times, without requiring ICMP, then downloads the
personalized `.rsc` over certificate-validated HTTPS. It checks the HTTP result
and downloaded file before import. The bootstrap refuses to overwrite or
import a file that already exists at its generated temporary filename; it
does not delete that file. After a successful import it removes only its
uniquely named temporary file. Download or import failures do not trigger
cleanup of unrelated router files; generate a fresh command to retry after a
stale or partial download.

The personalized configuration detects RouterOS version, model, architecture,
and WireGuard command availability at runtime; saved profile firmware metadata
is informational and does not determine compatibility. It targets RouterOS 7.x
devices exposing WireGuard, but compatibility across models and versions is not
yet established by device testing. RouterOS generates the private key locally;
XLINK receives only its public key through the existing enrollment endpoint,
which allocates an address and queues peer provisioning. The configuration adds
only XLINK-owned WireGuard resources and the assigned `/32` address. It does not
configure a hotspot, proxy RouterOS REST/SSH/WinBox, or change VPS
firewall/forwarding rules. The existing on-site connector remains separate.
Use a single gateway agent instance per gateway. Deploy the backend and gateway
agent together for revocation retry changes: older agents do not preserve
ownership state for pending or failed revocations.

### Admin onboarding: plan, then connect

The Routers page combines profile planning and installation into two steps:

1. **Plan your router** saves the location, router state, desired services,
   capacity, optional login-page/office-network details, and the known WAN port
   name as profile metadata.
2. **Connect your router** creates the profile's short-lived installation
   command and polls enrollment, actual WireGuard handshake, and management
   connectivity independently. Regenerating a command invalidates its previous
   download authorization.

Connect-only is the default for blank and already-working routers. It requires
a working active default route and changes no WAN or service settings;
already-working routers receive only XLINK-owned WireGuard resources. Existing
WAN/LAN, bridges, DHCP, routes, firewall, NAT, HotSpot, PPPoE, RADIUS, SNMP,
and non-XLINK WireGuard configuration are not changed.

An explicitly selected **full blank-router baseline** is also available. It
requires a saved blank-router profile, a separate in-form confirmation, a
physical Ethernet/SFP DHCP WAN that already has exactly one bound DHCP client
and an active default route, plus explicit LAN port/subnet selections. The
bootstrap never changes WAN configuration. The downloaded configuration
verifies that the active route uses the selected WAN and preflights the planned
subnet, bridge ports, DHCP, firewall/NAT, HotSpot, PPPoE, and RADIUS resources
before it applies LAN and service configuration. It adds only marked XLINK
resources: `xlink-lan`, a LAN address, DHCP pool/server/network, DNS
forwarding, narrowly scoped firewall/NAT rules, and optionally a basic
RouterOS HotSpot server. It never resets or deletes configuration. A conflict
causes an abort for manual review. A partial import may remain after an error
or interruption; retry sequentially with a newly generated command after
inspecting marked resources. RouterOS imports are not transactional.

This v1 baseline does not provide static or PPPoE WAN setup, PPPoE service,
branded portal assets, voucher-user creation, sharing controls, or an office
network. Optional HotSpot creates only the RouterOS server/profile; the
administrator must separately create and manage client users. The dashboard
reports enrollment, WireGuard handshake, and RouterOS management separately;
it does not claim that every optional LAN service was verified. Run this mode
only on a genuinely blank disposable lab router until tested across the
supported RouterOS/model matrix. Never use it on an existing SityLink/customer
configuration.

Router display names are not a unique identifier, but normalized names are
unique to prevent accidental duplicate profiles. The API checks existing
records and MongoDB enforces a partial unique index on the normalized name, so
concurrent creates and renames cannot both claim the same name. Index errors
are returned as an actionable HTTP 409 rather than raw MongoDB diagnostics.
The normalized index is partial, so records without `normalizedDisplayName`
are not covered by MongoDB's unique constraint until the migration backfills
them. The `migrate:router-name-index` script defaults to a read-only dry run
and reports duplicate normalized names and records needing backfill. Apply
refuses all normalized duplicates and invalid blank names; it never renames,
deletes, or merges router records. It backfills using NFKC normalization,
trimming, and lowercase, verifies every stored value, creates and verifies
the normalized unique index, and only then drops any legacy unique
`displayName` index. A failure before replacement-index verification leaves
the legacy index in place. The migration is safe to rerun after partial
progress.

Application startup awaits `Router.createIndexes()` before listening. Startup
creates declared indexes but does not backfill documents or drop legacy
indexes; an index-build error prevents that process from starting. Therefore,
startup cannot silently remove the legacy uniqueness protection. Apply the
migration separately with an exact database/environment match and explicit
maintenance-window confirmation. Stop every API instance and any other router
writer for the entire backfill/index transition: older writers omit the
normalized field and would be excluded from the partial unique index. Resolve
reported duplicates manually, then rerun the dry-run and verify no duplicates
or records needing backfill before applying. Production additionally requires
the explicit production-migration flag and matching approval setting; never
run this migration as part of application startup or onboarding.

Disabling a router profile, deleting it, or changing it away from MikroTik
queues gateway peer revocation before the profile state is changed. The API
reports revocation as `pending` until the gateway agent confirms peer removal;
the admin UI must not imply that a pending peer has already been removed.
If the gateway service is unavailable, the API checks for active or
pending/failed revocations and refuses the profile change when one exists or
when its status cannot be verified. Failed revocations remain retryable and
their tunnel addresses stay reserved until the agent confirms removal.
Gateway revocation retries `wg_command_failed` and `verification_failed`
results automatically, with five total attempts and exponential delays of
5, 10, 20, and 40 seconds. Interface, ownership, and configuration mismatch
failures stop for manual review; an exhausted transient retry also becomes
`revocation_failed` and can be retried by an administrator. A queued job still
requires the gateway agent to return online before the peer can be removed.

#### RouterOS installation interruption and retry

The personalized configuration checks for the XLINK ownership marker before
creating an interface. It reuses one marked interface even if it has been
renamed, and stops if it finds multiple marked interfaces or an unowned
`xlink-wg` name. Both the one-command bootstrap and downloaded configuration
are enclosed in RouterOS blocks. Paste the complete command, including its
opening and closing braces, into WinBox Terminal. Do not run two copies at the
same time: resource checks and creation are not atomic. The installer does not
try to use a global-variable or persistent-resource lock because atomic
acquisition and cleanup after a terminal interruption are not established. If
a run is interrupted, wait until it has stopped, inspect the XLINK-marked
resources, then regenerate the command and retry sequentially; do not remove
unrelated configuration. If the generated temporary filename already exists,
the bootstrap stops without importing or deleting it; use a newly generated
command, which has a different temporary filename.

Before creating an interface or redeeming authorization, the script checks
RouterOS 7.x/WireGuard availability, XLINK ownership markers, the reserved
interface name, marked peers, and every `/ip/address` record, including
disabled and invalid entries. The [official RouterOS IP Address CLI
reference](https://manual.mikrotik.com/docs/cli-reference/ip/address/) lists
`netmask` as an `ipAddr` argument and `address` as a composite containing an IP
address and numeric prefix. It also documents `network` as computed from those
values and identifies disabled (`X`) and invalid (`I`) entries. Because
computed fields may not be usable for invalid entries, the installer reads the
configured `address` value, converts it to text, parses the address/prefix,
derives a mask from a 0–32 prefix lookup, and checks inclusive network-range
overlap. If the record cannot be read or parsed, it aborts before creating an
interface or redeeming authorization; it never skips an uncertain record.
The [official RouterOS scripting
reference](https://manual.mikrotik.com/docs/developer-guides/scripting/)
documents the `ip-prefix` type, `:tostr`, `:find`, `:pick`, `:tonum`, `:toip`,
and IP bitwise operators; its `print as-value` serialization example includes
an address in `address/prefix` form.
After enrollment it validates the assigned address and checks it against
existing exact-IP assignments before applying the `/32`; network, broadcast,
and gateway addresses are rejected as unusable peer assignments. The script
preserves JSON string types during deserialization and does not silently
enable an existing disabled XLINK address or peer. If either is disabled,
inspect its ownership and configuration manually, enable it only if appropriate,
then rerun the script. It does not delete interfaces, addresses, keys, or peers
on failure.

The CLI reference is currently versioned 7.26; it confirms that `netmask` is a
valid property, but does not establish how computed properties behave for
invalid records or verify the generated parser on RouterOS 7.25.2. The script
therefore avoids relying on `network` and `netmask` for preflight, but still
requires a disposable RouterOS lab test to confirm how `address` is returned
and stringified for invalid and disabled records. RouterOS 7.25.2 must be
tested on a disposable lab router before broader customer testing; this source
review and the automated tests do not certify its runtime behavior.

If the command stops after enrollment, keep the router's XLINK interface and
private key intact. Check the stage-specific terminal error and the Router
Profiles enrollment/provisioning status. Correct the reported local conflict,
then regenerate the short-lived command and rerun it on the same router so the
same local public key is reused. A fresh download creates a fresh enrollment
token; the previous download authorization is invalidated on
regeneration.
Do not remove the interface or rotate its key while the gateway registration
is active. If the interface or key must be replaced, revoke the registration
through XLINK and wait for peer revocation to complete before starting a new
enrollment. The `json.no-string-conversion` deserialization option and the two-variable
`:onerror error,attributes` form used to read Fetch HTTP error details are
shown in MikroTik's current scripting/Fetch documentation, but version-specific
support for both on RouterOS 7.25.2 has not been established.
The generator has not been validated on a RouterOS device or simulator; use a
disposable lab router before any operational installation.

#### Universal installer compatibility test matrix

The automated checks exercise generated-script safeguards, not RouterOS
execution. The matrix below records expected behavior and current validation
limits; model and architecture examples are dimensions for lab coverage, not
certified support claims.

| Case | Expected installer behavior | Automated coverage | Device validation |
| --- | --- | --- | --- |
| RouterOS 6.x | Abort at runtime version check before resource changes or token redemption | Script-generation assertions | Not run |
| RouterOS 7.x with WireGuard commands | Continue to ownership and network preflight | Script-generation assertions | Not run across versions |
| RouterOS 7.x without WireGuard commands | Abort at runtime feature probe | Script-generation assertions | Not run |
| Different boards/architectures (for example hEX, RB5009, CCR, CHR; ARM, ARM64, x86) | Discover model and architecture at runtime; do not select an interface layout based on them | Checks ensure values are not hardcoded into the generated script | Not certified on these devices |
| Existing unrelated WireGuard interface/peer | Leave unmarked resources unchanged; abort if the reserved XLINK name or gateway key conflicts | Ownership/conflict assertions | Not run |
| Any configured address overlapping the gateway tunnel subnet | Parse each configured address/prefix and abort before interface creation and authorization redemption on overlap or unreadable data | Prefix-mask and overlap assertions | RouterOS value types need lab verification |
| Same router, sequential retry | Reuse the one marked interface and local key; reject ambiguous ownership or disabled marked resources | Retry and ownership assertions | Not run |
| Enrollment failure or lost response | Retain the local XLINK interface/key and report the stage; do not automatically clean up resources | Error-path assertions | Fetch error semantics need lab verification |
| Failure after enrollment / partial application | Preserve resources and require inspection; retry with the same router/key after resolving the cause | Idempotency/error assertions | Not run |
| Two simultaneous runs | Not made atomic; serialize runs manually | Explicit warning in generated script | No lock is implemented |

### Tunnel subnet migration and existing registrations

The target subnet for new registrations is `10.89.0.0/24`, with gateway
address `10.89.0.1` and router addresses allocated from `.2` through `.254`.
The API reads these values from `ROUTER_GATEWAY_TUNNEL_CIDR` and
`ROUTER_GATEWAY_TUNNEL_ADDRESS`; it has no compiled-in subnet default.

Changing those API variables does not rewrite existing registration documents,
router interface addresses, or gateway-agent peer state. Registrations already
assigned in `10.88.0.0/24` remain on their stored addresses. For a staged
migration, keep both `10.88.0.1/24` and `10.89.0.1/24` assigned to the verified
gateway interface until all legacy routers and peers have been separately
migrated or revoked. Do not remove the old address or old peer assignments as
part of changing the API variables. Existing routers must not simply rerun
their installer after the API subnet changes: their existing registration
address remains in the old range and is not automatically renumbered.

Before removing the old subnet, plan and verify a router-by-router registration
and key migration that preserves peer ownership and confirms each new
handshake. No registration database rewrite or automatic RouterOS renumbering
is performed by this configuration change.

### VPS and router network policy still required

The existing `wg0` configuration is not inspected or changed by XLINK. Before
first use, verify that the configured interface public key, interface name,
subnet, gateway tunnel IP and UDP listener match the live VPS. When the planned
`10.89.0.0/24` subnet and `10.89.0.1` gateway address are confirmed, the
allocator can assign free router addresses within `.2`–`.254`; do not assume
those values are live until verified.

Configure and review separately:

1. Retain all existing `wg0` settings and peers; do not overwrite
   `/etc/wireguard/wg0.conf`. Permit the intended inbound WireGuard UDP
   listener (planned port `51820`) at the VPS and outbound UDP to that
   endpoint from the router WAN; do not open RouterOS management ports
   publicly.
2. Use only a unique router `/32` in each server-side peer's `AllowedIPs`.
   Do not use a default route or customer LAN routes.
3. Keep customer internet traffic on the MikroTik's own WAN. Do not enable
   forwarding of customer traffic through the VPS.
4. Apply default-deny forwarding and block traffic from one router peer to
   another. Permit only explicitly authorized management flows after a
   router-bound management proxy has been implemented and tested.
5. Do not expose RouterOS REST, SSH, API, or WinBox on the public WAN. Any
   RouterOS management service must be restricted to the private tunnel and
   authorized source addresses.
6. Confirm firewall policy, routes, MTU and return paths before connecting a
   physical router. XLINK has not made those changes.

### Gateway API and agent environment

Set the API's protected environment only after checking the live gateway:

| API variable | Use |
| --- | --- |
| `ROUTER_GATEWAY_ENABLED` | `true` to enable registration and agent APIs |
| `ROUTER_MANAGEMENT_ENABLED` | Explicit opt-in for RouterOS read-only management; defaults to `false` and requires gateway integration |
| `ROUTER_MANAGEMENT_CREDENTIAL_KEY` | Backend-only encryption key (at least 32 characters), required only when management is enabled |
| `ROUTER_GATEWAY_ID` | Stable gateway identifier |
| `ROUTER_GATEWAY_SHARED_SECRET` | Random secret of at least 32 characters; shared only with the agent |
| `ROUTER_GATEWAY_TUNNEL_CIDR` | `10.89.0.0/24` after the VPS is configured for the target subnet |
| `ROUTER_GATEWAY_TUNNEL_ADDRESS` | `10.89.0.1` after the VPS is configured for the target subnet |
| `ROUTER_GATEWAY_PUBLIC_KEY` | Public key of the existing VPS WireGuard interface |
| `ROUTER_GATEWAY_ENDPOINT_ADDRESS` | Verified public IPv4 address used by the RouterOS peer |
| `ROUTER_GATEWAY_ENDPOINT_PORT` | Verified WireGuard UDP port, paired with the endpoint address |
| `ROUTER_GATEWAY_INTERFACE` | Existing interface name, normally `wg0` |
| `ROUTER_GATEWAY_HANDSHAKE_TTL_SECONDS` | Fresh-handshake threshold; default 120 seconds |
| `PUBLIC_API_URL` | Exact public HTTPS API origin embedded in installation scripts |

Set the agent's protected environment separately to include
`ROUTER_GATEWAY_BACKEND_URL`, `ROUTER_GATEWAY_ID`,
`ROUTER_GATEWAY_SHARED_SECRET`, `ROUTER_GATEWAY_PUBLIC_KEY`, and
`ROUTER_GATEWAY_INTERFACE`. Do not copy the backend `.env` wholesale to the
VPS. The agent does not load dotenv files. Its peer ownership state is kept at
`/var/lib/xlink-gateway/peers.json`. The service secures the directory to
`0700` and the state file to `0600`; the service account must own them and have
permission to enforce those modes. Preserve this state across restarts and
back it up only as protected operational data.

The state file is the agent's ownership authority, not a cache that may be
rebuilt from `wg show` or backend registration data. The agent changes or
removes a live peer only when router identity, public key, tunnel address and
the single `/32` AllowedIP all match a persisted XLINK assignment. A matching
public key or AllowedIP alone never establishes ownership. Provisioning writes
the ownership record before applying `wg set`, allowing retries after a
command failure without adopting an existing peer. Missing, malformed,
conflicting, non-regular or unsecured state fails closed; an existing peer
will be left untouched. If state is lost or corrupt, stop the agent and
investigate/recover the state safely rather than reconstructing ownership from
the live peer list. Run exactly one gateway agent against this interface and
state directory; concurrent writers are not supported.

The backend and agent negotiate management protocol v2 and its fixed
read-only capabilities; requests without protocol metadata are handled as
legacy v1. Keep the existing gateway integration enabled while rolling out
the compatible backend and agent versions.

### Staged nftables forwarding guard

The repository includes a proposed, separately managed ruleset at
[`deploy/gateway-firewall/xlink-gateway.nft`](../deploy/gateway-firewall/xlink-gateway.nft),
with explicit installer and remover scripts in the same directory. It is not
installed or made persistent by XLINK. It creates only the `inet
xlink_gateway` table and a forward-hook chain. That chain unconditionally
drops forwarded packets entering or leaving the configured WireGuard
interface, including `wg0`-to-`wg0` traffic and established connections.
Because the rules use the `inet` family, the guard applies to IPv4 and IPv6.
It adds no NAT, route, input, or output rules.

The chain's `policy accept` is intentional: unmatched traffic continues to
the VPS's existing firewall chains, which retain their authority over
unrelated forwarding. This is a default-deny for forwarding involving the
WireGuard interface, not a global default-deny for all VPS forwarding. The
separate table does not restrict traffic addressed to services running on the
VPS itself; the existing INPUT policy must independently prevent unauthorized
router access to host services. The candidate does not change INPUT, so it
does not alter SSH, the public WireGuard UDP listener, or verified host
services. It will block any existing forwarded service that uses the
WireGuard interface; inventory those paths before installation.

The installer defaults to `wg0` but requires the operator to provide or
verify the actual interface name. It checks the interface exists and runs
`nft --check` before installation. It refuses to replace an existing
`inet xlink_gateway` table. Example, after review and during an approved
change window:

```sh
sudo sh ./deploy/gateway-firewall/install.sh --check wg0
sudo sh ./deploy/gateway-firewall/install.sh --apply wg0
sudo nft list table inet xlink_gateway
sudo nft -a list chain inet xlink_gateway forward_guard
```

`--check` does not install rules. `--apply` changes only the dedicated table;
it does not flush or rewrite other tables. The `remove.sh --remove` command
deletes only that table. Removing it also removes the guard, so do not do so
while peers are active unless an equivalent isolation policy is already in
force:

```sh
sudo sh ./deploy/gateway-firewall/remove.sh --remove
```

The scripts install runtime rules only; they do not enable a boot-time
firewall service or modify `/etc/nftables.conf`, UFW, iptables, or a provider
firewall. Configure persistence only after identifying the VPS's existing
firewall manager and its reload behavior. Before applying, preserve
out-of-band console access and the existing rules, confirm SSH/API/WireGuard
reachability, and inspect any nftables flowtable/offload rules. If traffic
involving `wg0` can be offloaded around the forward hook, do not rely on this
candidate until those flows are excluded and existing offloaded entries are
safely retired. The installer cannot discover or resolve that live-state
condition.

#### Rollback

Before any future installation, retain an out-of-band console and a protected
snapshot of the current firewall rules. This candidate does not change host
INPUT, so an SSH/API lockout would indicate another concurrent change or a
different active ruleset; do not respond by flushing the whole ruleset. If the
guard blocks a required existing forwarding path, first establish an
equivalent isolation policy or revoke and verify removal of all affected
gateway peers, then remove only the XLINK table:

```sh
sudo sh ./deploy/gateway-firewall/remove.sh --remove
sudo nft list ruleset
```

Confirm `inet xlink_gateway` is absent and the pre-existing tables and
services remain present. If removal fails, use the out-of-band console to
delete only `table inet xlink_gateway`; never use `nft flush ruleset` for this
rollback. The candidate is not persistent by itself, so no reboot or
network-service restart is needed to roll back its runtime installation.

No RouterOS management proxy exists. Therefore, the current intended policy
allows no VPS-to-router management traffic. Do not add a management allow
rule until a router-bound proxy, per-router authorization, and exact
destination/port policy have been implemented and tested. Keep customer
Internet traffic on each router's WAN, avoid default/customer-LAN routes
through the VPS, and do not treat this forwarding guard as a substitute for
reviewing host INPUT/OUTPUT, provider-firewall, route, or NAT policy.

### Tunnel address reservation migration

The gateway registration schema reserves an assigned tunnel address until a
revocation job has been verified successful. Successfully revoked historical
registrations release their addresses for later routers; pending or failed
revocations remain reserved. Before deploying this schema change, stop every
XLINK API instance, gateway agent, and any other process that can write gateway
registrations. First create and verify a database backup using the procedure
below. Set `XLINK_MIGRATION_ENVIRONMENT` to the deployment environment, and
point `MONGODB_URI` at that environment's database. The URI must contain the
database name. Review the read-only migration plan with both target values
explicitly supplied:

```powershell
npm run migrate:gateway-addresses -- --dry-run `
  --target-database xlink_staging --target-environment staging
```

The dry run reads registration fields and index metadata, reports planned
reservation changes, duplicate reserved addresses, and indexes it will
preserve. It does not update documents or indexes. The CLI uses a raw
collection on a Mongoose connection with automatic index and collection
creation disabled; it does not import the registration model. It prints the
selected database and environment before connecting. Resolve any reported
duplicate or index blocker before applying the migration. Once the dry run is
clean, and while all writers remain stopped, apply it with:

```powershell
npm run migrate:gateway-addresses -- --target-database xlink_staging `
  --target-environment staging --confirm-maintenance-window
```

The explicit database must exactly match the database name in `MONGODB_URI`,
and the explicit environment must match `XLINK_MIGRATION_ENVIRONMENT`.
Production is rejected by default. An ordinary maintenance confirmation does
not override this protection: production requires the separate
`--allow-production-migration` flag and
`XLINK_PRODUCTION_MIGRATION_APPROVAL` set to
`I_ACKNOWLEDGE_PRODUCTION:<exact-database-name>`. A production apply still
requires `--confirm-maintenance-window`. Use the production override only
under a separately approved change process.

The migration checks planned reservations for duplicate addresses before any
database writes. It updates reservation metadata without deleting or changing
router identities, public keys, assigned addresses, or peer configuration. It
only replaces the precisely identified legacy index named
`tunnelAddress_1` when its key and options match the old global unique index.
Unrelated indexes are kept; unexpected unique tunnel-address indexes stop the
migration for manual review. An address is released only when the registration
is inactive and both `provisioningStatus` and `status` are `revoked`; missing
or conflicting status fields remain reserved for manual review.

The document update is deterministic and safe to repeat. If interrupted after
the document update or after removal of the legacy index, keep all writers
stopped, rerun the dry run, and rerun the migration. It will update remaining
records and create the desired partial unique index if it is missing. Do not
restart the API or agent until the migration reports success and the index is
verified. The migration is not automatic.

#### Backup and restoration

Before the maintenance window, use the protected database credentials and
MongoDB Database Tools to create a compressed archive of the XLINK database.
Set the database name and archive path for the deployment; do not put database
credentials directly in shell history or logs.

```sh
mongodump --uri="$MONGODB_URI" --db="$XLINK_DATABASE" \
  --archive="$BACKUP_FILE" --gzip
```

Check that the command succeeds, the archive is non-empty, and record a
checksum in the deployment change record. Restore the archive to a disposable
database and verify that the registration collection and its indexes can be
read before using the backup as a recovery point.

If rollback is required, stop all XLINK API instances, gateway agents, and
other database writers first. Restore the pre-migration
`routergatewayregistrations` collection and its indexes from the verified
archive, using the original database name:

```sh
mongorestore --uri="$MONGODB_URI" --nsInclude="$XLINK_DATABASE.routergatewayregistrations" \
  --archive="$BACKUP_FILE" --gzip --drop
```

`--drop` replaces that collection; it is intentionally limited by
`--nsInclude`. Do not use this restore after new registrations or peer
assignments have been created unless their loss is explicitly accepted. If
there have been post-backup writes, preserve a fresh backup and reconcile
those records before restoring; do not blindly restore an older collection.
Keep the API and agent stopped until the restored indexes and registrations
have been checked.

#### Disposable MongoDB integration test

The opt-in integration test reads only `MONGODB_MIGRATION_TEST_URI`; it never
falls back to `MONGODB_URI`. Set `XLINK_RUN_MONGO_MIGRATION_INTEGRATION=1` to
run it. Without this explicit flag, it is skipped.

For local MongoDB, the URI must use `mongodb://` and a loopback host. The test
ignores the URI's database path and generates a fresh
`xlink_migration_test_<random>` database. On success it drops only that
database; on failure it retains it for inspection.

For Atlas, use a dedicated disposable cluster or an isolated test database on
a non-production cluster. Choose a fresh database name such as
`xlink_migration_test_ci_20261212` and set all of the following:

- `XLINK_MIGRATION_TEST_ATLAS=true`
- `XLINK_MIGRATION_TEST_ATLAS_DATABASE` to the exact dedicated database name
- `MONGODB_MIGRATION_TEST_URI` to the dedicated Atlas URI. The test supports
  either the Atlas `mongodb+srv://` URI or the Atlas standard `mongodb://`
  seed-list URI; it never switches formats automatically.

SRV mode requires `XLINK_MIGRATION_TEST_ATLAS_HOST` to be the exact cluster
hostname (hostname only, no scheme or port), and the URI hostname must match.
The Node.js MongoDB driver performs both SRV and TXT DNS lookups for this
format. The MongoDB SRV discovery specification requires both lookups before
the driver connects; a TXT DNS timeout therefore fails the connection even
when the SRV lookup succeeds.

The Node.js driver also supports a standard `mongodb://` seed-list URI, which
avoids SRV/TXT discovery and connects to explicitly listed hosts. However,
MongoDB's current Atlas documentation says Atlas clusters use SRV connection
strings (except online archives), recommends Atlas-provided strings, and warns
that node hostnames can change during topology changes. Therefore, do not
construct a standard URI from a transient SRV response. Use standard mode only
if Atlas explicitly provides, or MongoDB support confirms, a standard URI for
this exact cluster. Otherwise the safe fix is to restore TXT DNS resolution;
do not bypass TLS, authentication, or Atlas hostname checks to work around it.

For an explicitly approved Atlas standard URI, set
`XLINK_MIGRATION_TEST_ATLAS_HOSTS` to the exact comma-separated list of
shard/seed hostnames from the URI (hostnames only, no ports). The URI must
contain exactly that host set; each host must be an Atlas `*.mongodb.net` host
and any explicit port must be `27017`. Standard mode requires `tls=true` (or
`ssl=true`) and exactly one `authSource=admin` option. Do not remove TLS or
authentication options, or use `tls=false`, `tlsInsecure=true`,
`tlsAllowInvalidCertificates=true`, or `tlsAllowInvalidHostnames=true`. Set
the URI database path to the exact value in
`XLINK_MIGRATION_TEST_ATLAS_DATABASE`; if the approved URI has only `/` before
its query string, replace that empty path with the test database name. Preserve
the approved host entries and all other URI options, including replica-set
options.

MongoDB's general connection-string documentation describes standard strings
as listing all cluster members:
[MongoDB connection string formats](https://www.mongodb.com/docs/manual/reference/connection-string/#dns-seedlist-connection-format).
Atlas-specific guidance recommends using its provided connection string and
notes hostnames can change:
[Connect to an Atlas Cluster](https://www.mongodb.com/docs/atlas/connect-to-database-deployment/).
See also the
[MongoDB SRV discovery specification](https://github.com/mongodb/specifications/blob/master/source/initial-dns-seedlist-discovery/initial-dns-seedlist-discovery.md)
and [TLS connection string options](https://www.mongodb.com/docs/manual/reference/connection-string-options/#tls-options).

The database name must start with `xlink_migration_test_` and must not be a
production-like name. Atlas mode rejects host/database mismatches and requires
the target database to be empty before creating test data. The test prints
only the validated hostname and database name before connecting; it never
prints URI credentials. It drops only that exact target database after every
validation succeeds. If validation or connection fails, the target database
is retained. Do not point the URI at production, a production-like database,
or an existing database with data.

Create a dedicated Atlas database user scoped only to the selected test
database. A custom role should grant only find/insert/update, list collections
and indexes, create/drop collections and indexes, and `dropDatabase` on that
database. Do not use project-owner, `AnyDatabase`, or production application
credentials. Restrict the Atlas IP Access List to the test runner's known
egress IP; do not use `0.0.0.0/0`. Remove the temporary IP Access List entry
and database user when testing is finished.

For local MongoDB, explicitly opt in and set the dedicated test URI:

```powershell
$env:XLINK_RUN_MONGO_MIGRATION_INTEGRATION = "1"
$env:MONGODB_MIGRATION_TEST_URI = "mongodb://127.0.0.1:27017/test"
node --test server\test\gatewayAddressMigration.mongo.integration.test.js
```

For Atlas, set `XLINK_RUN_MONGO_MIGRATION_INTEGRATION=1`, the Atlas mode flag,
the exact database name, and the URI in the test runner's protected
environment. Set either the SRV expected-host variable or the standard
expected-hosts variable as appropriate. Do not place Atlas credentials in
source control, `.env.example`, or command history. If a failed run retained
the database, inspect it in Atlas and remove only the explicitly named
`xlink_migration_test_*` database after confirming it contains no data to
preserve. On successful runs the test performs this cleanup itself.

The test checks actual document values and indexes through MongoDB, including
dry-run non-mutation, index preservation, duplicate detection, and rerunning
from an interrupted index state. Do not install or download MongoDB tooling
without approval.

Example systemd unit shape (not installed by this task):

```ini
[Unit]
Description=XLINK WireGuard gateway agent
After=network-online.target
Wants=network-online.target

[Service]
User=xlink-gateway
WorkingDirectory=/opt/xlink
EnvironmentFile=/etc/xlink-gateway-agent.env
ExecStart=/usr/bin/node /opt/xlink/server/gatewayAgent.js
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
CapabilityBoundingSet=CAP_NET_ADMIN
AmbientCapabilities=CAP_NET_ADMIN
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/xlink-gateway

[Install]
WantedBy=multi-user.target
```

The agent opens no listening port. Do not enable it against the live VPS until
the API, state directory, WireGuard interface identity and firewall policy
have been reviewed. The physical router and VPS were not modified as part of
this implementation.

### First-router checklist (manual change window required)

The supplied plan is Ubuntu 24.04, public endpoint `51.68.205.110:51820`,
interface `wg0`, VPS tunnel address `10.89.0.1/24`, and router pool
`10.89.0.2` through `10.89.0.254`. These are user-provided planned values, not
values verified against the live VPS. Before use:

1. Have the VPS operator verify the live interface name/address, public key,
   UDP listener, current peer list, routes, firewall and absence of subnet
   overlap. Compare those values with the API's gateway environment; do not
   expose or copy the VPS private key.
2. Configure the API gateway variables and a separately generated
   `ROUTER_GATEWAY_SHARED_SECRET`. Install the agent on the VPS with only its
   gateway environment, then confirm the authenticated agent heartbeat appears
   as available in the admin Routers view.
3. Configure the API's verified endpoint address/port and public API origin,
   enable the gateway only during an approved change window, and wait for an
   authenticated fresh agent heartbeat. The script action remains unavailable
   while the agent is not ready.
4. Create/enable a MikroTik router profile with RouterOS version `7.25.2`.
   In Router Profiles, generate the installation script and run it only from a
   trusted local management connection before its 15-minute authorization
   expires. RouterOS creates its own private key; XLINK receives only the
   public key, allocates the tunnel address, and queues peer provisioning.
5. Wait for peer provisioning and a fresh actual WireGuard handshake in XLINK.
   The dashboard must remain offline/not verified until agent and handshake
   evidence arrive. Router management connector status remains separate.
6. Separately review input/forwarding firewall rules and confirm one router
   cannot reach another through the VPS. Do not expose RouterOS management
   services publicly.

Hotspot provisioning and a remote RouterOS management proxy are not implemented
by the installation script. A successful handshake proves tunnel connectivity
only; it does not mean XLINK can manage the router or that customer traffic is
isolated correctly. Validate generated syntax and behavior on a RouterOS
7.25.2 lab router before production use.

## Configuration and installation

### 1. Prepare the MikroTik

Use RouterOS 7 with its REST API available over `www-ssl` (HTTPS). Create and
trust a certificate whose names cover the router address used by the agent.
For a private/self-signed CA, install the CA certificate in the agent host's
trust store or set `MIKROTIK_CA_FILE` to its PEM path on the connector host.
Never disable TLS certificate verification.

Create a dedicated group and user for the connector. RouterOS does not provide
per-REST-endpoint authorization, so this account still needs read/write REST
permissions for the existing XLINK actions; restrict it at the network and
service layers:

```routeros
/user/group/add name=xlink-router-agent policy=read,write,rest-api
/ip/service/set [find name=www] disabled=yes
/ip/service/set [find name=www-ssl] address=<AGENT_LAN_IP>/32
/ip/service/set [find name=api] disabled=yes
/ip/service/set [find name=api-ssl] disabled=yes
```

Create the `xlink-router-agent` user in WinBox or the trusted RouterOS
management session using that group, restrict its allowed source address to
the agent's fixed LAN IP, and set a unique password from a secret manager.
Never put a real password in this guide, source control, or a shared terminal
transcript. Confirm the RouterOS version's exact service and user fields
before applying. Keep SSH and WebFig disabled unless separately needed;
otherwise restrict them to a trusted management LAN. Put the following rules
above the router's terminal input-drop rule, then review them against the
existing firewall order:

```routeros
/ip/firewall/filter/add chain=input action=accept protocol=tcp src-address=<AGENT_LAN_IP>/32 dst-port=8443 comment="XLINK connector LAN access"
/ip/firewall/filter/add chain=input action=drop protocol=tcp in-interface-list=WAN dst-port=22,80,443,8443,8291,8728,8729 comment="Block public router management"
```

Do not add a port forward or public management address. Back up the RouterOS
configuration before changing services or firewall rules.

### 2. Configure the Render API

Set these variables in the Render API service environment; do not copy router
credentials to Render:

| Variable | Purpose |
| --- | --- |
| `ROUTER_CONNECTOR_MODE` | Set to `remote` (production refuses `direct`) |
| `ROUTER_CONNECTOR_SITE_ID` | Stable identifier for this hotspot, e.g. `ghana-main` |
| `ROUTER_CONNECTOR_SHARED_SECRET` | Random secret of at least 32 characters, shared only with this site's agent |
| `MONGODB_URI` | Existing persistent Atlas connection; command, replay and 365-day audit records use MongoDB |

Generate the shared secret in a trusted password manager or secret manager
(for example, generate it locally with `openssl rand -base64 48`). Enter the same value in the
Render secret environment and the agent's protected environment file. Do not
place it in frontend `VITE_*` variables, logs, Git, or this guide. Keep the
existing session, payment and database secrets unchanged.

Use an always-on Render web service and ensure the MongoDB database is
reachable. No dedicated Render outbound IP, UDP port, WireGuard package, or
router DNS record is required. The agent uses the Render API's HTTPS hostname,
which must resolve and present a valid public TLS certificate.

### 3. Install and run the on-site agent

Install Node.js 20.19 or newer on a small always-on Linux host connected to the
router's management LAN. Install the project dependencies, then provide these
environment variables to the agent process via a protected environment file
readable only by the agent service account or via the service manager:

| Variable | Purpose |
| --- | --- |
| `NODE_ENV` | `production` (enforces TLS to RouterOS) |
| `ROUTER_CONNECTOR_BACKEND_URL` | Render API base URL, for example `https://api.example.com` |
| `ROUTER_CONNECTOR_SITE_ID` | Same site ID as Render |
| `ROUTER_CONNECTOR_SHARED_SECRET` | Same generated secret as Render |
| `MIKROTIK_HOST` | Router's private management IP or trusted private DNS name |
| `MIKROTIK_PORT` | `8443` for the configured XLINK `www-ssl` REST service |
| `MIKROTIK_USERNAME` | Dedicated RouterOS agent username |
| `MIKROTIK_PASSWORD` | Dedicated RouterOS password, stored only on this host |
| `MIKROTIK_USE_TLS` | `true` |
| `MIKROTIK_CA_FILE` | Optional path to the private CA PEM on the connector host |

The API base URL must be HTTPS in non-local environments. Permit the agent
host outbound TCP 443 to Render and inbound LAN TCP 8443 from that host to the
MikroTik. Do not permit RouterOS management traffic from the public/WAN side.
Configure the OS service manager to restart on failure and at boot. A
systemd service can use this shape (adjust the install paths for the host):

```ini
[Unit]
Description=XLINK on-site MikroTik connector
After=network-online.target
Wants=network-online.target

[Service]
User=xlink
WorkingDirectory=/opt/xlink
EnvironmentFile=/etc/xlink-router-agent.env
ExecStart=/usr/bin/node /opt/xlink/server/routerAgent.js
Restart=on-failure
RestartSec=5
TimeoutStopSec=10
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Create the environment file with owner-only permissions (for example,
`chmod 600 /etc/xlink-router-agent.env`), enable the service at boot and set
an appropriate shutdown timeout. Do not run this as a publicly accessible web
service. The process opens no listening port.

For local development only, `ROUTER_CONNECTOR_MODE=direct` continues to use
the existing backend-side MikroTik client. Production startup fails closed
unless remote mode is enabled. Router credentials in `MIKROTIK_*` belong on
the connector host only.

#### Windows development on the router LAN

The direct connector uses RouterOS REST (`/rest`) over HTTPS; it does not speak
the native RouterOS API protocol on TCP 8728. For the hEX S example, use the
backend at `192.168.10.254` and router at `192.168.10.1`. The laptop address
must be reserved or excluded from the DHCP pool before it is used as a service
allow-list.

The unauthenticated checks made during integration found TCP reachable on
ports 80, 443, 8728 and 8729. However, `/rest/system/resource` returned HTTP
404 on port 80, and port 443 did not complete a TLS handshake. TCP 8728 being
open does not make it compatible with this REST client. Configure a valid
certificate for `192.168.10.1` (or a trusted private DNS name with a matching
certificate) before enabling `www-ssl`.

After backing up the router configuration and reviewing existing firewall
rules, these are the service/user settings required for the local connector:

```routeros
/user/group/add name=xlink-router-agent policy=read,write,rest-api
/user/add name=xlink-router-agent group=xlink-router-agent address=192.168.10.254/32
/ip/service/set [find name=www-ssl] disabled=no port=8443 address=192.168.10.254/32 certificate=<TRUSTED_CERTIFICATE_NAME>
/ip/service/set [find name=www] address=192.168.10.254/32
```

Set a unique password for that account in the trusted RouterOS management
session; do not put it in a command transcript. Confirm the certificate name
and service fields in WinBox before applying. Add an input-chain allow rule
for TCP 8443 from `192.168.10.254/32` on `bridgeLocal` before any existing
management-drop rule, and retain a WAN-side management deny rule. Do not
reorder or replace existing firewall rules without reviewing them. XLINK does
not require the native `api` service on 8728; disable it only if no other
trusted management tool depends on it.

Copy these values into the local `.env` file and fill the password locally:

```dotenv
ROUTER_CONNECTOR_MODE=direct
MIKROTIK_HOST=192.168.10.1
MIKROTIK_PORT=8443
MIKROTIK_USERNAME=xlink-router-agent
MIKROTIK_PASSWORD=<SET_LOCALLY>
MIKROTIK_USE_TLS=true
MIKROTIK_CA_FILE=<LOCAL_CA_PEM_PATH>
MIKROTIK_WAN_INTERFACE=lte1
MIKROTIK_LAN_INTERFACE=bridgeLocal
MIKROTIK_HOTSPOT_SERVER=hotspot1
```

If the router certificate is signed by a private CA, set `MIKROTIK_CA_FILE`
to that CA's PEM file on the on-site connector host. Do not disable
certificate verification or use plaintext HTTP with router credentials.
Restart the connector after updating its protected environment.

### 4. Verify and troubleshoot

1. Confirm the agent host can resolve the Render API name and make an HTTPS
   request; confirm it can reach the private router IP on TCP 443.
2. Start the agent and verify its service manager reports it running. The
   agent retries automatically after network errors.
3. From an authenticated admin account, open the Network monitor. Confirm the
   connector becomes connected, then verify identity, RouterOS version, uptime,
   CPU/memory, sessions and interface counters.
4. Confirm Render's `/api/health` is ready and MongoDB is connected. A
   connector heartbeat and command outcome are persisted in the router
   connector collections.
5. If the connector is disconnected, check host power, Starlink service, DNS,
   outbound TCP 443, the API URL and the synchronized site ID/shared secret.
   If the connector is online but the router is offline, check the router's
   LAN address, `www-ssl`, its certificate chain, local firewall and the
   dedicated user's permissions. A 401/403 from RouterOS means the local
   credentials or account policies need attention.
6. Rotate the shared secret on both sides in a coordinated maintenance window.
   The current implementation intentionally accepts one active secret per
   site. Rotate the RouterOS password separately and update only the agent
   secret store. Keep the Render, agent and router host clocks synchronized
   with NTP; signed requests are valid for 30 seconds.

The automated suite uses mocked RouterOS responses. During this integration,
only unauthenticated TCP and REST/TLS checks were made against the supplied
LAN address; RouterOS authentication and write operations have not been
tested. Follow the verification steps above on the hEX S before enabling live
checkout.

## Security review and limitations

- HMAC signatures, 30-second request freshness, unique nonces, HTTPS and a
  separate secret per site protect the connector endpoints. Replay nonces are
  unique in MongoDB and expire automatically.
- Router commands are allowlisted and input-validated on both sides.
  Administrator RBAC remains in the existing admin API. Command outcomes are
  persisted without logging request passwords or shared secrets.
- Queue payloads use AES-256-GCM encryption derived from the shared secret.
  Database access remains sensitive; restrict Atlas roles and rotate secrets
  if a host or database credential is compromised.
- RouterOS's `read,write,rest-api` policies are broader than XLINK's specific
  operations because RouterOS does not offer per-REST-resource permissions.
  Isolate the RouterOS HTTPS service to the fixed agent LAN address and keep
  management off WAN.
- The optional WireGuard gateway manages peers, verifies handshakes, and can
  proxy a fixed allowlist of read-only RouterOS REST requests. It does not
  expose router management ports publicly or accept caller-supplied network
  destinations. The router must still enable HTTPS REST on its WireGuard
  address and restrict that service to the gateway.
- The connector depends on the on-site host, router LAN, Starlink and Render
  being available. It cannot provide telemetry during an internet outage.
  Queue commands are not executed while the agent is offline, and timed-out
  commands are not automatically replayed.

### Source references

- [Render outbound IP addresses](https://render.com/docs/outbound-ip-addresses)
- [Render dedicated IPs](https://render.com/docs/dedicated-ips)
- [Render private networking](https://render.com/docs/private-network)
- [Render regions](https://render.com/docs/regions)
- [Render Docker services](https://render.com/docs/docker)
- [WireGuard quick start and NAT keepalive](https://www.wireguard.com/quickstart/)
- [MikroTik REST API and HTTPS guidance](https://help.mikrotik.com/docs/spaces/ROS/pages/47579162/REST+API)
- [MikroTik user policies](https://help.mikrotik.com/docs/spaces/ROS/pages/8978504/User)

## Gateway-mediated read-only RouterOS management

The admin management view supports read-only identity/resource/interface,
active HotSpot user, active PPPoE session and uptime requests. It does not
support configuration changes, reboot, reset or arbitrary RouterOS commands.
The browser sends only a router ID and an allowlisted operation; it never
receives credentials or supplies a destination address.

```mermaid
sequenceDiagram
    participant Admin as Admin browser
    participant API as XLINK backend
    participant Agent as Authenticated gateway agent
    participant Router as Enrolled MikroTik
    Admin->>API: Read request (router ID, allowlisted operation)
    API->>API: Verify admin, enabled profile, active peer, fresh heartbeat and handshake
    API->>API: Resolve tunnel address from server-owned registration
    API->>Agent: HMAC-authenticated poll response (bounded request, encrypted credentials)
    Agent->>Agent: Match identity/address to locally owned WireGuard peer
    Agent->>Router: HTTPS RouterOS REST GET on tunnel IP:443
    Router-->>Agent: JSON response over TLS-validated channel
    Agent->>API: HMAC-authenticated, bounded, sanitized result
    API->>API: Validate result shape, update state and audit request/outcome
    API-->>Admin: Read-only result and separate status/error
```

### Credential provisioning

Router credentials are provisioned only on a trusted server shell. From the
backend project root, an authorized administrator runs:

```powershell
node server/setRouterManagementCredentials.js --router-id <router-object-id> --actor-id <admin-object-id>
```

The command requires the router to be enabled and already provisioned through
the gateway, checks the administrator role, asks the operator to confirm the
router ID, collects the password using a hidden prompt, and reads a trusted
CA certificate file. It stores only AES-256-GCM ciphertext and audit metadata.
Credential and audit writes use one MongoDB transaction; the database must
support transactions. The browser never accepts, displays or retrieves
credentials.

Set `ROUTER_MANAGEMENT_CREDENTIAL_KEY` to a random secret of at least 32
characters on the backend before provisioning credentials. This key is
backend-only and must be different from `ROUTER_GATEWAY_SHARED_SECRET`. The
gateway secret is used only to encrypt per-request credentials for the
authenticated agent channel. If the management key is rotated or lost, stored
credentials cannot be recovered; re-provision them interactively. Do not send
the management key to the gateway agent.

Read-only management is disabled unless `ROUTER_MANAGEMENT_ENABLED=true` is
explicitly configured. The backend creates the named 365-day audit TTL index
at startup. Enabling this index also makes existing audit records older than
365 days eligible for MongoDB TTL deletion; review the retention impact before
deployment. Index creation is awaited during startup and a creation failure
prevents the API from starting rather than silently running without retention.

### Router prerequisites and limitations

- The selected router must be enrolled, enabled, provisioned, and have a
  recent authenticated gateway report plus a fresh WireGuard handshake.
- RouterOS REST must be enabled over HTTPS and reachable at the assigned
  tunnel address on fixed TCP port 443. No HTTP fallback is implemented.
- Provide the trusted CA certificate that validates the HTTPS server
  certificate, including its IP subject alternative name for the assigned
  WireGuard address. Certificate verification is mandatory.
- Create a dedicated RouterOS account with read-only policy and restrict the
  HTTPS service to the gateway tunnel. RouterOS API service enablement and
  firewall rules are not changed by XLINK.
- API requests have an eight-second transport timeout, fixed paths and
  methods, response-size limits, bounded session rows, no redirects and no
  caller-selectable host, port, path or command.
- A fresh WireGuard handshake is necessary but does not prove that the RouterOS
  API is reachable. The dashboard reports gateway, enrollment/handshake and
  API reachability independently.
- API reachability is considered current for five minutes after a successful
  read-only check. Older successful checks remain visible as historical
  timestamps but do not mark the router remotely manageable.

Automated tests use mocks. No physical RouterOS endpoint has been contacted
for this management implementation. TLS certificate behavior, RouterOS REST
permissions and API response details still require controlled hardware
verification before enabling it for customers.
