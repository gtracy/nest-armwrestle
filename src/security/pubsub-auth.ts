import { type AppLogger, createLogger } from "../lib/logger.ts";
import {
	type PubSubPushEnvelope,
	type SdmResourceUpdateEvent,
	SdmResourceUpdateEventSchema,
} from "../nest/types.ts";

const DEFAULT_GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const VALID_GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const DEFAULT_JWKS_TTL_MS = 5 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 30;

export interface PubSubAuthConfig {
	expectedAudience?: string;
	expectedServiceAccountEmail?: string;
	sharedToken?: string;
	jwksUrl?: string;
	fetchFn?: typeof fetch;
	nowSeconds?: number;
}

export type AuthResult =
	| {
			ok: true;
			method: "oidc" | "shared_token" | "oidc_and_shared_token";
			email?: string;
	  }
	| {
			ok: false;
			reason: string;
	  };

interface GoogleJwk extends JsonWebKey {
	kid?: string;
	alg?: string;
	use?: string;
}

interface JwksResponse {
	keys?: GoogleJwk[];
}

interface CachedJwks {
	keys: GoogleJwk[];
	expiresAtMs: number;
}

interface JwtHeader {
	alg?: unknown;
	kid?: unknown;
	typ?: unknown;
}

interface JwtPayload {
	iss?: unknown;
	aud?: unknown;
	exp?: unknown;
	nbf?: unknown;
	email?: unknown;
	email_verified?: unknown;
	sub?: unknown;
}

const defaultFetchFn: typeof fetch = (input, init) => globalThis.fetch(input, init);
const jwksCacheByFetch = new WeakMap<typeof fetch, Map<string, CachedJwks>>();

function getJwksCacheForFetch(fetchFn: typeof fetch): Map<string, CachedJwks> {
	let cache = jwksCacheByFetch.get(fetchFn);
	if (!cache) {
		cache = new Map<string, CachedJwks>();
		jwksCacheByFetch.set(fetchFn, cache);
	}
	return cache;
}

function parseCacheControlMaxAgeMs(header: string | null): number {
	if (!header) {
		return DEFAULT_JWKS_TTL_MS;
	}
	const match = /max-age=(\d+)/i.exec(header);
	if (!match?.[1]) {
		return DEFAULT_JWKS_TTL_MS;
	}
	const seconds = Number(match[1]);
	if (!Number.isFinite(seconds) || seconds <= 0) {
		return DEFAULT_JWKS_TTL_MS;
	}
	return seconds * 1000;
}

function decodeBase64ToBytes(base64: string): Uint8Array {
	const cleaned = base64.replace(/\s+/g, "");
	if (cleaned.length === 0 || cleaned.length % 4 === 1) {
		throw new Error("Invalid base64 length");
	}
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
		throw new Error("Invalid base64 characters");
	}
	const binary = atob(cleaned);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

function decodeBase64UrlToBytes(base64Url: string): Uint8Array {
	if (base64Url.length === 0 || !/^[A-Za-z0-9_-]+$/.test(base64Url)) {
		throw new Error("Invalid base64url segment");
	}
	const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
	const paddingNeeded = (4 - (base64.length % 4)) % 4;
	return decodeBase64ToBytes(base64 + "=".repeat(paddingNeeded));
}

function decodeJwtJsonPart<T>(segment: string): T {
	const bytes = decodeBase64UrlToBytes(segment);
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
	const parsed: unknown = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("JWT segment must be a JSON object");
	}
	return parsed as T;
}

async function fetchGoogleJwks(
	jwksUrl: string,
	fetchFn: typeof fetch,
	bypassCache: boolean,
	logger: AppLogger,
): Promise<GoogleJwk[]> {
	const cache = getJwksCacheForFetch(fetchFn);
	const nowMs = Date.now();
	if (!bypassCache) {
		const cached = cache.get(jwksUrl);
		if (cached && cached.expiresAtMs > nowMs) {
			return cached.keys;
		}
	}

	let response: Response;
	try {
		response = await fetchFn(jwksUrl, {
			method: "GET",
			headers: { Accept: "application/json" },
		});
	} catch (err) {
		logger.error({ err, jwksUrl }, "Network error fetching Google JWKS");
		throw err;
	}

	if (!response.ok) {
		logger.error(
			{ jwksUrl, status: response.status },
			"Failed to fetch Google JWKS: non-2xx status",
		);
		throw new Error(`JWKS fetch failed with status ${response.status}`);
	}

	const data = (await response.json()) as JwksResponse;
	const keys = Array.isArray(data.keys) ? data.keys : [];
	const ttlMs = parseCacheControlMaxAgeMs(response.headers.get("Cache-Control"));
	cache.set(jwksUrl, {
		keys,
		expiresAtMs: nowMs + ttlMs,
	});
	return keys;
}

