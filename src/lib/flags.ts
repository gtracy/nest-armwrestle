import type { Logger } from "pino";

export const ENFORCE_TEMP_RESET_FLAG_KEY = "enforce_temp_reset";
export const ENFORCE_TEMP_RESET_DEFAULT = true;

export type FlagshipContextValue =
	| string
	| number
	| boolean
	| null
	| FlagshipContextValue[]
	| { [key: string]: FlagshipContextValue };

export type FlagshipEvaluationContext = Record<string, FlagshipContextValue>;

export interface FlagshipBooleanDetails {
	flagKey: string;
	value: boolean;
	variant?: string;
	reason?: string;
	errorCode?: string;
	errorMessage?: string;
}

export interface FlagshipBindingLike {
	getBooleanDetails(
		flagKey: string,
		defaultValue: boolean,
		context?: FlagshipEvaluationContext,
	): Promise<FlagshipBooleanDetails>;
}

export interface TempResetFlagStatus {
	flagKey: string;
	enabled: boolean;
	configured: boolean;
	reason: string;
	variant?: string;
	errorCode?: string;
	errorMessage?: string;
}

export async function evaluateTempResetFlag(
	flags: FlagshipBindingLike | undefined,
	context: { deviceId?: string } = {},
	logger?: Logger,
): Promise<TempResetFlagStatus> {
	if (!flags) {
		const status: TempResetFlagStatus = {
			flagKey: ENFORCE_TEMP_RESET_FLAG_KEY,
			enabled: ENFORCE_TEMP_RESET_DEFAULT,
			configured: false,
			reason: "UNBOUND",
		};
		logger?.info(
			{
				...status,
				deviceId: context.deviceId,
			},
			"Flagship binding is not configured; using default enforcement state",
		);
		return status;
	}

	const evaluationContext: FlagshipEvaluationContext | undefined = context.deviceId
		? {
				targetingKey: context.deviceId,
				deviceId: context.deviceId,
			}
		: undefined;

	try {
		const details = await flags.getBooleanDetails(
			ENFORCE_TEMP_RESET_FLAG_KEY,
			ENFORCE_TEMP_RESET_DEFAULT,
			evaluationContext,
		);

		if (details.errorCode) {
			logger?.warn(
				{
					flagKey: details.flagKey || ENFORCE_TEMP_RESET_FLAG_KEY,
					value: details.value,
					reason: details.reason,
					errorCode: details.errorCode,
					errorMessage: details.errorMessage,
					deviceId: context.deviceId,
				},
				"Flagship evaluation returned an error code; using resolved value",
			);
		}

		const status: TempResetFlagStatus = {
			flagKey: details.flagKey || ENFORCE_TEMP_RESET_FLAG_KEY,
			enabled: details.value,
			configured: true,
			reason: details.reason ?? "DEFAULT",
			...(details.variant !== undefined ? { variant: details.variant } : {}),
			...(details.errorCode !== undefined ? { errorCode: details.errorCode } : {}),
			...(details.errorMessage !== undefined ? { errorMessage: details.errorMessage } : {}),
		};

		logger?.info(
			{
				...status,
				deviceId: context.deviceId,
			},
			"Evaluated Flagship kill switch",
		);

		return status;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logger?.error(
			{
				flagKey: ENFORCE_TEMP_RESET_FLAG_KEY,
				deviceId: context.deviceId,
				err: message,
			},
			"Unexpected Flagship evaluation failure; falling back to default",
		);
		return {
			flagKey: ENFORCE_TEMP_RESET_FLAG_KEY,
			enabled: ENFORCE_TEMP_RESET_DEFAULT,
			configured: true,
			reason: "ERROR",
			errorCode: "RUNTIME_ERROR",
			errorMessage: message,
		};
	}
}
