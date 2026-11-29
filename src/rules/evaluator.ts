import {
	celsiusToDisplayFahrenheit,
	fahrenheitToCelsius,
	isAboveThresholdF,
} from "../nest/temperature.ts";
import type { SdmThermostatCommand, ThermostatMode, ThermostatSnapshot } from "../nest/types.ts";

export interface RuleConfig {
	thresholdF: number;
	targetF: number;
	delaySeconds: number;
	monitoredModes: readonly ThermostatMode[];
}

export const DEFAULT_RULE_CONFIG: RuleConfig = {
	thresholdF: 71,
	targetF: 68,
	delaySeconds: 60,
	monitoredModes: ["HEAT", "HEATCOOL"],
};

export type RuleEvaluation =
	| {
			action: "trigger";
			mode: "HEAT" | "HEATCOOL";
			currentSetpointF: number;
			currentSetpointC: number;
			targetF: number;
			targetC: number;
			command: SdmThermostatCommand;
	  }
	| {
			action: "cancel";
			reason:
				| "below_or_equal_threshold"
				| "unmonitored_mode"
				| "eco_mode_active"
				| "missing_heat_setpoint";
			currentSetpointF?: number;
	  }
	| {
			action: "ignore";
			reason: "missing_mode_and_setpoint";
	  };

/**
 * Evaluates a thermostat snapshot against the configured threshold rule.
 *
 * Rules confirmed with user:
 * - Watch target setpoint (not ambient temperature).
 * - Enforce on HEAT and HEATCOOL (heat setpoint only; COOL mode is left untouched).
 * - If setpoint > thresholdF (71°F), trigger reset to targetF (68°F) after delaySeconds (60s).
 * - In HEATCOOL mode, preserve existing coolCelsius via SetRange (ensuring valid separation).
 * - If Eco mode is MANUAL_ECO, SDM rejects setpoint commands, so cancel/skip safely.
 */
export function evaluateThermostatRule(
	snapshot: ThermostatSnapshot,
	config: RuleConfig = DEFAULT_RULE_CONFIG,
): RuleEvaluation {
	if (snapshot.ecoMode === "MANUAL_ECO") {
		return { action: "cancel", reason: "eco_mode_active" };
	}

	if (snapshot.mode === undefined && snapshot.heatCelsius === undefined) {
		return { action: "ignore", reason: "missing_mode_and_setpoint" };
	}

	if (snapshot.mode !== undefined && !config.monitoredModes.includes(snapshot.mode)) {
		return { action: "cancel", reason: "unmonitored_mode" };
	}

	if (snapshot.heatCelsius === undefined) {
		return { action: "cancel", reason: "missing_heat_setpoint" };
	}

	const currentSetpointF = celsiusToDisplayFahrenheit(snapshot.heatCelsius);

	if (!isAboveThresholdF(snapshot.heatCelsius, config.thresholdF)) {
		return {
			action: "cancel",
			reason: "below_or_equal_threshold",
			currentSetpointF,
		};
	}

	const targetC = fahrenheitToCelsius(config.targetF);
	const effectiveMode = snapshot.mode === "HEATCOOL" ? "HEATCOOL" : "HEAT";

	let command: SdmThermostatCommand;
	if (effectiveMode === "HEATCOOL") {
		// Nest requires heat/cool deadband of at least ~1.5°C (3°F).
		// Preserve existing coolCelsius whenever available and valid; otherwise enforce safe margin.
		const minCoolC = Number((targetC + 1.67).toFixed(4));
		const coolCelsius =
			snapshot.coolCelsius !== undefined && snapshot.coolCelsius >= minCoolC
				? snapshot.coolCelsius
				: minCoolC;
		command = {
			command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange",
			params: {
				heatCelsius: targetC,
				coolCelsius,
			},
		};
	} else {
		command = {
			command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat",
			params: {
				heatCelsius: targetC,
			},
		};
	}

	return {
		action: "trigger",
		mode: effectiveMode,
		currentSetpointF,
		currentSetpointC: snapshot.heatCelsius,
		targetF: config.targetF,
		targetC,
		command,
	};
}

export function parseMonitoredModes(raw: string | undefined): ThermostatMode[] {
	if (!raw || raw.trim() === "") {
		return [...DEFAULT_RULE_CONFIG.monitoredModes];
	}
	const valid = new Set<ThermostatMode>(["HEAT", "COOL", "HEATCOOL", "OFF"]);
	const parsed = raw
		.split(",")
		.map((s) => s.trim().toUpperCase())
		.filter((s): s is ThermostatMode => valid.has(s as ThermostatMode));
	return parsed.length > 0 ? parsed : [...DEFAULT_RULE_CONFIG.monitoredModes];
}

function parseFiniteNumber(raw: string | undefined, fallback: number): number {
	if (!raw || raw.trim() === "") {
		return fallback;
	}
	const parsed = Number(raw);
	return Number.isFinite(parsed) ? parsed : fallback;
}

export function resolveRuleConfig(env: {
	THRESHOLD_F?: string;
	TARGET_F?: string;
	DELAY_SECONDS?: string;
	MONITORED_MODES?: string;
}): RuleConfig {
	return {
		thresholdF: parseFiniteNumber(env.THRESHOLD_F, DEFAULT_RULE_CONFIG.thresholdF),
		targetF: parseFiniteNumber(env.TARGET_F, DEFAULT_RULE_CONFIG.targetF),
		delaySeconds: Math.max(
			0,
			parseFiniteNumber(env.DELAY_SECONDS, DEFAULT_RULE_CONFIG.delaySeconds),
		),
		monitoredModes: parseMonitoredModes(env.MONITORED_MODES),
	};
}
