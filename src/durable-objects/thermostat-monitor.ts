import { DurableObject } from "cloudflare:workers";
import { evaluateTempResetFlag } from "../lib/flags.ts";
import { createLogger } from "../lib/logger.ts";
import { type AccessTokenState, SdmClient, type TokenCache } from "../nest/client.ts";
import { celsiusToDisplayFahrenheit } from "../nest/temperature.ts";
import {
	extractDeviceId,
	type SdmResourceUpdateEvent,
	type ThermostatEcoMode,
	type ThermostatMode,
	type ThermostatSnapshot,
} from "../nest/types.ts";
import { CloudflareEmailNotifier } from "../notifications/cloudflare-email.ts";
import { evaluateThermostatRule, type RuleConfig, resolveRuleConfig } from "../rules/evaluator.ts";

export interface PendingResetRecord {
	deviceName: string;
	deviceId: string;
	displayName: string;
	mode: "HEAT" | "HEATCOOL";
	triggeredSetpointF: number;
	triggeredSetpointC: number;
	coolCelsius: number | null;
	ambientCelsius: number | null;
	triggerEventId: string;
	triggeredAt: string;
	scheduledForMs: number;
	commandExecutedAt: string | null;
	emailSentAt: string | null;
}

export type AuditEventDetailValue = string | number | boolean | null;
export type AuditEventDetails = Record<string, AuditEventDetailValue>;

export interface AuditEventRecord {
	id: number;
	createdAt: string;
	eventType: string;
	deviceId: string;
	mode: string | null;
	setpointF: number | null;
	targetF: number | null;
	details: AuditEventDetails | null;
}

export interface LastThermostatState {
	deviceName: string;
	deviceId: string;
	displayName: string;
	mode: ThermostatMode | null;
	ecoMode: ThermostatEcoMode | null;
	heatCelsius: number | null;
	coolCelsius: number | null;
	ambientCelsius: number | null;
	updatedAt: string;
}

export interface ThermostatMonitorStatus {
	lastState: LastThermostatState | null;
	pendingReset: PendingResetRecord | null;
	nextAlarmMs: number | null;
}

export type IngestResult =
	| {
			action: "scheduled";
			deviceId: string;
			scheduledForMs: number;
			setpointF: number;
			targetF: number;
			mode: "HEAT" | "HEATCOOL";
	  }
	| {
			action: "debounced";
			deviceId: string;
			scheduledForMs: number;
			setpointF: number;
			targetF: number;
			mode: "HEAT" | "HEATCOOL";
	  }
	| {
			action: "cancelled";
			deviceId: string;
			reason: string;
			hadPendingReset: boolean;
	  }
	| {
			action: "paused";
			deviceId: string;
			reason: "flag_disabled";
			flagKey: string;
			setpointF: number;
			targetF: number;
			mode: "HEAT" | "HEATCOOL";
			hadPendingReset: boolean;
	  }
	| {
			action: "ignored";
			deviceId: string;
			reason: string;
	  };

type PendingResetRow = {
	device_name: string;
	device_id: string;
	display_name: string;
	mode: string;
	triggered_setpoint_f: number;
	triggered_setpoint_c: number;
	cool_celsius: number | null;
	ambient_celsius: number | null;
	trigger_event_id: string;
	triggered_at: string;
	scheduled_for_ms: number;
	command_executed_at: string | null;
	email_sent_at: string | null;
};

type OAuthTokenRow = {
	access_token: string;
	expires_at_ms: number;
};

type AuditEventRow = {
	id: number;
	created_at: string;
	event_type: string;
	device_id: string;
	mode: string | null;
	setpoint_f: number | null;
	target_f: number | null;
	details_json: string | null;
};

type LastStateRow = {
	device_name: string;
	device_id: string;
	display_name: string;
	mode: string | null;
	eco_mode: string | null;
	heat_celsius: number | null;
	cool_celsius: number | null;
	ambient_celsius: number | null;
	updated_at: string;
};

function getRuleConfig(env: Cloudflare.Env): RuleConfig {
	return resolveRuleConfig(env);
}

function toDetailValue(value: unknown): AuditEventDetailValue {
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		return value;
	}
	return JSON.stringify(value) ?? String(value);
}

