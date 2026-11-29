import { ThermostatMonitorDO } from "./durable-objects/thermostat-monitor.ts";
import { createLogger } from "./lib/logger.ts";
import { InMemoryTokenCache, SdmClient } from "./nest/client.ts";
import { extractDeviceId, PubSubPushEnvelopeSchema } from "./nest/types.ts";
import {
	decodePubSubEvent,
	verifyAdminRequest,
	verifyPubSubRequest,
} from "./security/pubsub-auth.ts";

export { ThermostatMonitorDO };

declare global {
	namespace Cloudflare {
		interface Env {
			THERMOSTAT_MONITOR: DurableObjectNamespace<ThermostatMonitorDO>;
		}
	}
}

function resolveConfiguredDeviceId(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) {
		return undefined;
	}
	return extractDeviceId(trimmed);
}

export default {
	async fetch(request: Request, env: Cloudflare.Env, _ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const logger = createLogger({
			component: "worker-http",
			method: request.method,
			path: url.pathname,
		});

		if (request.method === "GET" && url.pathname === "/health") {
			return Response.json(
				{
					ok: true,
					service: "nest-armwrestle",
					timestamp: new Date().toISOString(),
				},
				{ status: 200 },
			);
		}

		if (request.method === "POST" && url.pathname === "/webhooks/pubsub") {
			const authResult = await verifyPubSubRequest(
				request,
				{
					expectedAudience: env.PUBSUB_OIDC_AUDIENCE?.trim() || undefined,
					expectedServiceAccountEmail: env.PUBSUB_SERVICE_ACCOUNT_EMAIL?.trim() || undefined,
					sharedToken: env.PUBSUB_VERIFICATION_TOKEN?.trim() || undefined,
				},
				logger,
			);

			if (!authResult.ok) {
				logger.warn({ reason: authResult.reason }, "Rejected unauthorized Pub/Sub push request");
				return Response.json({ error: "Unauthorized", reason: authResult.reason }, { status: 401 });
			}

			let rawBody: unknown;
			try {
				rawBody = await request.json();
			} catch (err) {
				logger.warn(
					{ err: err instanceof Error ? err.message : String(err) },
					"Invalid JSON body on Pub/Sub webhook",
				);
				return Response.json({ error: "Invalid JSON body" }, { status: 400 });
			}

			const parsedEnvelope = PubSubPushEnvelopeSchema.safeParse(rawBody);
			if (!parsedEnvelope.success) {
				logger.warn(
					{ issues: parsedEnvelope.error.issues },
					"Pub/Sub push envelope failed schema validation",
				);
				return Response.json({ error: "Invalid Pub/Sub envelope" }, { status: 400 });
			}

			let event: ReturnType<typeof decodePubSubEvent>;
			try {
				event = decodePubSubEvent(parsedEnvelope.data);
			} catch (err) {
				logger.warn(
					{ err: err instanceof Error ? err.message : String(err) },
					"Failed to decode SDM Pub/Sub event payload",
				);
				return Response.json({ error: "Invalid SDM event payload" }, { status: 400 });
			}

			if (!event.resourceUpdate) {
				logger.debug({ eventId: event.eventId }, "Ignoring Pub/Sub event without resourceUpdate");
				return Response.json(
					{ ok: true, action: "ignored", reason: "missing_resource_update" },
					{ status: 200 },
				);
			}

			const deviceId = extractDeviceId(event.resourceUpdate.name);
			const allowedDeviceId = resolveConfiguredDeviceId(env.NEST_DEVICE_ID);
			if (allowedDeviceId && deviceId !== allowedDeviceId) {
				logger.debug(
					{ deviceId, allowedDeviceId, eventId: event.eventId },
					"Ignoring Pub/Sub event for non-monitored Nest device",
				);
				return Response.json(
					{ ok: true, action: "ignored", reason: "device_filtered", deviceId },
					{ status: 200 },
				);
			}

			const stub = env.THERMOSTAT_MONITOR.getByName(deviceId);
			const result = await stub.ingestEvent(event);
			return Response.json({ ok: true, ...result }, { status: 200 });
		}

		if (request.method === "GET" && (url.pathname === "/status" || url.pathname === "/events")) {
			const authorized = await verifyAdminRequest(request, env.ADMIN_API_TOKEN);
			if (!authorized) {
				logger.warn({}, "Rejected unauthorized admin API request");
				return Response.json({ error: "Unauthorized" }, { status: 401 });
			}

			const deviceId =
				resolveConfiguredDeviceId(url.searchParams.get("deviceId") ?? undefined) ??
				resolveConfiguredDeviceId(env.NEST_DEVICE_ID);

			if (!deviceId) {
				return Response.json(
					{ error: "Missing deviceId query parameter and NEST_DEVICE_ID is not configured" },
					{ status: 400 },
				);
			}

			const stub = env.THERMOSTAT_MONITOR.getByName(deviceId);

			if (url.pathname === "/status") {
				const status = await stub.getStatus();
				return Response.json({ ok: true, deviceId, ...status }, { status: 200 });
			}

			const rawLimit = url.searchParams.get("limit");
			const parsedLimit = rawLimit !== null ? Number(rawLimit) : undefined;
			const events = await stub.getEvents(parsedLimit);
			return Response.json({ ok: true, deviceId, events }, { status: 200 });
		}

		return Response.json({ error: "Not found" }, { status: 404 });
	},

	async scheduled(
		controller: ScheduledController,
		env: Cloudflare.Env,
		_ctx: ExecutionContext,
	): Promise<void> {
		const logger = createLogger({
			component: "worker-cron",
			cron: controller.cron,
			scheduledTime: controller.scheduledTime,
		});

		const sdmClient = new SdmClient(
			{
				projectId: env.SDM_PROJECT_ID,
				clientId: env.GOOGLE_CLIENT_ID,
				clientSecret: env.GOOGLE_CLIENT_SECRET,
				refreshToken: env.GOOGLE_REFRESH_TOKEN,
			},
			new InMemoryTokenCache(),
			logger,
		);

		try {
			const configuredDeviceId = resolveConfiguredDeviceId(env.NEST_DEVICE_ID);
			const snapshots = configuredDeviceId
				? [await sdmClient.getThermostat(configuredDeviceId)]
				: await sdmClient.listThermostats();

			for (const snapshot of snapshots) {
				const stub = env.THERMOSTAT_MONITOR.getByName(snapshot.deviceId);
				const result = await stub.ingestSnapshot(snapshot, "cron");
				logger.info(
					{
						deviceId: snapshot.deviceId,
						mode: snapshot.mode,
						action: result.action,
					},
					"Processed thermostat snapshot from scheduled cron fallback",
				);
			}
		} catch (err) {
			logger.error(
				{
					err: err instanceof Error ? { name: err.name, message: err.message } : err,
				},
				"Scheduled Nest thermostat polling failed",
			);
			throw err;
		}
	},
} satisfies ExportedHandler<Cloudflare.Env>;
