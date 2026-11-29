import { type AppLogger, createLogger } from "../lib/logger.ts";
import { renderTestEmail, renderThermostatResetEmail } from "./templates.ts";
import type {
	CloudflareSendEmailBinding,
	EmailNotifier,
	EmailSendResult,
	TestEmailContext,
	ThermostatResetNotification,
} from "./types.ts";

export interface CloudflareEmailNotifierOptions {
	from: string;
	fromName?: string;
	to: string;
}

export class CloudflareEmailNotifier implements EmailNotifier {
	private readonly binding: CloudflareSendEmailBinding;
	private readonly options: CloudflareEmailNotifierOptions;
	private readonly logger: AppLogger;

	constructor(
		binding: CloudflareSendEmailBinding,
		options: CloudflareEmailNotifierOptions,
		logger?: AppLogger,
	) {
		this.binding = binding;
		this.options = options;
		this.logger = logger ?? createLogger({ component: "cloudflare-email" });
	}

	async sendThermostatResetAlert(
		notification: ThermostatResetNotification,
	): Promise<EmailSendResult> {
		const rendered = renderThermostatResetEmail(notification);
		const from = this.options.fromName
			? { email: this.options.from, name: this.options.fromName }
			: this.options.from;

		try {
			const result = await this.binding.send({
				from,
				to: this.options.to,
				subject: rendered.subject,
				text: rendered.text,
				html: rendered.html,
			});

			const sendResult: EmailSendResult =
				result && typeof result.messageId === "string" ? { messageId: result.messageId } : {};

			this.logger.info(
				{
					deviceId: notification.deviceId,
					to: this.options.to,
					messageId: sendResult.messageId,
					previousSetpointF: notification.previousSetpointF,
					newSetpointF: notification.newSetpointF,
				},
				"Sent thermostat reset notification email",
			);

			return sendResult;
		} catch (err) {
			this.logger.error(
				{
					err,
					deviceId: notification.deviceId,
					to: this.options.to,
				},
				"Failed to send thermostat reset notification email",
			);
			throw err;
		}
	}

	async sendTestEmail(context: TestEmailContext): Promise<EmailSendResult> {
		const rendered = renderTestEmail(context);
		const from = this.options.fromName
			? { email: this.options.from, name: this.options.fromName }
			: this.options.from;

		try {
			const result = await this.binding.send({
				from,
				to: this.options.to,
				subject: rendered.subject,
				text: rendered.text,
				html: rendered.html,
			});

			const sendResult: EmailSendResult =
				result && typeof result.messageId === "string" ? { messageId: result.messageId } : {};

			this.logger.info(
				{
					to: this.options.to,
					messageId: sendResult.messageId,
				},
				"Sent test verification email",
			);

			return sendResult;
		} catch (err) {
			this.logger.error(
				{
					err,
					to: this.options.to,
				},
				"Failed to send test verification email",
			);
			throw err;
		}
	}
}
