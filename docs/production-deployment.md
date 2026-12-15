# XLINK Production Deployment Runbook

Preparation only: this runbook has not been applied to any hosting provider,
database, VPS, or router. It uses placeholders and does not contain secrets.

## Deployment shape

The repository is one Node/Vite project with two separately hosted services:

- **Frontend:** Vite builds the React site to `dist/`. Host that directory as a
  static site (the project documentation targets Vercel). The frontend is not
  served by the Express API.
- **API:** Run the Express server from the repository root as an always-on web
  service (the project documentation targets Render). It needs outbound access
  to MongoDB and public HTTPS ingress.
- **Router connector:** A separate Node process on an always-on host on the
  router's trusted management LAN. It polls the API over HTTPS and accesses
  RouterOS privately. Do not put MikroTik credentials on the API host.
- **Gateway agent:** Separate and out of scope for this deployment. Keep
  `ROUTER_GATEWAY_ENABLED=false`; do not install firewall rules or enable
  forwarding.

The repository has no Render or Vercel deployment manifest. Configure the
services in their hosting dashboards. Keep the repository root as the working
directory; `package.json` and `package-lock.json` are at that root.
The API deployment needs the repository's `server/` source and root package
files; the frontend build uses the root Vite/TypeScript configuration and app
source, then publishes only the generated `dist/` directory.

## Runtime and build commands

The package requires Node.js `>=20.19.0`; use a maintained Node.js 22.x runtime
on all Node hosts.

### API web service

Configure the service root as the repository root:

| Setting | Value |
| --- | --- |
| Build/install command | `npm ci --omit=dev` |
| Start command | `npm start` |
| Health-check path | `/api/health` |
| Runtime | Node.js 22.x |

The host must provide its assigned `PORT`. The API listens on `0.0.0.0` in
production. Do not run Vite or `npm run dev:api` as a production service.

### Frontend static site

Configure the Vercel project root as the repository root:

| Setting | Value |
| --- | --- |
| Install command | `npm ci` |
| Build command | `npm run build` |
| Output directory | `dist` |
| Build-time variable | `VITE_API_BASE_URL=https://<api-domain>` |

`VITE_API_BASE_URL` is the API origin only, without `/api`; the frontend adds
API paths itself. It is public build data, not a secret. Do not put credentials
or other secrets in any `VITE_*` variable. Configure the static host to serve
`index.html` for client-side routes such as `/payment/return`.

Equivalent local preflight commands, from the repository root:

```sh
npm ci
npm test
npm run build
```

### Optional on-site connector service

Only deploy this when the private router-side setup is authorized and ready.
Use a separate service account/environment on the LAN-connected host:

```sh
npm ci --omit=dev
npm run start:router-agent
```

Run it under the host's service manager with restart-on-failure and start at
boot. Store its environment in the service manager/secret store, not in Git.
The host needs outbound TCP 443 to the API and private LAN access to the
router's HTTPS management port. No public RouterOS management exposure is
needed. See [remote router connectivity](./remote-router-connectivity.md) for
the connector's operational requirements.

## Production environment variables

Set values in the relevant host's protected environment/secret manager. The
placeholder file is [production.env.example](../deploy/production.env.example).
Do not copy it unchanged into a live service.

### API service

| Variable | Required? | Purpose / condition |
| --- | --- | --- |
| `NODE_ENV` | **Yes** | Set exactly to `production`; otherwise the code defaults to development behavior, including non-secure cookies and non-production connector policy. |
| `PORT` | Host-provided | Listening port assigned by the hosting platform; application default is `5000` if absent. |
| `MONGODB_URI` | **Yes** | Persistent database and session store. Use the provider's TLS-required connection URI; the application does not independently force MongoDB TLS. Do not set `tls=false`. |
| `FRONTEND_ORIGINS` | **Yes** | Comma-separated exact HTTPS origins, e.g. `https://<frontend-domain>`; no paths. The API rejects missing or non-HTTPS production origins. |
| `PUBLIC_API_URL` | For RouterOS installation scripts | Exact public HTTPS API origin, without a path. Used to embed the API endpoint in short-lived bootstrap scripts; do not derive it from an untrusted request host. |
| `SESSION_SECRET` | **Yes** | Session signing secret, at least 32 characters. Keep stable across restarts and store only in the secret manager. |
| `ROUTER_CONNECTOR_MODE` | **Yes** | Must be `remote` in production. Direct router access is rejected. |
| `ROUTER_CONNECTOR_SITE_ID` | **Yes** | Stable identifier shared with the on-site connector. |
| `ROUTER_CONNECTOR_SHARED_SECRET` | **Yes** | Shared signing secret for the API and on-site connector; at least 32 characters. Use the same value in both protected environments. |
| `ROUTER_CONNECTOR_ROUTER_ID` | For checkout | ID of the enabled MikroTik router profile bound to this connector. Required for payment activation; verify it in the authorized admin UI. |
| `PAYSTACK_SECRET_KEY` | For checkout | Paystack server-side key. Keep it on the API only; begin in test mode and switch to live only after an approved payment test plan. |
| `PAYSTACK_CALLBACK_URL` | For checkout | HTTPS customer return URL, normally `https://<frontend-domain>/payment/return`. |
| `ACCESS_CREDENTIAL_ENCRYPTION_KEY` | For checkout | At least 32 characters; encrypts credentials stored for successful purchases. Preserve it securely and keep it stable. Replacing it requires a planned migration/re-encryption of existing records. |
| `MOOLRE_SMS_VAS_KEY` | For SMS/checkout | Moolre VAS credential. Do not log or put in frontend settings. |
| `MOOLRE_SMS_SENDER_ID` | For SMS/checkout | Moolre-approved sender ID, 1–11 letters/numbers. Both Moolre variables must be present together; partial configuration stops API startup. With both absent, the sender is not configured and checkout is unavailable. |
| `ROUTER_GATEWAY_ENABLED` | **Set `false` until separately approved** | Keep the WireGuard gateway integration disabled until the VPS interface, agent, firewall, ownership state, and peer allocation have been verified. |
| `ROUTER_GATEWAY_ENDPOINT_ADDRESS` | For RouterOS installation scripts | Verified public IPv4 address of the existing WireGuard gateway. Configure together with the UDP port; setting either without the other is invalid. |
| `ROUTER_GATEWAY_ENDPOINT_PORT` | For RouterOS installation scripts | Verified public WireGuard UDP port, 1–65535. Configure together with the endpoint address. |
| `ROUTER_ENROLLMENT_TOKEN_TTL_MINUTES` | Optional | Defaults to `15`; accepted range is 1–1440. |

