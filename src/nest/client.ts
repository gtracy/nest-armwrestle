import { z } from "zod";
import { type AppLogger, createLogger } from "../lib/logger.ts";
import {
	isValidSdmDeviceId,
	parseSdmDeviceResourceName,
	SdmDeviceSchema,
	SdmListDevicesResponseSchema,
	type SdmThermostatCommand,
	snapshotFromDevice,
	type ThermostatSnapshot,
} from "./types.ts";

const DEFAULT_TOKEN_URL = "https://www.googleapis.com/oauth2/v4/token";
const DEFAULT_API_BASE_URL = "https://smartdevicemanagement.googleapis.com/v1";
const THERMOSTAT_DEVICE_TYPE = "sdm.devices.types.THERMOSTAT";
const TOKEN_EXPIRY_SKEW_MS = 60_000;

const OAuthTokenResponseSchema = z.object({
	access_token: z.string().min(1),
	expires_in: z.number().positive().optional().default(3600),
	token_type: z.string().optional(),
});

export interface SdmClientConfig {
	projectId: string;
	clientId: string;
	clientSecret: string;
	refreshToken: string;
	tokenUrl?: string;
	apiBaseUrl?: string;
	fetchFn?: typeof fetch;
}

export interface AccessTokenState {
	accessToken: string;
	expiresAtMs: number;
}

export interface TokenCache {
	get(): Promise<AccessTokenState | null>;
	set(token: AccessTokenState): Promise<void>;
	clear(): Promise<void>;
}

export class InMemoryTokenCache implements TokenCache {
	private state: AccessTokenState | null = null;

	async get(): Promise<AccessTokenState | null> {
		return this.state;
	}

	async set(token: AccessTokenState): Promise<void> {
		this.state = token;
	}

	async clear(): Promise<void> {
		this.state = null;
	}
}

export class SdmApiError extends Error {
	readonly status: number;
	readonly endpoint: string;
	readonly responseBody: string;

	constructor(
		message: string,
		options: {
			status: number;
			endpoint: string;
			responseBody: string;
			cause?: unknown;
		},
	) {
		super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "SdmApiError";
		this.status = options.status;
		this.endpoint = options.endpoint;
		this.responseBody = options.responseBody;
	}
}

export class SdmClient {
	private readonly projectId: string;
	private readonly clientId: string;
	private readonly clientSecret: string;
	private readonly refreshToken: string;
	private readonly tokenUrl: string;
	private readonly apiBaseUrl: string;
	private readonly fetchFn: typeof fetch;
	private readonly tokenCache: TokenCache;
	private readonly logger: AppLogger;

	constructor(config: SdmClientConfig, tokenCache?: TokenCache, logger?: AppLogger) {
		this.projectId = config.projectId;
		this.clientId = config.clientId;
		this.clientSecret = config.clientSecret;
		this.refreshToken = config.refreshToken;
		this.tokenUrl = config.tokenUrl ?? DEFAULT_TOKEN_URL;
		this.apiBaseUrl = (config.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
		this.fetchFn = config.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
		this.tokenCache = tokenCache ?? new InMemoryTokenCache();
		this.logger = logger ?? createLogger({ component: "sdm-client" });
	}

	async getAccessToken(forceRefresh = false): Promise<string> {
		if (!forceRefresh) {
			const cached = await this.tokenCache.get();
			if (cached && cached.expiresAtMs - Date.now() > TOKEN_EXPIRY_SKEW_MS) {
				return cached.accessToken;
			}
		}

		const body = new URLSearchParams({
			client_id: this.clientId,
			client_secret: this.clientSecret,
			refresh_token: this.refreshToken,
			grant_type: "refresh_token",
		});

		let response: Response;
		try {
			response = await this.fetchFn(this.tokenUrl, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Accept: "application/json",
				},
				body: body.toString(),
			});
		} catch (err) {
			this.logger.error(
				{ err, endpoint: this.tokenUrl },
				"Failed to reach Google OAuth token endpoint",
			);
			const message = err instanceof Error ? err.message : String(err);
			throw new SdmApiError(`OAuth token request failed: ${message}`, {
				status: 0,
				endpoint: this.tokenUrl,
				responseBody: "",
				cause: err,
			});
		}

		const responseText = await this.safeReadText(response);
		if (!response.ok) {
			this.logger.error(
				{
					endpoint: this.tokenUrl,
					status: response.status,
					responseBody: responseText,
				},
				"Google OAuth token refresh returned non-2xx status",
			);
			throw new SdmApiError(`OAuth token refresh failed with status ${response.status}`, {
				status: response.status,
				endpoint: this.tokenUrl,
				responseBody: responseText,
			});
		}

