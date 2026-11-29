import { describe, expect, it } from "vitest";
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
	WORKER_SECRET_KEYS,
} from "../../scripts/lib/env-file.ts";

function makeValidValues(): Record<string, string> {
	return {
		SDM_PROJECT_ID: "proj-12345",
		GOOGLE_CLIENT_ID: "12345.apps.googleusercontent.com",
		GOOGLE_CLIENT_SECRET: "GOCSPX-real$ecretValue",
		GOOGLE_REFRESH_TOKEN: "1//0gRealRefreshToken",
		EMAIL_FROM: "thermostat@myhome.org",
		EMAIL_TO: "owner@myhome.org",
		ADMIN_API_TOKEN: "a".repeat(64),
		PUBSUB_VERIFICATION_TOKEN: "b".repeat(64),
		PUBSUB_OIDC_AUDIENCE: "",
		PUBSUB_SERVICE_ACCOUNT_EMAIL: "",
		NEST_DEVICE_ID: "AVPHwDevice123",
	};
}

describe("scripts/lib/env-file", () => {
	it("generates cryptographically random hex tokens of expected length", () => {
		const tokenA = generateSecretToken(32);
		const tokenB = generateSecretToken(32);
		expect(tokenA).toMatch(/^[a-f0-9]{64}$/);
		expect(tokenB).toMatch(/^[a-f0-9]{64}$/);
		expect(tokenA).not.toBe(tokenB);
	});

	it("parses and round-trips .dev.vars cleanly including comments and quotes", () => {
		const raw = [
			"# Comment line",
			"SDM_PROJECT_ID=proj-123",
			'EMAIL_FROM="thermostat@example.org"',
			"GOOGLE_CLIENT_SECRET='sec$ret=123'",
			"NEST_DEVICE_ID=",
			"",
		].join("\n");

		const parsed = parseDevVars(raw);
		expect(parsed).toEqual({
			SDM_PROJECT_ID: "proj-123",
			EMAIL_FROM: "thermostat@example.org",
			GOOGLE_CLIENT_SECRET: "sec$ret=123",
			NEST_DEVICE_ID: "",
		});

		const serialized = serializeDevVars(makeValidValues());
		const reparsed = parseDevVars(serialized);
		expect(reparsed.SDM_PROJECT_ID).toBe("proj-12345");
		expect(reparsed.GOOGLE_CLIENT_SECRET).toBe("GOCSPX-real$ecretValue");
		expect(reparsed.EMAIL_FROM).toBe("thermostat@myhome.org");
		expect(reparsed.NEST_DEVICE_ID).toBe("AVPHwDevice123");
	});

	it("builds Cloudflare JSON secrets payload containing all declared secret keys", () => {
		const payload = buildCloudflareSecretsJson(makeValidValues());
		for (const key of WORKER_SECRET_KEYS) {
			expect(key in payload).toBe(true);
		}
		expect(payload.GOOGLE_CLIENT_SECRET).toBe("GOCSPX-real$ecretValue");
		expect(payload.PUBSUB_OIDC_AUDIENCE).toBe("");
	});

	it("validates a complete local configuration without errors or warnings", () => {
		const res = validateLocalConfig(makeValidValues(), {
			thresholdF: 71,
			targetF: 68,
			delaySeconds: 60,
		});
		expect(res.ok).toBe(true);
		expect(res.errors).toEqual([]);
		expect(res.warnings).toEqual([]);
	});

	it("flags missing required secrets, placeholder values, invalid emails, and bad thresholds", () => {
		const badValues = {
			SDM_PROJECT_ID: "your-device-access-project-id",
			GOOGLE_CLIENT_ID: "",
			GOOGLE_CLIENT_SECRET: "GOCSPX-ok",
			GOOGLE_REFRESH_TOKEN: "1//token",
			EMAIL_FROM: "not-an-email",
			EMAIL_TO: "you@example.com",
			ADMIN_API_TOKEN: "short",
			PUBSUB_VERIFICATION_TOKEN: "",
			PUBSUB_OIDC_AUDIENCE: "",
			PUBSUB_SERVICE_ACCOUNT_EMAIL: "",
		};

		const res = validateLocalConfig(badValues, {
			thresholdF: 68,
			targetF: 70,
			delaySeconds: -5,
		});

		expect(res.ok).toBe(false);
		expect(res.errors.some((e) => e.includes("SDM_PROJECT_ID"))).toBe(true);
		expect(res.errors.some((e) => e.includes("Missing required secret: GOOGLE_CLIENT_ID"))).toBe(
			true,
		);
		expect(res.errors.some((e) => e.includes("EMAIL_FROM"))).toBe(true);
		expect(res.errors.some((e) => e.includes("EMAIL_TO"))).toBe(true);
		expect(res.errors.some((e) => e.includes("Pub/Sub webhook auth"))).toBe(true);
		expect(res.errors.some((e) => e.includes("TARGET_F"))).toBe(true);
		expect(res.errors.some((e) => e.includes("DELAY_SECONDS"))).toBe(true);
		expect(res.warnings.some((w) => w.includes("ADMIN_API_TOKEN"))).toBe(true);
	});

	it("detects placeholders and validates email syntax", () => {
		expect(isPlaceholderValue("replace-with-secret")).toBe(true);
		expect(isPlaceholderValue("thermostat@yourdomain.com")).toBe(true);
		expect(isPlaceholderValue("real-project-id")).toBe(false);
		expect(isValidEmailAddress("alerts@mydomain.org")).toBe(true);
		expect(isValidEmailAddress("invalid-email")).toBe(false);
	});

	it("extracts OAuth code from raw code or full redirect URL and builds Device Access URL", () => {
		expect(extractAuthorizationCode("4/0ArawCode123")).toBe("4/0ArawCode123");
		expect(extractAuthorizationCode("https://www.google.com/?code=4%2F0AfromUrl&scope=sdm")).toBe(
			"4/0AfromUrl",
		);
		expect(() => extractAuthorizationCode("https://www.google.com/?error=access_denied")).toThrow(
			/access_denied/,
		);

		const url = buildDeviceAccessAuthUrl({
			projectId: "proj-1",
			clientId: "cid-1",
			redirectUri: "https://www.google.com",
		});
		expect(url).toContain("https://nestservices.google.com/partnerconnections/proj-1/auth");
		expect(url).toContain("access_type=offline");
		expect(url).toContain("prompt=consent");
	});
});
