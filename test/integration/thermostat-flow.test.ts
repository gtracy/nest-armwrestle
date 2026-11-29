import {
	createExecutionContext,
	createScheduledController,
	reset,
	runDurableObjectAlarm,
	runInDurableObject,
	waitOnExecutionContext,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	AuditEventRecord,
	ThermostatMonitorDO,
	ThermostatMonitorStatus,
} from "../../src/durable-objects/thermostat-monitor.ts";
import worker from "../../src/index.ts";
import * as flagsModule from "../../src/lib/flags.ts";
import { fahrenheitToCelsius } from "../../src/nest/temperature.ts";
import type { SdmDevice, ThermostatTraits } from "../../src/nest/types.ts";
import { CloudflareEmailNotifier } from "../../src/notifications/cloudflare-email.ts";
import type { ThermostatResetNotification } from "../../src/notifications/types.ts";

const DEVICE_ID = "test-thermostat-1";
const PROJECT_ID = "test-sdm-project";
const DEVICE_NAME = `enterprises/${PROJECT_ID}/devices/${DEVICE_ID}`;
const PUBSUB_TOKEN = "test-pubsub-token";
const ADMIN_TOKEN = "test-admin-token";

interface RecordedFetch {
	url: string;
	method: string;
	body?: unknown;
}

function encodeUtf8Base64(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary);
}

function buildPubSubRequest(
	traits: ThermostatTraits,
	options: {
		eventId?: string;
		timestamp?: string;
		deviceName?: string;
		token?: string | null;
	} = {},
): Request {
	const payload = {
		eventId: options.eventId ?? `evt-${Math.random().toString(36).slice(2)}`,
		timestamp: options.timestamp ?? "2026-11-28T20:00:00.000Z",
		resourceUpdate: {
			name: options.deviceName ?? DEVICE_NAME,
			traits,
		},
	};
	const envelope = {
		message: {
			data: encodeUtf8Base64(JSON.stringify(payload)),
			messageId: `msg-${payload.eventId}`,
		},
		subscription: "projects/test-gcp/subscriptions/nest-push",
	};

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	if (options.token !== null) {
		headers["X-PubSub-Token"] = options.token ?? PUBSUB_TOKEN;
	}

	return new Request("https://worker.test/webhooks/pubsub", {
		method: "POST",
		headers,
		body: JSON.stringify(envelope),
	});
}

function makeSdmDevice(overrides: {
	mode?: "HEAT" | "COOL" | "HEATCOOL" | "OFF";
	ecoMode?: "OFF" | "MANUAL_ECO";
	heatF?: number;
	coolF?: number;
	ambientF?: number;
	customName?: string;
}): SdmDevice {
	return {
		name: DEVICE_NAME,
		type: "sdm.devices.types.THERMOSTAT",
		traits: {
			"sdm.devices.traits.Info": {
				customName: overrides.customName ?? "Living Room Nest",
			},
			"sdm.devices.traits.ThermostatMode": {
				mode: overrides.mode ?? "HEAT",
			},
			"sdm.devices.traits.ThermostatEco": {
				mode: overrides.ecoMode ?? "OFF",
			},
			"sdm.devices.traits.ThermostatTemperatureSetpoint": {
				...(overrides.heatF !== undefined
					? { heatCelsius: fahrenheitToCelsius(overrides.heatF) }
					: {}),
				...(overrides.coolF !== undefined
					? { coolCelsius: fahrenheitToCelsius(overrides.coolF) }
					: {}),
			},
			...(overrides.ambientF !== undefined
				? {
						"sdm.devices.traits.Temperature": {
							ambientTemperatureCelsius: fahrenheitToCelsius(overrides.ambientF),
						},
					}
				: {}),
		},
	};
}

