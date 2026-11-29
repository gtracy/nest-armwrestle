import { describe, expect, it } from "vitest";

const rawWorkerUrl = process.env.WORKER_URL?.trim();
const workerUrl = rawWorkerUrl ? rawWorkerUrl.replace(/\/+$/, "") : "";
const adminApiToken = process.env.ADMIN_API_TOKEN?.trim() ?? "";
const nestDeviceId = process.env.NEST_DEVICE_ID?.trim() ?? "";
const isCi = process.env.CI === "true" || process.env.CI === "1";

if (!workerUrl && !isCi) {
	console.info(
		"[smoke] Skipping live smoke tests because WORKER_URL is not set. Set WORKER_URL=https://<your-worker>.workers.dev to test a deployed Worker.",
	);
}

async function safeFetch(url: string, init?: RequestInit): Promise<Response> {
	try {
		return await fetch(url, init);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Smoke test request failed for ${init?.method ?? "GET"} ${url}: ${message}`);
	}
}

describe("smoke test configuration", () => {
	it.runIf(isCi && !workerUrl)("requires WORKER_URL when running in CI", () => {
		expect(workerUrl, "WORKER_URL must be set when executing smoke tests in CI (CI=true)").not.toBe(
			"",
		);
	});

	it.runIf(!isCi && !workerUrl)("skips cleanly when WORKER_URL is unset locally", () => {
		expect(workerUrl).toBe("");
	});
});

describe.skipIf(!workerUrl)("live Worker smoke tests", () => {
	it("GET /health returns 200 with service metadata", async () => {
		const response = await safeFetch(`${workerUrl}/health`, {
			method: "GET",
			headers: { Accept: "application/json" },
		});

		expect(response.status).toBe(200);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body).toMatchObject({
			ok: true,
			service: "nest-armwrestle",
		});
	});

	it("POST /webhooks/pubsub without authentication returns 401", async () => {
		const response = await safeFetch(`${workerUrl}/webhooks/pubsub`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				message: {
					data: "",
					messageId: "smoke-test-unauthenticated",
				},
			}),
		});

		expect(response.status).toBe(401);
	});

	it("GET /status without authentication returns 401", async () => {
		const response = await safeFetch(`${workerUrl}/status`, {
			method: "GET",
			headers: { Accept: "application/json" },
		});

		expect(response.status).toBe(401);
	});

	it.skipIf(!adminApiToken || !nestDeviceId)(
		"GET /status with ADMIN_API_TOKEN and NEST_DEVICE_ID returns 200",
		async () => {
			const url = `${workerUrl}/status?deviceId=${encodeURIComponent(nestDeviceId)}`;
			const response = await safeFetch(url, {
				method: "GET",
				headers: {
					Accept: "application/json",
					Authorization: `Bearer ${adminApiToken}`,
				},
			});

			expect(response.status).toBe(200);
			const body = (await response.json()) as Record<string, unknown>;
			expect(body).toHaveProperty("lastState");
			expect(body).toHaveProperty("pendingReset");
			expect(body).toHaveProperty("nextAlarmMs");
		},
	);
});
