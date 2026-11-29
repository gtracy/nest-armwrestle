import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "nest-armwrestle",
		compatibilityDate: "2026-11-28",
		entrypoint,
		exports: {
			ThermostatMonitorDO: exports.durableObject({ storage: "sqlite" }),
		},
		triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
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
				worker: "nest-armwrestle",
				exportName: "ThermostatMonitorDO",
			}),
			EMAIL: bindings.sendEmail(),
			THRESHOLD_F: bindings.text("71"),
			TARGET_F: bindings.text("68"),
			DELAY_SECONDS: bindings.text("60"),
			MONITORED_MODES: bindings.text("HEAT,HEATCOOL"),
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
