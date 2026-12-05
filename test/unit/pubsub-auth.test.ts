import { describe, expect, it, vi } from "vitest";
import {
	constantTimeEqual,
	decodePubSubEvent,
	verifyAdminRequest,
	verifyPubSubRequest,
} from "../../src/security/pubsub-auth.ts";

function toBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function encodeJsonBase64Url(obj: unknown): string {
	return toBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

function encodeUtf8Base64(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary);
}

async function generateRsaTestKey(kid: string) {
	const keyPair = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const publicJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
	return {
		privateKey: keyPair.privateKey,
		jwk: {
			...publicJwk,
			kid,
			alg: "RS256",
			use: "sig",
		},
	};
}

async function signJwt(
	privateKey: CryptoKey,
	header: Record<string, unknown>,
	payload: Record<string, unknown>,
): Promise<string> {
	const headerSegment = encodeJsonBase64Url(header);
	const payloadSegment = encodeJsonBase64Url(payload);
	const signingInput = new TextEncoder().encode(`${headerSegment}.${payloadSegment}`);
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, signingInput);
	const signatureSegment = toBase64Url(new Uint8Array(signature));
	return `${headerSegment}.${payloadSegment}.${signatureSegment}`;
}

describe("constantTimeEqual", () => {
	it("returns true for identical strings and false for differing strings", async () => {
		expect(await constantTimeEqual("secret-token-123", "secret-token-123")).toBe(true);
		expect(await constantTimeEqual("", "")).toBe(true);
		expect(await constantTimeEqual("secret-token-123", "secret-token-124")).toBe(false);
		expect(await constantTimeEqual("short", "much-longer-string")).toBe(false);
	});
});

describe("verifyAdminRequest", () => {
	it("accepts valid Authorization Bearer token and X-Admin-Token header", async () => {
		const bearerReq = new Request("https://example.com/status", {
			headers: { Authorization: "Bearer my-admin-secret" },
		});
		expect(await verifyAdminRequest(bearerReq, "my-admin-secret")).toBe(true);

		const headerReq = new Request("https://example.com/status", {
			headers: { "X-Admin-Token": "my-admin-secret" },
		});
		expect(await verifyAdminRequest(headerReq, "my-admin-secret")).toBe(true);
	});

	it("rejects missing, mismatched, or unconfigured admin tokens", async () => {
		const missingReq = new Request("https://example.com/status");
		expect(await verifyAdminRequest(missingReq, "my-admin-secret")).toBe(false);

		const wrongReq = new Request("https://example.com/status", {
			headers: { Authorization: "Bearer wrong-secret" },
		});
		expect(await verifyAdminRequest(wrongReq, "my-admin-secret")).toBe(false);

		const validHeaderReq = new Request("https://example.com/status", {
			headers: { Authorization: "Bearer my-admin-secret" },
		});
		expect(await verifyAdminRequest(validHeaderReq, undefined)).toBe(false);
		expect(await verifyAdminRequest(validHeaderReq, "   ")).toBe(false);
	});
});

describe("decodePubSubEvent", () => {
	it("decodes a valid base64-encoded SDM resource update event (including UTF-8)", () => {
		const payload = {
			eventId: "evt-123",
			timestamp: "2026-11-28T20:00:00Z",
			resourceUpdate: {
				name: "enterprises/proj-1/devices/dev-1",
				traits: {
					"sdm.devices.traits.Info": {
						customName: "Living Room — Main",
					},
					"sdm.devices.traits.ThermostatMode": {
						mode: "HEAT",
					},
					"sdm.devices.traits.ThermostatTemperatureSetpoint": {
						heatCelsius: 22.2222,
					},
				},
			},
		};

		const decoded = decodePubSubEvent({
			message: {
				data: encodeUtf8Base64(JSON.stringify(payload)),
				messageId: "msg-1",
			},
		});

		expect(decoded.eventId).toBe("evt-123");
		expect(decoded.resourceUpdate?.name).toBe("enterprises/proj-1/devices/dev-1");
		expect(decoded.resourceUpdate?.traits?.["sdm.devices.traits.Info"]?.customName).toBe(
			"Living Room — Main",
		);
	});

	it("throws on invalid base64 data", () => {
		expect(() =>
			decodePubSubEvent({
				message: {
					data: "%%%not-valid-base64%%%",
					messageId: "msg-bad-b64",
				},
			}),
		).toThrow();
	});

	it("throws on JSON that does not match SdmResourceUpdateEventSchema", () => {
		expect(() =>
			decodePubSubEvent({
				message: {
					data: encodeUtf8Base64(JSON.stringify({ wrong: "shape" })),
					messageId: "msg-bad-schema",
				},
			}),
		).toThrow();
	});

	it("throws on malformed or path-traversal resourceUpdate.name", () => {
		for (const badName of [
			"thermo-1",
			"enterprises/proj-1/devices/dev-1?foo=bar",
			"enterprises/proj-1/devices/../other",
			"enterprises/proj-1/devices/dev-1#frag",
		]) {
			expect(() =>
				decodePubSubEvent({
					message: {
						data: encodeUtf8Base64(
							JSON.stringify({
								eventId: "evt-bad-name",
								timestamp: "2026-11-28T20:00:00Z",
								resourceUpdate: { name: badName },
							}),
						),
						messageId: "msg-bad-name",
					},
				}),
			).toThrow();
		}
	});
});

