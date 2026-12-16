# Xlink Hotspot

The home route is designed as a one-viewport landing screen: the hero and
available packages share the screen, with compact package cards on mobile.
“How It Works” and “Support” are separate routes so they do not extend the
homepage.

The project contains a responsive customer-facing React/Vite website, an
Express API with MongoDB-backed storage, and an authenticated admin dashboard.
The API no longer starts with simulated in-memory data. Automated tests may use
in-memory fixtures; they are not mounted by the running server.

See the [production deployment runbook](./docs/production-deployment.md) for
hosting commands, environment requirements, database readiness, and rollback.

## Run locally

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env`, then configure a real MongoDB URI and a
   stable `SESSION_SECRET` of at least 32 characters.
3. Start the API with `npm run dev:api`.
4. In a separate terminal, start the frontend with `npm run dev`.

To open the development site on a phone connected to the same Wi-Fi, visit
`http://<computer-LAN-IP>:5173` (for example, replace the placeholder with the
IPv4 address shown by `ipconfig`). Keep both local servers running. If Windows
asks about firewall access, allow Node.js on private networks only. Do not use
this Vite development server on public Wi-Fi or expose it to the internet.

The API refuses to start without MongoDB and a stable session secret. It never
prints or generates a temporary admin password. Create an owner account using
the one-time bootstrap process below.

To populate the initial package catalog in an empty development database, run
`npm run seed:packages` once before starting the API. It does not alter a
database that already contains any packages.

In local development, the Vite server listens on network interfaces and
proxies `/api` requests to `http://127.0.0.1:5000` when `VITE_API_BASE_URL` is empty. Set that variable to
the API base URL during production frontend builds. MongoDB mode requires a
`SESSION_SECRET` of at least 32 characters. Set `FRONTEND_ORIGINS` to a
comma-separated allowlist of exact frontend origins. Production requires at
least one exact HTTPS origin; localhost and LAN origins are development-only.

## API (Phase 2)

- `GET /api/health` — reports API/database readiness; responds `503` when the
  database is disconnected.
- `GET /api/packages` — returns enabled packages, ordered by price, as
  `id`, `name`, `description`, `pricePesewas`, `currency`, `validityHours`, and
  `benefits`. Prices are persisted as integer pesewas; package duration is
  persisted as integer seconds.
- `GET /api/public/site-settings` — returns public support settings in local
  mode; otherwise returns an empty object until persistent settings are built.
- `GET /api/public/runtime` — reports whether the development-only local
  checkout is enabled. This does not provide a virtual router or simulated
  network; router status and metrics come only from the live MikroTik connector.
- `POST /api/payments/initialize` — starts Paystack checkout only when the
  server has a ready live hotspot access-provisioning connector. The server
  validates the package price and customer details, then records a pending
  transaction in MongoDB.
- `GET /api/payments/status/:reference` — returns the stored payment and
  activation and SMS status without exposing customer details.
- `POST /api/payments/webhook` — verifies the Paystack signature and fetches
  the transaction from Paystack before marking it paid. Activation is attempted
  through the configured access-provisioning connector; failed activation is
  recorded and requires operational follow-up.
- `POST /api/admin/auth/login`, `GET /api/admin/auth/me`, and
  `POST /api/admin/auth/logout` — protected session-based authentication.
- `GET /api/admin/packages`, `POST /api/admin/packages`,
  `PATCH /api/admin/packages/:id`, `DELETE /api/admin/packages/:id` — protected
  package management. DELETE disables a package instead of physically removing
  it. Create/update requests are audited.
- `GET /api/admin/routers`, `POST /api/admin/routers`,
  `PATCH /api/admin/routers/:id`, `DELETE /api/admin/routers/:id` — protected
  router profile management for MikroTik and Ruijie. DELETE disables a saved
  profile. Router changes are audited; support accounts can view but not
  change profiles.
- `GET /api/admin/routers/:id/gateway-registration`,
  `POST /api/admin/routers/:id/gateway-registration`, and
  `DELETE /api/admin/routers/:id/gateway-registration` — protected WireGuard
  registration and queued peer revocation. Registration and revocation require
  an owner or administrator account.
