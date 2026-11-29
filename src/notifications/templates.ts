import { formatFahrenheit } from "../nest/temperature.ts";
import type { RenderedEmail, TestEmailContext, ThermostatResetNotification } from "./types.ts";

export function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export function renderThermostatResetEmail(
	notification: ThermostatResetNotification,
): RenderedEmail {
	const previousF = formatFahrenheit(notification.previousSetpointF);
	const newF = formatFahrenheit(notification.newSetpointF);
	const thresholdF = formatFahrenheit(notification.thresholdF);
	const ambientF =
		notification.ambientTempF !== undefined
			? formatFahrenheit(notification.ambientTempF)
			: undefined;

	const subject = `Nest Thermostat Reset: ${notification.deviceName} lowered from ${previousF} to ${newF}`;

	const textLines = [
		"Nest Armwrestle automatically lowered your thermostat heat setpoint.",
		"",
		`Thermostat: ${notification.deviceName} (${notification.deviceId})`,
		`Mode: ${notification.mode}`,
		`Previous Heat Setpoint: ${previousF}`,
		`New Heat Setpoint: ${newF}`,
		`Threshold Rule: > ${thresholdF} (reset after ${notification.delaySeconds}s)`,
		...(ambientF ? [`Ambient Temperature: ${ambientF}`] : []),
		`Triggered At: ${notification.triggeredAt}`,
		`Executed At: ${notification.executedAt}`,
	];

	const safeDeviceName = escapeHtml(notification.deviceName);
	const safeDeviceId = escapeHtml(notification.deviceId);
	const safeMode = escapeHtml(notification.mode);
	const safePrevF = escapeHtml(previousF);
	const safeNewF = escapeHtml(newF);
	const safeThresholdF = escapeHtml(thresholdF);
	const safeDelay = escapeHtml(`${notification.delaySeconds}s`);
	const safeTriggeredAt = escapeHtml(notification.triggeredAt);
	const safeExecutedAt = escapeHtml(notification.executedAt);

	const ambientRow = ambientF
		? `<tr><td style="padding:6px 12px;color:#555;font-weight:600;">Ambient Temp</td><td style="padding:6px 12px;">${escapeHtml(ambientF)}</td></tr>`
		: "";

	const html = [
		"<!doctype html>",
		'<html lang="en">',
		'<body style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;color:#1f2937;line-height:1.5;margin:0;padding:24px;background:#f9fafb;">',
		'<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:24px;">',
		`<h2 style="margin:0 0 12px;font-size:18px;color:#111827;">Thermostat Reset: ${safeDeviceName}</h2>`,
		`<p style="margin:0 0 16px;">Your Nest thermostat heat setpoint was set to <strong>${safePrevF}</strong> (above the ${safeThresholdF} limit) and has been automatically lowered to <strong>${safeNewF}</strong> after ${safeDelay}.</p>`,
		'<table style="width:100%;border-collapse:collapse;font-size:14px;background:#f9fafb;border-radius:6px;">',
		`<tr><td style="padding:6px 12px;color:#555;font-weight:600;">Thermostat</td><td style="padding:6px 12px;">${safeDeviceName} (<code>${safeDeviceId}</code>)</td></tr>`,
		`<tr><td style="padding:6px 12px;color:#555;font-weight:600;">Mode</td><td style="padding:6px 12px;">${safeMode}</td></tr>`,
		`<tr><td style="padding:6px 12px;color:#555;font-weight:600;">Previous Setpoint</td><td style="padding:6px 12px;">${safePrevF}</td></tr>`,
		`<tr><td style="padding:6px 12px;color:#555;font-weight:600;">New Setpoint</td><td style="padding:6px 12px;">${safeNewF}</td></tr>`,
		`<tr><td style="padding:6px 12px;color:#555;font-weight:600;">Threshold Rule</td><td style="padding:6px 12px;">&gt; ${safeThresholdF} after ${safeDelay}</td></tr>`,
		ambientRow,
		`<tr><td style="padding:6px 12px;color:#555;font-weight:600;">Triggered At</td><td style="padding:6px 12px;">${safeTriggeredAt}</td></tr>`,
		`<tr><td style="padding:6px 12px;color:#555;font-weight:600;">Executed At</td><td style="padding:6px 12px;">${safeExecutedAt}</td></tr>`,
		"</table>",
		"</div>",
		"</body>",
		"</html>",
	]
		.filter((line) => line.length > 0)
		.join("\n");

	return {
		subject,
		text: textLines.join("\n"),
		html,
	};
}

export function renderTestEmail(context: TestEmailContext): RenderedEmail {
	const thresholdF = formatFahrenheit(context.thresholdF);
	const targetF = formatFahrenheit(context.targetF);
	const modes = context.monitoredModes.join(", ");
	const subject = "[TEST] Nest Armwrestle — Email Delivery Verified";

	const text = [
		"This is a test email from your Nest Armwrestle Cloudflare Worker.",
		"",
		"Cloudflare Email Service is configured and delivering alerts to your inbox.",
		"",
		`Active Rule: > ${thresholdF} -> ${targetF} after ${context.delaySeconds}s`,
		`Monitored Modes: ${modes}`,
		`Sent At: ${context.sentAt}`,
	].join("\n");

	const html = [
		"<!doctype html>",
		'<html lang="en">',
		'<body style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;color:#1f2937;line-height:1.5;margin:0;padding:24px;background:#f9fafb;">',
		'<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:24px;">',
		'<h2 style="margin:0 0 12px;font-size:18px;color:#111827;">Nest Armwrestle — Email Delivery Verified</h2>',
		'<p style="margin:0 0 16px;">Your Cloudflare Email Service binding is working and delivering alerts to this address.</p>',
		'<table style="width:100%;border-collapse:collapse;font-size:14px;background:#f9fafb;border-radius:6px;">',
		`<tr><td style="padding:6px 12px;color:#555;font-weight:600;">Active Rule</td><td style="padding:6px 12px;">&gt; ${escapeHtml(thresholdF)} &rarr; ${escapeHtml(targetF)} after ${escapeHtml(`${context.delaySeconds}s`)}</td></tr>`,
		`<tr><td style="padding:6px 12px;color:#555;font-weight:600;">Monitored Modes</td><td style="padding:6px 12px;">${escapeHtml(modes)}</td></tr>`,
		`<tr><td style="padding:6px 12px;color:#555;font-weight:600;">Sent At</td><td style="padding:6px 12px;">${escapeHtml(context.sentAt)}</td></tr>`,
		"</table>",
		"</div>",
		"</body>",
		"</html>",
	].join("\n");

	return { subject, text, html };
}
