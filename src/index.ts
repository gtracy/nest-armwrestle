import { ThermostatMonitorDO } from "./durable-objects/thermostat-monitor.ts";
import { evaluateTempResetFlag } from "./lib/flags.ts";
import { createLogger } from "./lib/logger.ts";
import { InMemoryTokenCache, SdmClient } from "./nest/client.ts";
import { celsiusToDisplayFahrenheit } from "./nest/temperature.ts";
import {
	extractDeviceId,
	isValidSdmDeviceId,
	PubSubPushEnvelopeSchema,
	parseSdmDeviceResourceName,
} from "./nest/types.ts";
import { CloudflareEmailNotifier } from "./notifications/cloudflare-email.ts";
import { resolveRuleConfig } from "./rules/evaluator.ts";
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
	const deviceId = extractDeviceId(trimmed);
	return isValidSdmDeviceId(deviceId) ? deviceId : undefined;
}

function resolvePubSubAuthMode(env: Cloudflare.Env): "both" | "oidc" | "shared-token" | "none" {
	const hasOidc = Boolean(
		env.PUBSUB_OIDC_AUDIENCE?.trim() && env.PUBSUB_SERVICE_ACCOUNT_EMAIL?.trim(),
	);
	const hasSharedToken = Boolean(env.PUBSUB_VERIFICATION_TOKEN?.trim());
	if (hasOidc && hasSharedToken) {
		return "both";
	}
	if (hasOidc) {
		return "oidc";
	}
	if (hasSharedToken) {
		return "shared-token";
	}
	return "none";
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

			// Once authenticated, acknowledge permanently malformed or unsupported payloads with
			// HTTP 200 so GCP Pub/Sub Push does not treat HTTP 400 as a retryable NACK loop.
			let rawBody: unknown;
			try {
				rawBody = await request.json();
			} catch (err) {
				logger.warn(
					{
						reason: "invalid_json_body",
						err: err instanceof Error ? err.message : String(err),
					},
					"Ignoring permanently malformed JSON body on Pub/Sub webhook",
				);
				return Response.json(
					{ ok: true, action: "ignored", reason: "invalid_json_body" },
					{ status: 200 },
				);
			}

			const parsedEnvelope = PubSubPushEnvelopeSchema.safeParse(rawBody);
			if (!parsedEnvelope.success) {
				logger.warn(
					{
						reason: "invalid_pubsub_envelope",
						issues: parsedEnvelope.error.issues,
					},
					"Ignoring Pub/Sub push envelope that failed schema validation",
				);
				return Response.json(
					{ ok: true, action: "ignored", reason: "invalid_pubsub_envelope" },
					{ status: 200 },
				);
			}

			let event: ReturnType<typeof decodePubSubEvent>;
			try {
				event = decodePubSubEvent(parsedEnvelope.data);
			} catch (err) {
				logger.warn(
					{
						reason: "invalid_sdm_event",
						messageId: parsedEnvelope.data.message.messageId,
						subscription: parsedEnvelope.data.subscription,
						err: err instanceof Error ? err.message : String(err),
					},
					"Ignoring malformed or unsupported SDM Pub/Sub event payload",
				);
				return Response.json(
					{ ok: true, action: "ignored", reason: "invalid_sdm_event" },
					{ status: 200 },
				);
			}

			if (!event.resourceUpdate) {
				logger.debug({ eventId: event.eventId }, "Ignoring Pub/Sub event without resourceUpdate");
				return Response.json(
					{ ok: true, action: "ignored", reason: "missing_resource_update" },
					{ status: 200 },
				);
			}

			const parsedResource = parseSdmDeviceResourceName(event.resourceUpdate.name);
			if (!parsedResource) {
				logger.warn(
					{ resourceName: event.resourceUpdate.name, eventId: event.eventId },
					"Ignoring Pub/Sub event with invalid SDM resource name",
				);
				return Response.json(
					{ ok: true, action: "ignored", reason: "invalid_resource_name" },
					{ status: 200 },
				);
			}

			const configuredProjectId = env.SDM_PROJECT_ID?.trim();
			if (configuredProjectId && parsedResource.projectId !== configuredProjectId) {
				logger.warn(
					{
						projectId: parsedResource.projectId,
						configuredProjectId,
						eventId: event.eventId,
					},
					"Ignoring Pub/Sub event for non-configured SDM project",
				);
				return Response.json(
					{ ok: true, action: "ignored", reason: "project_filtered" },
					{ status: 200 },
				);
			}

			const deviceId = parsedResource.deviceId;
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
				const [status, enforcement] = await Promise.all([
					stub.getStatus(),
					evaluateTempResetFlag(env.FLAGS, { deviceId }, logger),
				]);
				return Response.json({ ok: true, deviceId, enforcement, ...status }, { status: 200 });
			}

			const rawLimit = url.searchParams.get("limit");
			const parsedLimit = rawLimit !== null ? Number(rawLimit) : undefined;
			const events = await stub.getEvents(parsedLimit);
			return Response.json({ ok: true, deviceId, events }, { status: 200 });
		}

		if (request.method === "GET" && url.pathname === "/admin/preflight") {
			const authorized = await verifyAdminRequest(request, env.ADMIN_API_TOKEN);
			if (!authorized) {
				logger.warn({}, "Rejected unauthorized admin preflight request");
				return Response.json({ error: "Unauthorized" }, { status: 401 });
			}

			const rule = resolveRuleConfig(env);
			const configuredDeviceId = resolveConfiguredDeviceId(env.NEST_DEVICE_ID);
			const pubsubAuthMode = resolvePubSubAuthMode(env);
			const emailConfigured = Boolean(env.EMAIL_FROM?.trim() && env.EMAIL_TO?.trim());
			const flagship = await evaluateTempResetFlag(
				env.FLAGS,
				{ deviceId: configuredDeviceId },
				logger,
			);

			const sdmCredentialsPresent = Boolean(
				env.SDM_PROJECT_ID?.trim() &&
					env.GOOGLE_CLIENT_ID?.trim() &&
					env.GOOGLE_CLIENT_SECRET?.trim() &&
					env.GOOGLE_REFRESH_TOKEN?.trim(),
			);

			let sdm:
				| {
						ok: true;
						thermostats: Array<{
							deviceId: string;
							displayName: string;
							mode?: string;
							ecoMode?: string;
							heatSetpointF?: number;
							ambientTempF?: number;
						}>;
				  }
				| { ok: false; error: string };

			if (!sdmCredentialsPresent) {
				sdm = {
					ok: false,
					error:
						"Missing one or more required SDM secrets (SDM_PROJECT_ID, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN)",
				};
			} else {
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
					const snapshots = configuredDeviceId
						? [await sdmClient.getThermostat(configuredDeviceId)]
						: await sdmClient.listThermostats();

					sdm = {
						ok: true,
						thermostats: snapshots.map((s) => ({
							deviceId: s.deviceId,
							displayName: s.displayName,
							mode: s.mode,
							ecoMode: s.ecoMode,
							heatSetpointF:
								s.heatCelsius !== undefined ? celsiusToDisplayFahrenheit(s.heatCelsius) : undefined,
							ambientTempF:
								s.ambientCelsius !== undefined
									? celsiusToDisplayFahrenheit(s.ambientCelsius)
									: undefined,
						})),
					};
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					logger.error({ err: message }, "Admin preflight SDM check failed");
					sdm = { ok: false, error: message };
				}
			}

			return Response.json(
				{
					ok: sdm.ok && emailConfigured && pubsubAuthMode !== "none",
					service: "nest-armwrestle",
					timestamp: new Date().toISOString(),
					rule,
					deviceScope: configuredDeviceId ? { pinnedDeviceId: configuredDeviceId } : "all",
					pubsubAuthMode,
					email: {
						configured: emailConfigured,
						from: env.EMAIL_FROM?.trim() || null,
						to: env.EMAIL_TO?.trim() || null,
					},
					flagship,
					sdm,
				},
				{ status: 200 },
			);
		}

		if (request.method === "POST" && url.pathname === "/admin/test-email") {
			const authorized = await verifyAdminRequest(request, env.ADMIN_API_TOKEN);
			if (!authorized) {
				logger.warn({}, "Rejected unauthorized admin test-email request");
				return Response.json({ error: "Unauthorized" }, { status: 401 });
			}

			const from = env.EMAIL_FROM?.trim();
			const to = env.EMAIL_TO?.trim();
			if (!from || !to) {
				return Response.json(
					{
						ok: false,
						error: "EMAIL_FROM and EMAIL_TO secrets must both be configured before testing email",
					},
					{ status: 400 },
				);
			}

			const rule = resolveRuleConfig(env);
			const notifier = new CloudflareEmailNotifier(
				env.EMAIL,
				{
					from,
					fromName: "Nest Armwrestle",
					to,
				},
				logger,
			);

			try {
				const result = await notifier.sendTestEmail({
					thresholdF: rule.thresholdF,
					targetF: rule.targetF,
					delaySeconds: rule.delaySeconds,
					monitoredModes: rule.monitoredModes,
					sentAt: new Date().toISOString(),
				});
				return Response.json(
					{
						ok: true,
						from,
						to,
						messageId: result.messageId ?? null,
					},
					{ status: 200 },
				);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				logger.error({ err: message, from, to }, "Admin test-email delivery failed");
				return Response.json(
					{
						ok: false,
						from,
						to,
						error: message,
					},
					{ status: 502 },
				);
			}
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