- `POST /api/admin/routers/:id/gateway-provisioning` — queues an idempotent
  gateway peer provisioning job for an owner or administrator.
- `GET /api/admin/router-gateway/registrations` — lists safe gateway status
  metadata without returning peer public keys.
- `POST /api/router-gateway/agent/poll`,
  `/api/router-gateway/agent/status`, and
  `/api/router-gateway/agent/jobs/:jobId/result` — HMAC-authenticated gateway
  agent operations. The older heartbeat endpoint returns HTTP 410 because a
  heartbeat claim is not proof of a WireGuard handshake.

There are no public package write endpoints; package changes require an
authenticated admin session.

The development server may expose local-only checkout and workspace tools for
testing customer flows. They are separate from router management and do not
provide simulated router status or network metrics. Production requires the
live MikroTik connector for router operations.

## WireGuard gateway agent and peer provisioning

The gateway integration is separate from the existing on-site connector.
XLINK now has a separate Linux gateway agent for management-only WireGuard
peer operations. The existing on-site connector and `ROUTER_CONNECTOR_*`
settings remain intact. The gateway is disabled by default; enabling it
requires MongoDB and creates indexes for registrations, jobs, agent status,
identities, peer keys, tunnel addresses, and replay-protection nonces.

Admins submit only a router-generated WireGuard public key. XLINK assigns a
unique UUID and a free host address from the configured tunnel subnet; the
agent installs only that peer's `/32` allowed route. The router private key is
never requested or sent to the backend. The agent stores only its managed
public-key/address state in `/var/lib/xlink-gateway/peers.json` with restricted
file permissions. WireGuard commands use fixed argument arrays (no shell), and
the agent never reads a private-key dump or starts an inbound management API.

Provisioning and revocation are durable queued jobs. The agent verifies each
change against the live interface before acknowledging it. Admin responses
show only a public-key fingerprint, allocated tunnel IP, transfer counters,
provisioning state, and timestamps. XLINK reports a router as **Connected**
only when the authenticated agent is fresh, the observed public key and `/32`
route match that router's registration, and the actual latest WireGuard
handshake is within `ROUTER_GATEWAY_HANDSHAKE_TTL_SECONDS`. Registration,
provisioning success, and ordinary heartbeats do not prove connectivity.

Before enabling the integration, inspect the VPS's existing `wg0` interface,
peer configuration, listen port, firewall, and routing. Do not overwrite
`wg0.conf`. Configure `ROUTER_GATEWAY_ENABLED`, `ROUTER_GATEWAY_ID`,
`ROUTER_GATEWAY_SHARED_SECRET`, `ROUTER_GATEWAY_TUNNEL_CIDR`,
`ROUTER_GATEWAY_TUNNEL_ADDRESS`, `ROUTER_GATEWAY_PUBLIC_KEY`, and
`ROUTER_GATEWAY_INTERFACE` only after verifying they match that live interface.
The agent also needs `ROUTER_GATEWAY_BACKEND_URL`; provide only these gateway
settings to its restricted service environment, not the backend's `.env`.
The shared secret must be at least 32 characters and must never be placed in a
browser setting or `VITE_*` variable.

The agent can add/remove peers and report real interface status. XLINK Admin
also offers an optional two-stage, one-command MikroTik installer. Connect-only
is the default and preserves the router setup while adding only XLINK-owned
WireGuard resources. A separately confirmed, blank-router-only baseline
requires an already configured DHCP WAN with an active default route and can
add a LAN bridge/address, DHCP server, DNS forwarding, firewall, NAT, and
optionally a basic HotSpot server; it never changes the WAN, resets or removes
existing configuration, and aborts when it detects conflicting services. That baseline
does not create HotSpot voucher users or branded portal assets, and does not
support static/PPPoE WAN or PPPoE service. RouterOS compatibility and behavior
still require physical lab verification. The installer does not proxy
arbitrary RouterOS commands. A separate opt-in read-only management path
supports a fixed set of HTTPS RouterOS REST reads through the gateway. It
requires `ROUTER_MANAGEMENT_ENABLED=true` and
`ROUTER_MANAGEMENT_CREDENTIAL_KEY` on the backend, a server-side
interactive credential provisioning step, and RouterOS HTTPS REST configured
with a certificate trusted for the router tunnel IP. Do not send that
credential-storage key to the gateway agent. Remote management has not been
verified on physical RouterOS hardware. Customer internet traffic must
continue over each router's WAN and must not be routed through the VPS. See
[`docs/remote-router-connectivity.md`](./docs/remote-router-connectivity.md)
for installer and management flow, security boundaries, and validation limits.