		let json: unknown;
		try {
			json = JSON.parse(responseText);
		} catch (err) {
			this.logger.error(
				{ err, endpoint: this.tokenUrl },
				"Google OAuth token endpoint returned invalid JSON",
			);
			throw new SdmApiError("OAuth token endpoint returned invalid JSON", {
				status: response.status,
				endpoint: this.tokenUrl,
				responseBody: responseText,
				cause: err,
			});
		}

		const parsed = OAuthTokenResponseSchema.parse(json);
		const tokenState: AccessTokenState = {
			accessToken: parsed.access_token,
			expiresAtMs: Date.now() + parsed.expires_in * 1000,
		};
		await this.tokenCache.set(tokenState);

		this.logger.debug(
			{ expiresInSeconds: parsed.expires_in },
			"Refreshed and cached Google SDM OAuth access token",
		);
		return tokenState.accessToken;
	}

	async listThermostats(): Promise<ThermostatSnapshot[]> {
		const path = `/enterprises/${this.projectId}/devices`;
		const data = await this.requestSdm(path, { method: "GET" });
		const parsed = SdmListDevicesResponseSchema.parse(data);
		const now = new Date().toISOString();

		return parsed.devices
			.filter((device) => device.type === THERMOSTAT_DEVICE_TYPE)
			.map((device) => snapshotFromDevice(device, now));
	}

	async getThermostat(deviceNameOrId: string): Promise<ThermostatSnapshot> {
		const resourceName = this.resolveDeviceResourceName(deviceNameOrId);
		const data = await this.requestSdm(`/${resourceName}`, { method: "GET" });
		const device = SdmDeviceSchema.parse(data);
		return snapshotFromDevice(device, new Date().toISOString());
	}

	async executeCommand(deviceNameOrId: string, command: SdmThermostatCommand): Promise<void> {
		const resourceName = this.resolveDeviceResourceName(deviceNameOrId);
		await this.requestSdm(`/${resourceName}:executeCommand`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify(command),
		});
		this.logger.info(
			{
				deviceName: resourceName,
				command: command.command,
				params: command.params,
			},
			"Executed Nest SDM thermostat command",
		);
	}

	private resolveDeviceResourceName(deviceNameOrId: string): string {
		const cleaned = deviceNameOrId.replace(/^\/+/, "");
		if (cleaned.startsWith("enterprises/")) {
			const parsed = parseSdmDeviceResourceName(cleaned);
			if (!parsed || parsed.projectId !== this.projectId) {
				throw new Error("Invalid SDM device resource name for configured project");
			}
			return cleaned;
		}
		if (!isValidSdmDeviceId(cleaned)) {
			throw new Error("Invalid SDM device ID");
		}
		return `enterprises/${this.projectId}/devices/${cleaned}`;
	}

	private async requestSdm(path: string, init: RequestInit): Promise<unknown> {
		const endpoint = `${this.apiBaseUrl}${path}`;
		let token = await this.getAccessToken(false);
		let response = await this.performFetch(endpoint, init, token);

		if (response.status === 401) {
			this.logger.warn(
				{ endpoint, status: response.status },
				"SDM API returned 401; clearing token cache and retrying once",
			);
			await this.tokenCache.clear();
			token = await this.getAccessToken(true);
			response = await this.performFetch(endpoint, init, token);
		}

		const responseText = await this.safeReadText(response);
		if (!response.ok) {
			this.logger.error(
				{
					endpoint,
					method: init.method ?? "GET",
					status: response.status,
					responseBody: responseText,
				},
				"SDM API request failed with non-2xx status",
			);
			throw new SdmApiError(`SDM API request failed with status ${response.status}`, {
				status: response.status,
				endpoint,
				responseBody: responseText,
			});
		}

		if (responseText.trim() === "") {
			return {};
		}

		try {
			return JSON.parse(responseText);
		} catch (err) {
			this.logger.error(
				{ err, endpoint, status: response.status },
				"SDM API returned invalid JSON",
			);
			throw new SdmApiError("SDM API returned invalid JSON", {
				status: response.status,
				endpoint,
				responseBody: responseText,
				cause: err,
			});
		}
	}

	private async performFetch(
		endpoint: string,
		init: RequestInit,
		accessToken: string,
	): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set("Authorization", `Bearer ${accessToken}`);
		headers.set("Accept", "application/json");

		try {
			return await this.fetchFn(endpoint, {
				...init,
				headers,
			});
		} catch (err) {
			this.logger.error(
				{ err, endpoint, method: init.method ?? "GET" },
				"Network error calling SDM API",
			);
			const message = err instanceof Error ? err.message : String(err);
			throw new SdmApiError(`SDM API network error: ${message}`, {
				status: 0,
				endpoint,
				responseBody: "",
				cause: err,
			});
		}
	}

	private async safeReadText(response: Response): Promise<string> {
		try {
			return await response.text();
		} catch {
			return "";
		}
	}
}
