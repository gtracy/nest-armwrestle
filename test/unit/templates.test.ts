import { describe, expect, it } from "vitest";
import {
	escapeHtml,
	renderTestEmail,
	renderThermostatResetEmail,
} from "../../src/notifications/templates.ts";
import type { ThermostatResetNotification } from "../../src/notifications/types.ts";

function makeNotification(
	overrides: Partial<ThermostatResetNotification> = {},
): ThermostatResetNotification {
	return {
		deviceId: "thermo-abc-123",
		deviceName: "Upstairs Hallway",
		mode: "HEAT",
		previousSetpointF: 73,
		newSetpointF: 68,
		thresholdF: 71,
		delaySeconds: 60,
		ambientTempF: 69.5,
		triggeredAt: "2026-11-28T20:00:00.000Z",
		executedAt: "2026-11-28T20:01:00.000Z",
		...overrides,
	};
}

describe("escapeHtml", () => {
	it("escapes all HTML special characters", () => {
		expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
			"&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;",
		);
	});
});

describe("renderThermostatResetEmail", () => {
	it("renders subject, plain text, and HTML with all notification fields including ambient temp", () => {
		const rendered = renderThermostatResetEmail(makeNotification());

		expect(rendered.subject).toContain("Upstairs Hallway");
		expect(rendered.subject).toContain("73°F");
		expect(rendered.subject).toContain("68°F");

		expect(rendered.text).toContain("Upstairs Hallway (thermo-abc-123)");
		expect(rendered.text).toContain("Mode: HEAT");
		expect(rendered.text).toContain("Previous Heat Setpoint: 73°F");
		expect(rendered.text).toContain("New Heat Setpoint: 68°F");
		expect(rendered.text).toContain("> 71°F (reset after 60s)");
		expect(rendered.text).toContain("Ambient Temperature: 69.5°F");
		expect(rendered.text).toContain("2026-11-28T20:00:00.000Z");
		expect(rendered.text).toContain("2026-11-28T20:01:00.000Z");

		expect(rendered.html).toContain("Thermostat Reset: Upstairs Hallway");
		expect(rendered.html).toContain("73°F");
		expect(rendered.html).toContain("68°F");
		expect(rendered.html).toContain("HEAT");
		expect(rendered.html).toContain("60s");
		expect(rendered.html).toContain("Ambient Temp");
		expect(rendered.html).toContain("69.5°F");
	});

	it("omits ambient temperature row and line when ambientTempF is undefined", () => {
		const rendered = renderThermostatResetEmail(
			makeNotification({
				mode: "HEATCOOL",
				previousSetpointF: 72.5,
				ambientTempF: undefined,
			}),
		);

		expect(rendered.subject).toContain("72.5°F");
		expect(rendered.text).toContain("Mode: HEATCOOL");
		expect(rendered.text).not.toContain("Ambient Temperature");
		expect(rendered.html).toContain("HEATCOOL");
		expect(rendered.html).not.toContain("Ambient Temp");
	});

	it("properly HTML-escapes special characters in deviceName", () => {
		const maliciousName = `Living & Dining <img src=x onerror="alert('xss')">`;
		const rendered = renderThermostatResetEmail(
			makeNotification({
				deviceName: maliciousName,
			}),
		);

		expect(rendered.html).not.toContain("<img");
		expect(rendered.html).not.toContain(`onerror="alert('xss')"`);
		expect(rendered.html).toContain(
			"Living &amp; Dining &lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;",
		);
	});
});

describe("renderTestEmail", () => {
	it("renders a clearly labeled test email in both plain text and HTML", () => {
		const rendered = renderTestEmail({
			thresholdF: 71,
			targetF: 68,
			delaySeconds: 60,
			monitoredModes: ["HEAT", "HEATCOOL"],
			sentAt: "2026-11-28T21:00:00.000Z",
		});

		expect(rendered.subject).toContain("[TEST]");
		expect(rendered.text).toContain("> 71°F -> 68°F after 60s");
		expect(rendered.text).toContain("HEAT, HEATCOOL");
		expect(rendered.html).toContain("Email Delivery Verified");
		expect(rendered.html).toContain("71°F");
		expect(rendered.html).toContain("68°F");
	});
});
