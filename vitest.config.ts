import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		projects: [
			{
				test: {
					name: "unit",
					environment: "node",
					include: ["test/unit/**/*.test.ts"],
				},
			},
			{
				plugins: [
					cloudflareTest({
						config: true,
						miniflare: {
							bindings: {
								THRESHOLD_F: "71",
								TARGET_F: "68",
								DELAY_SECONDS: "60",
								MONITORED_MODES: "HEAT,HEATCOOL",
								SDM_PROJECT_ID: "test-sdm-project",
								GOOGLE_CLIENT_ID: "test-client-id",
								GOOGLE_CLIENT_SECRET: "test-client-secret",
								GOOGLE_REFRESH_TOKEN: "test-refresh-token",
								NEST_DEVICE_ID: "test-thermostat-1",
								PUBSUB_OIDC_AUDIENCE: "",
								PUBSUB_SERVICE_ACCOUNT_EMAIL: "",
								PUBSUB_VERIFICATION_TOKEN: "test-pubsub-token",
								ADMIN_API_TOKEN: "test-admin-token",
								EMAIL_FROM: "thermostat@example.com",
								EMAIL_TO: "owner@example.com",
							},
						},
					}),
				],
				test: {
					name: "integration",
					include: ["test/integration/**/*.test.ts"],
				},
			},
		],
	},
});