Required VPS/router isolation policy (not configured by XLINK):

1. Preserve the existing `wg0` configuration. Confirm its actual listen port,
   interface address, routing, firewall rules, and all existing peers before
   adding anything.
   Permit only the intended inbound WireGuard UDP listener (planned port
   `51820`) at the VPS; routers need outbound UDP to that endpoint. Do not open
   RouterOS management ports publicly.
2. Keep the server-side `AllowedIPs` for each router to its assigned `/32`;
   never use `0.0.0.0/0`, a broad customer LAN, or a shared address.
3. Keep customer internet traffic on the router's own WAN. Do not enable
   default-route or customer-LAN forwarding through the VPS.
4. Apply default-deny forwarding and explicitly block `wg0` peer-to-peer
   forwarding. Permit only individually authorized management flows after a
   management proxy and its access controls are implemented and tested.
5. Do not expose RouterOS REST, SSH, API, or WinBox on the public WAN. Inspect
   and separately configure host/router firewall rules; XLINK has not changed
   the VPS or any physical router.
6. Run one gateway agent instance per configured gateway. Configure its system
   service with `CAP_NET_ADMIN`, a protected environment containing only the
   gateway settings, and write access only to its peer state directory.

A separately managed nftables forwarding guard is staged in
`deploy/gateway-firewall/`; it is not installed or made persistent by XLINK.
It drops forwarded IPv4/IPv6 traffic involving the verified WireGuard
interface while leaving host INPUT/OUTPUT and unrelated firewall tables
untouched. Review the installation, flow-offload preconditions, verification,
and rollback procedure in `docs/remote-router-connectivity.md` before any
operator applies it.

## Remote MikroTik connector

Production router traffic uses an on-site Node.js connector that polls the API
over signed HTTPS and uses the existing MikroTik REST client over the private
LAN. Production requires `ROUTER_CONNECTOR_MODE=remote`; router management
ports are not exposed publicly. Run the separate connector with
`npm run start:router-agent` on an always-on host beside the router. See the
[remote connectivity setup guide](./docs/remote-router-connectivity.md) for
Render feasibility, environment variables, MikroTik service restrictions,
installation, monitoring, and troubleshooting.

Paystack purchases require `ROUTER_CONNECTOR_ROUTER_ID` to name the enabled
MikroTik router profile served by the configured connector. The server stores
that router ID on each new transaction and refuses activation if the router is
missing, disabled, or does not match the connector binding. This is a
single-connector binding, not trusted per-captive-portal router identification;
router-specific portal context and multiple simultaneous connector targets
remain unimplemented.

## Admin access and sessions

The admin area is served at `/admin`; unauthenticated visitors are sent to
`/admin/login`. Sessions are stored in MongoDB, expire after eight hours, and
use HttpOnly cookies. Production cookies require HTTPS. Admin write requests
must come from an origin listed in `FRONTEND_ORIGINS`.

The admin navigation is organized into Home, Routers, Packages, Vouchers,
Payments, SMS (Bulk SMS, Buy credits, ISP reminders), Customers (Hotspot
accounts, PPPoE), Team, and Settings (Business details, Logo, Portals, Payment
settings, Plan and billing). Each saved router has Load balancing, Free access,
IP binding, and Remote access sections. Sections whose production integrations
are not implemented are explicitly marked unavailable and do not show mock
records.

Create the first owner account with a temporary environment configuration:

