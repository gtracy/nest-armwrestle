import pino from "pino";

export type LogContext = Record<string, unknown>;
export type AppLogger = pino.Logger;

function serializeLogObject(obj: object): string {
	try {
		return JSON.stringify(obj);
	} catch {
		return JSON.stringify({ msg: "Failed to serialize log object", raw: String(obj) });
	}
}

const rootLogger: AppLogger = pino({
	level: "info",
	base: {
		service: "nest-armwrestle",
	},
	browser: {
		asObject: true,
		serialize: true,
		write: {
			fatal(obj: object) {
				console.error(serializeLogObject(obj));
			},
			error(obj: object) {
				console.error(serializeLogObject(obj));
			},
			warn(obj: object) {
				console.warn(serializeLogObject(obj));
			},
			info(obj: object) {
				console.info(serializeLogObject(obj));
			},
			debug(obj: object) {
				console.debug(serializeLogObject(obj));
			},
			trace(obj: object) {
				console.debug(serializeLogObject(obj));
			},
		},
	},
});

export function createLogger(bindings?: LogContext): AppLogger {
	return rootLogger.child({
		service: "nest-armwrestle",
		...bindings,
	});
}
