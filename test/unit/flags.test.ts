import { describe, expect, it, vi } from "vitest";
import {
	ENFORCE_TEMP_RESET_DEFAULT,
	ENFORCE_TEMP_RESET_FLAG_KEY,
	evaluateTempResetFlag,
	type FlagshipBindingLike,
} from "../../src/lib/flags.ts";

describe("evaluateTempResetFlag", () => {
	it("defaults to enabled when FLAGS binding is not configured", async () => {
		const status = await evaluateTempResetFlag(undefined, { deviceId: "nest-1" });

		expect(status).toEqual({
			flagKey: ENFORCE_TEMP_RESET_FLAG_KEY,
			enabled: ENFORCE_TEMP_RESET_DEFAULT,
			configured: false,
			reason: "UNBOUND",
		});
	});

	it("returns paused state when Flagship evaluates enforce_temp_reset to false", async () => {
		const getBooleanDetails = vi.fn<FlagshipBindingLike["getBooleanDetails"]>().mockResolvedValue({
			flagKey: ENFORCE_TEMP_RESET_FLAG_KEY,
			value: false,
			variant: "paused",
			reason: "DISABLED",
		});
		const flags: FlagshipBindingLike = { getBooleanDetails };

		const status = await evaluateTempResetFlag(flags, { deviceId: "nest-living-room" });

		expect(getBooleanDetails).toHaveBeenCalledWith(
			ENFORCE_TEMP_RESET_FLAG_KEY,
			ENFORCE_TEMP_RESET_DEFAULT,
			{
				targetingKey: "nest-living-room",
				deviceId: "nest-living-room",
			},
		);
		expect(status).toEqual({
			flagKey: ENFORCE_TEMP_RESET_FLAG_KEY,
			enabled: false,
			configured: true,
			reason: "DISABLED",
			variant: "paused",
		});
	});

	it("returns enabled state when Flagship evaluates enforce_temp_reset to true", async () => {
		const getBooleanDetails = vi.fn<FlagshipBindingLike["getBooleanDetails"]>().mockResolvedValue({
			flagKey: ENFORCE_TEMP_RESET_FLAG_KEY,
			value: true,
			variant: "active",
			reason: "TARGETING_MATCH",
		});

		const status = await evaluateTempResetFlag({ getBooleanDetails });

		expect(getBooleanDetails).toHaveBeenCalledWith(
			ENFORCE_TEMP_RESET_FLAG_KEY,
			ENFORCE_TEMP_RESET_DEFAULT,
			undefined,
		);
		expect(status).toEqual({
			flagKey: ENFORCE_TEMP_RESET_FLAG_KEY,
			enabled: true,
			configured: true,
			reason: "TARGETING_MATCH",
			variant: "active",
		});
	});

	it("surfaces Flagship evaluation error metadata while preserving resolved value", async () => {
		const getBooleanDetails = vi.fn<FlagshipBindingLike["getBooleanDetails"]>().mockResolvedValue({
			flagKey: ENFORCE_TEMP_RESET_FLAG_KEY,
			value: true,
			reason: "ERROR",
			errorCode: "FLAG_NOT_FOUND",
			errorMessage: "Flag enforce_temp_reset was not found",
		});

		const status = await evaluateTempResetFlag({ getBooleanDetails }, { deviceId: "nest-1" });

		expect(status).toEqual({
			flagKey: ENFORCE_TEMP_RESET_FLAG_KEY,
			enabled: true,
			configured: true,
			reason: "ERROR",
			errorCode: "FLAG_NOT_FOUND",
			errorMessage: "Flag enforce_temp_reset was not found",
		});
	});

	it("falls back safely to default when Flagship throws unexpectedly", async () => {
		const getBooleanDetails = vi
			.fn<FlagshipBindingLike["getBooleanDetails"]>()
			.mockRejectedValue(new Error("binding transport failure"));

		const status = await evaluateTempResetFlag({ getBooleanDetails }, { deviceId: "nest-1" });

		expect(status).toEqual({
			flagKey: ENFORCE_TEMP_RESET_FLAG_KEY,
			enabled: ENFORCE_TEMP_RESET_DEFAULT,
			configured: true,
			reason: "ERROR",
			errorCode: "RUNTIME_ERROR",
			errorMessage: "binding transport failure",
		});
	});
});
