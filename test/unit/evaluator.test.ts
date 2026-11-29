import { describe, expect, it } from "vitest";
import { fahrenheitToCelsius } from "../../src/nest/temperature.ts";
import type { ThermostatSnapshot } from "../../src/nest/types.ts";
import {
	DEFAULT_RULE_CONFIG,
	evaluateThermostatRule,
	parseMonitoredModes,
	type RuleConfig,
} from "../../src/rules/evaluator.ts";

function makeSnapshot(overrides: Partial<ThermostatSnapshot> = {}): ThermostatSnapshot {
	return {
		deviceName: "enterprises/test-project/devices/thermo-1",
		deviceId: "thermo-1",
		displayName: "Hallway Thermostat",
		mode: "HEAT",
		ecoMode: "OFF",
		heatCelsius: fahrenheitToCelsius(70),
		timestamp: "2026-11-28T12:00:00Z",
		...overrides,
	};
}

describe("evaluateThermostatRule", () => {
	it("triggers SetHeat to 68°F (20°C) when HEAT mode setpoint is 72°F", () => {
		const result = evaluateThermostatRule(
			makeSnapshot({
				mode: "HEAT",
				heatCelsius: 22.2222,
			}),
		);

		expect(result).toEqual({
			action: "trigger",
			mode: "HEAT",
			currentSetpointF: 72,
			currentSetpointC: 22.2222,
			targetF: 68,
			targetC: 20,
			command: {
				command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat",
				params: { heatCelsius: 20 },
			},
		});
	});

	it("cancels at exact 71°F threshold including Nest 21.67°C rounding", () => {
		for (const celsius of [21.6667, 21.67]) {
			const result = evaluateThermostatRule(
				makeSnapshot({
					mode: "HEAT",
					heatCelsius: celsius,
				}),
			);
			expect(result).toEqual({
				action: "cancel",
				reason: "below_or_equal_threshold",
				currentSetpointF: 71,
			});
		}
	});

	it("cancels when HEAT mode setpoint is 68°F", () => {
		const result = evaluateThermostatRule(
			makeSnapshot({
				mode: "HEAT",
				heatCelsius: 20,
			}),
		);

		expect(result).toEqual({
			action: "cancel",
			reason: "below_or_equal_threshold",
			currentSetpointF: 68,
		});
	});

	it("triggers SetRange in HEATCOOL mode while preserving existing coolCelsius", () => {
		const coolCelsius = fahrenheitToCelsius(76);
		const result = evaluateThermostatRule(
			makeSnapshot({
				mode: "HEATCOOL",
				heatCelsius: fahrenheitToCelsius(72),
				coolCelsius,
			}),
		);

		expect(result).toEqual({
			action: "trigger",
			mode: "HEATCOOL",
			currentSetpointF: 72,
			currentSetpointC: fahrenheitToCelsius(72),
			targetF: 68,
			targetC: 20,
			command: {
				command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange",
				params: {
					heatCelsius: 20,
					coolCelsius,
				},
			},
		});
	});

	it("enforces safe minimum deadband in HEATCOOL mode when coolCelsius is missing or too close", () => {
		const missingCool = evaluateThermostatRule(
			makeSnapshot({
				mode: "HEATCOOL",
				heatCelsius: fahrenheitToCelsius(72),
				coolCelsius: undefined,
			}),
		);
		expect(missingCool.action).toBe("trigger");
		if (missingCool.action === "trigger") {
			expect(missingCool.command).toEqual({
				command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange",
				params: {
					heatCelsius: 20,
					coolCelsius: 21.67,
				},
			});
		}

		const tooCloseCool = evaluateThermostatRule(
			makeSnapshot({
				mode: "HEATCOOL",
				heatCelsius: fahrenheitToCelsius(72),
				coolCelsius: 21.0,
			}),
		);
		expect(tooCloseCool.action).toBe("trigger");
		if (tooCloseCool.action === "trigger") {
			expect(tooCloseCool.command).toEqual({
				command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange",
				params: {
					heatCelsius: 20,
					coolCelsius: 21.67,
				},
			});
		}
	});

	it("cancels with unmonitored_mode in COOL mode so summer cooling is untouched", () => {
		const result = evaluateThermostatRule(
			makeSnapshot({
				mode: "COOL",
				heatCelsius: fahrenheitToCelsius(75),
				coolCelsius: fahrenheitToCelsius(75),
			}),
		);

		expect(result).toEqual({
			action: "cancel",
			reason: "unmonitored_mode",
		});
	});

	it("cancels with unmonitored_mode in OFF mode", () => {
		const result = evaluateThermostatRule(
			makeSnapshot({
				mode: "OFF",
				heatCelsius: fahrenheitToCelsius(75),
			}),
		);

		expect(result).toEqual({
			action: "cancel",
			reason: "unmonitored_mode",
		});
	});

	it("cancels with eco_mode_active when MANUAL_ECO is active even if heatSetpoint > 71°F", () => {
		const result = evaluateThermostatRule(
			makeSnapshot({
				mode: "HEAT",
				ecoMode: "MANUAL_ECO",
				heatCelsius: fahrenheitToCelsius(74),
			}),
		);

		expect(result).toEqual({
			action: "cancel",
			reason: "eco_mode_active",
		});
	});

	it("returns ignore when both mode and heatCelsius are missing (e.g., ambient-only event)", () => {
		const result = evaluateThermostatRule(
			makeSnapshot({
				mode: undefined,
				heatCelsius: undefined,
				ambientCelsius: 23.5,
			}),
		);

		expect(result).toEqual({
			action: "ignore",
			reason: "missing_mode_and_setpoint",
		});
	});

	it("cancels with missing_heat_setpoint when mode is monitored but heatCelsius is absent", () => {
		const result = evaluateThermostatRule(
			makeSnapshot({
				mode: "HEAT",
				heatCelsius: undefined,
			}),
		);

		expect(result).toEqual({
			action: "cancel",
			reason: "missing_heat_setpoint",
		});
	});

	it("respects custom RuleConfig thresholds, targets, and monitoredModes", () => {
		const customConfig: RuleConfig = {
			thresholdF: 73,
			targetF: 70,
			delaySeconds: 120,
			monitoredModes: ["HEAT"],
		};

		const belowCustom = evaluateThermostatRule(
			makeSnapshot({ mode: "HEAT", heatCelsius: fahrenheitToCelsius(73) }),
			customConfig,
		);
		expect(belowCustom).toEqual({
			action: "cancel",
			reason: "below_or_equal_threshold",
			currentSetpointF: 73,
		});

		const heatcoolExcluded = evaluateThermostatRule(
			makeSnapshot({ mode: "HEATCOOL", heatCelsius: fahrenheitToCelsius(75) }),
			customConfig,
		);
		expect(heatcoolExcluded).toEqual({
			action: "cancel",
			reason: "unmonitored_mode",
		});

		const aboveCustom = evaluateThermostatRule(
			makeSnapshot({ mode: "HEAT", heatCelsius: fahrenheitToCelsius(74) }),
			customConfig,
		);
		expect(aboveCustom).toEqual({
			action: "trigger",
			mode: "HEAT",
			currentSetpointF: 74,
			currentSetpointC: fahrenheitToCelsius(74),
			targetF: 70,
			targetC: fahrenheitToCelsius(70),
			command: {
				command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat",
				params: { heatCelsius: fahrenheitToCelsius(70) },
			},
		});
	});
});

describe("parseMonitoredModes", () => {
	it("returns default monitored modes when input is undefined or empty", () => {
		expect(parseMonitoredModes(undefined)).toEqual([...DEFAULT_RULE_CONFIG.monitoredModes]);
		expect(parseMonitoredModes("")).toEqual([...DEFAULT_RULE_CONFIG.monitoredModes]);
		expect(parseMonitoredModes("   ")).toEqual([...DEFAULT_RULE_CONFIG.monitoredModes]);
	});

	it("parses valid comma-separated modes case-insensitively and ignores invalid entries", () => {
		expect(parseMonitoredModes("heat")).toEqual(["HEAT"]);
		expect(parseMonitoredModes(" HEAT , heatcool ")).toEqual(["HEAT", "HEATCOOL"]);
		expect(parseMonitoredModes("HEAT, BOGUS, COOL")).toEqual(["HEAT", "COOL"]);
	});

	it("falls back to default modes when no valid modes are present", () => {
		expect(parseMonitoredModes("INVALID, UNKNOWN")).toEqual([
			...DEFAULT_RULE_CONFIG.monitoredModes,
		]);
	});
});
