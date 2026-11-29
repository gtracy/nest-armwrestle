import { createInterface } from "node:readline/promises";
import pino from "pino";
import { z } from "zod";
import { celsiusToDisplayFahrenheit, formatFahrenheit } from "../src/nest/temperature.ts";
import {
	extractDeviceId,
	SdmListDevicesResponseSchema,
	snapshotFromDevice,
} from "../src/nest/types.ts";

const DEFAULT_REDIRECT_URI = "https://www.google.com";
const OAUTH_TOKEN_URL = "https://www.googleapis.com/oauth2/v4/token";
const SDM_API_BASE_URL = "https://smartdevicemanagement.googleapis.com/v1";
const SDM_SCOPE = "https://www.googleapis.com/auth/sdm.service";
const WORKER_NAME = "nest-armwrestle";

const logger = pino(
	{
		name: "setup-google-oauth",
		level: process.env.LOG_LEVEL ?? "info",
	},
	pino.destination(2),
);

const OAuthTokenResponseSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1).optional(),
	expires_in: z.number().optional(),
	scope: z.string().optional(),
	token_type: z.string().optional(),
});

type OAuthTokenResponse = z.infer<typeof OAuthTokenResponseSchema>;

function buildAuthorizationUrl(params: {
	projectId: string;
	clientId: string;
	redirectUri: string;
}): string {
	const url = new URL(
		`https://nestservices.google.com/partnerconnections/${encodeURIComponent(params.projectId)}/auth`,
	);
	url.searchParams.set("redirect_uri", params.redirectUri);
	url.searchParams.set("access_type", "offline");
	url.searchParams.set("prompt", "consent");
	url.searchParams.set("client_id", params.clientId);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("scope", SDM_SCOPE);
	return url.toString();
}

function extractAuthorizationCode(rawInput: string): string {
	const trimmed = rawInput.trim();
	if (trimmed === "") {
		throw new Error("Authorization code or redirect URL is required.");
	}

	if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Invalid redirect URL provided: ${message}`);
		}

		const oauthError = parsed.searchParams.get("error");
		if (oauthError) {
			const description = parsed.searchParams.get("error_description") ?? "No description provided";
			throw new Error(`Google OAuth returned an error (${oauthError}): ${description}`);
		}

		const code = parsed.searchParams.get("code")?.trim();
		if (!code) {
			throw new Error("No `code` query parameter found in the provided redirect URL.");
		}
		return code;
	}

	return trimmed;
}

async function promptRequired(
	rl: ReturnType<typeof createInterface>,
	label: string,
): Promise<string> {
	while (true) {
		const answer = (await rl.question(`${label}: `)).trim();
		if (answer !== "") {
			return answer;
		}
		console.log("  A value is required. Please try again.");
	}
}

async function exchangeCodeForTokens(params: {
	clientId: string;
	clientSecret: string;
	code: string;
	redirectUri: string;
}): Promise<OAuthTokenResponse> {
	const body = new URLSearchParams({
		client_id: params.clientId,
		client_secret: params.clientSecret,
		code: params.code,
		grant_type: "authorization_code",
		redirect_uri: params.redirectUri,
	});

	let response: Response;
	try {
		logger.info(
			{ tokenUrl: OAUTH_TOKEN_URL, redirectUri: params.redirectUri },
			"Exchanging Google OAuth authorization code for tokens",
		);
		response = await fetch(OAUTH_TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: body.toString(),
		});
	} catch (error) {
		logger.error({ err: error, tokenUrl: OAUTH_TOKEN_URL }, "Network error exchanging OAuth code");
		throw new Error(
			`Failed to reach Google OAuth token endpoint: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const rawText = await response.text();
	if (!response.ok) {
		logger.error(
			{ status: response.status, tokenUrl: OAUTH_TOKEN_URL, responseBody: rawText },
			"Google OAuth token exchange returned non-2xx status",
		);
		throw new Error(`Google OAuth token exchange failed (${response.status}): ${rawText}`);
	}

	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(rawText);
	} catch (error) {
		logger.error({ err: error }, "Failed to parse JSON from Google OAuth token endpoint");
		throw new Error("Google OAuth token endpoint returned invalid JSON.");
	}

	const parsed = OAuthTokenResponseSchema.safeParse(parsedJson);
	if (!parsed.success) {
		logger.error(
			{ issues: parsed.error.issues },
			"Google OAuth token response failed schema validation",
		);
		throw new Error(`Unexpected token response shape: ${parsed.error.message}`);
	}

	logger.info(
		{
			hasRefreshToken: Boolean(parsed.data.refresh_token),
			expiresIn: parsed.data.expires_in,
			tokenType: parsed.data.token_type,
		},
		"Successfully exchanged OAuth authorization code",
	);
	return parsed.data;
}

