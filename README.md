# Nest Armwrestle

Automated Google Nest Thermostat setpoint guard running on **Cloudflare Workers**, **SQLite-backed Durable Objects**, and **Cloudflare Email Service**.

Whenever someone turns your Nest Thermostat's heating **target setpoint** above **71°F**, Nest Armwrestle waits **60 seconds**, re-verifies the live thermostat state, resets the heat setpoint back to **68°F**, and sends you an email notification.

---

## Rule Behavior

| Condition                                                                  | Action                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mode is `HEAT` and target heat setpoint `> 71°F`                           | Schedules a 60-second Durable Object alarm. At `T+60s`, re-fetches live state from Google SDM; if still `> 71°F`, executes `SetHeat` to `68°F` (`20°C`) and sends an email alert.                                               |
| Mode is `HEATCOOL` and target heat setpoint `> 71°F`                       | Same 60-second alarm and re-check, then executes `SetRange` setting heat to `68°F` (`20°C`) while preserving the existing `coolCelsius` setpoint (with a safe minimum deadband).                                                |
| Setpoint raised multiple times during the 60s window (e.g., `72°F → 74°F`) | **Debounced**: updates the recorded setpoint without resetting the original 60-second deadline, so repeated bumps cannot stall the reset forever.                                                                               |
| Setpoint lowered to `≤ 71°F` before 60 seconds elapse                      | **Cancelled**: clears the pending reset and deletes the Durable Object alarm. Zero SDM commands sent, zero emails sent.                                                                                                         |
| Mode is `COOL` or `OFF`                                                    | **Ignored / cancelled**: summer cooling and off modes are left completely untouched.                                                                                                                                            |
| Eco mode is `MANUAL_ECO`                                                   | **Ignored / cancelled**: SDM rejects setpoint commands while manual Eco is active, so no command is attempted.                                                                                                                  |
| Transient email failure after SDM command succeeds                         | **Idempotent retry**: `command_executed_at` is persisted to DO SQLite immediately after `:executeCommand` succeeds, so Cloudflare's automatic alarm retry only retries the email and never sends duplicate thermostat commands. |

> **Fahrenheit rounding protection:** Google SDM communicates strictly in Celsius (`71°F = 21.6667°C`, which Nest may report as `21.67°C = 71.006°F`). Temperatures are normalized to the nearest `0.5°F` so an exact `71°F` setpoint never false-triggers.

---

## Architecture

```mermaid
flowchart LR
    Nest["Google Nest Thermostat"] -->|SDM Resource Update| PubSub["GCP Pub/Sub Topic + Push Subscription (OIDC JWT)"]
    PubSub -->|POST /webhooks/pubsub| Worker["Cloudflare Worker (src/index.ts)"]
    Cron["Cloudflare Cron Trigger (*/5 * * * *)"] -->|Fallback Poll| Worker
    Worker -->|getByName(deviceId)| DO["ThermostatMonitorDO (SQLite + 60s Alarm)"]
    DO -->|T+60s Live Re-check & :executeCommand| SDM["Google Smart Device Management API"]
    DO -->|EMAIL.send()| Email["Cloudflare Email Service"]
    Admin["Admin CLI / curl"] -->|GET /health, /status, /events| Worker
```

### Key Components

- **Cloudflare Worker (`src/index.ts`)**:
  - `GET /health` — Public health check (`200 { ok: true, service: "nest-armwrestle", timestamp }`).
  - `POST /webhooks/pubsub` — Authenticated GCP Pub/Sub push receiver (Google OIDC RS256 JWT verified against Google JWKS and/or optional shared secret token).
  - `GET /status` & `GET /events` — Bearer-token-protected (`ADMIN_API_TOKEN`) endpoints to inspect live Durable Object state, pending alarms, and the SQLite audit trail.
  - `scheduled()` (`*/5 * * * *`) — 5-minute Cron fallback that polls SDM directly in case a Pub/Sub message is ever missed.
- **Durable Object (`src/durable-objects/thermostat-monitor.ts`)**:
  - One SQLite-backed `ThermostatMonitorDO` instance per thermostat (`deviceId`).
  - Persists `last_state` (merging partial Nest Pub/Sub trait updates), `pending_reset`, cached OAuth access tokens (`oauth_token`), and `audit_events`.
  - Uses Durable Object Alarms for exact 60-second delayed execution with automatic retry.
- **Structured Logging**: Uses `pino` with structured JSON context objects for Workers Logs and Node.js scripts.

---

## Configuration Reference

### Non-Secret Bindings (`cloudflare.config.ts`)

