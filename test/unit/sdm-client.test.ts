import { describe, expect, it, vi } from "vitest";
import { InMemoryTokenCache, SdmApiError, SdmClient } from "../../src/nest/client.ts";
import type { SdmDevice } from "../../src/nest/types.ts";

const TEST_PROJECT_ID = "proj-123";
const TOKEN_URL = "https://oauth.test/token";
const API_BASE_URL = "https://sdm.test/v1";

function makeThermostatDevice(id = "dev-1"): SdmDevice {
	return {
		name: `enterprises/${TEST_PROJECT_ID}/devices/${id}`,
		type: "sdm.devices.types.THERMOSTAT",
		traits: {
			"sdm.devices.traits.Info": { customName: "Hallway" },
			"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
			"sdm.devices.traits.ThermostatEco": { mode: "OFF" },
			"sdm.devices.traits.ThermostatTemperatureSetpoint": { heatCelsius: 22.2222 },
			"sdm.devices.traits.Temperature": { ambientTemperatureCelsius: 20.5 },
		},
	};
}

function makeClient(fetchFn: typeof fetch, tokenCache = new InMemoryTokenCache()) {
	return new SdmClient(
		{
			projectId: TEST_PROJECT_ID,
			clientId: "client-id",
			clientSecret: "client-secret",
			refreshToken: "refresh-token",
			tokenUrl: TOKEN_URL,
			apiBaseUrl: API_BASE_URL,
			fetchFn,
		},
		tokenCache,
	);
}