describe("verifyPubSubRequest", () => {
	const nowSeconds = 1_800_000_000;
	const expectedAudience = "https://nest-armwrestle.example.com/webhooks/pubsub";
	const expectedEmail = "pubsub-invoker@my-gcp-project.iam.gserviceaccount.com";

	it("fails closed when no auth config is set", async () => {
		const req = new Request(expectedAudience, { method: "POST" });
		const result = await verifyPubSubRequest(req, {});
		expect(result).toEqual({ ok: false, reason: "auth_not_configured" });
	});

	it("fails closed when OIDC configuration is partial (missing audience or email)", async () => {
		const req = new Request(expectedAudience, {
			method: "POST",
			headers: { Authorization: "Bearer some.jwt.token" },
		});
		expect(await verifyPubSubRequest(req, { expectedAudience })).toEqual({
			ok: false,
			reason: "incomplete_oidc_config",
		});
		expect(await verifyPubSubRequest(req, { expectedServiceAccountEmail: expectedEmail })).toEqual({
			ok: false,
			reason: "incomplete_oidc_config",
		});
	});

	it("verifies a real RS256 OIDC JWT signed with Web Crypto against mocked Google JWKS", async () => {
		const { privateKey, jwk } = await generateRsaTestKey("test-key-1");
		const jwt = await signJwt(
			privateKey,
			{ alg: "RS256", typ: "JWT", kid: "test-key-1" },
			{
				iss: "https://accounts.google.com",
				aud: expectedAudience,
				exp: nowSeconds + 300,
				email: expectedEmail,
				email_verified: true,
			},
		);

		const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
			new Response(JSON.stringify({ keys: [jwk] }), {
				status: 200,
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": "public, max-age=300",
				},
			}),
		);

		const req = new Request(expectedAudience, {
			method: "POST",
			headers: { Authorization: `Bearer ${jwt}` },
		});

		const result = await verifyPubSubRequest(req, {
			expectedAudience,
			expectedServiceAccountEmail: expectedEmail,
			fetchFn,
			nowSeconds,
		});

		expect(result).toEqual({
			ok: true,
			method: "oidc",
			email: expectedEmail,
		});
		expect(fetchFn).toHaveBeenCalledTimes(1);
	});

	it("rejects expired JWT, wrong aud, wrong iss, wrong email, and tampered signature", async () => {
		const { privateKey, jwk } = await generateRsaTestKey("test-key-2");
		const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
			return new Response(JSON.stringify({ keys: [jwk] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});

		const baseClaims = {
			iss: "https://accounts.google.com",
			aud: expectedAudience,
			exp: nowSeconds + 300,
			email: expectedEmail,
			email_verified: true,
		};

		const baseConfig = {
			expectedAudience,
			expectedServiceAccountEmail: expectedEmail,
			fetchFn,
			nowSeconds,
		};

		// Expired JWT
		const expiredJwt = await signJwt(
			privateKey,
			{ alg: "RS256", kid: "test-key-2" },
			{ ...baseClaims, exp: nowSeconds - 10 },
		);
		expect(
			await verifyPubSubRequest(
				new Request(expectedAudience, { headers: { Authorization: `Bearer ${expiredJwt}` } }),
				baseConfig,
			),
		).toEqual({ ok: false, reason: "jwt_expired" });

		// Wrong audience
		const wrongAudJwt = await signJwt(
			privateKey,
			{ alg: "RS256", kid: "test-key-2" },
			{ ...baseClaims, aud: "https://other.example.com/webhooks/pubsub" },
		);
		expect(
			await verifyPubSubRequest(
				new Request(expectedAudience, { headers: { Authorization: `Bearer ${wrongAudJwt}` } }),
				baseConfig,
			),
		).toEqual({ ok: false, reason: "invalid_jwt_audience" });

		// Wrong issuer
		const wrongIssJwt = await signJwt(
			privateKey,
			{ alg: "RS256", kid: "test-key-2" },
			{ ...baseClaims, iss: "https://evil.example.com" },
		);
		expect(
			await verifyPubSubRequest(
				new Request(expectedAudience, { headers: { Authorization: `Bearer ${wrongIssJwt}` } }),
				baseConfig,
			),
		).toEqual({ ok: false, reason: "invalid_jwt_issuer" });

		// Wrong email
		const wrongEmailJwt = await signJwt(
			privateKey,
			{ alg: "RS256", kid: "test-key-2" },
			{ ...baseClaims, email: "other@my-gcp-project.iam.gserviceaccount.com" },
		);
		expect(
			await verifyPubSubRequest(
				new Request(expectedAudience, { headers: { Authorization: `Bearer ${wrongEmailJwt}` } }),
				baseConfig,
			),
		).toEqual({ ok: false, reason: "invalid_jwt_email" });

		// Unverified email
		const unverifiedEmailJwt = await signJwt(
			privateKey,
			{ alg: "RS256", kid: "test-key-2" },
			{ ...baseClaims, email_verified: false },
		);
		expect(
			await verifyPubSubRequest(
				new Request(expectedAudience, {
					headers: { Authorization: `Bearer ${unverifiedEmailJwt}` },
				}),
				baseConfig,
			),
		).toEqual({ ok: false, reason: "invalid_jwt_email" });

		// Tampered signature
		const validJwt = await signJwt(privateKey, { alg: "RS256", kid: "test-key-2" }, baseClaims);
		const [h, p, s] = validJwt.split(".");
		const tamperedSig = `${s?.slice(0, -2)}${s?.endsWith("AA") ? "BB" : "AA"}`;
		const tamperedJwt = `${h}.${p}.${tamperedSig}`;
		expect(
			await verifyPubSubRequest(
				new Request(expectedAudience, { headers: { Authorization: `Bearer ${tamperedJwt}` } }),
				baseConfig,
			),
		).toEqual({ ok: false, reason: "invalid_jwt_signature" });
	});

	it("supports shared token via X-PubSub-Token header and ?token= query param", async () => {
		const headerReq = new Request(expectedAudience, {
			method: "POST",
			headers: { "X-PubSub-Token": "super-secret" },
		});
		expect(await verifyPubSubRequest(headerReq, { sharedToken: "super-secret" })).toEqual({
			ok: true,
			method: "shared_token",
		});

		const queryReq = new Request(`${expectedAudience}?token=super-secret`, {
			method: "POST",
		});
		expect(await verifyPubSubRequest(queryReq, { sharedToken: "super-secret" })).toEqual({
			ok: true,
			method: "shared_token",
		});

		const wrongReq = new Request(expectedAudience, {
			method: "POST",
			headers: { "X-PubSub-Token": "wrong-token" },
		});
		expect(await verifyPubSubRequest(wrongReq, { sharedToken: "super-secret" })).toEqual({
			ok: false,
			reason: "invalid_shared_token",
		});

		const missingReq = new Request(expectedAudience, { method: "POST" });
		expect(await verifyPubSubRequest(missingReq, { sharedToken: "super-secret" })).toEqual({
			ok: false,
			reason: "missing_shared_token",
		});
	});

	it("requires both OIDC JWT and shared token when both are configured", async () => {
		const { privateKey, jwk } = await generateRsaTestKey("test-key-3");
		const jwt = await signJwt(
			privateKey,
			{ alg: "RS256", kid: "test-key-3" },
			{
				iss: "accounts.google.com",
				aud: expectedAudience,
				exp: nowSeconds + 300,
				email: expectedEmail,
				email_verified: true,
			},
		);

		const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
			new Response(JSON.stringify({ keys: [jwk] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);

		const bothReq = new Request(expectedAudience, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${jwt}`,
				"X-PubSub-Token": "combo-secret",
			},
		});
		expect(
			await verifyPubSubRequest(bothReq, {
				expectedAudience,
				expectedServiceAccountEmail: expectedEmail,
				sharedToken: "combo-secret",
				fetchFn,
				nowSeconds,
			}),
		).toEqual({
			ok: true,
			method: "oidc_and_shared_token",
			email: expectedEmail,
		});

		const missingSharedReq = new Request(expectedAudience, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${jwt}`,
			},
		});
		expect(
			await verifyPubSubRequest(missingSharedReq, {
				expectedAudience,
				expectedServiceAccountEmail: expectedEmail,
				sharedToken: "combo-secret",
				fetchFn,
				nowSeconds,
			}),
		).toEqual({
			ok: false,
			reason: "missing_shared_token",
		});
	});
});
