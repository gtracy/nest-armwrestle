import { describe, expect, it } from "vitest";
import {
	celsiusToDisplayFahrenheit,
	celsiusToFahrenheit,
	fahrenheitToCelsius,
	formatFahrenheit,
	isAboveThresholdF,
	normalizeFahrenheit,
} from "../../src/nest/temperature.ts";

describe("temperature conversions and Nest rounding", () => {
	describe("celsiusToFahrenheit", () => {
		it("converts standard reference temperatures accurately", () => {
			expect(celsiusToFahrenheit(0)).toBe(32);
			expect(celsiusToFahrenheit(20)).toBe(68);
			expect(celsiusToFahrenheit(100)).toBe(212);
			expect(celsiusToFahrenheit(-40)).toBe(-40);
		});
	});

	describe("fahrenheitToCelsius", () => {
		it("converts 68°F cleanly to 20°C", () => {
			expect(fahrenheitToCelsius(68)).toBe(20);
		});

		it("rounds to 4 decimal places for repeating values", () => {
			expect(fahrenheitToCelsius(71)).toBe(21.6667);
			expect(fahrenheitToCelsius(72)).toBe(22.2222);
			expect(fahrenheitToCelsius(32)).toBe(0);
			expect(fahrenheitToCelsius(212)).toBe(100);
		});
	});

	describe("normalizeFahrenheit", () => {
		it("rounds to the nearest 0.5°F step", () => {
			expect(normalizeFahrenheit(71.0)).toBe(71);
			expect(normalizeFahrenheit(71.006)).toBe(71);
			expect(normalizeFahrenheit(71.24)).toBe(71);
			expect(normalizeFahrenheit(71.26)).toBe(71.5);
			expect(normalizeFahrenheit(71.5)).toBe(71.5);
			expect(normalizeFahrenheit(71.75)).toBe(72);
		});
	});

	describe("celsiusToDisplayFahrenheit & isAboveThresholdF", () => {
		it("normalizes both 21.6667°C and Nest-rounded 21.67°C to 71.0°F without falsely triggering > 71", () => {
			expect(celsiusToDisplayFahrenheit(21.6667)).toBe(71);
			expect(celsiusToDisplayFahrenheit(21.67)).toBe(71);
			expect(isAboveThresholdF(21.6667, 71)).toBe(false);
			expect(isAboveThresholdF(21.67, 71)).toBe(false);
		});

		it("triggers > 71 for 71.5°F and 72°F (22.2222°C)", () => {
			expect(celsiusToDisplayFahrenheit(21.9444)).toBe(71.5);
			expect(isAboveThresholdF(21.9444, 71)).toBe(true);

			expect(celsiusToDisplayFahrenheit(22.2222)).toBe(72);
			expect(isAboveThresholdF(22.2222, 71)).toBe(true);
		});

		it("does not trigger for temperatures below threshold", () => {
			expect(celsiusToDisplayFahrenheit(20)).toBe(68);
			expect(isAboveThresholdF(20, 71)).toBe(false);
			expect(isAboveThresholdF(21.1111, 71)).toBe(false);
		});
	});

	describe("formatFahrenheit", () => {
		it("formats whole numbers without decimals and fractional values with one decimal", () => {
			expect(formatFahrenheit(68)).toBe("68°F");
			expect(formatFahrenheit(71.0)).toBe("71°F");
			expect(formatFahrenheit(71.5)).toBe("71.5°F");
			expect(formatFahrenheit(72.25)).toBe("72.3°F");
		});
	});
});