1. Set `BOOTSTRAP_OWNER_EMAIL` and `BOOTSTRAP_OWNER_PASSWORD` (14–72 characters)
   in the server environment.
2. Run `npm run create:owner` once.
3. Remove both bootstrap values from the environment.

The one-time command refuses to create an account when any administrator
already exists. Admin passwords are hashed with bcrypt; no public registration
route exists.

`/admin/packages` and `/admin/routers` use MongoDB-backed administration APIs.
The other listed business data areas are not yet wired to production
repositories and must not be treated as operational. Owner and administrator
roles can manage packages and router profiles; support is read-only. Router
profiles save management details and hotspot mappings but do not configure a
physical router. Router credentials are stored only on the on-site connector,
not in the backend database or frontend. Do not enter router passwords, API
keys, or cloud tokens in router profiles.

## Data models

Mongoose models are defined for packages, transactions, customers, hotspot
accounts, vouchers, administrator users, audit logs, routers, and the remote
router command/connector status queue, and WireGuard gateway registrations,
jobs, agent status and replay nonces. Gateway registrations store public peer
keys and status only;
they never store a router private key or gateway shared secret. Router profiles
contain connection and hotspot configuration only. Router credentials are not stored in MongoDB;
the shared connector secret and local router credentials are supplied through
protected environment configuration.

The initial customer-facing package list is Daily Pass (GH₵7 / 24 hours),
3-Day Pass (GH₵20 / 72 hours), and Weekly Pass (GH₵40 / 168 hours). Local test
checkout and admin-created voucher logins use system-generated 8-character
alphanumeric usernames and passwords. Customers use those credentials at
`/login`; a voucher login activates on its first successful login. Generated
voucher passwords are shown only when the voucher is created.

MongoDB-backed admin sessions are required in every running environment. Set
`PAYSTACK_SECRET_KEY`, an HTTPS `PAYSTACK_CALLBACK_URL`, and a private
`ACCESS_CREDENTIAL_ENCRYPTION_KEY` of at least 32 characters in the server
environment to configure the provider. Set the callback URL to the deployed
frontend's `/payment/return` route. Paystack checkout remains blocked until
the on-site router connector can provision the selected package and an SMS
sender can deliver purchase notifications; these fail-closed gates prevent
accepting payment before the required services are configured. The remote
connector is implemented, but requires deployment configuration and physical
RouterOS verification. Checkout
collects the buyer's mobile number and optionally a separate beneficiary number.
The beneficiary is the access account and SMS recipient when purchasing a gift.
On successful payment the server generates an 8-character alphanumeric
username and password, passes them to the router connector, and includes them
in the purchase SMS. The encrypted credentials are stored with the payment so
SMS retries can use the same credentials; keep the encryption key stable and
back it up securely.
Purchase SMS uses Moolre's `POST /open/sms/send` API. Configure
`MOOLRE_SMS_VAS_KEY` and an approved `MOOLRE_SMS_SENDER_ID` in the protected
API environment; never put the VAS key in frontend or `VITE_*` settings. Create
a Moolre SMS service, purchase credits, generate its VAS key, and obtain sender
ID approval before enabling checkout. The adapter sends one message per
transaction and reuses the transaction reference for provider idempotency and
status correlation. If Moolre rejects the request or the request fails, XLINK
records `smsStatus=failed` and the payment-status page tells the customer to
contact support. A provider acceptance is reported as submitted, not as
confirmed handset delivery. The adapter leaves the optional network unset, so
Moolre's documented default network applies. See the
[Moolre SMS guide](https://docs.moolre.com/guides/sms/) and
[Send SMS API](https://docs.moolre.com/api/sms/send).

## Tests and build

- `npm test` — run API, model, and safe-seed tests using injected dependencies;
  router responses are mocked and no physical router is contacted.
- `npm run build` — type-check and create the frontend production bundle.
- `npm start` — start the API in production after setting required environment
  variables.
- `npm run start:router-agent` — run the on-site connector after configuring
  its environment and trusted router TLS certificate.

The tests do not represent real payment or physical router tests.

The default grayscale city photographs are served by Unsplash and can be
overridden by the public settings API.