function parseDetailsJson(raw: string | null): AuditEventDetails | null {
	if (!raw) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			const normalized: AuditEventDetails = {};
			for (const [key, value] of Object.entries(parsed)) {
				normalized[key] = toDetailValue(value);
			}
			return normalized;
		}
		return { value: toDetailValue(parsed) };
	} catch {
		return { raw };
	}
}

export class ThermostatMonitorDO extends DurableObject<Cloudflare.Env> {
	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			this.initializeSchema();
		});
	}

	private initializeSchema(): void {
		this.ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS pending_reset (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				device_name TEXT NOT NULL,
				device_id TEXT NOT NULL,
				display_name TEXT NOT NULL,
				mode TEXT NOT NULL,
				triggered_setpoint_f REAL NOT NULL,
				triggered_setpoint_c REAL NOT NULL,
				cool_celsius REAL,
				ambient_celsius REAL,
				trigger_event_id TEXT NOT NULL,
				triggered_at TEXT NOT NULL,
				scheduled_for_ms INTEGER NOT NULL,
				command_executed_at TEXT,
				email_sent_at TEXT
			);
			CREATE TABLE IF NOT EXISTS oauth_token (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				access_token TEXT NOT NULL,
				expires_at_ms INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS audit_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				created_at TEXT NOT NULL,
				event_type TEXT NOT NULL,
				device_id TEXT NOT NULL,
				mode TEXT,
				setpoint_f REAL,
				target_f REAL,
				details_json TEXT
			);
			CREATE TABLE IF NOT EXISTS last_state (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				device_name TEXT NOT NULL,
				device_id TEXT NOT NULL,
				display_name TEXT NOT NULL,
				mode TEXT,
				eco_mode TEXT,
				heat_celsius REAL,
				cool_celsius REAL,
				ambient_celsius REAL,
				updated_at TEXT NOT NULL
			);
		`);
	}

	private getLastStateRow(): LastThermostatState | null {
		const rows = this.ctx.storage.sql
			.exec<LastStateRow>(
				`SELECT device_name, device_id, display_name, mode, eco_mode, heat_celsius, cool_celsius, ambient_celsius, updated_at
				 FROM last_state
				 WHERE id = 1`,
			)
			.toArray();
		const row = rows[0];
		if (!row) {
			return null;
		}
		return {
			deviceName: row.device_name,
			deviceId: row.device_id,
			displayName: row.display_name,
			mode: row.mode as ThermostatMode | null,
			ecoMode: row.eco_mode as ThermostatEcoMode | null,
			heatCelsius: row.heat_celsius,
			coolCelsius: row.cool_celsius,
			ambientCelsius: row.ambient_celsius,
			updatedAt: row.updated_at,
		};
	}

	private saveLastState(snapshot: ThermostatSnapshot): void {
		this.ctx.storage.sql.exec(
			`INSERT OR REPLACE INTO last_state (
				id, device_name, device_id, display_name, mode, eco_mode, heat_celsius, cool_celsius, ambient_celsius, updated_at
			) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			snapshot.deviceName,
			snapshot.deviceId,
			snapshot.displayName,
			snapshot.mode ?? null,
			snapshot.ecoMode ?? null,
			snapshot.heatCelsius ?? null,
			snapshot.coolCelsius ?? null,
			snapshot.ambientCelsius ?? null,
			snapshot.timestamp,
		);
	}

	private getPendingResetRow(): PendingResetRecord | null {
		const rows = this.ctx.storage.sql
			.exec<PendingResetRow>(
				`SELECT device_name, device_id, display_name, mode, triggered_setpoint_f, triggered_setpoint_c,
				        cool_celsius, ambient_celsius, trigger_event_id, triggered_at, scheduled_for_ms,
				        command_executed_at, email_sent_at
				 FROM pending_reset
				 WHERE id = 1`,
			)
			.toArray();
		const row = rows[0];
		if (!row) {
			return null;
		}
		return {
			deviceName: row.device_name,
			deviceId: row.device_id,
			displayName: row.display_name,
			mode: row.mode === "HEATCOOL" ? "HEATCOOL" : "HEAT",
			triggeredSetpointF: row.triggered_setpoint_f,
			triggeredSetpointC: row.triggered_setpoint_c,
			coolCelsius: row.cool_celsius,
			ambientCelsius: row.ambient_celsius,
			triggerEventId: row.trigger_event_id,
			triggeredAt: row.triggered_at,
			scheduledForMs: row.scheduled_for_ms,
			commandExecutedAt: row.command_executed_at,
			emailSentAt: row.email_sent_at,
		};
	}

	private clearPendingReset(): void {
		this.ctx.storage.sql.exec("DELETE FROM pending_reset WHERE id = 1");
	}

	private recordAuditEvent(params: {
		eventType: string;
		deviceId: string;
		mode?: string | null;
		setpointF?: number | null;
		targetF?: number | null;
		details?: AuditEventDetails;
	}): void {
		this.ctx.storage.sql.exec(
			`INSERT INTO audit_events (
				created_at, event_type, device_id, mode, setpoint_f, target_f, details_json
			) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			new Date().toISOString(),
			params.eventType,
			params.deviceId,
			params.mode ?? null,
			params.setpointF ?? null,
			params.targetF ?? null,
			params.details ? JSON.stringify(params.details) : null,
		);
	}

	private createTokenCache(): TokenCache {
		const sql = this.ctx.storage.sql;
		return {
			async get(): Promise<AccessTokenState | null> {
				const rows = sql
					.exec<OAuthTokenRow>("SELECT access_token, expires_at_ms FROM oauth_token WHERE id = 1")
					.toArray();
				const row = rows[0];
				if (!row) {
					return null;
				}
				return {
					accessToken: row.access_token,
					expiresAtMs: row.expires_at_ms,
				};
			},
			async set(token: AccessTokenState): Promise<void> {
				sql.exec(
					"INSERT OR REPLACE INTO oauth_token (id, access_token, expires_at_ms) VALUES (1, ?, ?)",
					token.accessToken,
					token.expiresAtMs,
				);
			},
			async clear(): Promise<void> {
				sql.exec("DELETE FROM oauth_token WHERE id = 1");
			},
		};
	}

	private async evaluateAndApply(
		snapshot: ThermostatSnapshot,
		triggerEventId: string,
		source: string,
	): Promise<IngestResult> {
		const logger = createLogger({
			component: "ThermostatMonitorDO",
			deviceId: snapshot.deviceId,
			source,
		});
		const ruleConfig = getRuleConfig(this.env);

		this.saveLastState(snapshot);

		const flagStatus = await evaluateTempResetFlag(
			this.env.FLAGS,
			{ deviceId: snapshot.deviceId },
			logger,
		);

		const evaluation = evaluateThermostatRule(snapshot, ruleConfig);

		if (evaluation.action === "ignore") {
			logger.debug(
				{
					reason: evaluation.reason,
					triggerEventId,
				},
				"Ignoring thermostat event without actionable mode or setpoint",
			);
			return {
				action: "ignored",
				deviceId: snapshot.deviceId,
				reason: evaluation.reason,
			};
		}

		const existingPending = this.getPendingResetRow();

		if (evaluation.action === "cancel") {
			if (existingPending) {
				this.clearPendingReset();
				await this.ctx.storage.deleteAlarm();
				this.recordAuditEvent({
					eventType: "cancelled",
					deviceId: snapshot.deviceId,
					mode: snapshot.mode ?? null,
					setpointF: evaluation.currentSetpointF ?? null,
					targetF: ruleConfig.targetF,
					details: {
						reason: evaluation.reason,
						source,
						triggerEventId,
						previousPendingSetpointF: existingPending.triggeredSetpointF,
					},
				});
				logger.info(
					{
						reason: evaluation.reason,
						currentSetpointF: evaluation.currentSetpointF,
						previousPendingSetpointF: existingPending.triggeredSetpointF,
					},
					"Cancelled pending thermostat reset alarm",
				);
				return {
					action: "cancelled",
					deviceId: snapshot.deviceId,
					reason: evaluation.reason,
					hadPendingReset: true,
				};
			}

			logger.debug(
				{
					reason: evaluation.reason,
					currentSetpointF: evaluation.currentSetpointF,
				},
				"Thermostat state does not violate threshold",
			);
			return {
				action: "cancelled",
				deviceId: snapshot.deviceId,
				reason: evaluation.reason,
				hadPendingReset: false,
			};
		}

		// evaluation.action === "trigger"
		if (!flagStatus.enabled) {
			const hadPendingReset = Boolean(existingPending);
			if (existingPending) {
				this.clearPendingReset();
				await this.ctx.storage.deleteAlarm();
			}
			this.recordAuditEvent({
				eventType: "paused_skipped",
				deviceId: snapshot.deviceId,
				mode: evaluation.mode,
				setpointF: evaluation.currentSetpointF,
				targetF: evaluation.targetF,
				details: {
					source,
					triggerEventId,
					flagKey: flagStatus.flagKey,
					flagReason: flagStatus.reason,
					hadPendingReset,
				},
			});
			logger.info(
				{
					mode: evaluation.mode,
					currentSetpointF: evaluation.currentSetpointF,
					targetF: evaluation.targetF,
					flagKey: flagStatus.flagKey,
					flagReason: flagStatus.reason,
					hadPendingReset,
				},
				"Skipped thermostat reset because Flagship kill switch is paused",
			);
			return {
				action: "paused",
				deviceId: snapshot.deviceId,
				reason: "flag_disabled",
				flagKey: flagStatus.flagKey,
				setpointF: evaluation.currentSetpointF,
				targetF: evaluation.targetF,
				mode: evaluation.mode,
				hadPendingReset,
			};
		}

		if (existingPending) {
			if (existingPending.commandExecutedAt === null) {
				this.ctx.storage.sql.exec(
					`UPDATE pending_reset
					 SET display_name = ?,
					     mode = ?,
					     triggered_setpoint_f = ?,
					     triggered_setpoint_c = ?,
					     cool_celsius = ?,
					     ambient_celsius = ?,
					     trigger_event_id = ?
					 WHERE id = 1`,
					snapshot.displayName,
					evaluation.mode,
					evaluation.currentSetpointF,
					evaluation.currentSetpointC,
					snapshot.coolCelsius ?? existingPending.coolCelsius,
					snapshot.ambientCelsius ?? existingPending.ambientCelsius,
					triggerEventId,
				);
				const currentAlarm = await this.ctx.storage.getAlarm();
				if (currentAlarm === null) {
					await this.ctx.storage.setAlarm(existingPending.scheduledForMs);
				}
			}

			this.recordAuditEvent({
				eventType: "debounced",
				deviceId: snapshot.deviceId,
				mode: evaluation.mode,
				setpointF: evaluation.currentSetpointF,
				targetF: evaluation.targetF,
				details: {
					source,
					triggerEventId,
					scheduledForMs: existingPending.scheduledForMs,
				},
			});
			logger.info(
				{
					event: "debounced",
					mode: evaluation.mode,
					currentSetpointF: evaluation.currentSetpointF,
					targetF: evaluation.targetF,
					scheduledForMs: existingPending.scheduledForMs,
				},
				"Debounced trigger against existing pending thermostat reset",
			);
			return {
				action: "debounced",
				deviceId: snapshot.deviceId,
				scheduledForMs: existingPending.scheduledForMs,
				setpointF: evaluation.currentSetpointF,
				targetF: evaluation.targetF,
				mode: evaluation.mode,
			};
		}

		const nowMs = Date.now();
		const scheduledForMs = nowMs + ruleConfig.delaySeconds * 1000;
		const triggeredAt = snapshot.timestamp || new Date(nowMs).toISOString();

		this.ctx.storage.sql.exec(
			`INSERT OR REPLACE INTO pending_reset (
				id, device_name, device_id, display_name, mode,
				triggered_setpoint_f, triggered_setpoint_c, cool_celsius, ambient_celsius,
				trigger_event_id, triggered_at, scheduled_for_ms, command_executed_at, email_sent_at
			) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
			snapshot.deviceName,
			snapshot.deviceId,
			snapshot.displayName,
			evaluation.mode,
			evaluation.currentSetpointF,
			evaluation.currentSetpointC,
			snapshot.coolCelsius ?? null,
			snapshot.ambientCelsius ?? null,
			triggerEventId,
			triggeredAt,
			scheduledForMs,
		);
		this.recordAuditEvent({
			eventType: "scheduled",
			deviceId: snapshot.deviceId,
			mode: evaluation.mode,
			setpointF: evaluation.currentSetpointF,
			targetF: evaluation.targetF,
			details: {
				source,
				triggerEventId,
				delaySeconds: ruleConfig.delaySeconds,
				scheduledForMs,
			},
		});
		await this.ctx.storage.setAlarm(scheduledForMs);

		logger.info(
			{
				mode: evaluation.mode,
				currentSetpointF: evaluation.currentSetpointF,
				targetF: evaluation.targetF,
				delaySeconds: ruleConfig.delaySeconds,
				scheduledForMs,
			},
			"Scheduled thermostat reset alarm",
		);

		return {
			action: "scheduled",
			deviceId: snapshot.deviceId,
			scheduledForMs,
			setpointF: evaluation.currentSetpointF,
			targetF: evaluation.targetF,
			mode: evaluation.mode,
		};
	}

	async ingestEvent(event: SdmResourceUpdateEvent): Promise<IngestResult> {
		if (!event.resourceUpdate) {
			return {
				action: "ignored",
				deviceId: "unknown",
				reason: "missing_resource_update",
			};
		}

		const deviceName = event.resourceUpdate.name;
		const deviceId = extractDeviceId(deviceName);
		const traits = event.resourceUpdate.traits;
		const previous = this.getLastStateRow();

		const mergedSnapshot: ThermostatSnapshot = {
			deviceName,
			deviceId,
			displayName:
				traits?.["sdm.devices.traits.Info"]?.customName ||
				previous?.displayName ||
				"Nest Thermostat",
			mode: traits?.["sdm.devices.traits.ThermostatMode"]?.mode ?? previous?.mode ?? undefined,
			ecoMode: traits?.["sdm.devices.traits.ThermostatEco"]?.mode ?? previous?.ecoMode ?? undefined,
			heatCelsius:
				traits?.["sdm.devices.traits.ThermostatTemperatureSetpoint"]?.heatCelsius ??
				previous?.heatCelsius ??
				undefined,
			coolCelsius:
				traits?.["sdm.devices.traits.ThermostatTemperatureSetpoint"]?.coolCelsius ??
				previous?.coolCelsius ??
				undefined,
			ambientCelsius:
				traits?.["sdm.devices.traits.Temperature"]?.ambientTemperatureCelsius ??
				previous?.ambientCelsius ??
				undefined,
			timestamp: event.timestamp,
		};

		return this.evaluateAndApply(mergedSnapshot, event.eventId, "pubsub");
	}

	async ingestSnapshot(snapshot: ThermostatSnapshot, source = "cron"): Promise<IngestResult> {
		const triggerEventId = `${source}:${snapshot.timestamp}`;
		return this.evaluateAndApply(snapshot, triggerEventId, source);
	}

	async alarm(): Promise<void> {
		const pending = this.getPendingResetRow();
		if (!pending) {
			return;
		}

		const logger = createLogger({
			component: "ThermostatMonitorDO",
			handler: "alarm",
			deviceId: pending.deviceId,
		});
		const ruleConfig = getRuleConfig(this.env);

		const sdmClient = new SdmClient(
			{
				projectId: this.env.SDM_PROJECT_ID,
				clientId: this.env.GOOGLE_CLIENT_ID,
				clientSecret: this.env.GOOGLE_CLIENT_SECRET,
				refreshToken: this.env.GOOGLE_REFRESH_TOKEN,
			},
			this.createTokenCache(),
			logger,
		);

		const emailNotifier = new CloudflareEmailNotifier(
			this.env.EMAIL,
			{
				from: this.env.EMAIL_FROM,
				fromName: "Nest Armwrestle",
				to: this.env.EMAIL_TO,
			},
			logger,
		);

		let currentPending = pending;

		// Step 1: Re-check Flagship kill switch, live Nest state, and execute SDM reset command (skipped on retry if already executed)
		if (currentPending.commandExecutedAt === null) {
			const flagStatus = await evaluateTempResetFlag(
				this.env.FLAGS,
				{ deviceId: currentPending.deviceId },
				logger,
			);
			if (!flagStatus.enabled) {
				this.clearPendingReset();
				this.recordAuditEvent({
					eventType: "paused_aborted",
					deviceId: currentPending.deviceId,
					mode: currentPending.mode,
					setpointF: currentPending.triggeredSetpointF,
					targetF: ruleConfig.targetF,
					details: {
						flagKey: flagStatus.flagKey,
						flagReason: flagStatus.reason,
						originalTriggeredSetpointF: currentPending.triggeredSetpointF,
					},
				});
				logger.info(
					{
						flagKey: flagStatus.flagKey,
						flagReason: flagStatus.reason,
						mode: currentPending.mode,
						originalTriggeredSetpointF: currentPending.triggeredSetpointF,
					},
					"Aborted pending thermostat reset on alarm because Flagship kill switch is paused",
				);
				return;
			}

			let liveSnapshot: ThermostatSnapshot;
			try {
				liveSnapshot = await sdmClient.getThermostat(currentPending.deviceName);
			} catch (err) {
				logger.error(
					{
						err: err instanceof Error ? { name: err.name, message: err.message } : err,
						deviceName: currentPending.deviceName,
					},
					"Failed to fetch live thermostat state during alarm re-check",
				);
				throw err;
			}

			this.saveLastState(liveSnapshot);

			const liveEvaluation = evaluateThermostatRule(liveSnapshot, ruleConfig);
			if (liveEvaluation.action !== "trigger") {
				this.clearPendingReset();
				this.recordAuditEvent({
					eventType: "aborted_on_recheck",
					deviceId: currentPending.deviceId,
					mode: liveSnapshot.mode ?? null,
					setpointF:
						liveEvaluation.action === "cancel" ? (liveEvaluation.currentSetpointF ?? null) : null,
					targetF: ruleConfig.targetF,
					details: {
						reason: liveEvaluation.reason,
						originalTriggeredSetpointF: currentPending.triggeredSetpointF,
					},
				});
				logger.info(
					{
						reason: liveEvaluation.reason,
						mode: liveSnapshot.mode,
						originalTriggeredSetpointF: currentPending.triggeredSetpointF,
					},
					"Aborted thermostat reset on live re-check",
				);
				return;
			}

			try {
				await sdmClient.executeCommand(liveSnapshot.deviceName, liveEvaluation.command);
			} catch (err) {
				logger.error(
					{
						err: err instanceof Error ? { name: err.name, message: err.message } : err,
						deviceName: liveSnapshot.deviceName,
						command: liveEvaluation.command.command,
					},
					"Failed to execute Nest SDM thermostat reset command",
				);
				throw err;
			}

			const executedAt = new Date().toISOString();
			const updatedCoolCelsius =
				liveEvaluation.command.command ===
				"sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange"
					? liveEvaluation.command.params.coolCelsius
					: (liveSnapshot.coolCelsius ?? currentPending.coolCelsius);
			const updatedAmbientCelsius = liveSnapshot.ambientCelsius ?? currentPending.ambientCelsius;

			// Persist command execution immediately BEFORE sending email so retries never double-execute SDM command
			this.ctx.storage.sql.exec(
				`UPDATE pending_reset
				 SET display_name = ?,
				     mode = ?,
				     triggered_setpoint_f = ?,
				     triggered_setpoint_c = ?,
				     cool_celsius = ?,
				     ambient_celsius = ?,
				     command_executed_at = ?
				 WHERE id = 1`,
				liveSnapshot.displayName,
				liveEvaluation.mode,
				liveEvaluation.currentSetpointF,
				liveEvaluation.currentSetpointC,
				updatedCoolCelsius,
				updatedAmbientCelsius,
				executedAt,
			);

			// Update last_state to reflect the newly enforced target setpoint
			this.saveLastState({
				...liveSnapshot,
				heatCelsius: liveEvaluation.targetC,
				coolCelsius: updatedCoolCelsius ?? undefined,
				timestamp: executedAt,
			});

			currentPending = {
				...currentPending,
				displayName: liveSnapshot.displayName,
				mode: liveEvaluation.mode,
				triggeredSetpointF: liveEvaluation.currentSetpointF,
				triggeredSetpointC: liveEvaluation.currentSetpointC,
				coolCelsius: updatedCoolCelsius,
				ambientCelsius: updatedAmbientCelsius,
				commandExecutedAt: executedAt,
			};

			logger.info(
				{
					mode: liveEvaluation.mode,
					previousSetpointF: liveEvaluation.currentSetpointF,
					newSetpointF: liveEvaluation.targetF,
					command: liveEvaluation.command.command,
				},
				"Executed Nest SDM thermostat reset command",
			);
		}

		// Step 2: Send email notification (idempotent retry if email transiently failed)
		if (currentPending.emailSentAt === null) {
			const ambientTempF =
				currentPending.ambientCelsius !== null
					? celsiusToDisplayFahrenheit(currentPending.ambientCelsius)
					: undefined;
			const executedAt = currentPending.commandExecutedAt ?? new Date().toISOString();

			let emailResult: { messageId?: string };
			try {
				emailResult = await emailNotifier.sendThermostatResetAlert({
					deviceId: currentPending.deviceId,
					deviceName: currentPending.displayName,
					mode: currentPending.mode,
					previousSetpointF: currentPending.triggeredSetpointF,
					newSetpointF: ruleConfig.targetF,
					thresholdF: ruleConfig.thresholdF,
					delaySeconds: ruleConfig.delaySeconds,
					ambientTempF,
					triggeredAt: currentPending.triggeredAt,
					executedAt,
				});
			} catch (err) {
				logger.error(
					{
						err: err instanceof Error ? { name: err.name, message: err.message } : err,
						deviceId: currentPending.deviceId,
					},
					"Failed to send thermostat reset email alert; alarm will retry email only",
				);
				throw err;
			}

			const emailSentAt = new Date().toISOString();
			this.ctx.storage.sql.exec(
				"UPDATE pending_reset SET email_sent_at = ? WHERE id = 1",
				emailSentAt,
			);
			this.recordAuditEvent({
				eventType: "rule_executed",
				deviceId: currentPending.deviceId,
				mode: currentPending.mode,
				setpointF: currentPending.triggeredSetpointF,
				targetF: ruleConfig.targetF,
				details: {
					previousSetpointF: currentPending.triggeredSetpointF,
					newSetpointF: ruleConfig.targetF,
					thresholdF: ruleConfig.thresholdF,
					delaySeconds: ruleConfig.delaySeconds,
					triggeredAt: currentPending.triggeredAt,
					executedAt,
					emailSentAt,
					messageId: emailResult.messageId ?? null,
				},
			});
			this.clearPendingReset();

			logger.info(
				{
					previousSetpointF: currentPending.triggeredSetpointF,
					newSetpointF: ruleConfig.targetF,
					messageId: emailResult.messageId,
				},
				"Completed thermostat reset workflow and sent email notification",
			);
			return;
		}

		// Both command and email already completed; clean up stale pending row
		this.clearPendingReset();
	}

	async getStatus(): Promise<ThermostatMonitorStatus> {
		const lastState = this.getLastStateRow();
		const pendingReset = this.getPendingResetRow();
		const nextAlarmMs = await this.ctx.storage.getAlarm();
		return {
			lastState,
			pendingReset,
			nextAlarmMs,
		};
	}

	async getEvents(limit = 50): Promise<AuditEventRecord[]> {
		const safeLimit = Math.min(Math.max(Math.trunc(Number.isFinite(limit) ? limit : 50), 1), 200);
		const rows = this.ctx.storage.sql
			.exec<AuditEventRow>(
				`SELECT id, created_at, event_type, device_id, mode, setpoint_f, target_f, details_json
				 FROM audit_events
				 ORDER BY id DESC
				 LIMIT ?`,
				safeLimit,
			)
			.toArray();
		return rows.map((row) => ({
			id: row.id,
			createdAt: row.created_at,
			eventType: row.event_type,
			deviceId: row.device_id,
			mode: row.mode,
			setpointF: row.setpoint_f,
			targetF: row.target_f,
			details: parseDetailsJson(row.details_json),
		}));
	}
}
