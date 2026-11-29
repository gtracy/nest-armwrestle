import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import pino from "pino";
import { z } from "zod";
import { celsiusToDisplayFahrenheit, formatFahrenheit } from "../src/nest/temperature.ts";
import {
	extractDeviceId,
	SdmListDevicesResponseSchema,
	snapshotFromDevice,
} from "../src/nest/types.ts";
import {
	buildCloudflareSecretsJson,
	buildDeviceAccessAuthUrl,
	extractAuthorizationCode,
	generateSecretToken,
	isPlaceholderValue,
	isValidEmailAddress,
	parseDevVars,
	serializeDevVars,
	validateLocalConfig,
} from "./lib/env-file.ts";

const DEFAULT_REDIRECT_URI = "https://www.google.com";
const OAUTH_TOKEN_URL = "https://www.googleapis.com/oauth2/v4/token";
const SDM_API_BASE_URL = "https://smartdevicemanagement.googleapis.com/v1";
const DEV_VARS_PATH = resolve(process.cwd(), ".dev.vars");
const WORKER_NAME = process.env.WORKER_NAME?.trim() || "nest-armwrestle";

const logger = pino(
	{
		name: "nest-armwrestle-setup",
		level: process.env.LOG_LEVEL ?? "warn",
	},
	pino.destination(2),
);

const OAuthTokenResponseSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1).optional(),
	expires_in: z.number().optional(),
});