function mockGoogleSdmFetch(liveDeviceProvider: () => SdmDevice) {
	const calls: RecordedFetch[] = [];
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url =
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		const rawBody = typeof init?.body === "string" ? init.body : undefined;
		let parsedBody: unknown = rawBody;
		if (rawBody) {
			try {
				parsedBody = JSON.parse(rawBody);
			} catch {
				parsedBody = rawBody;
			}
		}

		calls.push({ url, method, body: parsedBody });

		if (url.startsWith("https://www.googleapis.com/oauth2/v4/token")) {
			return Response.json({
				access_token: "mock-sdm-access-token",
				expires_in: 3600,
				token_type: "Bearer",
			});
		}

		if (
			url === `https://smartdevicemanagement.googleapis.com/v1/${DEVICE_NAME}` &&
			method === "GET"
		) {
			return Response.json(liveDeviceProvider());
		}

		if (
			url === `https://smartdevicemanagement.googleapis.com/v1/${DEVICE_NAME}:executeCommand` &&
			method === "POST"
		) {
			return Response.json({});
		}

		throw new Error(`Unexpected outbound fetch in integration test: ${method} ${url}`);
	});

	return { calls, spy };
}

describe("ThermostatMonitorDO & Worker end-to-end integration (workerd)", () => {
	beforeEach(async () => {
		await reset();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("1. GET /health returns 200 JSON", async () => {
		const res = await exports.default.fetch("https://worker.test/health");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { ok: boolean; service: string; timestamp: string };
		expect(body.ok).toBe(true);
		expect(body.service).toBe("nest-armwrestle");
		expect(typeof body.timestamp).toBe("string");
	});

	it("2. Unauthorized POST /webhooks/pubsub, GET /status, and GET /events return 401", async () => {
		const unauthWebhook = await exports.default.fetch(
			buildPubSubRequest(
				{
					"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
					"sdm.devices.traits.ThermostatTemperatureSetpoint": {
						heatCelsius: fahrenheitToCelsius(72),
					},
				},
				{ token: null },
			),
		);
		expect(unauthWebhook.status).toBe(401);

		const badTokenWebhook = await exports.default.fetch(
			buildPubSubRequest(
				{ "sdm.devices.traits.ThermostatMode": { mode: "HEAT" } },
				{ token: "wrong-token" },
			),
		);
		expect(badTokenWebhook.status).toBe(401);

		const unauthStatus = await exports.default.fetch("https://worker.test/status");
		expect(unauthStatus.status).toBe(401);

		const unauthEvents = await exports.default.fetch("https://worker.test/events");
		expect(unauthEvents.status).toBe(401);
	});

	it("3. Happy path: HEAT 72°F schedules alarm, re-checks SDM, executes SetHeat to 68°F (20°C), sends email, records audit, clears pendingReset", async () => {
		const { calls } = mockGoogleSdmFetch(() =>
			makeSdmDevice({ mode: "HEAT", heatF: 72, ambientF: 70 }),
		);

		const sentEmails: ThermostatResetNotification[] = [];
		const originalSend = CloudflareEmailNotifier.prototype.sendThermostatResetAlert;
		vi.spyOn(CloudflareEmailNotifier.prototype, "sendThermostatResetAlert").mockImplementation(
			async function (this: CloudflareEmailNotifier, notification) {
				sentEmails.push(notification);
				return originalSend.call(this, notification);
			},
		);

		const res = await exports.default.fetch(
			buildPubSubRequest({
				"sdm.devices.traits.Info": { customName: "Living Room Nest" },
				"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
				"sdm.devices.traits.ThermostatEco": { mode: "OFF" },
				"sdm.devices.traits.ThermostatTemperatureSetpoint": {
					heatCelsius: fahrenheitToCelsius(72),
				},
			}),
		);
		expect(res.status).toBe(200);
		const webhookBody = (await res.json()) as {
			ok: boolean;
			action: string;
			scheduledForMs: number;
			setpointF: number;
			targetF: number;
		};
		expect(webhookBody.ok).toBe(true);
		expect(webhookBody.action).toBe("scheduled");
		expect(webhookBody.setpointF).toBe(72);
		expect(webhookBody.targetF).toBe(68);

		const stub = env.THERMOSTAT_MONITOR.getByName(DEVICE_ID);
		const ran = await runDurableObjectAlarm(stub);
		expect(ran).toBe(true);

		const execCalls = calls.filter((c) => c.url.endsWith(":executeCommand"));
		expect(execCalls).toHaveLength(1);
		expect(execCalls[0]?.body).toEqual({
			command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat",
			params: { heatCelsius: 20 },
		});

		expect(sentEmails).toHaveLength(1);
		expect(sentEmails[0]?.previousSetpointF).toBe(72);
		expect(sentEmails[0]?.newSetpointF).toBe(68);
		expect(sentEmails[0]?.mode).toBe("HEAT");
		expect(sentEmails[0]?.ambientTempF).toBe(70);

		const status = await stub.getStatus();
		expect(status.pendingReset).toBeNull();
		expect(status.nextAlarmMs).toBeNull();
		expect(status.lastState?.heatCelsius).toBe(20);

		const events = await stub.getEvents(10);
		const executedEvent = events.find((e) => e.eventType === "rule_executed");
		expect(executedEvent).toBeDefined();
		expect(typeof executedEvent?.details?.messageId).toBe("string");
		expect(events.some((e) => e.eventType === "scheduled")).toBe(true);
	});

	it("4. Debounce: 72°F followed by 74°F before alarm results in single alarm, single SetHeat, single email reporting 74°F -> 68°F", async () => {
		const { calls } = mockGoogleSdmFetch(() =>
			makeSdmDevice({ mode: "HEAT", heatF: 74, ambientF: 71 }),
		);

		const sentEmails: ThermostatResetNotification[] = [];
		const originalSend = CloudflareEmailNotifier.prototype.sendThermostatResetAlert;
		vi.spyOn(CloudflareEmailNotifier.prototype, "sendThermostatResetAlert").mockImplementation(
			async function (this: CloudflareEmailNotifier, notification) {
				sentEmails.push(notification);
				return originalSend.call(this, notification);
			},
		);

		const firstRes = await exports.default.fetch(
			buildPubSubRequest(
				{
					"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
					"sdm.devices.traits.ThermostatTemperatureSetpoint": {
						heatCelsius: fahrenheitToCelsius(72),
					},
				},
				{ eventId: "evt-debounce-1" },
			),
		);
		const firstBody = (await firstRes.json()) as { action: string; scheduledForMs: number };
		expect(firstBody.action).toBe("scheduled");

		const secondRes = await exports.default.fetch(
			buildPubSubRequest(
				{
					"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
					"sdm.devices.traits.ThermostatTemperatureSetpoint": {
						heatCelsius: fahrenheitToCelsius(74),
					},
				},
				{ eventId: "evt-debounce-2" },
			),
		);
		const secondBody = (await secondRes.json()) as { action: string; scheduledForMs: number };
		expect(secondBody.action).toBe("debounced");
		expect(secondBody.scheduledForMs).toBe(firstBody.scheduledForMs);

		const stub = env.THERMOSTAT_MONITOR.getByName(DEVICE_ID);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await runDurableObjectAlarm(stub)).toBe(false);

		const execCalls = calls.filter((c) => c.url.endsWith(":executeCommand"));
		expect(execCalls).toHaveLength(1);
		expect(sentEmails).toHaveLength(1);
		expect(sentEmails[0]?.previousSetpointF).toBe(74);
		expect(sentEmails[0]?.newSetpointF).toBe(68);
	});

	it("5. Self-correction before 60s: 72°F followed by 70°F cancels alarm with zero SDM commands and zero emails", async () => {
		const { calls } = mockGoogleSdmFetch(() => makeSdmDevice({ mode: "HEAT", heatF: 70 }));
		const emailSpy = vi.spyOn(CloudflareEmailNotifier.prototype, "sendThermostatResetAlert");

		const triggerRes = await exports.default.fetch(
			buildPubSubRequest({
				"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
				"sdm.devices.traits.ThermostatTemperatureSetpoint": {
					heatCelsius: fahrenheitToCelsius(72),
				},
			}),
		);
		expect(((await triggerRes.json()) as { action: string }).action).toBe("scheduled");

		const cancelRes = await exports.default.fetch(
			buildPubSubRequest({
				"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
				"sdm.devices.traits.ThermostatTemperatureSetpoint": {
					heatCelsius: fahrenheitToCelsius(70),
				},
			}),
		);
		const cancelBody = (await cancelRes.json()) as { action: string; hadPendingReset: boolean };
		expect(cancelBody.action).toBe("cancelled");
		expect(cancelBody.hadPendingReset).toBe(true);

		const stub = env.THERMOSTAT_MONITOR.getByName(DEVICE_ID);
		expect(await runDurableObjectAlarm(stub)).toBe(false);
		expect(calls).toHaveLength(0);
		expect(emailSpy).not.toHaveBeenCalled();

		const events = await stub.getEvents(10);
		expect(events.some((e) => e.eventType === "cancelled")).toBe(true);
	});

	it("6. Lowered externally before T+60s re-check: aborts cleanly with zero executeCommand and zero emails", async () => {
		const { calls } = mockGoogleSdmFetch(() => makeSdmDevice({ mode: "HEAT", heatF: 69 }));
		const emailSpy = vi.spyOn(CloudflareEmailNotifier.prototype, "sendThermostatResetAlert");

		await exports.default.fetch(
			buildPubSubRequest({
				"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
				"sdm.devices.traits.ThermostatTemperatureSetpoint": {
					heatCelsius: fahrenheitToCelsius(72),
				},
			}),
		);

		const stub = env.THERMOSTAT_MONITOR.getByName(DEVICE_ID);
		expect(await runDurableObjectAlarm(stub)).toBe(true);

		expect(calls.filter((c) => c.url.endsWith(":executeCommand"))).toHaveLength(0);
		expect(calls.filter((c) => c.method === "GET" && c.url.endsWith(DEVICE_NAME))).toHaveLength(1);
		expect(emailSpy).not.toHaveBeenCalled();

		const status = await stub.getStatus();
		expect(status.pendingReset).toBeNull();
		const events = await stub.getEvents(10);
		expect(events[0]?.eventType).toBe("aborted_on_recheck");
	});

	it("7. COOL mode and MANUAL_ECO mode do not trigger resets", async () => {
		const coolRes = await exports.default.fetch(
			buildPubSubRequest({
				"sdm.devices.traits.ThermostatMode": { mode: "COOL" },
				"sdm.devices.traits.ThermostatEco": { mode: "OFF" },
				"sdm.devices.traits.ThermostatTemperatureSetpoint": {
					heatCelsius: fahrenheitToCelsius(75),
					coolCelsius: fahrenheitToCelsius(75),
				},
			}),
		);
		expect(((await coolRes.json()) as { action: string; reason: string }).reason).toBe(
			"unmonitored_mode",
		);

		const ecoRes = await exports.default.fetch(
			buildPubSubRequest({
				"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
				"sdm.devices.traits.ThermostatEco": { mode: "MANUAL_ECO" },
				"sdm.devices.traits.ThermostatTemperatureSetpoint": {
					heatCelsius: fahrenheitToCelsius(75),
				},
			}),
		);
		expect(((await ecoRes.json()) as { action: string; reason: string }).reason).toBe(
			"eco_mode_active",
		);

		const stub = env.THERMOSTAT_MONITOR.getByName(DEVICE_ID);
		expect(await runDurableObjectAlarm(stub)).toBe(false);
	});

	it("8. Partial trait Pub/Sub update merges with last_state in SQLite and triggers properly", async () => {
		const { calls } = mockGoogleSdmFetch(() =>
			makeSdmDevice({ mode: "HEATCOOL", heatF: 73, coolF: 77 }),
		);
		const originalSend = CloudflareEmailNotifier.prototype.sendThermostatResetAlert;
		vi.spyOn(CloudflareEmailNotifier.prototype, "sendThermostatResetAlert").mockImplementation(
			async function (this: CloudflareEmailNotifier, notification) {
				return originalSend.call(this, notification);
			},
		);

		// First Pub/Sub event only reports mode + cool setpoint (no heatCelsius yet)
		const firstRes = await exports.default.fetch(
			buildPubSubRequest({
				"sdm.devices.traits.Info": { customName: "Master Bedroom" },
				"sdm.devices.traits.ThermostatMode": { mode: "HEATCOOL" },
				"sdm.devices.traits.ThermostatEco": { mode: "OFF" },
				"sdm.devices.traits.ThermostatTemperatureSetpoint": {
					coolCelsius: fahrenheitToCelsius(77),
				},
			}),
		);
		expect(((await firstRes.json()) as { action: string }).action).toBe("cancelled");

		// Second Pub/Sub event only reports heatCelsius (partial trait update!)
		const secondRes = await exports.default.fetch(
			buildPubSubRequest({
				"sdm.devices.traits.ThermostatTemperatureSetpoint": {
					heatCelsius: fahrenheitToCelsius(73),
				},
			}),
		);
		const secondBody = (await secondRes.json()) as {
			action: string;
			mode: string;
			setpointF: number;
		};
		expect(secondBody.action).toBe("scheduled");
		expect(secondBody.mode).toBe("HEATCOOL");
		expect(secondBody.setpointF).toBe(73);

		const stub = env.THERMOSTAT_MONITOR.getByName(DEVICE_ID);
		expect(await runDurableObjectAlarm(stub)).toBe(true);

		const execCalls = calls.filter((c) => c.url.endsWith(":executeCommand"));
		expect(execCalls).toHaveLength(1);
		expect(execCalls[0]?.body).toEqual({
			command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange",
			params: {
				heatCelsius: 20,
				coolCelsius: fahrenheitToCelsius(77),
			},
		});
	});

	it("9. Idempotent alarm retry: email failure after SDM executeCommand retries email WITHOUT calling executeCommand twice", async () => {
		const { calls } = mockGoogleSdmFetch(() =>
			makeSdmDevice({ mode: "HEAT", heatF: 73, ambientF: 69 }),
		);

		const originalSend = CloudflareEmailNotifier.prototype.sendThermostatResetAlert;
		let emailAttempts = 0;
		vi.spyOn(CloudflareEmailNotifier.prototype, "sendThermostatResetAlert").mockImplementation(
			async function (this: CloudflareEmailNotifier, notification) {
				emailAttempts += 1;
				if (emailAttempts === 1) {
					throw new Error("Transient Cloudflare Email Service failure");
				}
				return originalSend.call(this, notification);
			},
		);

		await exports.default.fetch(
			buildPubSubRequest({
				"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
				"sdm.devices.traits.ThermostatTemperatureSetpoint": {
					heatCelsius: fahrenheitToCelsius(73),
				},
			}),
		);

		const stub = env.THERMOSTAT_MONITOR.getByName(DEVICE_ID);

		// First alarm attempt: SDM executeCommand succeeds and persists command_executed_at, then email throws
		await expect(runDurableObjectAlarm(stub)).rejects.toThrow(
			"Transient Cloudflare Email Service failure",
		);

		expect(calls.filter((c) => c.url.endsWith(":executeCommand"))).toHaveLength(1);
		expect(emailAttempts).toBe(1);

		const midStatus = await stub.getStatus();
		expect(midStatus.pendingReset).not.toBeNull();
		expect(midStatus.pendingReset?.commandExecutedAt).not.toBeNull();
		expect(midStatus.pendingReset?.emailSentAt).toBeNull();

		// Re-schedule alarm (simulating Durable Objects automatic alarm retry) and run again
		await runInDurableObject(stub, async (_instance: ThermostatMonitorDO, state) => {
			await state.storage.setAlarm(Date.now() + 1000);
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);

		// SDM executeCommand MUST still have been called only ONCE!
		expect(calls.filter((c) => c.url.endsWith(":executeCommand"))).toHaveLength(1);
		expect(emailAttempts).toBe(2);

		const finalStatus = await stub.getStatus();
		expect(finalStatus.pendingReset).toBeNull();
		const events = await stub.getEvents(10);
		expect(events.some((e) => e.eventType === "rule_executed")).toBe(true);
	});

	it("10. Authenticated GET /status and GET /events return live DO state and audit trail", async () => {
		await exports.default.fetch(
			buildPubSubRequest({
				"sdm.devices.traits.Info": { customName: "Downstairs" },
				"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
				"sdm.devices.traits.ThermostatTemperatureSetpoint": {
					heatCelsius: fahrenheitToCelsius(73),
				},
			}),
		);

		const statusRes = await exports.default.fetch("https://worker.test/status", {
			headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
		});
		expect(statusRes.status).toBe(200);
		const statusBody = (await statusRes.json()) as ThermostatMonitorStatus & {
			ok: boolean;
			deviceId: string;
		};
		expect(statusBody.ok).toBe(true);
		expect(statusBody.deviceId).toBe(DEVICE_ID);
		expect(statusBody.lastState?.displayName).toBe("Downstairs");
		expect(statusBody.pendingReset?.triggeredSetpointF).toBe(73);
		expect(statusBody.nextAlarmMs).toBeTypeOf("number");

		const eventsRes = await exports.default.fetch("https://worker.test/events?limit=5", {
			headers: { "X-Admin-Token": ADMIN_TOKEN },
		});
		expect(eventsRes.status).toBe(200);
		const eventsBody = (await eventsRes.json()) as {
			ok: boolean;
			deviceId: string;
			events: AuditEventRecord[];
		};
		expect(eventsBody.ok).toBe(true);
		expect(eventsBody.deviceId).toBe(DEVICE_ID);
		expect(eventsBody.events.length).toBeGreaterThanOrEqual(1);
		expect(eventsBody.events[0]?.eventType).toBe("scheduled");
	});

	it("11. Cron scheduled() fallback polls SDM and schedules alarm when setpoint > 71°F", async () => {
		const { calls } = mockGoogleSdmFetch(() =>
			makeSdmDevice({ mode: "HEAT", heatF: 74, ambientF: 70 }),
		);

		const controller = createScheduledController({
			cron: "*/5 * * * *",
			scheduledTime: Date.now(),
		});
		const ctx = createExecutionContext();

		await worker.scheduled(controller, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(calls.some((c) => c.method === "GET" && c.url.endsWith(DEVICE_NAME))).toBe(true);

		const stub = env.THERMOSTAT_MONITOR.getByName(DEVICE_ID);
		const status = await stub.getStatus();
		expect(status.pendingReset).not.toBeNull();
		expect(status.pendingReset?.triggeredSetpointF).toBe(74);
		expect(status.nextAlarmMs).toBeTypeOf("number");
	});

	it("12. GET /admin/preflight requires admin auth and verifies live SDM & Worker config", async () => {
		const unauthRes = await exports.default.fetch("https://worker.test/admin/preflight");
		expect(unauthRes.status).toBe(401);

		mockGoogleSdmFetch(() => makeSdmDevice({ mode: "HEAT", heatF: 68, ambientF: 69 }));

		const res = await exports.default.fetch("https://worker.test/admin/preflight", {
			headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			ok: boolean;
			pubsubAuthMode: string;
			rule: { thresholdF: number; targetF: number; delaySeconds: number };
			email: { configured: boolean; from: string; to: string };
			sdm: {
				ok: boolean;
				thermostats: Array<{ deviceId: string; heatSetpointF: number; ambientTempF: number }>;
			};
		};

		expect(body.ok).toBe(true);
		expect(body.pubsubAuthMode).toBe("shared-token");
		expect(body.rule).toMatchObject({ thresholdF: 71, targetF: 68, delaySeconds: 60 });
		expect(body.email).toEqual({
			configured: true,
			from: "thermostat@example.com",
			to: "owner@example.com",
		});
		expect(body.sdm.ok).toBe(true);
		expect(body.sdm.thermostats).toHaveLength(1);
		expect(body.sdm.thermostats[0]).toMatchObject({
			deviceId: DEVICE_ID,
			heatSetpointF: 68,
			ambientTempF: 69,
		});
	});

	it("13. POST /admin/test-email requires admin auth and sends a test email via Cloudflare EMAIL binding", async () => {
		const unauthRes = await exports.default.fetch("https://worker.test/admin/test-email", {
			method: "POST",
		});
		expect(unauthRes.status).toBe(401);

		const res = await exports.default.fetch("https://worker.test/admin/test-email", {
			method: "POST",
			headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			ok: boolean;
			from: string;
			to: string;
			messageId: string | null;
		};
		expect(body.ok).toBe(true);
		expect(body.from).toBe("thermostat@example.com");
		expect(body.to).toBe("owner@example.com");
		expect(body.messageId).toBeTruthy();
	});

	it("14. Authenticated POST /webhooks/pubsub acknowledges permanent malformed/unsupported payloads with HTTP 200 to prevent Pub/Sub NACK retry loops", async () => {
		const authHeaders = {
			"Content-Type": "application/json",
			"X-PubSub-Token": PUBSUB_TOKEN,
		};

		// 1. Malformed JSON body
		const badJsonRes = await exports.default.fetch("https://worker.test/webhooks/pubsub", {
			method: "POST",
			headers: authHeaders,
			body: "{not-valid-json",
		});
		expect(badJsonRes.status).toBe(200);
		expect(await badJsonRes.json()).toEqual({
			ok: true,
			action: "ignored",
			reason: "invalid_json_body",
		});

		// 2. Invalid Pub/Sub push envelope (empty message.data)
		const badEnvelopeRes = await exports.default.fetch("https://worker.test/webhooks/pubsub", {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				message: { data: "", messageId: "msg-empty-data" },
			}),
		});
		expect(badEnvelopeRes.status).toBe(200);
		expect(await badEnvelopeRes.json()).toEqual({
			ok: true,
			action: "ignored",
			reason: "invalid_pubsub_envelope",
		});

		// 3. Invalid base64 inside message.data
		const badBase64Res = await exports.default.fetch("https://worker.test/webhooks/pubsub", {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				message: { data: "!!!not-base64!!!", messageId: "msg-bad-base64" },
				subscription: "projects/test-gcp/subscriptions/nest-push",
			}),
		});
		expect(badBase64Res.status).toBe(200);
		expect(await badBase64Res.json()).toEqual({
			ok: true,
			action: "ignored",
			reason: "invalid_sdm_event",
		});

		// 4. Unsupported SDM enum value (schema mismatch)
		const unsupportedSdmPayload = {
			eventId: "evt-unknown-enum",
			timestamp: "2026-11-28T20:00:00.000Z",
			resourceUpdate: {
				name: DEVICE_NAME,
				traits: {
					"sdm.devices.traits.ThermostatMode": {
						mode: "FUTURE_UNKNOWN_MODE",
					},
				},
			},
		};
		const badSchemaRes = await exports.default.fetch("https://worker.test/webhooks/pubsub", {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				message: {
					data: encodeUtf8Base64(JSON.stringify(unsupportedSdmPayload)),
					messageId: "msg-unknown-enum",
				},
				subscription: "projects/test-gcp/subscriptions/nest-push",
			}),
		});
		expect(badSchemaRes.status).toBe(200);
		expect(await badSchemaRes.json()).toEqual({
			ok: true,
			action: "ignored",
			reason: "invalid_sdm_event",
		});

		// Ensure malformed payloads without auth still fail closed with 401
		const unauthBadJsonRes = await exports.default.fetch("https://worker.test/webhooks/pubsub", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{not-valid-json",
		});
		expect(unauthBadJsonRes.status).toBe(401);

		// Ensure no DO alarm or pending reset was created
		const stub = env.THERMOSTAT_MONITOR.getByName(DEVICE_ID);
		expect(await runDurableObjectAlarm(stub)).toBe(false);
		const status = await stub.getStatus();
		expect(status.pendingReset).toBeNull();
	});

	it("skips scheduling a reset when the Flagship kill switch is paused and surfaces status", async () => {
		const { calls } = mockGoogleSdmFetch(() =>
			makeSdmDevice({ mode: "HEAT", heatF: 74, ambientF: 70 }),
		);

		const sentEmails: ThermostatResetNotification[] = [];
		vi.spyOn(CloudflareEmailNotifier.prototype, "sendThermostatResetAlert").mockImplementation(
			async (notification) => {
				sentEmails.push(notification);
				return { messageId: "msg-should-not-send" };
			},
		);

		vi.spyOn(flagsModule, "evaluateTempResetFlag").mockResolvedValue({
			flagKey: flagsModule.ENFORCE_TEMP_RESET_FLAG_KEY,
			enabled: false,
			configured: true,
			reason: "DISABLED",
			variant: "paused",
		});

		const req = buildPubSubRequest({
			"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
			"sdm.devices.traits.ThermostatEco": { mode: "OFF" },
			"sdm.devices.traits.ThermostatTemperatureSetpoint": {
				heatCelsius: fahrenheitToCelsius(74),
			},
		});

		const res = await exports.default.fetch(req);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			ok: true,
			action: "paused",
			reason: "flag_disabled",
			flagKey: flagsModule.ENFORCE_TEMP_RESET_FLAG_KEY,
			hadPendingReset: false,
		});

		const stub = env.THERMOSTAT_MONITOR.getByName(DEVICE_ID);
		expect(await runDurableObjectAlarm(stub)).toBe(false);
		expect(calls.filter((r) => r.url.includes(":executeCommand"))).toHaveLength(0);
		expect(sentEmails).toHaveLength(0);

		const statusRes = await exports.default.fetch(
			`https://worker.test/status?deviceId=${DEVICE_ID}`,
			{
				headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
			},
		);
		expect(statusRes.status).toBe(200);
		const statusJson = (await statusRes.json()) as {
			ok: boolean;
			enforcement: flagsModule.TempResetFlagStatus;
			lastState: { heatCelsius: number | null } | null;
			pendingReset: unknown;
		};
		expect(statusJson.enforcement).toMatchObject({
			flagKey: flagsModule.ENFORCE_TEMP_RESET_FLAG_KEY,
			enabled: false,
			configured: true,
			reason: "DISABLED",
		});
		expect(statusJson.lastState).not.toBeNull();
		expect(statusJson.pendingReset).toBeNull();

		const events = await stub.getEvents(10);
		expect(events[0]?.eventType).toBe("paused_skipped");
	});

	it("aborts an already-scheduled alarm if the Flagship kill switch is paused before it fires", async () => {
		const { calls } = mockGoogleSdmFetch(() =>
			makeSdmDevice({ mode: "HEAT", heatF: 74, ambientF: 70 }),
		);

		const sentEmails: ThermostatResetNotification[] = [];
		vi.spyOn(CloudflareEmailNotifier.prototype, "sendThermostatResetAlert").mockImplementation(
			async (notification) => {
				sentEmails.push(notification);
				return { messageId: "msg-should-not-send" };
			},
		);

		let flagEnabled = true;
		vi.spyOn(flagsModule, "evaluateTempResetFlag").mockImplementation(async () => ({
			flagKey: flagsModule.ENFORCE_TEMP_RESET_FLAG_KEY,
			enabled: flagEnabled,
			configured: true,
			reason: flagEnabled ? "TARGETING_MATCH" : "DISABLED",
		}));

		// 1. Trigger while flag is enabled -> schedules alarm
		const req = buildPubSubRequest({
			"sdm.devices.traits.ThermostatMode": { mode: "HEAT" },
			"sdm.devices.traits.ThermostatEco": { mode: "OFF" },
			"sdm.devices.traits.ThermostatTemperatureSetpoint": {
				heatCelsius: fahrenheitToCelsius(74),
			},
		});
		const res = await exports.default.fetch(req);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true, action: "scheduled" });

		// 2. Flip kill switch to paused before alarm runs
		flagEnabled = false;

		const stub = env.THERMOSTAT_MONITOR.getByName(DEVICE_ID);
		const alarmRan = await runDurableObjectAlarm(stub);
		expect(alarmRan).toBe(true);

		// 3. No SDM command executed and no email sent
		expect(calls.filter((r) => r.url.includes(":executeCommand"))).toHaveLength(0);
		expect(sentEmails).toHaveLength(0);

		const status = await stub.getStatus();
		expect(status.pendingReset).toBeNull();

		const events = await stub.getEvents(10);
		expect(events[0]?.eventType).toBe("paused_aborted");
	});
});