`MONGODB_URI`, `SESSION_SECRET`, connector shared secret, Paystack key, Moolre
key, and encryption key are secrets. The API's request error responses are
generic for unexpected server errors, and diagnostic stack frames redact
MongoDB URIs. The startup failure logger includes an error message, so keep
platform logs access-restricted and do not paste raw logs into tickets or
public channels.

In production, startup fails when the MongoDB URI, a 32-character session
secret, exact HTTPS frontend origins, remote connector mode, or valid connector
site ID/shared secret are missing or invalid. A partial Moolre key/sender pair
also stops startup. Paystack, callback, encryption-key, and router-ID omissions
do not all prevent the API process from starting, but checkout must remain
unavailable until they are configured and verified. Invalid `PORT` also stops
startup.

The RouterOS script generator is disabled unless `ROUTER_GATEWAY_ENABLED=true`,
the authenticated gateway agent is reporting available, `PUBLIC_API_URL` is
configured, and both endpoint variables are verified. Generated enrollment
authorization expires within 15 minutes. Do not enable the gateway or set live
endpoint values until the VPS operator has independently verified them.

### Frontend build

| Variable | Required? | Purpose |
| --- | --- | --- |
| `VITE_API_BASE_URL` | **Yes for split hosting** | Public HTTPS API origin embedded at build time, e.g. `https://<api-domain>`. Never put a secret in a `VITE_*` variable. |

### On-site connector host (separate from API)

| Variable | Required? | Purpose / condition |
| --- | --- | --- |
| `NODE_ENV` | **Yes** | Set to `production`; connector requires HTTPS to the API and TLS to RouterOS. |
| `ROUTER_CONNECTOR_BACKEND_URL` | **Yes** | API HTTPS origin, without credentials or query parameters. |
| `ROUTER_CONNECTOR_SITE_ID` | **Yes** | Must match the API value exactly. |
| `ROUTER_CONNECTOR_SHARED_SECRET` | **Yes** | Must match the API value exactly; at least 32 characters. |
| `MIKROTIK_HOST` | **Yes** | Private router management IP or trusted private DNS name. |
| `MIKROTIK_PORT` | Optional | Defaults to `8443`; use the port of the configured RouterOS HTTPS REST service. |
| `MIKROTIK_USERNAME` | **Yes** | Dedicated least-privilege RouterOS account. |
| `MIKROTIK_PASSWORD` | **Yes** | RouterOS credential; store only on this host. |
| `MIKROTIK_USE_TLS` | **Yes** | Keep `true`; do not disable certificate verification. |
| `MIKROTIK_CA_FILE` | Conditional | Path to the private CA PEM on this host if the RouterOS certificate is not trusted by the host. |
| `MIKROTIK_WAN_INTERFACE` | Optional | Defaults to `lte1`; must match the eventual router configuration. |
| `MIKROTIK_LAN_INTERFACE` | Optional | Defaults to `bridgeLocal`; must match the eventual router configuration. |
| `MIKROTIK_HOTSPOT_SERVER` | Optional | Defaults to `hotspot1`; must match the eventual router configuration. |

The `MIKROTIK_*` values are not API-service variables. The API uses the remote
connector and does not need RouterOS usernames or passwords.

### One-time database setup values

`BOOTSTRAP_OWNER_EMAIL` and `BOOTSTRAP_OWNER_PASSWORD` are only for the
one-time `npm run create:owner` task. Inject them into that task's protected
environment, use a unique password of 14–72 characters, then remove them. The
script refuses to create an owner if an administrator already exists.