| Variable          | Default         | Description                                                  |
| ----------------- | --------------- | ------------------------------------------------------------ |
| `THRESHOLD_F`     | `71`            | Trigger threshold in °F (triggers strictly above this value) |
| `TARGET_F`        | `68`            | Target heat setpoint in °F applied on reset                  |
| `DELAY_SECONDS`   | `60`            | Delay in seconds before re-checking and resetting            |
| `MONITORED_MODES` | `HEAT,HEATCOOL` | Comma-separated thermostat modes to monitor                  |

### Secrets (`.dev.vars.example` — NEVER commit `.dev.vars` or `.env`)

| Secret                         | Required    | Description                                                                                        |
| ------------------------------ | ----------- | -------------------------------------------------------------------------------------------------- |
| `SDM_PROJECT_ID`               | Yes         | Google Device Access Project ID                                                                    |
| `GOOGLE_CLIENT_ID`             | Yes         | GCP OAuth 2.0 Web Client ID                                                                        |
| `GOOGLE_CLIENT_SECRET`         | Yes         | GCP OAuth 2.0 Web Client Secret                                                                    |
| `GOOGLE_REFRESH_TOKEN`         | Yes         | Long-lived OAuth refresh token from `npm run setup:oauth`                                          |
| `NEST_DEVICE_ID`               | Optional    | Pin monitoring to a single thermostat ID (omit to monitor all thermostats in the project)          |
| `PUBSUB_OIDC_AUDIENCE`         | Recommended | Exact push endpoint URL (`https://<worker>/webhooks/pubsub`) matched against Google OIDC JWT `aud` |
| `PUBSUB_SERVICE_ACCOUNT_EMAIL` | Recommended | GCP Service Account email matched against OIDC JWT `email`                                         |
| `PUBSUB_VERIFICATION_TOKEN`    | Optional    | Shared secret token sent via `X-PubSub-Token` header or `?token=...` query parameter               |
| `ADMIN_API_TOKEN`              | Yes         | Bearer token protecting `GET /status` and `GET /events`                                            |
| `EMAIL_FROM`                   | Yes         | Sender address on a domain onboarded to Cloudflare Email Service                                   |
| `EMAIL_TO`                     | Yes         | Recipient email address for reset alerts                                                           |

---

## Step-by-Step One-Time Setup

### Prerequisites

- Node.js **24+** (`node -v`)
- A Cloudflare account (with Workers & Cloudflare Email Service)
- A Google Cloud Platform (GCP) project and a Google Nest Thermostat

Install project dependencies first:

```bash
npm install
```

---

### Step 1: Google Device Access Console + GCP OAuth Client

