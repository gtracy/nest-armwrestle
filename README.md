# Nest Armwrestle

Automated Google Nest Thermostat setpoint guard running on **Cloudflare Workers**, **SQLite-backed Durable Objects**, and **Cloudflare Email Service**.

Whenever someone turns your Nest Thermostat's heating **target setpoint** above **71°F** (configurable), Nest Armwrestle waits **60 seconds**, re-verifies the live thermostat state, lowers the heat setpoint back to **68°F**, and emails you a summary.

---

## 5-Minute Quick Start (Self-Hosting)

### Prerequisites

- **Node.js 24+** (`node -v`)
- **Cloudflare account** with a domain onboarded to [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) (sending to a verified destination address in your own account is free on both Workers Free and Paid plans)
- **Google Cloud project + Google Device Access registration** ($5 one-time fee from Google)

### 1. Fork / Clone & Install

```bash
git clone https://github.com/<your-username>/nest-armwrestle.git
cd nest-armwrestle
npm install
```

### 2. Prepare Your Two Cloud Accounts (One-Time)

<details>
<summary><strong>A. Google Device Access & OAuth Client (~3 minutes)</strong></summary>

1. Open the [Google Device Access Console](https://console.nest.google.com/device-access/), pay the $5 one-time fee, and create a **Device Access Project**. Copy the **Project ID** (`SDM_PROJECT_ID`).
2. In [Google Cloud Console](https://console.cloud.google.com/), select/create a GCP project and enable:
   - **Smart Device Management API** (`smartdevicemanagement.googleapis.com`)
   - **Cloud Pub/Sub API** (`pubsub.googleapis.com`)
3. Go to **APIs & Services → OAuth consent screen** → choose **External** → fill in basic app info → click **Publish App** so Publishing status is **In production**.
   - **Important:** You do _not_ need Google verification for personal use (just click **Advanced → Go to app** once during setup). Leaving the consent screen in **Testing** causes Google to silently expire refresh tokens after **7 days**.
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID** → **Web application** → add `https://www.google.com` as an **Authorized redirect URI**. Copy the **Client ID** and **Client Secret**.
5. Back in the **Device Access Console**, attach that **OAuth Client ID** to your project.

</details>

<details>
<summary><strong>B. Cloudflare Email Service (~1 minute)</strong></summary>

1. In the **Cloudflare Dashboard → Email → Email Routing / Email Service**:
   - Enable Email Service / Email Routing on the Cloudflare domain you want to send from (e.g., `thermostat@yourdomain.com`).
   - Add and verify your recipient email (`EMAIL_TO`, e.g., `you@example.com`) under **Destination addresses**.

</details>

### 3. Run the Interactive Setup Wizard

```bash
npm run setup
```

The resumable wizard handles the rest automatically:

- Guides Google OAuth consent and exchanges the code for your long-lived `GOOGLE_REFRESH_TOKEN`.
- Calls Google SDM to discover your Nest Thermostat(s) and lets you pick one or monitor all.
- Auto-generates strong random tokens (`ADMIN_API_TOKEN` and `PUBSUB_VERIFICATION_TOKEN`).
- Writes secrets safely to gitignored `.dev.vars` (`0600` permissions — never committed).
- Signs in to Cloudflare (`cf auth login` if needed), deploys your Worker, and uploads all secrets atomically via a temporary JSON file (avoiding dotenv `$` expansion edge cases).
- Prints the exact **GCP Pub/Sub Push Subscription** URL/command using your real deployed Worker URL.

> **Even before connecting Pub/Sub**, the built-in 5-minute Cron Trigger fallback monitors your thermostat automatically. Connecting Pub/Sub upgrades detection to sub-second real-time events.

### 4. Connect Real-Time Events (Self-Hosted GCP Pub/Sub Push)

Google discontinued Google-hosted `projects/sdm-prod/topics/...` topics on November 30, 2026. Create a **self-hosted Pub/Sub topic** inside your own GCP project (a home thermostat sends a few KB/month, well within GCP Pub/Sub's **10 GB/month free tier**):

1. **Create the topic** in your GCP project:

   ```bash
   gcloud pubsub topics create nest-armwrestle-events \
     --project="<YOUR_GCP_PROJECT_ID>" --quiet
   ```

2. **Grant Google's SDM publisher group** permission to publish events to your topic:

   ```bash
   gcloud pubsub topics add-iam-policy-binding nest-armwrestle-events \
     --project="<YOUR_GCP_PROJECT_ID>" \
     --member="group:sdm-publisher@googlegroups.com" \
     --role="roles/pubsub.publisher" --quiet
   ```

3. **Link the topic in the [Device Access Console](https://console.nest.google.com/device-access/):**
   - Open your Device Access project (disable any legacy `projects/sdm-prod/topics/...` topic first if migrating).
   - Click the `⋮` menu next to **Pub/Sub topic** → **Enable events with Pub/Sub topic** and enter:
     `projects/<YOUR_GCP_PROJECT_ID>/topics/nest-armwrestle-events`

4. **Create a Push Subscription** pointing to your deployed Worker (printed ready-to-paste at the end of `npm run setup`):
   - **Quick Start (default — zero GCP IAM service accounts needed):**

     ```bash
     gcloud pubsub subscriptions create nest-armwrestle-push \
       --project="<YOUR_GCP_PROJECT_ID>" \
       --topic="projects/<YOUR_GCP_PROJECT_ID>/topics/nest-armwrestle-events" \
       --push-endpoint="https://<your-worker>.workers.dev/webhooks/pubsub?token=<PUBSUB_VERIFICATION_TOKEN>" \
       --message-retention-duration=10m \
       --min-retry-delay=10s \
       --max-retry-delay=600s \
       --quiet
     ```

   - **Hardened OIDC (recommended for production):** Re-run `npm run setup` and choose Hardened OIDC to verify Google-signed RS256 OIDC JWTs via a dedicated GCP push service account (`--push-auth-service-account` + `--push-auth-token-audience`; both `PUBSUB_OIDC_AUDIENCE` and `PUBSUB_SERVICE_ACCOUNT_EMAIL` must be set together). Unlike `?token=` in Quick Start, OIDC avoids placing a shared secret in the push URL query string where it can appear in HTTP access logs or Workers Observability traces.

### 5. Verify Everything End-to-End

```bash
# Check local config, live Google SDM API, and deployed Worker preflight
npm run doctor

# Send a real [TEST] email via Cloudflare Email Service to verify inbox delivery
npm run doctor -- --send-test-email
```

To verify real-time Pub/Sub delivery, stream live logs (`npx wrangler tail nest-armwrestle`) and nudge your thermostat by 1°F below 71°F — you should see `POST /webhooks/pubsub` return `200` within ~2–5 seconds and `GET /status` update `lastState.updatedAt` immediately.

---

## Rule Behavior

| Condition                                                                  | Action                                                                                                                                                                                                    |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mode is `HEAT` and target heat setpoint `> 71°F`                           | Schedules a 60-second Durable Object alarm. At `T+60s`, re-fetches live state from Google SDM; if still `> 71°F`, executes `SetHeat` to `68°F` (`20°C`) and sends an email alert.                         |
| Mode is `HEATCOOL` and target heat setpoint `> 71°F`                       | Same 60-second alarm and re-check, then executes `SetRange` setting heat to `68°F` (`20°C`) while preserving the existing `coolCelsius` setpoint (with a safe minimum deadband).                          |
| Setpoint raised multiple times during the 60s window (e.g., `72°F → 74°F`) | **Debounced:** updates the recorded setpoint without resetting the original 60-second deadline, so repeated bumps cannot stall the reset forever.                                                         |
| Setpoint lowered to `≤ 71°F` before 60 seconds elapse                      | **Cancelled:** clears the pending reset and deletes the Durable Object alarm. Zero SDM commands or emails sent.                                                                                           |
| Mode is `COOL` or `OFF`                                                    | **Ignored / cancelled:** summer cooling and off modes are left completely untouched.                                                                                                                      |
| Eco mode is `MANUAL_ECO`                                                   | **Ignored / cancelled:** SDM rejects setpoint commands while manual Eco is active.                                                                                                                        |
| Transient email failure after SDM command succeeds                         | **Idempotent retry:** `command_executed_at` is persisted to DO SQLite immediately after `:executeCommand`, so Cloudflare's automatic alarm retry only retries the email and never sends duplicate resets. |

> **Fahrenheit rounding protection:** Google SDM communicates strictly in Celsius (`71°F = 21.6667°C`, which Nest may report as `21.67°C = 71.006°F`). Temperatures are normalized to the nearest `0.5°F` so an exact `71°F` setpoint never false-triggers.

---

## Customizing Rules Without Merge Conflicts (Fork-Friendly)

You do **not** need to edit `cloudflare.config.ts` to customize thresholds, delay, worker name, or polling schedule. `cloudflare.config.ts` reads optional build-time environment variables (supported locally and in GitHub Actions **Repository Variables**):

| Variable          | Default           | Description                                                  |
| ----------------- | ----------------- | ------------------------------------------------------------ |
| `WORKER_NAME`     | `nest-armwrestle` | Cloudflare Worker name                                       |
| `THRESHOLD_F`     | `71`              | Trigger threshold in °F (triggers strictly above this value) |
| `TARGET_F`        | `68`              | Target heat setpoint in °F applied on reset                  |
| `DELAY_SECONDS`   | `60`              | Delay in seconds before re-checking and resetting            |
| `MONITORED_MODES` | `HEAT,HEATCOOL`   | Comma-separated thermostat modes to enforce                  |
| `POLL_CRON`       | `*/5 * * * *`     | Cron fallback polling schedule                               |
| `FLAGSHIP_APP_ID` | _(unset)_         | Optional Cloudflare Flagship App ID for remote pause toggle  |

Example local custom deploy:

```bash
THRESHOLD_F=72 TARGET_F=69 DELAY_SECONDS=120 npm run deploy
```

---

## Pausing Enforcement Remotely (Cloudflare Flagship)

You can pause and re-enable the temperature-reset step from the Cloudflare Dashboard without redeploying code using **Cloudflare Flagship**.

1. **Create a Flagship app** (once) in the Cloudflare Dashboard or via CLI:

   ```bash
   npx cf flagship apps create --name nest-armwrestle
   ```

   Copy the returned app ID and set `FLAGSHIP_APP_ID=<your-app-id>` (locally when deploying and/or as a GitHub Actions Repository Variable), then deploy once so the Worker binds `FLAGS`.

2. **Create the boolean flag** `enforce_temp_reset` in your Flagship app:
   - **Flag key:** `enforce_temp_reset`
   - **Type:** Boolean
   - **Default (off/disabled) variant:** `false` (paused)
   - **Serving (on/enabled) variant:** `true` (active)

3. **Toggle anytime in the Cloudflare Dashboard** (changes propagate within ~30 seconds, no redeploy):
   - **Disable** `enforce_temp_reset` (or serve `false`) → **Paused**. The Worker still ingests Pub/Sub and cron updates into `last_state` and records `paused_skipped` / `paused_aborted` audit events, cancels any pending alarm, and skips calling the Nest SDM reset command.
   - **Enable** `enforce_temp_reset` (serving `true`) → **Active**. Normal threshold enforcement resumes.
   - If `FLAGSHIP_APP_ID` is not set (or the flag has not been created yet), the Worker defaults to `true` (active).
   - Check the live evaluated state via `GET /status` (`enforcement`) or `GET /admin/preflight` (`flagship`).

---

## Automated GitHub Actions CI/CD

This repository ships with two workflows:

- **`.github/workflows/ci.yml`** — Runs Biome lint, TypeScript typecheck, unit tests, real `workerd` integration tests, and `cf build` on every push and PR.
- **`.github/workflows/deploy.yml`** — Runs full verification on pushed git tags (or manual dispatch), deploys to Cloudflare Workers (`npx cf deploy --force`), and runs live smoke tests. If `CLOUDFLARE_API_TOKEN` is not yet configured in a fresh fork, the deploy step skips cleanly with a notice instead of failing.

To enable automated deploys on your fork, add these in **GitHub → Settings → Secrets and variables → Actions**:

| Name                    | Type               | Required    | Description                                                                                   |
| ----------------------- | ------------------ | ----------- | --------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`  | Secret             | Yes         | API token with **Workers Scripts: Edit** and **Account Settings: Read** permissions           |
| `CLOUDFLARE_ACCOUNT_ID` | Secret             | Yes         | Your Cloudflare Account ID                                                                    |
| `WORKER_URL`            | Variable or Secret | Recommended | Deployed Worker URL (`https://<worker>.<subdomain>.workers.dev`) to enable live smoke testing |
| `ADMIN_API_TOKEN`       | Secret             | Optional    | Also verifies authenticated `GET /status` in post-deploy smoke tests                          |
| `NEST_DEVICE_ID`        | Variable or Secret | Optional    | Thermostat ID used by the authenticated smoke test                                            |
| `THRESHOLD_F`, etc.     | Variable           | Optional    | Override any fork customization variable listed above without modifying source files          |

---

## Architecture

```mermaid
flowchart LR
    Nest["Google Nest Thermostat"] -->|SDM Resource Update| PubSub["GCP Pub/Sub Push"]
    PubSub -->|POST /webhooks/pubsub| Worker["Cloudflare Worker (src/index.ts)"]
    Cron["Cron Trigger (*/5 * * * *)"] -->|Fallback Poll| Worker
    Worker -->|getByName(deviceId)| DO["ThermostatMonitorDO (SQLite + 60s Alarm)"]
    DO -->|T+60s Live Re-check & :executeCommand| SDM["Google Smart Device Management API"]
    DO -->|EMAIL.send()| Email["Cloudflare Email Service"]
    Admin["Admin CLI / doctor"] -->|GET /health, /status, /events, /admin/*| Worker
```

### Worker Endpoints

| Endpoint                 | Auth                 | Purpose                                                                     |
| ------------------------ | -------------------- | --------------------------------------------------------------------------- |
| `GET /health`            | Public               | Liveness check for smoke tests and uptime monitors                          |
| `POST /webhooks/pubsub`  | Pub/Sub Token / OIDC | Receives real-time Nest SDM events from GCP Pub/Sub                         |
| `GET /status`            | `ADMIN_API_TOKEN`    | Live Durable Object state, pending reset, and next alarm timestamp          |
| `GET /events`            | `ADMIN_API_TOKEN`    | Recent SQLite audit log (`?deviceId=...&limit=50`)                          |
| `GET /admin/preflight`   | `ADMIN_API_TOKEN`    | Verifies Worker secrets, active rule config, and live Google SDM connection |
| `POST /admin/test-email` | `ADMIN_API_TOKEN`    | Sends a `[TEST]` email via Cloudflare Email Service to confirm delivery     |

---

## Manual Secrets Management (Without Wizard)

If you prefer managing secrets manually instead of `npm run setup`:

1. Copy `.dev.vars.example` to `.dev.vars` (gitignored) and fill in your values.
2. Upload secrets with a deploy:

   ```bash
   npx cf deploy --secrets-file .dev.vars
   ```

   _(Note: dotenv files expand `$VAR` — escape literal `$` as `\$` or use `npm run setup`, which uploads via JSON.)_
3. Or update a single secret via Cloudflare CLI (`cf`):

   ```bash
   npx cf workers secrets update SDM_PROJECT_ID \
     --worker nest-armwrestle \
     --type secret_text \
     --text "<value>"
   ```

---

## Local Development & Testing

```bash
# Start local Workers dev server in your terminal (reads .dev.vars)
npm run dev

# Run all unit + real Cloudflare workerd integration tests
npm test

# Run individual test suites
npm run test:unit
npm run test:integration
WORKER_URL="https://nest-armwrestle.<subdomain>.workers.dev" npm run test:smoke

# Lint, format, typecheck, and build
npm run lint
npm run lint:fix
npm run typecheck
npm run build
```

---

## Troubleshooting

| Symptom                                                    | Cause & Fix                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `"Can't link to <app>"` during Google OAuth                | Open the auth URL in an **Incognito window** signed into **only** the Google account that owns your Nest Home. Also verify the OAuth Client ID is linked in Device Access Console, uses type **Web application** with `https://www.google.com`, and has SDM API enabled in the same GCP project. |
| Refresh token stops working after 7 days (`invalid_grant`) | Your GCP OAuth consent screen is still in **Testing** mode. Switch it to **In production** in Google Cloud Console and re-run `npm run setup`.                                                                                                                                                   |
| Pub/Sub topic receives zero events                         | Verify your topic is **self-hosted** (`projects/<your-gcp-project>/topics/...`, not legacy `sdm-prod`), has `roles/pubsub.publisher` granted to `group:sdm-publisher@googlegroups.com`, and that `devices.list` has been called at least once after enabling Events.                             |
| `POST /admin/test-email` fails                             | Confirm `EMAIL_FROM` uses a domain onboarded to Cloudflare Email Service and `EMAIL_TO` is verified under **Destination addresses** in your account.                                                                                                                                             |
| `POST /webhooks/pubsub` returns `401`                      | Verify your Pub/Sub push URL `?token=...` matches `PUBSUB_VERIFICATION_TOKEN` (or for OIDC, verify audience + service account email match exactly).                                                                                                                                              |
| `npm run setup:oauth` standalone                           | Need only the Google OAuth token without touching `.dev.vars` or Cloudflare? Run `npm run setup:oauth`.                                                                                                                                                                                          |

---

## License

[MIT](LICENSE)
