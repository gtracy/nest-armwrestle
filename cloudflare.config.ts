import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Fork-friendly defaults: customize via environment variables (locally or via
 * GitHub Actions Repository Variables) so syncing upstream changes never causes
 * merge conflicts.
 */
const WORKER_NAME = process.env.WORKER_NAME?.trim() || "nest-armwrestle";
const THRESHOLD_F = process.env.THRESHOLD_F?.trim() || "71";
const TARGET_F = process.env.TARGET_F?.trim() || "68";
const DELAY_SECONDS = process.env.DELAY_SECONDS?.trim() || "60";
const MONITORED_MODES = process.env.MONITORED_MODES?.trim() || "HEAT,HEATCOOL";
const POLL_CRON = process.env.POLL_CRON?.trim() || "*/5 * * * *";
const FLAGSHIP_APP_ID = process.env.FLAGSHIP_APP_ID?.trim();

export default defineConfig({
	worker: {
		name: WORKER_NAME,
		compatibilityDate: "2026-11-28",
		entrypoint,
		exports: {
			ThermostatMonitorDO: exports.durableObject({ storage: "sqlite" }),
		},
		triggers: [triggers.scheduled({ schedule: POLL_CRON })],
		observability: {
			enabled: true,
			logs: {
				enabled: true,
				headSamplingRate: 1,
			},
			traces: {
				enabled: true,
				headSamplingRate: 1,
			},
		},
		env: {
			THERMOSTAT_MONITOR: bindings.durableObject({
				worker: WORKER_NAME,
				exportName: "ThermostatMonitorDO",
			}),
			...(FLAGSHIP_APP_ID ? { FLAGS: bindings.flagship({ id: FLAGSHIP_APP_ID }) } : {}),
			EMAIL: bindings.sendEmail(),
			THRESHOLD_F: bindings.text(THRESHOLD_F),
			TARGET_F: bindings.text(TARGET_F),
			DELAY_SECONDS: bindings.text(DELAY_SECONDS),
			MONITORED_MODES: bindings.text(MONITORED_MODES),
			SDM_PROJECT_ID: bindings.secret(),
			GOOGLE_CLIENT_ID: bindings.secret(),
			GOOGLE_CLIENT_SECRET: bindings.secret(),
			GOOGLE_REFRESH_TOKEN: bindings.secret(),
			NEST_DEVICE_ID: bindings.secret(),
			PUBSUB_OIDC_AUDIENCE: bindings.secret(),
			PUBSUB_SERVICE_ACCOUNT_EMAIL: bindings.secret(),
			PUBSUB_VERIFICATION_TOKEN: bindings.secret(),
			ADMIN_API_TOKEN: bindings.secret(),
			EMAIL_FROM: bindings.secret(),
			EMAIL_TO: bindings.secret(),
		},
	},
});
