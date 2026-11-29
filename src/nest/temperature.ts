/**
 * Temperature conversion helpers tailored to Google Nest Smart Device Management (SDM) API.
 *
 * SDM reports and accepts all temperatures in Celsius, whereas Nest thermostats configured in
 * Fahrenheit display whole degrees (and sometimes half-degrees). Because 71°F is 21.6666...°C,
 * Nest reports values like 21.67°C (71.006°F) when the dial is actually set to 71°F.
 * Rounding to the nearest 0.5°F prevents floating-point false positives at the exact threshold.
 */

export function celsiusToFahrenheit(celsius: number): number {
	return (celsius * 9) / 5 + 32;
}

export function fahrenheitToCelsius(fahrenheit: number): number {
	return Number((((fahrenheit - 32) * 5) / 9).toFixed(4));
}

/**
 * Rounds Fahrenheit to the nearest 0.5°F (Nest's finest Fahrenheit reporting step)
 * to eliminate Celsius-to-Fahrenheit floating-point drift (e.g., 21.67°C -> 71.0°F).
 */
export function normalizeFahrenheit(fahrenheit: number): number {
	return Math.round(fahrenheit * 2) / 2;
}

export function celsiusToDisplayFahrenheit(celsius: number): number {
	return normalizeFahrenheit(celsiusToFahrenheit(celsius));
}

export function isAboveThresholdF(celsius: number, thresholdF: number): boolean {
	return celsiusToDisplayFahrenheit(celsius) > thresholdF;
}

export function formatFahrenheit(fahrenheit: number): string {
	return Number.isInteger(fahrenheit) ? `${fahrenheit}°F` : `${fahrenheit.toFixed(1)}°F`;
}
