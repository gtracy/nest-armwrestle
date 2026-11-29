import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import pino from "pino";
import { InMemoryTokenCache, SdmClient } from "../src/nest/client.ts";
import { celsiusToDisplayFahrenheit, formatFahrenheit } from "../src/nest/temperature.ts";
import { resolveRuleConfig } from "../src/rules/evaluator.ts";
import { parseDevVars, validateLocalConfig } from "./lib/env-file.ts";

const DEV_VARS_PATH = resolve(process.cwd(), ".dev.vars");

const logger = pino(
	{
		name: "nest-armwrestle-doctor",
		level: process.env.LOG_LEVEL ?? "warn",
	},
	pino.destination(2),
);

function getArgValue(prefix: string): string | undefined {
	const match = process.argv.find((arg) => arg.startsWith(prefix));
	return match ? match.slice(prefix.length).trim() : undefined;
}

async function main(): Promise<void> {
	if (process.argv.includes("--help") || process.argv.includes("-h")) {
		console.log(
			"Usage: npm run doctor [-- --url=https://<worker>.workers.dev] [--send-test-email]",
		);
		console.log("");
		console.log("Verifies local .dev.vars configuration, Cloudflare CLI auth, Google SDM API");
		console.log("connectivity, and (when WORKER_URL is set) your deployed Worker endpoints.");
		return;
	}

	const sendTestEmail = process.argv.includes("--send-test-email");
	const skipRemote = process.argv.includes("--local-only");
	let hasFailure = false;

	console.log("\nNest Armwrestle — Configuration & Health Doctor");
	console.log("-----------------------------------------------\n");

	// 1. Check .dev.vars
	if (!existsSync(DEV_VARS_PATH)) {
		console.log(
			"FAIL  .dev.vars not found. Run `npm run setup` (or copy `.dev.vars.example` to `.dev.vars`).",
		);
		process.exitCode = 1;
		return;
	}

	const values = parseDevVars(readFileSync(DEV_VARS_PATH, "utf8"));
	const ruleConfig = resolveRuleConfig({
		THRESHOLD_F: process.env.THRESHOLD_F,
		TARGET_F: process.env.TARGET_F,
		DELAY_SECONDS: process.env.DELAY_SECONDS,
		MONITORED_MODES: process.env.MONITORED_MODES,
	});
	const validation = validateLocalConfig(values, {
		thresholdF: ruleConfig.thresholdF,
		targetF: ruleConfig.targetF,
		delaySeconds: ruleConfig.delaySeconds,
	});

	if (validation.ok) {
		console.log("PASS  .dev.vars local configuration is complete and valid");
	} else {
		hasFailure = true;
		console.log("FAIL  .dev.vars has configuration issues:");
		for (const err of validation.errors) {
			console.log(`      - ${err}`);
		}
	}
	for (const warn of validation.warnings) {
		console.log(`WARN  ${warn}`);
	}

	console.log(
		`INFO  Active rule defaults: > ${formatFahrenheit(ruleConfig.thresholdF)} -> ${formatFahrenheit(ruleConfig.targetF)} after ${ruleConfig.delaySeconds}s (modes: ${ruleConfig.monitoredModes.join(", ")})`,
	);

	// 2. Check Cloudflare CLI auth
	const cfAuth = spawnSync("npx", ["cf", "auth", "whoami"], { encoding: "utf8" });
	const cfOutput = `${cfAuth.stdout ?? ""}\n${cfAuth.stderr ?? ""}`;
	if (
		cfAuth.status === 0 &&
		!cfOutput.includes('"authenticated": false') &&
		!cfOutput.includes("Not logged in")
	) {
		console.log("PASS  Cloudflare CLI (`cf`) is authenticated");
	} else {
		console.log(
			"WARN  Cloudflare CLI (`cf`) is not signed in. Run `npx cf auth login` before deploying.",
		);
	}

	if (skipRemote) {
		process.exitCode = hasFailure ? 1 : 0;
		return;
	}

	// 3. Check live Google SDM API connectivity
	if (
		values.SDM_PROJECT_ID &&
		values.GOOGLE_CLIENT_ID &&
		values.GOOGLE_CLIENT_SECRET &&
		values.GOOGLE_REFRESH_TOKEN &&
		validation.ok
	) {
		const sdmClient = new SdmClient(
			{
				projectId: values.SDM_PROJECT_ID,
				clientId: values.GOOGLE_CLIENT_ID,
				clientSecret: values.GOOGLE_CLIENT_SECRET,
				refreshToken: values.GOOGLE_REFRESH_TOKEN,
			},
			new InMemoryTokenCache(),
			logger,
		);

		try {
			const thermostats = values.NEST_DEVICE_ID?.trim()
				? [await sdmClient.getThermostat(values.NEST_DEVICE_ID.trim())]
				: await sdmClient.listThermostats();

			console.log(`PASS  Google SDM API connected (${thermostats.length} thermostat(s) reachable)`);
			for (const t of thermostats) {
				const heat =
					t.heatCelsius !== undefined
						? formatFahrenheit(celsiusToDisplayFahrenheit(t.heatCelsius))
						: "n/a";
				const ambient =
					t.ambientCelsius !== undefined
						? formatFahrenheit(celsiusToDisplayFahrenheit(t.ambientCelsius))
						: "n/a";
				console.log(
					`      - ${t.displayName} (${t.deviceId}): mode=${t.mode ?? "unknown"}, eco=${t.ecoMode ?? "OFF"}, heat=${heat}, ambient=${ambient}`,
				);
			}
		} catch (err) {
			hasFailure = true;
			const msg = err instanceof Error ? err.message : String(err);
			logger.error({ err: msg }, "Doctor live SDM check failed");
			console.log(`FAIL  Google SDM API check failed: ${msg}`);
		}
	}

	// 4. Check deployed Cloudflare Worker (if WORKER_URL is known)
	const workerUrl = (getArgValue("--url=") ?? process.env.WORKER_URL ?? values.WORKER_URL ?? "")
		.trim()
		.replace(/\/$/, "");

	if (!workerUrl) {
		console.log(
			"INFO  No WORKER_URL set — skipping live deployed Worker checks (pass --url=https://... after deploying).",
		);
	} else {
		// 4a. GET /health
		try {
			const healthRes = await fetch(`${workerUrl}/health`);
			if (healthRes.ok) {
				console.log(`PASS  Deployed Worker health check succeeded (${workerUrl}/health)`);
			} else {
				hasFailure = true;
				console.log(`FAIL  ${workerUrl}/health returned HTTP ${healthRes.status}`);
			}
		} catch (err) {
			hasFailure = true;
			logger.error({ err, workerUrl }, "Doctor Worker /health check failed");
			console.log(
				`FAIL  Could not reach ${workerUrl}/health: ${err instanceof Error ? err.message : String(err)}`,
			);
		}

		// 4b. GET /admin/preflight
		if (values.ADMIN_API_TOKEN) {
			try {
				const preflightRes = await fetch(`${workerUrl}/admin/preflight`, {
					headers: { Authorization: `Bearer ${values.ADMIN_API_TOKEN}` },
				});
				if (!preflightRes.ok) {
					hasFailure = true;
					console.log(`FAIL  ${workerUrl}/admin/preflight returned HTTP ${preflightRes.status}`);
				} else {
					const data = (await preflightRes.json()) as {
						ok: boolean;
						pubsubAuthMode: string;
						email: { configured: boolean; from: string | null; to: string | null };
						sdm: { ok: boolean; error?: string; thermostats?: unknown[] };
					};
					if (data.ok) {
						console.log(
							`PASS  Deployed Worker preflight OK (pubsub=${data.pubsubAuthMode}, email=${data.email.from} -> ${data.email.to}, sdm thermostats=${data.sdm.thermostats?.length ?? 0})`,
						);
					} else {
						hasFailure = true;
						console.log(
							`FAIL  Deployed Worker preflight reported issues: sdm.ok=${data.sdm.ok}${data.sdm.error ? ` (${data.sdm.error})` : ""}, pubsub=${data.pubsubAuthMode}, email.configured=${data.email.configured}`,
						);
					}
				}
			} catch (err) {
				hasFailure = true;
				logger.error({ err, workerUrl }, "Doctor Worker /admin/preflight check failed");
				console.log(
					`FAIL  Could not reach ${workerUrl}/admin/preflight: ${err instanceof Error ? err.message : String(err)}`,
				);
			}

			// 4c. Optional POST /admin/test-email
			if (sendTestEmail) {
				try {
					const emailRes = await fetch(`${workerUrl}/admin/test-email`, {
						method: "POST",
						headers: { Authorization: `Bearer ${values.ADMIN_API_TOKEN}` },
					});
					const payload = (await emailRes.json()) as {
						ok: boolean;
						from?: string;
						to?: string;
						messageId?: string | null;
						error?: string;
					};
					if (emailRes.ok && payload.ok) {
						console.log(
							`PASS  Test email sent via Cloudflare Email Service (${payload.from} -> ${payload.to}, messageId=${payload.messageId ?? "n/a"})`,
						);
					} else {
						hasFailure = true;
						console.log(
							`FAIL  Test email failed (HTTP ${emailRes.status}): ${payload.error ?? "unknown error"}`,
						);
					}
				} catch (err) {
					hasFailure = true;
					logger.error({ err, workerUrl }, "Doctor Worker /admin/test-email check failed");
					console.log(
						`FAIL  Could not reach ${workerUrl}/admin/test-email: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		}
	}

	console.log("");
	process.exitCode = hasFailure ? 1 : 0;
}

main().catch((err: unknown) => {
	logger.error({ err }, "Doctor script failed unexpectedly");
	console.error(`\nDoctor failed: ${err instanceof Error ? err.message : String(err)}`);
	process.exitCode = 1;
});