describe("SdmClient", () => {
	it("refreshes OAuth token once and serves subsequent calls from TokenCache", async () => {
		const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
			new Response(
				JSON.stringify({
					access_token: "token-1",
					expires_in: 3600,
					token_type: "Bearer",
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);

		const cache = new InMemoryTokenCache();
		const client = makeClient(fetchFn, cache);

		const first = await client.getAccessToken();
		const second = await client.getAccessToken();

		expect(first).toBe("token-1");
		expect(second).toBe("token-1");
		expect(fetchFn).toHaveBeenCalledTimes(1);

		const [calledUrl, calledInit] = fetchFn.mock.calls[0] ?? [];
		expect(calledUrl).toBe(TOKEN_URL);
		expect(calledInit?.method).toBe("POST");
		expect(String(calledInit?.body)).toContain("grant_type=refresh_token");
		expect(String(calledInit?.body)).toContain("refresh_token=refresh-token");
	});

	it("clears cache, refreshes token once, and retries SDM request on 401", async () => {
		const cache = new InMemoryTokenCache();
		await cache.set({
			accessToken: "stale-token",
			expiresAtMs: Date.now() + 3_600_000,
		});

		const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
			const url = String(input);
			if (url === TOKEN_URL) {
				return new Response(JSON.stringify({ access_token: "fresh-token", expires_in: 3600 }), {
					status: 200,
				});
			}
			const auth = new Headers(init?.headers).get("Authorization");
			if (auth === "Bearer stale-token") {
				return new Response(JSON.stringify({ error: "UNAUTHENTICATED" }), { status: 401 });
			}
			if (auth === "Bearer fresh-token") {
				return new Response(JSON.stringify(makeThermostatDevice("dev-401")), { status: 200 });
			}
			return new Response("unexpected auth", { status: 500 });
		});

		const client = makeClient(fetchFn, cache);
		const snapshot = await client.getThermostat("dev-401");

		expect(snapshot.deviceId).toBe("dev-401");
		expect(snapshot.mode).toBe("HEAT");
		expect(fetchFn).toHaveBeenCalledTimes(3);
		expect((await cache.get())?.accessToken).toBe("fresh-token");
	});

	it("listThermostats filters out non-thermostat devices", async () => {
		const cache = new InMemoryTokenCache();
		await cache.set({ accessToken: "cached-token", expiresAtMs: Date.now() + 3_600_000 });

		const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
			new Response(
				JSON.stringify({
					devices: [
						makeThermostatDevice("thermo-1"),
						{
							name: `enterprises/${TEST_PROJECT_ID}/devices/cam-1`,
							type: "sdm.devices.types.CAMERA",
							traits: {},
						},
						makeThermostatDevice("thermo-2"),
					],
				}),
				{ status: 200 },
			),
		);

		const client = makeClient(fetchFn, cache);
		const thermostats = await client.listThermostats();

		expect(thermostats).toHaveLength(2);
		expect(thermostats.map((t) => t.deviceId)).toEqual(["thermo-1", "thermo-2"]);
		expect(fetchFn).toHaveBeenCalledWith(
			`${API_BASE_URL}/enterprises/${TEST_PROJECT_ID}/devices`,
			expect.objectContaining({ method: "GET" }),
		);
	});

	it("getThermostat handles both bare deviceId and full enterprises/... resource name", async () => {
		const cache = new InMemoryTokenCache();
		await cache.set({ accessToken: "cached-token", expiresAtMs: Date.now() + 3_600_000 });

		const calledUrls: string[] = [];
		const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
			calledUrls.push(String(input));
			return new Response(JSON.stringify(makeThermostatDevice("thermo-99")), { status: 200 });
		});

		const client = makeClient(fetchFn, cache);
		await client.getThermostat("thermo-99");
		await client.getThermostat(`enterprises/${TEST_PROJECT_ID}/devices/thermo-99`);

		expect(calledUrls).toEqual([
			`${API_BASE_URL}/enterprises/${TEST_PROJECT_ID}/devices/thermo-99`,
			`${API_BASE_URL}/enterprises/${TEST_PROJECT_ID}/devices/thermo-99`,
		]);
	});

	it("executeCommand sends proper SetHeat and SetRange payloads", async () => {
		const cache = new InMemoryTokenCache();
		await cache.set({ accessToken: "cached-token", expiresAtMs: Date.now() + 3_600_000 });

		const sentRequests: Array<{ url: string; method?: string; body?: string }> = [];
		const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
			sentRequests.push({
				url: String(input),
				method: init?.method,
				body: typeof init?.body === "string" ? init.body : undefined,
			});
			return new Response("{}", { status: 200 });
		});

		const client = makeClient(fetchFn, cache);
		await client.executeCommand("thermo-1", {
			command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat",
			params: { heatCelsius: 20 },
		});
		await client.executeCommand(`enterprises/${TEST_PROJECT_ID}/devices/thermo-2`, {
			command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange",
			params: { heatCelsius: 20, coolCelsius: 24.4444 },
		});

		expect(sentRequests).toEqual([
			{
				url: `${API_BASE_URL}/enterprises/${TEST_PROJECT_ID}/devices/thermo-1:executeCommand`,
				method: "POST",
				body: JSON.stringify({
					command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat",
					params: { heatCelsius: 20 },
				}),
			},
			{
				url: `${API_BASE_URL}/enterprises/${TEST_PROJECT_ID}/devices/thermo-2:executeCommand`,
				method: "POST",
				body: JSON.stringify({
					command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange",
					params: { heatCelsius: 20, coolCelsius: 24.4444 },
				}),
			},
		]);
	});

	it("throws structured SdmApiError on network errors and non-2xx responses", async () => {
		const cache = new InMemoryTokenCache();
		await cache.set({ accessToken: "cached-token", expiresAtMs: Date.now() + 3_600_000 });

		const networkFailFetch = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("network down"));
		const netClient = makeClient(networkFailFetch, cache);

		await expect(netClient.getThermostat("thermo-1")).rejects.toSatisfy((err: unknown) => {
			return (
				err instanceof SdmApiError && err.status === 0 && err.endpoint.includes("/devices/thermo-1")
			);
		});

		const serverFailFetch = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response(JSON.stringify({ error: "RATE_LIMIT" }), { status: 429 }));
		const errClient = makeClient(serverFailFetch, cache);

		await expect(errClient.listThermostats()).rejects.toSatisfy((err: unknown) => {
			return (
				err instanceof SdmApiError && err.status === 429 && err.responseBody.includes("RATE_LIMIT")
			);
		});

		const oauthFailFetch = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response("invalid_grant", { status: 400 }));
		const oauthClient = makeClient(oauthFailFetch, new InMemoryTokenCache());

		await expect(oauthClient.getAccessToken()).rejects.toSatisfy((err: unknown) => {
			return (
				err instanceof SdmApiError && err.status === 400 && err.responseBody === "invalid_grant"
			);
		});
	});

	it("rejects mismatched project resource names and invalid device IDs", async () => {
		const cache = new InMemoryTokenCache();
		await cache.set({ accessToken: "cached-token", expiresAtMs: Date.now() + 3_600_000 });
		const fetchFn = vi.fn<typeof fetch>();
		const client = makeClient(fetchFn, cache);

		await expect(
			client.getThermostat("enterprises/other-project/devices/thermo-1"),
		).rejects.toThrow(/Invalid SDM device resource name/);

		await expect(
			client.executeCommand("thermo-1?foo=bar", {
				command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat",
				params: { heatCelsius: 20 },
			}),
		).rejects.toThrow(/Invalid SDM device ID/);

		await expect(client.getThermostat("../other")).rejects.toThrow(/Invalid SDM device ID/);
		expect(fetchFn).not.toHaveBeenCalled();
	});
});
