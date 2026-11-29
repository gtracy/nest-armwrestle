import { randomBytes } from "node:crypto";

export const WORKER_SECRET_KEYS = [
	"SDM_PROJECT_ID",
	"GOOGLE_CLIENT_ID",
	"GOOGLE_CLIENT_SECRET",
	"GOOGLE_REFRESH_TOKEN",
	"NEST_DEVICE_ID",
	"PUBSUB_OIDC_AUDIENCE",
	"PUBSUB_SERVICE_ACCOUNT_EMAIL",
	"PUBSUB_VERIFICATION_TOKEN",
	"ADMIN_API_TOKEN",
	"EMAIL_FROM",
	"EMAIL_TO",
] as const;

export type WorkerSecretKey = (typeof WORKER_SECRET_KEYS)[number];

const REQUIRED_SECRET_KEYS: readonly WorkerSecretKey[] = [
	"SDM_PROJECT_ID",
	"GOOGLE_CLIENT_ID",
	"GOOGLE_CLIENT_SECRET",
	"GOOGLE_REFRESH_TOKEN",
	"ADMIN_API_TOKEN",
	"EMAIL_FROM",
	"EMAIL_TO",
];

const PLACEHOLDER_PREFIXES = ["your-", "replace-with-", "<"];
const PLACEHOLDER_EXACT = new Set([
	"you@example.com",
	"thermostat@yourdomain.com",
	"https://nest-armwrestle.your-subdomain.workers.dev/webhooks/pubsub",
	"nest-pubsub-pusher@your-gcp-project.iam.gserviceaccount.com",
]);

export function generateSecretToken(bytes = 32): string {
	return randomBytes(bytes).toString("hex");
}