async function findJwkByKid(
	kid: string,
	jwksUrl: string,
	fetchFn: typeof fetch,
	logger: AppLogger,
): Promise<GoogleJwk | null> {
	const keys = await fetchGoogleJwks(jwksUrl, fetchFn, false, logger);
	const match = keys.find((k) => k.kid === kid && k.kty === "RSA");
	if (match) {
		return match;
	}

	// Re-fetch once in case Google rotated signing keys.
	const refreshedKeys = await fetchGoogleJwks(jwksUrl, fetchFn, true, logger);
	return refreshedKeys.find((k) => k.kid === kid && k.kty === "RSA") ?? null;
}

function extractBearerToken(request: Request): string | null {
	const authHeader = request.headers.get("Authorization");
	if (!authHeader) {
		return null;
	}
	const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
	return match?.[1] ?? null;
}

function extractSharedToken(request: Request): string | null {
	const headerToken = request.headers.get("X-PubSub-Token");
	if (headerToken && headerToken.length > 0) {
		return headerToken;
	}
	try {
		const url = new URL(request.url);
		const queryToken = url.searchParams.get("token");
		return queryToken && queryToken.length > 0 ? queryToken : null;
	} catch {
		return null;
	}
}

function matchesAudience(aud: unknown, expectedAudience: string): boolean {
	if (typeof aud === "string") {
		return aud === expectedAudience;
	}
	if (Array.isArray(aud)) {
		return aud.some((entry) => entry === expectedAudience);
	}
	return false;
}

/**
 * Constant-time string comparison using SHA-256 digests so neither string length
 * nor early character mismatch leaks timing information.
 */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
	const encoder = new TextEncoder();
	const [hashA, hashB] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(a)),
		crypto.subtle.digest("SHA-256", encoder.encode(b)),
	]);
	const bytesA = new Uint8Array(hashA);
	const bytesB = new Uint8Array(hashB);

	let diff = 0;
	for (let i = 0; i < bytesA.length; i++) {
		diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
	}
	return diff === 0;
}