async function listSdmDevices(projectId: string, accessToken: string) {
	const url = `${SDM_API_BASE_URL}/enterprises/${encodeURIComponent(projectId)}/devices`;

	let response: Response;
	try {
		logger.info({ projectId, url }, "Fetching SDM devices from Google Smart Device Management API");
		response = await fetch(url, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
			},
		});
	} catch (error) {
		logger.error({ err: error, projectId, url }, "Network error calling SDM list devices endpoint");
		throw new Error(
			`Failed to reach Google SDM API: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const rawText = await response.text();
	if (!response.ok) {
		logger.error(
			{ status: response.status, projectId, url, responseBody: rawText },
			"Google SDM API list devices returned non-2xx status",
		);
		throw new Error(`Google SDM list devices failed (${response.status}): ${rawText}`);
	}

	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(rawText);
	} catch (error) {
		logger.error({ err: error, projectId }, "Failed to parse JSON from Google SDM API");
		throw new Error("Google SDM API returned invalid JSON.");
	}

	const parsed = SdmListDevicesResponseSchema.safeParse(parsedJson);
	if (!parsed.success) {
		logger.error({ issues: parsed.error.issues }, "SDM list devices response failed validation");
		throw new Error(`Unexpected SDM devices response: ${parsed.error.message}`);
	}

	logger.info({ totalDevices: parsed.data.devices.length, projectId }, "Listed Google SDM devices");
	return parsed.data.devices;
}

function printNextSteps(params: {
	projectId: string;
	clientId: string;
	refreshToken: string | undefined;
	firstThermostatId: string | undefined;
}): void {
	console.log("\n======================================================================");
	console.log("Next Steps: Load Secrets Safely (NEVER commit .dev.vars or .env files)");
	console.log("======================================================================\n");

	console.log("1. IMPORTANT: In Google Cloud Console -> APIs & Services -> OAuth consent screen,");
	console.log('   make sure your app Publishing status is set to "In production".');
	console.log("   Otherwise Google automatically expires refresh tokens after 7 days!\n");

	console.log("2. Values obtained (store in a secret manager or untracked .dev.vars):");
	console.log(`   SDM_PROJECT_ID=${params.projectId}`);
	console.log(`   GOOGLE_CLIENT_ID=${params.clientId}`);
	console.log("   GOOGLE_CLIENT_SECRET=<your client secret>");
	console.log(
		`   GOOGLE_REFRESH_TOKEN=${params.refreshToken ?? "<MISSING — re-run with prompt=consent>"}`,
	);
	if (params.firstThermostatId) {
		console.log(`   NEST_DEVICE_ID=${params.firstThermostatId}`);
	}

	console.log("\n3. Option A — Upload all secrets together from an untracked .dev.vars file:");
	console.log("   cp .dev.vars.example .dev.vars   # fill in your values (gitignored)");
	console.log("   npx cf deploy --secrets-file .dev.vars");

	console.log("\n4. Option B — Upload secrets individually via Cloudflare CLI (`cf`):");
	console.log(
		`   npx cf workers secrets update SDM_PROJECT_ID --worker ${WORKER_NAME} --type secret_text --text "<SDM_PROJECT_ID>"`,
	);
	console.log(
		`   npx cf workers secrets update GOOGLE_CLIENT_ID --worker ${WORKER_NAME} --type secret_text --text "<GOOGLE_CLIENT_ID>"`,
	);
	console.log(
		`   npx cf workers secrets update GOOGLE_CLIENT_SECRET --worker ${WORKER_NAME} --type secret_text --text "<GOOGLE_CLIENT_SECRET>"`,
	);
	console.log(
		`   npx cf workers secrets update GOOGLE_REFRESH_TOKEN --worker ${WORKER_NAME} --type secret_text --text "<GOOGLE_REFRESH_TOKEN>"`,
	);
	if (params.firstThermostatId) {
		console.log(
			`   npx cf workers secrets update NEST_DEVICE_ID --worker ${WORKER_NAME} --type secret_text --text "${params.firstThermostatId}"`,
		);
	}

	console.log("\n5. Option C — Upload secrets via Wrangler CLI (interactive stdin prompt):");
	console.log(`   npx wrangler secret put SDM_PROJECT_ID --name ${WORKER_NAME}`);
	console.log(`   npx wrangler secret put GOOGLE_CLIENT_ID --name ${WORKER_NAME}`);
	console.log(`   npx wrangler secret put GOOGLE_CLIENT_SECRET --name ${WORKER_NAME}`);
	console.log(`   npx wrangler secret put GOOGLE_REFRESH_TOKEN --name ${WORKER_NAME}`);
	if (params.firstThermostatId) {
		console.log(`   npx wrangler secret put NEST_DEVICE_ID --name ${WORKER_NAME}`);
	}
	console.log("");
}

async function main(): Promise<void> {
	if (process.argv.includes("--help") || process.argv.includes("-h")) {
		console.log("Usage: npm run setup:oauth");
		console.log("");
		console.log("Interactive Google Device Access OAuth setup helper for nest-armwrestle.");
		console.log("Exchanges an OAuth authorization code for a refresh token, lists your Nest");
		console.log("Thermostats via the SDM API, and prints Cloudflare secret commands.");
		return;
	}

	const rl = createInterface({
		input: process.stdin,
		output: process.stdout,
	});

	try {
		console.log("\nNest Armwrestle — Google Device Access OAuth Setup Helper");
		console.log("---------------------------------------------------------");
		console.log("This script exchanges a Google Device Access OAuth authorization code for");
		console.log("a refresh token and discovers your Nest Thermostat device IDs.");
		console.log("No files will be written to disk.\n");

		const projectId = await promptRequired(rl, "SDM_PROJECT_ID (Device Access Project ID)");
		const clientId = await promptRequired(rl, "GOOGLE_CLIENT_ID (GCP OAuth Client ID)");
		const clientSecret = await promptRequired(rl, "GOOGLE_CLIENT_SECRET (GCP OAuth Client Secret)");
		const redirectInput = (
			await rl.question(`Redirect URI [default: ${DEFAULT_REDIRECT_URI}]: `)
		).trim();
		const redirectUri = redirectInput === "" ? DEFAULT_REDIRECT_URI : redirectInput;

		const authUrl = buildAuthorizationUrl({ projectId, clientId, redirectUri });

		console.log("\nStep 1: Open this URL in your browser and grant Nest thermostat access:\n");
		console.log(`  ${authUrl}\n`);
		console.log(`Step 2: After approving, your browser will redirect to ${redirectUri}?code=...`);
		console.log("        Paste EITHER the full redirected URL OR just the `code` value below.\n");

		const rawCodeOrUrl = await promptRequired(rl, "Authorization code or full redirect URL");
		const code = extractAuthorizationCode(rawCodeOrUrl);

		const tokens = await exchangeCodeForTokens({
			clientId,
			clientSecret,
			code,
			redirectUri,
		});

		if (!tokens.refresh_token) {
			console.warn(
				"\nWARNING: Google did not return a `refresh_token`. Revoke prior app access at https://myaccount.google.com/permissions and re-run this script.",
			);
		}

		const devices = await listSdmDevices(projectId, tokens.access_token);
		const thermostats = devices.filter((device) => device.type === "sdm.devices.types.THERMOSTAT");

		console.log(
			`\nDiscovered ${devices.length} SDM device(s) (${thermostats.length} thermostat(s)):`,
		);
		if (thermostats.length === 0) {
			console.log(
				"  No Nest Thermostats found. Verify you checked the thermostat permission toggle during Google OAuth consent.",
			);
		} else {
			const nowIso = new Date().toISOString();
			for (const device of thermostats) {
				const snapshot = snapshotFromDevice(device, nowIso);
				const deviceId = extractDeviceId(device.name);
				const heatDisplay =
					snapshot.heatCelsius !== undefined
						? formatFahrenheit(celsiusToDisplayFahrenheit(snapshot.heatCelsius))
						: "n/a";
				const ambientDisplay =
					snapshot.ambientCelsius !== undefined
						? formatFahrenheit(celsiusToDisplayFahrenheit(snapshot.ambientCelsius))
						: "n/a";

				console.log(`\n  - Name:         ${snapshot.displayName}`);
				console.log(`    Device ID:    ${deviceId}`);
				console.log(`    Resource:     ${device.name}`);
				console.log(
					`    Mode:         ${snapshot.mode ?? "unknown"} (eco: ${snapshot.ecoMode ?? "unknown"})`,
				);
				console.log(`    Heat Setpoint: ${heatDisplay} | Ambient: ${ambientDisplay}`);
			}
		}

		const firstThermostatId = thermostats[0] ? extractDeviceId(thermostats[0].name) : undefined;
		printNextSteps({
			projectId,
			clientId,
			refreshToken: tokens.refresh_token,
			firstThermostatId,
		});
	} finally {
		rl.close();
	}
}

main().catch((error: unknown) => {
	logger.error({ err: error }, "Google OAuth setup script failed");
	console.error(`\nSetup failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
});