1. **Register for Google Device Access** ($5 one-time fee):
   - Open the [Google Device Access Console](https://console.nest.google.com/device-access/), pay the $5 registration fee, and create a **Device Access Project**.
   - Note your **Device Access Project ID** (`SDM_PROJECT_ID`).

2. **Enable APIs in Google Cloud Console**:
   - Select or create a GCP project in [Google Cloud Console](https://console.cloud.google.com/).
   - Enable the **Smart Device Management API** (`smartdevicemanagement.googleapis.com`).
   - Enable the **Cloud Pub/Sub API** (`pubsub.googleapis.com`).

3. **Configure OAuth Consent Screen**:
   - Go to **APIs & Services → OAuth consent screen**.
   - Choose **External**, fill in required app metadata, and add your Google account under Test Users if prompted.
   - > **CRITICAL WARNING — Publish to Production:** On the OAuth consent screen, click **Publish App** so its Publishing status is **In production** (you do **not** need Google verification for personal use — you will just click through the "Advanced → Go to app" warning once during OAuth). If you leave the consent screen in **Testing** mode, Google **automatically expires your refresh token after 7 days** and the thermostat monitor will stop working!

4. **Create an OAuth 2.0 Client ID**:
   - Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
   - Application type: **Web application**.
   - Add `https://www.google.com` under **Authorized redirect URIs**.
   - Save the **Client ID** (`GOOGLE_CLIENT_ID`) and **Client Secret** (`GOOGLE_CLIENT_SECRET`).
   - Return to the **Device Access Console**, open your project, and attach this **OAuth Client ID** to the project.

5. **Run the Interactive OAuth Setup Helper**:

   ```bash
   npm run setup:oauth
   ```

   The script will:
   - Print the exact `nestservices.google.com/partnerconnections/.../auth` URL.
   - Parse either the full redirect URL or raw `code` parameter you paste back.
   - Exchange the code for a `GOOGLE_REFRESH_TOKEN`.
   - Call the SDM API to discover and display your Nest Thermostat `NEST_DEVICE_ID` and name.
   - Print copy-pasteable commands to upload secrets safely without writing any secret files to disk.

---

### Step 2: GCP Pub/Sub Topic & Authenticated Push Subscription

1. **Enable Pub/Sub Events in Device Access Console**:
   - In the [Device Access Console](https://console.nest.google.com/device-access/), open your project and click **Enable** under **Events** to create/attach a Pub/Sub topic (Google creates a topic like `projects/sdm-prod/topics/enterprise-<SDM_PROJECT_ID>` or links one in your GCP project — follow the Device Access Events guide).

2. **Create a Dedicated Push Service Account** in GCP IAM:
   - Go to **IAM & Admin → Service Accounts → Create Service Account** (e.g., `nest-pubsub-pusher@<your-gcp-project>.iam.gserviceaccount.com`).
   - Grant the GCP Pub/Sub service agent (`service-<GCP_PROJECT_NUMBER>@gcp-sa-pubsub.iam.gserviceaccount.com`) the **Service Account Token Creator** (`roles/iam.serviceAccountTokenCreator`) role on this service account so Pub/Sub can mint OIDC tokens.

3. **Create a Push Subscription** pointing to your deployed Worker:
   - Go to **Pub/Sub → Subscriptions → Create Subscription** attached to your SDM events topic.
   - Delivery type: **Push**.
   - Endpoint URL: `https://nest-armwrestle.<your-subdomain>.workers.dev/webhooks/pubsub`
   - Check **Enable authentication**:
     - Service account: `nest-pubsub-pusher@<your-gcp-project>.iam.gserviceaccount.com`
     - Audience: `https://nest-armwrestle.<your-subdomain>.workers.dev/webhooks/pubsub`
   - Save those two values as `PUBSUB_SERVICE_ACCOUNT_EMAIL` and `PUBSUB_OIDC_AUDIENCE`.
   - _(Optional extra defense-in-depth)_: You can also set `PUBSUB_VERIFICATION_TOKEN` and append `?token=<PUBSUB_VERIFICATION_TOKEN>` to the push URL. When both OIDC and `PUBSUB_VERIFICATION_TOKEN` are configured, the Worker enforces both.

> **Tip:** Make sure you call `listThermostats` (done automatically by `npm run setup:oauth`) at least once after enabling Pub/Sub events — Google SDM requires at least one `devices.list` call to activate event publishing on the topic.

---

### Step 3: Cloudflare Email Service Onboarding

Nest Armwrestle sends notifications using Cloudflare Workers' native `send_email` binding (`EMAIL`).

1. Open the **Cloudflare Dashboard → Email → Email Routing / Email Service**.
2. **Onboard your sender domain** (`EMAIL_FROM`, e.g., `thermostat@yourdomain.com`):
   - Enable Email Service / Email Routing on the Cloudflare zone for `yourdomain.com` and verify the required DNS records (SPF / DKIM / DMARC).
3. **Verify your destination address** (`EMAIL_TO`, e.g., `you@example.com`):
   - On Free and Paid Cloudflare plans, add and verify `EMAIL_TO` under **Destination addresses** so the `send_email` binding is permitted to deliver messages to it.

---

### Step 4: Authenticate Cloudflare CLI & Upload Secrets

1. **Authenticate with Cloudflare**:

   ```bash
   npx cf auth login
   npx cf auth whoami
   ```

2. **Prepare local secrets (gitignored — NEVER commit `.dev.vars` or `.env`)**:

   ```bash
   cp .dev.vars.example .dev.vars
   ```

   Edit `.dev.vars` with your real values from Steps 1–3. Generate strong random tokens for `ADMIN_API_TOKEN` (and optionally `PUBSUB_VERIFICATION_TOKEN`):

   ```bash
   openssl rand -hex 32
   ```

3. **Deploy and upload secrets safely**:
   - **Option A — Deploy + bulk upload secrets from your untracked `.dev.vars` file**:

     ```bash
     npx cf deploy --secrets-file .dev.vars
     ```

   - **Option B — Set individual secrets via Cloudflare CLI (`cf`)**:

     ```bash
     npx cf workers secrets update SDM_PROJECT_ID --worker nest-armwrestle --text "<value>"
     npx cf workers secrets update GOOGLE_CLIENT_ID --worker nest-armwrestle --text "<value>"
     npx cf workers secrets update GOOGLE_CLIENT_SECRET --worker nest-armwrestle --text "<value>"
     npx cf workers secrets update GOOGLE_REFRESH_TOKEN --worker nest-armwrestle --text "<value>"
     npx cf workers secrets update NEST_DEVICE_ID --worker nest-armwrestle --text "<value>"
     npx cf workers secrets update PUBSUB_OIDC_AUDIENCE --worker nest-armwrestle --text "<value>"
     npx cf workers secrets update PUBSUB_SERVICE_ACCOUNT_EMAIL --worker nest-armwrestle --text "<value>"
     npx cf workers secrets update ADMIN_API_TOKEN --worker nest-armwrestle --text "<value>"
     npx cf workers secrets update EMAIL_FROM --worker nest-armwrestle --text "<value>"
     npx cf workers secrets update EMAIL_TO --worker nest-armwrestle --text "<value>"
     ```

   - **Option C — Set individual secrets via Wrangler CLI (interactive prompt, avoids shell history)**:

     ```bash
     npx wrangler secret put SDM_PROJECT_ID --name nest-armwrestle
     npx wrangler secret put GOOGLE_CLIENT_ID --name nest-armwrestle
     npx wrangler secret put GOOGLE_CLIENT_SECRET --name nest-armwrestle
     npx wrangler secret put GOOGLE_REFRESH_TOKEN --name nest-armwrestle
     npx wrangler secret put ADMIN_API_TOKEN --name nest-armwrestle
     npx wrangler secret put EMAIL_FROM --name nest-armwrestle
     npx wrangler secret put EMAIL_TO --name nest-armwrestle
     ```

---

### Step 5: GitHub Actions CI/CD Secrets

This repo includes two GitHub Actions workflows:

- **`.github/workflows/ci.yml`** — Runs lint, typecheck, unit tests, integration tests, and build on every push and pull request targeting `main`.
- **`.github/workflows/deploy.yml`** — Runs full verification on pushes to `main` (or manual `workflow_dispatch`), deploys the Worker via `npx cf deploy`, and runs post-deploy live smoke tests against `WORKER_URL`.

Configure the following in **GitHub Repository → Settings → Secrets and variables → Actions**:

| Name                    | Type               | Required    | Description                                                                                                          |
| ----------------------- | ------------------ | ----------- | -------------------------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`  | Secret             | Yes         | Cloudflare API token with **Workers Scripts: Edit** and **Account Settings: Read** permissions                       |
| `CLOUDFLARE_ACCOUNT_ID` | Secret             | Yes         | Your Cloudflare Account ID                                                                                           |
| `WORKER_URL`            | Variable or Secret | Recommended | Deployed Worker base URL (e.g., `https://nest-armwrestle.<subdomain>.workers.dev`) to enable post-deploy smoke tests |
| `ADMIN_API_TOKEN`       | Secret             | Optional    | If set alongside `NEST_DEVICE_ID`, smoke tests also verify authenticated `GET /status`                               |
| `NEST_DEVICE_ID`        | Variable or Secret | Optional    | Thermostat device ID used by the authenticated smoke test                                                            |

_(If you protect the `production` GitHub Environment with required reviewers, `deploy.yml` will pause at the `deploy` job until approved.)_

---

## Local Development

1. Copy `.dev.vars.example` to `.dev.vars` and fill in your local values (never commit `.dev.vars`):

   ```bash
   cp .dev.vars.example .dev.vars
   ```

2. Start the local Workers dev server in your own terminal:

   ```bash
   npm run dev
   ```

---

## Testing, Linting & Building

```bash
# Run all unit and Cloudflare workerd integration tests
npm test

# Run unit tests only (Node environment)
npm run test:unit

# Run Durable Object & Worker integration tests (real workerd via @cloudflare/vitest-plugin)
npm run test:integration

# Run live smoke tests against a deployed Worker
WORKER_URL="https://nest-armwrestle.<subdomain>.workers.dev" npm run test:smoke

# Optional: include authenticated /status check in smoke tests
WORKER_URL="https://nest-armwrestle.<subdomain>.workers.dev" \
ADMIN_API_TOKEN="<your-admin-token>" \
NEST_DEVICE_ID="<your-device-id>" \
npm run test:smoke

# Lint & formatting check (Biome)
npm run lint

# Auto-fix Biome lint/format issues
npm run lint:fix

# Generate Worker types & TypeScript typecheck
npm run typecheck

# Production build check
npm run build
```

---

## Operational Endpoints

```bash
# Health check (public)
curl -s "https://nest-armwrestle.<subdomain>.workers.dev/health" | jq

# Inspect current thermostat state, pending reset, and next scheduled alarm (requires ADMIN_API_TOKEN)
curl -s \
  -H "Authorization: Bearer ${ADMIN_API_TOKEN}" \
  "https://nest-armwrestle.<subdomain>.workers.dev/status?deviceId=${NEST_DEVICE_ID}" | jq

# View recent SQLite audit trail events (default limit=50, max=200)
curl -s \
  -H "Authorization: Bearer ${ADMIN_API_TOKEN}" \
  "https://nest-armwrestle.<subdomain>.workers.dev/events?deviceId=${NEST_DEVICE_ID}&limit=25" | jq
```