## Database readiness, indexes, and migration state

- Production startup requires `MONGODB_URI` and uses MongoDB-backed sessions.
  The database must be persistent, reachable from the API host, and configured
  for TLS. The application connection code does not enforce TLS itself; verify
  the URI/provider policy before deployment.
- The API creates its core router, remote command, connector status, and
  connector nonce indexes automatically during startup by calling
  `createIndexes()`. Gateway-agent indexes are only created when its route is
  enabled. MongoDB permissions must allow the API to create the indexes it
  requires; check startup health/logs for index conflicts. No production
  database was inspected.
- The repository contains one explicit migration:
  `npm run migrate:gateway-addresses`. It is only for WireGuard tunnel-address
  reservations, is not automatic, and its production completion status is
  **unverified**. Do not run it or enable the gateway for this release. It is
  not required for the website/API while `ROUTER_GATEWAY_ENABLED=false`.
- The migration guide requires a verified database backup before applying it.
  No migration is planned for this deployment. A provider snapshot/backup
  before the first production release is still recommended.
- If the database has no administrator, create one with the one-time owner
  bootstrap. If it has no packages, `npm run seed:packages` inserts the initial
  catalog and makes no changes when packages already exist. Run either command
  only as an approved one-off task with the intended production database
  environment; neither command was run during preparation.

## Security and external configuration

- Terminate HTTPS at the hosting ingress for both the frontend and API; do not
  expose an unencrypted API origin. Use exact HTTPS frontend origins in
  `FRONTEND_ORIGINS`.
- The API trusts one proxy hop in production and sets session cookies
  `HttpOnly`, `Secure`, and `SameSite=None`. The frontend admin client must use
  credentialed requests; keep the API CORS allowlist limited to the actual
  frontend origins.
- Helmet, API rate limiting, session authentication, and server-side
  owner/administrator role checks are enabled. Do not grant the initial owner
  credentials to the hosting provider's general team.
- Paystack webhooks verify the signature and then verify the transaction with
  Paystack before processing. Never accept payment state from the browser.
- Moolre acceptance is not proof of handset delivery; the app records SMS
  outcome separately. Do not report a provider failure as delivered.
- MongoDB TLS is an operator/provider requirement; it is not asserted by
  `server/db.js`. Confirm it in the provider settings and connection policy.
- Configure `VITE_API_BASE_URL` only with the public API origin. Keep all other
  values in the appropriate API or connector secret store.

## DNS, TLS, and initial verification

1. Choose the real frontend and API hostnames. Configure the frontend hostname
   using the DNS target supplied by Vercel and the API hostname using the
   target supplied by Render. Do not guess or hard-code provider IP addresses.
2. Wait for both hosting providers to report valid HTTPS certificates.
3. Set `FRONTEND_ORIGINS` to the exact browser origin(s), without path or
   trailing slash; set `PAYSTACK_CALLBACK_URL` to the frontend's
   `/payment/return` route.
4. Configure API variables in the secret manager, keep the gateway disabled,
   and deploy the API. Build/deploy the frontend with its final
   `VITE_API_BASE_URL`.
5. Check API readiness (must return HTTP 200 and `{"status":"ok",...}`):

   ```sh
   curl --fail-with-body --silent --show-error https://<api-domain>/api/health
   ```

6. Confirm the public package endpoint responds, the site loads over HTTPS,
   and the browser has no CORS or mixed-content errors:

   ```sh
   curl --fail-with-body --silent --show-error https://<api-domain>/api/packages
   ```

7. Sign in through the admin UI and confirm the owner identity, enabled package
   catalog, router profile/connector binding, and payment configuration. Do
   not initiate a live payment or send a real SMS as a health check.
8. Before accepting production payments, manually verify the live Paystack
   account/key, approved Moolre sender configuration, active package catalog,
   correct router ID, and an authorized, connected on-site connector. Those
   items have not been verified from this workspace.

## Rollback

1. Stop or roll back the API service to its previous known-good release and
   restore its previous protected environment values from the secret manager.
2. Restore the previously deployed static frontend artifact and its matching
   API base URL.
3. Check `/api/health`, `/api/packages`, and admin sign-in before reopening
   customer traffic.
4. This release requires no database migration. Do not restore or drop the
   production database as an application rollback step; retain additive indexes.
   If a later approved migration is applied, use its separately verified backup
   and migration-specific rollback plan.
5. Keep the gateway disabled throughout rollback. Do not roll back or rotate
   the credential-encryption key without a separate plan for existing stored
   credentials.

## Remaining blockers

- Production domains, hosting projects, ingress TLS, and environment values
  have not been configured or verified.
- MongoDB TLS policy, production backup, existing admin/package state, and
  database index privileges have not been verified.
- Paystack and Moolre production credentials/configuration, router profile ID,
  and on-site connector readiness have not been verified. Until those are
  confirmed, do not enable paid checkout or accept live payments.
- Gateway migration completion is unknown; leave the gateway integration
  disabled. This does not block deploying the website/API alone.