function maskSecret(value: string): string {
	if (value.length <= 8) {
		return "********";
	}
	return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

function commandExists(cmd: string): boolean {
	try {
		execFileSync("which", [cmd], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

async function promptText(
	rl: ReturnType<typeof createInterface>,
	label: string,
	options?: {
		defaultValue?: string;
		secret?: boolean;
		required?: boolean;
		validate?: (value: string) => string | null;
	},
): Promise<string> {
	const existing =
		options?.defaultValue && !isPlaceholderValue(options.defaultValue)
			? options.defaultValue.trim()
			: "";

	while (true) {
		const hint = existing ? ` [${options?.secret ? maskSecret(existing) : existing}]` : "";
		const raw = (await rl.question(`${label}${hint}: `)).trim();
		const value = raw === "" ? existing : raw;

		if (options?.required && value === "") {
			console.log("  A value is required. Please try again.");
			continue;
		}
		if (value !== "" && options?.validate) {
			const err = options.validate(value);
			if (err) {
				console.log(`  ${err}`);
				continue;
			}
		}
		return value;
	}
}

async function promptYesNo(
	rl: ReturnType<typeof createInterface>,
	label: string,
	defaultYes: boolean,
): Promise<boolean> {
	const suffix = defaultYes ? "[Y/n]" : "[y/N]";
	const answer = (await rl.question(`${label} ${suffix}: `)).trim().toLowerCase();
	if (answer === "") {
		return defaultYes;
	}
	return answer === "y" || answer === "yes";
}

async function exchangeAuthCode(params: {
	clientId: string;
	clientSecret: string;
	code: string;
	redirectUri: string;
}) {
	const body = new URLSearchParams({
		client_id: params.clientId,
		client_secret: params.clientSecret,
		code: params.code,
		grant_type: "authorization_code",
		redirect_uri: params.redirectUri,
	});

	let response: Response;
	try {
		logger.info({ tokenUrl: OAUTH_TOKEN_URL }, "Exchanging Google OAuth authorization code");
		response = await fetch(OAUTH_TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: body.toString(),
		});
	} catch (err) {
		logger.error({ err, tokenUrl: OAUTH_TOKEN_URL }, "Network error exchanging OAuth code");
		throw new Error(
			`Failed to reach Google OAuth endpoint: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	const rawText = await response.text();
	if (!response.ok) {
		logger.error({ status: response.status, responseBody: rawText }, "OAuth code exchange failed");
		throw new Error(`Google OAuth token exchange failed (${response.status}): ${rawText}`);
	}

	return OAuthTokenResponseSchema.parse(JSON.parse(rawText));
}

async function refreshAccessToken(params: {
	clientId: string;
	clientSecret: string;
	refreshToken: string;
}): Promise<string> {
	const body = new URLSearchParams({
		client_id: params.clientId,
		client_secret: params.clientSecret,
		refresh_token: params.refreshToken,
		grant_type: "refresh_token",
	});

	let response: Response;
	try {
		response = await fetch(OAUTH_TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: body.toString(),
		});
	} catch (err) {
		logger.error({ err }, "Network error refreshing Google OAuth access token");
		throw new Error(
			`Failed to refresh Google OAuth token: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	const rawText = await response.text();
	if (!response.ok) {
		logger.error(
			{ status: response.status, responseBody: rawText },
			"OAuth token refresh returned non-2xx",
		);
		throw new Error(`Google OAuth refresh failed (${response.status}): ${rawText}`);
	}

	return OAuthTokenResponseSchema.parse(JSON.parse(rawText)).access_token;
}

async function listThermostats(projectId: string, accessToken: string) {
	const url = `${SDM_API_BASE_URL}/enterprises/${encodeURIComponent(projectId)}/devices`;
	let response: Response;
	try {
		response = await fetch(url, {
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
			},
		});
	} catch (err) {
		logger.error({ err, projectId }, "Network error listing Google SDM devices");
		throw new Error(
			`Failed to reach Google SDM API: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	const rawText = await response.text();
	if (!response.ok) {
		logger.error(
			{ status: response.status, projectId, responseBody: rawText },
			"SDM list devices returned non-2xx",
		);
		throw new Error(`Google SDM list devices failed (${response.status}): ${rawText}`);
	}

	const parsed = SdmListDevicesResponseSchema.parse(JSON.parse(rawText));
	return parsed.devices.filter((d) => d.type === "sdm.devices.types.THERMOSTAT");
}

function checkCloudflareAuth(): { authenticated: boolean; raw: string } {
	const result = spawnSync("npx", ["cf", "auth", "whoami"], {
		encoding: "utf8",
	});
	const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
	const authenticated =
		result.status === 0 &&
		!output.includes('"authenticated": false') &&
		!output.includes("Not logged in");
	return { authenticated, raw: output };
}

function deployWithJsonSecrets(values: Record<string, string>): {
	ok: boolean;
	workerUrl?: string;
} {
	const tempDir = mkdtempSync(join(tmpdir(), "nest-armwrestle-secrets-"));
	const secretsFile = join(tempDir, "secrets.json");

	try {
		const payload = buildCloudflareSecretsJson(values);
		writeFileSync(secretsFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
		chmodSync(secretsFile, 0o600);

		console.log("\nDeploying Worker and uploading secrets via `npx cf deploy`...");
		const result = spawnSync(
			"npx",
			["cf", "deploy", "--secrets-file", secretsFile, "--message", "Initial setup deploy"],
			{
				encoding: "utf8",
				stdio: ["inherit", "pipe", "pipe"],
			},
		);

		if (result.stdout) {
			process.stdout.write(result.stdout);
		}
		if (result.stderr) {
			process.stderr.write(result.stderr);
		}

		const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
		const urlMatch = combined.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i);
		return {
			ok: result.status === 0,
			workerUrl: urlMatch?.[0],
		};
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

function printPubSubInstructions(params: {
	projectId: string;
	gcpProjectId: string;
	workerUrl: string;
	authMode: "shared-token" | "oidc";
	sharedToken: string;
	serviceAccountEmail: string;
}): void {
	const gcpProject = params.gcpProjectId || "<YOUR_GCP_PROJECT_ID>";
	const topicName = "nest-armwrestle-events";
	const fullTopic = `projects/${gcpProject}/topics/${topicName}`;
	const baseWebhook = `${params.workerUrl.replace(/\/$/, "")}/webhooks/pubsub`;
	const pushEndpoint =
		params.authMode === "shared-token"
			? `${baseWebhook}?token=${encodeURIComponent(params.sharedToken)}`
			: baseWebhook;

	console.log("\n======================================================================");
	console.log("Final Step: Connect Google Nest Real-Time Events (Self-Hosted Pub/Sub)");
	console.log("======================================================================\n");
	console.log("Google discontinued Google-hosted `sdm-prod` topics; use a self-hosted Pub/Sub");
	console.log("topic in your own GCP project (covered by GCP Pub/Sub's 10 GB/month free tier).\n");

	console.log("1. Create a self-hosted Pub/Sub topic in your GCP project:");
	console.log(`   gcloud pubsub topics create ${topicName} \\`);
	console.log(`     --project="${gcpProject}" --quiet\n`);

	console.log("2. Grant Google's SDM publisher group permission to publish to it:");
	console.log(`   gcloud pubsub topics add-iam-policy-binding ${topicName} \\`);
	console.log(`     --project="${gcpProject}" \\`);
	console.log(`     --member="group:sdm-publisher@googlegroups.com" \\`);
	console.log(`     --role="roles/pubsub.publisher" --quiet\n`);

	console.log(
		"3. Link the topic in Google Device Access Console (https://console.nest.google.com/device-access/):",
	);
	console.log(`   Open project ${params.projectId} -> click the menu (⋮) next to Pub/Sub topic`);
	console.log('   -> "Enable events with Pub/Sub topic" -> paste:');
	console.log(`   ${fullTopic}\n`);

	if (params.authMode === "shared-token") {
		console.log("4. Create a Push Subscription (Quick Start — no GCP IAM Service Account needed):");
		console.log("   In GCP Console -> Pub/Sub -> Subscriptions -> Create Subscription:");
		console.log(`   - Topic:         ${fullTopic}`);
		console.log("   - Delivery type: Push");
		console.log(`   - Endpoint URL:  ${pushEndpoint}\n`);
		console.log("   Or via gcloud CLI:");
		console.log("   gcloud pubsub subscriptions create nest-armwrestle-push \\");
		console.log(`     --project="${gcpProject}" \\`);
		console.log(`     --topic="${fullTopic}" \\`);
		console.log(`     --push-endpoint="${pushEndpoint}" \\`);
		console.log("     --message-retention-duration=10m \\");
		console.log("     --min-retry-delay=10s --max-retry-delay=600s --quiet\n");
	} else {
		console.log("4. Create an authenticated Push Subscription (Hardened OIDC JWT):");
		console.log("   In GCP Console -> Pub/Sub -> Subscriptions -> Create Subscription:");
		console.log(`   - Topic:            ${fullTopic}`);
		console.log("   - Delivery type:    Push");
		console.log(`   - Endpoint URL:     ${baseWebhook}`);
		console.log("   - Enable auth:      Checked");
		console.log(`   - Service account:  ${params.serviceAccountEmail}`);
		console.log(`   - Audience:         ${baseWebhook}\n`);
		console.log("   Or via gcloud CLI:");
		console.log("   gcloud pubsub subscriptions create nest-armwrestle-push \\");
		console.log(`     --project="${gcpProject}" \\`);
		console.log(`     --topic="${fullTopic}" \\`);
		console.log(`     --push-endpoint="${baseWebhook}" \\`);
		console.log(`     --push-auth-service-account="${params.serviceAccountEmail}" \\`);
		console.log(`     --push-auth-token-audience="${baseWebhook}" \\`);
		console.log("     --message-retention-duration=10m \\");
		console.log("     --min-retry-delay=10s --max-retry-delay=600s --quiet\n");
	}

	console.log(
		"Note: Even before Pub/Sub is connected, the 5-minute Cron fallback monitors your thermostat!",
	);
}

async function main(): Promise<void> {
	if (process.argv.includes("--help") || process.argv.includes("-h")) {
		console.log("Usage: npm run setup");
		console.log("");
		console.log("Interactive, resumable setup wizard for Nest Armwrestle.");
		console.log("Configures Google Device Access OAuth, auto-discovers Nest thermostats,");
		console.log("generates secure random tokens, writes gitignored .dev.vars (mode 0600),");
		console.log("and optionally deploys to Cloudflare Workers with your secrets.");
		return;
	}

	const existingValues = existsSync(DEV_VARS_PATH)
		? parseDevVars(readFileSync(DEV_VARS_PATH, "utf8"))
		: {};

	const rl = createInterface({
		input: process.stdin,
		output: process.stdout,
	});

	try {
		console.log("\n======================================================================");
		console.log("Nest Armwrestle — Guided Setup Wizard");
		console.log("======================================================================\n");
		console.log("Press Enter to keep existing values shown in [brackets].");
		console.log("Secrets are written ONLY to gitignored `.dev.vars` (mode 0600).\n");

		// Step 1: Google Device Access + OAuth
		console.log("--- 1/4: Google Device Access & OAuth ---");
		console.log(
			"Prerequisite: Create a Device Access project ($5 one-time) + GCP Web OAuth Client",
		);
		console.log(
			"with redirect URI https://www.google.com and OAuth Consent Screen = In production.\n",
		);

		const projectId = await promptText(rl, "SDM_PROJECT_ID (Device Access Project ID)", {
			defaultValue: existingValues.SDM_PROJECT_ID,
			required: true,
		});
		const clientId = await promptText(rl, "GOOGLE_CLIENT_ID (GCP OAuth Client ID)", {
			defaultValue: existingValues.GOOGLE_CLIENT_ID,
			required: true,
		});
		const clientSecret = await promptText(rl, "GOOGLE_CLIENT_SECRET (GCP OAuth Client Secret)", {
			defaultValue: existingValues.GOOGLE_CLIENT_SECRET,
			secret: true,
			required: true,
		});

		let refreshToken =
			existingValues.GOOGLE_REFRESH_TOKEN &&
			!isPlaceholderValue(existingValues.GOOGLE_REFRESH_TOKEN)
				? existingValues.GOOGLE_REFRESH_TOKEN
				: "";
		let accessToken: string | undefined;

		const runOAuthFlow =
			refreshToken === "" ||
			(await promptYesNo(
				rl,
				`Existing GOOGLE_REFRESH_TOKEN found (${maskSecret(refreshToken)}). Re-run Google OAuth consent?`,
				false,
			));

		if (runOAuthFlow) {
			const redirectUri =
				(await promptText(rl, "OAuth Redirect URI", { defaultValue: DEFAULT_REDIRECT_URI })) ||
				DEFAULT_REDIRECT_URI;
			const authUrl = buildDeviceAccessAuthUrl({ projectId, clientId, redirectUri });

			console.log("\nOpen this URL in your browser and grant Nest thermostat access:\n");
			console.log(`  ${authUrl}\n`);
			console.log(
				`After approving, paste EITHER the full ${redirectUri}?code=... URL OR just the code.\n`,
			);

			const rawCodeOrUrl = await promptText(rl, "Authorization code or full redirect URL", {
				required: true,
			});
			const code = extractAuthorizationCode(rawCodeOrUrl);
			const tokens = await exchangeAuthCode({ clientId, clientSecret, code, redirectUri });

			if (!tokens.refresh_token) {
				throw new Error(
					"Google did not return a refresh_token. Revoke prior access at https://myaccount.google.com/permissions and re-run `npm run setup`.",
				);
			}
			refreshToken = tokens.refresh_token;
			accessToken = tokens.access_token;
			console.log("  Google OAuth refresh token obtained!");
		} else {
			accessToken = await refreshAccessToken({ clientId, clientSecret, refreshToken });
			console.log("  Verified existing Google OAuth refresh token!");
		}

		// Discover thermostats via SDM API (also activates Pub/Sub event publishing)
		let deviceId = existingValues.NEST_DEVICE_ID ?? "";
		try {
			const thermostats = await listThermostats(projectId, accessToken);
			if (thermostats.length > 0) {
				console.log(`\nDiscovered ${thermostats.length} Nest thermostat(s):`);
				const nowIso = new Date().toISOString();
				thermostats.forEach((device, idx) => {
					const snap = snapshotFromDevice(device, nowIso);
					const heat =
						snap.heatCelsius !== undefined
							? formatFahrenheit(celsiusToDisplayFahrenheit(snap.heatCelsius))
							: "n/a";
					const ambient =
						snap.ambientCelsius !== undefined
							? formatFahrenheit(celsiusToDisplayFahrenheit(snap.ambientCelsius))
							: "n/a";
					console.log(
						`  [${idx + 1}] ${snap.displayName} (${snap.deviceId}) — mode=${snap.mode ?? "unknown"}, heat=${heat}, ambient=${ambient}`,
					);
				});
				console.log("  [0] Monitor ALL thermostats in this project\n");

				const defaultChoice = thermostats.length === 1 ? "1" : deviceId ? "keep" : "0";
				const choice = await promptText(rl, "Select thermostat number (or 0 for all)", {
					defaultValue: defaultChoice === "keep" ? undefined : defaultChoice,
				});

				if (choice === "0") {
					deviceId = "";
				} else if (/^\d+$/.test(choice)) {
					const idx = Number(choice) - 1;
					const chosen = thermostats[idx];
					if (chosen) {
						deviceId = extractDeviceId(chosen.name);
					}
				}
			} else {
				console.log(
					"\n  No Nest thermostats returned yet. Make sure you toggled thermostat access on during OAuth.",
				);
				deviceId = await promptText(rl, "NEST_DEVICE_ID (optional — leave blank to monitor all)", {
					defaultValue: deviceId,
				});
			}
		} catch (err) {
			console.log(
				`\n  Could not list thermostats right now: ${err instanceof Error ? err.message : String(err)}`,
			);
			deviceId = await promptText(rl, "NEST_DEVICE_ID (optional — leave blank to monitor all)", {
				defaultValue: deviceId,
			});
		}

		// Step 2: Cloudflare Email Service addresses
		console.log("\n--- 2/4: Email Alerts (Cloudflare Email Service) ---");
		console.log("EMAIL_FROM must use a domain onboarded to Cloudflare Email Service.");
		console.log("EMAIL_TO must be a verified destination address in your Cloudflare account.\n");

		const emailFrom = await promptText(rl, "EMAIL_FROM (e.g., thermostat@yourdomain.com)", {
			defaultValue: existingValues.EMAIL_FROM,
			required: true,
			validate: (v) => (isValidEmailAddress(v) ? null : "Please enter a valid email address."),
		});
		const emailTo = await promptText(rl, "EMAIL_TO (your inbox email)", {
			defaultValue: existingValues.EMAIL_TO,
			required: true,
			validate: (v) => (isValidEmailAddress(v) ? null : "Please enter a valid email address."),
		});

		// Step 3: Webhook & Admin Security
		console.log("\n--- 3/4: Security Tokens & Pub/Sub Auth Mode ---");
		const adminToken =
			existingValues.ADMIN_API_TOKEN && !isPlaceholderValue(existingValues.ADMIN_API_TOKEN)
				? existingValues.ADMIN_API_TOKEN
				: generateSecretToken(32);
		console.log(`  ADMIN_API_TOKEN: ${maskSecret(adminToken)} (auto-generated/retained)`);

		const useHardenedOidc = await promptYesNo(
			rl,
			"Use Hardened Google OIDC JWT auth for Pub/Sub? (Answer 'n' for Quick Start shared-token URL)",
			Boolean(
				existingValues.PUBSUB_OIDC_AUDIENCE &&
					!isPlaceholderValue(existingValues.PUBSUB_OIDC_AUDIENCE),
			),
		);

		let pubsubSharedToken = "";
		let pubsubOidcAudience = "";
		let pubsubServiceAccountEmail = "";

		if (useHardenedOidc) {
			pubsubServiceAccountEmail = await promptText(
				rl,
				"PUBSUB_SERVICE_ACCOUNT_EMAIL (e.g., nest-pubsub-pusher@<gcp-project>.iam.gserviceaccount.com)",
				{
					defaultValue: existingValues.PUBSUB_SERVICE_ACCOUNT_EMAIL,
					required: true,
					validate: (v) =>
						isValidEmailAddress(v) ? null : "Please enter a valid service account email.",
				},
			);
			pubsubOidcAudience = await promptText(
				rl,
				"PUBSUB_OIDC_AUDIENCE (leave blank to auto-fill after deploy)",
				{ defaultValue: existingValues.PUBSUB_OIDC_AUDIENCE },
			);
		} else {
			pubsubSharedToken =
				existingValues.PUBSUB_VERIFICATION_TOKEN &&
				!isPlaceholderValue(existingValues.PUBSUB_VERIFICATION_TOKEN)
					? existingValues.PUBSUB_VERIFICATION_TOKEN
					: generateSecretToken(32);
			console.log(
				`  PUBSUB_VERIFICATION_TOKEN: ${maskSecret(pubsubSharedToken)} (auto-generated/retained)`,
			);
		}

		const values: Record<string, string> = {
			SDM_PROJECT_ID: projectId,
			GOOGLE_CLIENT_ID: clientId,
			GOOGLE_CLIENT_SECRET: clientSecret,
			GOOGLE_REFRESH_TOKEN: refreshToken,
			NEST_DEVICE_ID: deviceId,
			PUBSUB_OIDC_AUDIENCE: pubsubOidcAudience,
			PUBSUB_SERVICE_ACCOUNT_EMAIL: pubsubServiceAccountEmail,
			PUBSUB_VERIFICATION_TOKEN: pubsubSharedToken,
			ADMIN_API_TOKEN: adminToken,
			EMAIL_FROM: emailFrom,
			EMAIL_TO: emailTo,
			WORKER_URL: existingValues.WORKER_URL ?? "",
		};

		writeFileSync(DEV_VARS_PATH, serializeDevVars(values), { mode: 0o600 });
		chmodSync(DEV_VARS_PATH, 0o600);
		console.log(`\nSaved local secrets to ${DEV_VARS_PATH} (mode 0600, gitignored).`);

		// Step 4: Deploy to Cloudflare Workers
		console.log("\n--- 4/4: Deploy to Cloudflare Workers ---");
		const shouldDeploy = await promptYesNo(
			rl,
			`Deploy '${WORKER_NAME}' to Cloudflare and upload secrets now?`,
			true,
		);

		let deployedUrl = values.WORKER_URL;

		if (shouldDeploy) {
			const auth = checkCloudflareAuth();
			if (!auth.authenticated) {
				console.log("\nNot signed in to Cloudflare CLI. Launching `npx cf auth login`...");
				spawnSync("npx", ["cf", "auth", "login"], { stdio: "inherit" });
			}

			const deployResult = deployWithJsonSecrets(values);
			if (!deployResult.ok) {
				console.log(
					"\nDeploy did not complete cleanly. You can re-run `npm run setup` after fixing the error above.",
				);
			} else {
				if (deployResult.workerUrl) {
					deployedUrl = deployResult.workerUrl;
					values.WORKER_URL = deployedUrl;
					if (useHardenedOidc && !values.PUBSUB_OIDC_AUDIENCE) {
						values.PUBSUB_OIDC_AUDIENCE = `${deployedUrl}/webhooks/pubsub`;
						console.log(
							`\nDetected Worker URL (${deployedUrl}); re-uploading PUBSUB_OIDC_AUDIENCE secret...`,
						);
						deployWithJsonSecrets(values);
					}
					writeFileSync(DEV_VARS_PATH, serializeDevVars(values), { mode: 0o600 });
					chmodSync(DEV_VARS_PATH, 0o600);
				}
				console.log("\nWorker deployed and all secrets uploaded!");
			}
		}

		const inferredGcpProject =
			pubsubServiceAccountEmail.match(/@([^.]+)\.iam\.gserviceaccount\.com$/i)?.[1] ?? "";
		const gcpProjectId = await promptText(
			rl,
			"GCP Project ID (optional — pre-fills copy-pasteable self-hosted Pub/Sub gcloud commands)",
			{ defaultValue: inferredGcpProject },
		);

		const finalUrl = deployedUrl || `https://${WORKER_NAME}.<your-subdomain>.workers.dev`;
		printPubSubInstructions({
			projectId,
			gcpProjectId,
			workerUrl: finalUrl,
			authMode: useHardenedOidc ? "oidc" : "shared-token",
			sharedToken: pubsubSharedToken,
			serviceAccountEmail: pubsubServiceAccountEmail,
		});

		const validation = validateLocalConfig(values);
		if (!validation.ok) {
			console.log("Remaining configuration items:");
			for (const err of validation.errors) {
				console.log(`  - ${err}`);
			}
			console.log("");
		}

		console.log("Next verification commands:");
		console.log("  npm run doctor                     # Verify config, SDM API, and live Worker");
		console.log(
			"  npm run doctor -- --send-test-email # Send a real test email via Cloudflare Email Service",
		);
		if (commandExists("gh")) {
			console.log("\nOptional GitHub Actions CI/CD secrets (for auto-deploy on push to main):");
			console.log("  gh secret set CLOUDFLARE_API_TOKEN");
			console.log("  gh secret set CLOUDFLARE_ACCOUNT_ID");
			if (deployedUrl) {
				console.log(`  gh variable set WORKER_URL --body "${deployedUrl}"`);
			}
		}
		console.log("");
	} finally {
		rl.close();
	}
}

main().catch((err: unknown) => {
	logger.error({ err }, "Guided setup wizard failed");
	console.error(`\nSetup failed: ${err instanceof Error ? err.message : String(err)}`);
	process.exitCode = 1;
});