export function isPlaceholderValue(value: string | undefined): boolean {
	if (!value) {
		return false;
	}
	const trimmed = value.trim();
	if (trimmed === "") {
		return false;
	}
	const lower = trimmed.toLowerCase();
	if (PLACEHOLDER_EXACT.has(lower)) {
		return true;
	}
	return PLACEHOLDER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function isValidEmailAddress(value: string): boolean {
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

/**
 * Parses a dotenv-style `.dev.vars` file into a key-value record.
 * Strips surrounding single/double quotes and ignores blank lines and `#` comments.
 */
export function parseDevVars(content: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#")) {
			continue;
		}
		const eqIndex = line.indexOf("=");
		if (eqIndex <= 0) {
			continue;
		}
		const key = line.slice(0, eqIndex).trim();
		let value = line.slice(eqIndex + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		result[key] = value;
	}
	return result;
}

/**
 * Escapes a value for `.dev.vars` so literal `$` characters aren't expanded if a
 * dotenv loader evaluates the file, while wrapping values with whitespace in quotes.
 */
function formatDevVarValue(value: string): string {
	const trimmed = value.trim();
	if (trimmed === "") {
		return "";
	}
	if (/[\s#"']/.test(trimmed)) {
		const escaped = trimmed.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
		return `"${escaped}"`;
	}
	return trimmed;
}

export function serializeDevVars(values: Record<string, string>): string {
	const lines: string[] = [
		"# Local secrets for Nest Armwrestle (gitignored — NEVER commit this file).",
		"# Generated or updated by `npm run setup`.",
		"",
		"# --- Required: Google Smart Device Management (SDM) API ---",
		`SDM_PROJECT_ID=${formatDevVarValue(values.SDM_PROJECT_ID ?? "")}`,
		`GOOGLE_CLIENT_ID=${formatDevVarValue(values.GOOGLE_CLIENT_ID ?? "")}`,
		`GOOGLE_CLIENT_SECRET=${formatDevVarValue(values.GOOGLE_CLIENT_SECRET ?? "")}`,
		`GOOGLE_REFRESH_TOKEN=${formatDevVarValue(values.GOOGLE_REFRESH_TOKEN ?? "")}`,
		"",
		"# --- Required: Notifications (Cloudflare Email Service) ---",
		`EMAIL_FROM=${formatDevVarValue(values.EMAIL_FROM ?? "")}`,
		`EMAIL_TO=${formatDevVarValue(values.EMAIL_TO ?? "")}`,
		"",
		"# --- Required: Admin API Token (protects /status, /events, /admin/*) ---",
		`ADMIN_API_TOKEN=${formatDevVarValue(values.ADMIN_API_TOKEN ?? "")}`,
		"",
		"# --- Pub/Sub Webhook Auth (Quick Start: PUBSUB_VERIFICATION_TOKEN; Hardened: OIDC) ---",
		`PUBSUB_VERIFICATION_TOKEN=${formatDevVarValue(values.PUBSUB_VERIFICATION_TOKEN ?? "")}`,
		`PUBSUB_OIDC_AUDIENCE=${formatDevVarValue(values.PUBSUB_OIDC_AUDIENCE ?? "")}`,
		`PUBSUB_SERVICE_ACCOUNT_EMAIL=${formatDevVarValue(values.PUBSUB_SERVICE_ACCOUNT_EMAIL ?? "")}`,
		"",
		"# --- Optional: Pin to a single Nest thermostat ID (leave blank to monitor all) ---",
		`NEST_DEVICE_ID=${formatDevVarValue(values.NEST_DEVICE_ID ?? "")}`,
	];

	if (values.WORKER_URL?.trim()) {
		lines.push(
			"",
			"# --- Optional local reference for `npm run doctor` & `npm run test:smoke` ---",
			`WORKER_URL=${formatDevVarValue(values.WORKER_URL)}`,
		);
	}

	return `${lines.join("\n")}\n`;
}

/**
 * Builds the exact JSON secrets payload for `cf deploy --secrets-file <file.json>`.
 * Using JSON avoids dotenv `$VAR` interpolation bugs on secrets containing `$`.
 * Includes all declared Worker secrets (using `""` for optional unset keys).
 */
export function buildCloudflareSecretsJson(values: Record<string, string>): Record<string, string> {
	const payload: Record<string, string> = {};
	for (const key of WORKER_SECRET_KEYS) {
		payload[key] = (values[key] ?? "").trim();
	}
	return payload;
}

export interface ConfigValidationResult {
	ok: boolean;
	errors: string[];
	warnings: string[];
}

export function validateLocalConfig(
	values: Record<string, string>,
	ruleOverrides?: { thresholdF?: number; targetF?: number; delaySeconds?: number },
): ConfigValidationResult {
	const errors: string[] = [];
	const warnings: string[] = [];

	for (const key of REQUIRED_SECRET_KEYS) {
		const val = values[key]?.trim() ?? "";
		if (val === "") {
			errors.push(`Missing required secret: ${key}`);
		} else if (isPlaceholderValue(val)) {
			errors.push(`${key} still contains an example placeholder value`);
		}
	}

	const emailFrom = values.EMAIL_FROM?.trim() ?? "";
	if (emailFrom && !isValidEmailAddress(emailFrom)) {
		errors.push(`EMAIL_FROM ("${emailFrom}") is not a valid email address`);
	}

	const emailTo = values.EMAIL_TO?.trim() ?? "";
	if (emailTo && !isValidEmailAddress(emailTo)) {
		errors.push(`EMAIL_TO ("${emailTo}") is not a valid email address`);
	}

	const sharedToken = values.PUBSUB_VERIFICATION_TOKEN?.trim() ?? "";
	const oidcAud = values.PUBSUB_OIDC_AUDIENCE?.trim() ?? "";
	const oidcEmail = values.PUBSUB_SERVICE_ACCOUNT_EMAIL?.trim() ?? "";

	if (sharedToken && isPlaceholderValue(sharedToken)) {
		errors.push("PUBSUB_VERIFICATION_TOKEN still contains an example placeholder value");
	}
	if (oidcAud && isPlaceholderValue(oidcAud)) {
		errors.push("PUBSUB_OIDC_AUDIENCE still contains an example placeholder value");
	}
	if (oidcEmail && isPlaceholderValue(oidcEmail)) {
		errors.push("PUBSUB_SERVICE_ACCOUNT_EMAIL still contains an example placeholder value");
	}

	const hasShared = sharedToken !== "" && !isPlaceholderValue(sharedToken);
	const hasOidc = oidcAud !== "" && !isPlaceholderValue(oidcAud);
	if (!hasShared && !hasOidc) {
		errors.push(
			"Configure at least one Pub/Sub webhook auth method: PUBSUB_VERIFICATION_TOKEN (Quick Start) or PUBSUB_OIDC_AUDIENCE (Hardened OIDC)",
		);
	}
	if (oidcEmail && !oidcAud) {
		warnings.push(
			"PUBSUB_SERVICE_ACCOUNT_EMAIL is set without PUBSUB_OIDC_AUDIENCE; set PUBSUB_OIDC_AUDIENCE to your Worker webhook URL for OIDC verification",
		);
	}

	const adminToken = values.ADMIN_API_TOKEN?.trim() ?? "";
	if (adminToken && !isPlaceholderValue(adminToken) && adminToken.length < 16) {
		warnings.push(
			"ADMIN_API_TOKEN is shorter than 16 characters; consider regenerating a 32-byte hex token",
		);
	}

	if (ruleOverrides) {
		const { thresholdF, targetF, delaySeconds } = ruleOverrides;
		if (thresholdF !== undefined && targetF !== undefined && targetF >= thresholdF) {
			errors.push(
				`TARGET_F (${targetF}) must be lower than THRESHOLD_F (${thresholdF}) so the reset actually lowers the thermostat`,
			);
		}
		if (delaySeconds !== undefined && delaySeconds < 0) {
			errors.push(`DELAY_SECONDS (${delaySeconds}) cannot be negative`);
		}
	}

	return {
		ok: errors.length === 0,
		errors,
		warnings,
	};
}

export function extractAuthorizationCode(rawInput: string): string {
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

export function buildDeviceAccessAuthUrl(params: {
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
	url.searchParams.set("scope", "https://www.googleapis.com/auth/sdm.service");
	return url.toString();
}
