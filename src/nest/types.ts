import { z } from "zod";

export const ThermostatModeSchema = z.enum(["HEAT", "COOL", "HEATCOOL", "OFF"]);
export type ThermostatMode = z.infer<typeof ThermostatModeSchema>;

export const ThermostatEcoModeSchema = z.enum(["OFF", "MANUAL_ECO"]);
export type ThermostatEcoMode = z.infer<typeof ThermostatEcoModeSchema>;

export const ThermostatTraitsSchema = z.object({
	"sdm.devices.traits.Info": z
		.object({
			customName: z.string().optional(),
		})
		.optional(),
	"sdm.devices.traits.Temperature": z
		.object({
			ambientTemperatureCelsius: z.number(),
		})
		.optional(),
	"sdm.devices.traits.Humidity": z
		.object({
			ambientHumidityPercent: z.number(),
		})
		.optional(),
	"sdm.devices.traits.ThermostatMode": z
		.object({
			mode: ThermostatModeSchema,
			availableModes: z.array(ThermostatModeSchema).optional(),
		})
		.optional(),
	"sdm.devices.traits.ThermostatEco": z
		.object({
			mode: ThermostatEcoModeSchema,
			heatCelsius: z.number().optional(),
			coolCelsius: z.number().optional(),
		})
		.optional(),
	"sdm.devices.traits.ThermostatTemperatureSetpoint": z
		.object({
			heatCelsius: z.number().optional(),
			coolCelsius: z.number().optional(),
		})
		.optional(),
	"sdm.devices.traits.ThermostatHvac": z
		.object({
			status: z.enum(["OFF", "HEATING", "COOLING"]).optional(),
		})
		.optional(),
});

export type ThermostatTraits = z.infer<typeof ThermostatTraitsSchema>;

export const SdmDeviceSchema = z.object({
	name: z.string().min(1),
	type: z.string(),
	traits: ThermostatTraitsSchema,
});
export type SdmDevice = z.infer<typeof SdmDeviceSchema>;

export const SdmListDevicesResponseSchema = z.object({
	devices: z.array(SdmDeviceSchema).optional().default([]),
});

const SDM_ID_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
const SDM_DEVICE_RESOURCE_NAME_PATTERN =
	/^enterprises\/([A-Za-z0-9_-]+)\/devices\/([A-Za-z0-9_-]+)$/;

export function isValidSdmDeviceId(deviceId: string): boolean {
	return SDM_ID_SEGMENT_PATTERN.test(deviceId);
}

export function parseSdmDeviceResourceName(
	resourceName: string,
): { projectId: string; deviceId: string } | null {
	const match = SDM_DEVICE_RESOURCE_NAME_PATTERN.exec(resourceName);
	if (!match?.[1] || !match[2]) {
		return null;
	}
	return { projectId: match[1], deviceId: match[2] };
}

export const SdmResourceUpdateEventSchema = z.object({
	eventId: z.string().min(1),
	timestamp: z.string().min(1),
	resourceUpdate: z
		.object({
			name: z
				.string()
				.regex(
					SDM_DEVICE_RESOURCE_NAME_PATTERN,
					"Resource name must match enterprises/<projectId>/devices/<deviceId>",
				),
			traits: ThermostatTraitsSchema.optional(),
		})
		.optional(),
	userId: z.string().optional(),
});
export type SdmResourceUpdateEvent = z.infer<typeof SdmResourceUpdateEventSchema>;

export const PubSubPushEnvelopeSchema = z.object({
	message: z.object({
		data: z.string().min(1),
		messageId: z.string().min(1),
		publishTime: z.string().optional(),
		attributes: z.record(z.string(), z.string()).optional(),
	}),
	subscription: z.string().optional(),
});
export type PubSubPushEnvelope = z.infer<typeof PubSubPushEnvelopeSchema>;

export interface ThermostatSnapshot {
	deviceName: string;
	deviceId: string;
	displayName: string;
	mode?: ThermostatMode;
	ecoMode?: ThermostatEcoMode;
	heatCelsius?: number;
	coolCelsius?: number;
	ambientCelsius?: number;
	timestamp: string;
}

export type SdmThermostatCommand =
	| {
			command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat";
			params: { heatCelsius: number };
	  }
	| {
			command: "sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange";
			params: { heatCelsius: number; coolCelsius: number };
	  };

/**
 * Extracts the bare device ID from a full SDM resource name:
 * `enterprises/<project-id>/devices/<device-id>` -> `<device-id>`
 */
export function extractDeviceId(resourceName: string): string {
	const parts = resourceName.split("/");
	return parts[parts.length - 1] ?? resourceName;
}

export function snapshotFromDevice(device: SdmDevice, timestamp: string): ThermostatSnapshot {
	const traits = device.traits;
	return {
		deviceName: device.name,
		deviceId: extractDeviceId(device.name),
		displayName: traits["sdm.devices.traits.Info"]?.customName || "Nest Thermostat",
		mode: traits["sdm.devices.traits.ThermostatMode"]?.mode,
		ecoMode: traits["sdm.devices.traits.ThermostatEco"]?.mode,
		heatCelsius: traits["sdm.devices.traits.ThermostatTemperatureSetpoint"]?.heatCelsius,
		coolCelsius: traits["sdm.devices.traits.ThermostatTemperatureSetpoint"]?.coolCelsius,
		ambientCelsius: traits["sdm.devices.traits.Temperature"]?.ambientTemperatureCelsius,
		timestamp,
	};
}
