export interface ThermostatResetNotification {
	deviceId: string;
	deviceName: string;
	mode: "HEAT" | "HEATCOOL";
	previousSetpointF: number;
	newSetpointF: number;
	thresholdF: number;
	delaySeconds: number;
	ambientTempF?: number;
	triggeredAt: string;
	executedAt: string;
}

export interface RenderedEmail {
	subject: string;
	text: string;
	html: string;
}

export interface EmailSendResult {
	messageId?: string;
}

export interface TestEmailContext {
	thresholdF: number;
	targetF: number;
	delaySeconds: number;
	monitoredModes: readonly string[];
	sentAt: string;
}

export interface EmailNotifier {
	sendThermostatResetAlert(notification: ThermostatResetNotification): Promise<EmailSendResult>;
	sendTestEmail(context: TestEmailContext): Promise<EmailSendResult>;
}

export interface CloudflareEmailAddress {
	email: string;
	name: string;
}

export interface CloudflareSendEmailPayload {
	from: string | CloudflareEmailAddress;
	to: string | CloudflareEmailAddress | (string | CloudflareEmailAddress)[];
	subject: string;
	text?: string;
	html?: string;
	replyTo?: string | CloudflareEmailAddress;
	headers?: Record<string, string>;
}

export interface CloudflareSendEmailBinding {
	send(message: CloudflareSendEmailPayload): Promise<EmailSendResult>;
}