export async function verifyPubSubRequest(
	request: Request,
	config: PubSubAuthConfig,
	logger?: AppLogger,
): Promise<AuthResult> {
	const log = logger ?? createLogger({ component: "pubsub-auth" });
	const expectedAudience = config.expectedAudience?.trim() || undefined;
	const expectedEmail = config.expectedServiceAccountEmail?.trim() || undefined;
	const sharedToken = config.sharedToken?.trim() || undefined;

	const hasPartialOidcConfig = Boolean(expectedAudience) !== Boolean(expectedEmail);
	if (hasPartialOidcConfig) {
		log.error(
			{},
			"Partial Pub/Sub OIDC configuration (both audience and service account email are required); failing closed",
		);
		return { ok: false, reason: "incomplete_oidc_config" };
	}

	const hasOidcConfig = Boolean(expectedAudience && expectedEmail);
	const hasSharedTokenConfig = Boolean(sharedToken);

	if (!hasOidcConfig && !hasSharedTokenConfig) {
		log.error({}, "Pub/Sub authentication is not configured; failing closed");
		return { ok: false, reason: "auth_not_configured" };
	}

	if (hasSharedTokenConfig && sharedToken) {
		const candidate = extractSharedToken(request);
		if (!candidate) {
			return { ok: false, reason: "missing_shared_token" };
		}
		const tokenMatches = await constantTimeEqual(candidate, sharedToken);
		if (!tokenMatches) {
			return { ok: false, reason: "invalid_shared_token" };
		}
	}

	if (!hasOidcConfig) {
		return { ok: true, method: "shared_token" };
	}

	const jwt = extractBearerToken(request);
	if (!jwt) {
		return { ok: false, reason: "missing_bearer_token" };
	}

	const parts = jwt.split(".");
	if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
		return { ok: false, reason: "malformed_jwt" };
	}

	const [headerSegment, payloadSegment, signatureSegment] = parts;

	let header: JwtHeader;
	let payload: JwtPayload;
	let signatureBytes: Uint8Array;
	try {
		header = decodeJwtJsonPart<JwtHeader>(headerSegment);
		payload = decodeJwtJsonPart<JwtPayload>(payloadSegment);
		signatureBytes = decodeBase64UrlToBytes(signatureSegment);
	} catch (err) {
		log.warn({ err }, "Failed to decode Pub/Sub OIDC JWT segments");
		return { ok: false, reason: "malformed_jwt" };
	}

	if (header.alg !== "RS256") {
		return { ok: false, reason: "unsupported_jwt_alg" };
	}
	if (typeof header.kid !== "string" || header.kid.length === 0) {
		return { ok: false, reason: "missing_jwt_kid" };
	}

	if (typeof payload.iss !== "string" || !VALID_GOOGLE_ISSUERS.has(payload.iss)) {
		return { ok: false, reason: "invalid_jwt_issuer" };
	}

	const nowSeconds = config.nowSeconds ?? Math.floor(Date.now() / 1000);
	if (
		typeof payload.exp !== "number" ||
		!Number.isFinite(payload.exp) ||
		nowSeconds >= payload.exp
	) {
		return { ok: false, reason: "jwt_expired" };
	}

	if (
		typeof payload.nbf === "number" &&
		Number.isFinite(payload.nbf) &&
		nowSeconds + CLOCK_SKEW_SECONDS < payload.nbf
	) {
		return { ok: false, reason: "jwt_not_yet_valid" };
	}

	if (expectedAudience && !matchesAudience(payload.aud, expectedAudience)) {
		return { ok: false, reason: "invalid_jwt_audience" };
	}

	if (expectedEmail) {
		if (payload.email !== expectedEmail || payload.email_verified !== true) {
			return { ok: false, reason: "invalid_jwt_email" };
		}
	}

	const jwksUrl = config.jwksUrl ?? DEFAULT_GOOGLE_JWKS_URL;
	const fetchFn = config.fetchFn ?? defaultFetchFn;

	let jwk: GoogleJwk | null;
	try {
		jwk = await findJwkByKid(header.kid, jwksUrl, fetchFn, log);
	} catch (err) {
		log.error({ err, jwksUrl, kid: header.kid }, "Error resolving Google JWKS key");
		return { ok: false, reason: "jwks_fetch_failed" };
	}

	if (!jwk) {
		return { ok: false, reason: "unknown_jwt_kid" };
	}

	try {
		const cryptoKey = await crypto.subtle.importKey(
			"jwk",
			jwk,
			{
				name: "RSASSA-PKCS1-v1_5",
				hash: "SHA-256",
			},
			false,
			["verify"],
		);
		const signingInput = new TextEncoder().encode(`${headerSegment}.${payloadSegment}`);
		const isValid = await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			cryptoKey,
			signatureBytes,
			signingInput,
		);
		if (!isValid) {
			return { ok: false, reason: "invalid_jwt_signature" };
		}
	} catch (err) {
		log.error({ err, kid: header.kid }, "Web Crypto JWT signature verification error");
		return { ok: false, reason: "signature_verification_error" };
	}

	return {
		ok: true,
		method: hasSharedTokenConfig ? "oidc_and_shared_token" : "oidc",
		email: typeof payload.email === "string" ? payload.email : undefined,
	};
}

export async function verifyAdminRequest(
	request: Request,
	expectedToken: string | undefined,
): Promise<boolean> {
	const trimmedExpected = expectedToken?.trim();
	if (!trimmedExpected) {
		return false;
	}

	const bearer = extractBearerToken(request);
	const headerToken = request.headers.get("X-Admin-Token");
	const candidate = bearer ?? (headerToken && headerToken.length > 0 ? headerToken : null);
	if (!candidate) {
		return false;
	}

	return constantTimeEqual(candidate, trimmedExpected);
}

export function decodePubSubEvent(envelope: PubSubPushEnvelope): SdmResourceUpdateEvent {
	const bytes = decodeBase64ToBytes(envelope.message.data);
	const decodedText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
	const parsed: unknown = JSON.parse(decodedText);
	return SdmResourceUpdateEventSchema.parse(parsed);
}
