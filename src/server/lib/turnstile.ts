import { config } from "../config.ts";
import { ApiError, ErrorCode } from "./errors.ts";
import { logger } from "./logger.ts";
import type { TurnstileAction } from "../../shared/turnstile.ts";

export { TURNSTILE_ACTIONS, type TurnstileAction } from "../../shared/turnstile.ts";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * Cloudflare's published test secrets. They always pass siteverify but report
 * a placeholder hostname and no action, so those two checks are skipped for
 * them. They never pass for a real site key, so this is not a bypass.
 */
const TEST_SECRETS = new Set(["1x0000000000000000000000000000000AA", "2x0000000000000000000000000000000AA", "3x0000000000000000000000000000000AA"]);

export type TurnstileResult = "valid" | "invalid" | "unavailable";

export interface TurnstileVerifier {
	verify(token: unknown, action: TurnstileAction, clientIp?: string): Promise<TurnstileResult>;
}

export class CloudflareTurnstile implements TurnstileVerifier {
	readonly #secretKey: string;
	readonly #hostname: string;
	readonly #fetch: typeof fetch;

	/**
	 * @param hostname The only hostname a token is accepted for. The panel is
	 * served on DOMAIN alone (custom domains reserve /panel), so a token solved
	 * on any other site that shares the site key is refused.
	 */
	constructor(secretKey: string, hostname: string, fetchImpl: typeof fetch = fetch) {
		this.#secretKey = secretKey;
		this.#hostname = hostname;
		this.#fetch = fetchImpl;
	}

	async verify(token: unknown, action: TurnstileAction, clientIp?: string): Promise<TurnstileResult> {
		if (typeof token !== "string" || token.length === 0 || token.length > 2048) return "invalid";

		const body = new URLSearchParams({ secret: this.#secretKey, response: token });
		if (clientIp) body.set("remoteip", clientIp);

		let response: Response;
		try {
			response = await this.#fetch(SITEVERIFY, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body,
				signal: AbortSignal.timeout(5_000),
			});
		} catch (err) {
			logger.warn("Turnstile verification is unavailable", { error: String(err) });
			return "unavailable";
		}

		if (!response.ok) {
			logger.warn("Turnstile siteverify returned an error", { status: response.status });
			return "unavailable";
		}

		let result: { success?: unknown; hostname?: unknown; action?: unknown };
		try {
			result = (await response.json()) as typeof result;
		} catch {
			return "unavailable";
		}

		if (result.success !== true) return "invalid";
		if (TEST_SECRETS.has(this.#secretKey)) return "valid";
		return result.hostname === this.#hostname && result.action === action ? "valid" : "invalid";
	}
}

function configuredVerifier(): TurnstileVerifier | null {
	if (!config.turnstile.enabled) return null;
	return new CloudflareTurnstile(config.turnstile.secretKey, new URL(config.server.domain).hostname);
}

let verifier: TurnstileVerifier | null = configuredVerifier();

/** Swaps the verifier, so tests can exercise the routes with Turnstile on. Pass `undefined` to restore the configured one. */
export function setTurnstileVerifier(value: TurnstileVerifier | null | undefined): void {
	verifier = value === undefined ? configuredVerifier() : value;
}

export function turnstileEnabled(): boolean {
	return verifier !== null;
}

/**
 * Throws unless the request carries a valid token for `action`. Does nothing
 * while Turnstile is not configured.
 *
 * Fails closed: when Cloudflare cannot be reached the request is refused with a
 * retryable error rather than let through, since an outage would otherwise
 * switch the protection off exactly when someone can cause one.
 */
export async function requireTurnstile(token: unknown, action: TurnstileAction, clientIp?: string): Promise<void> {
	if (verifier === null) return;
	const result = await verifier.verify(token, action, clientIp);
	if (result === "valid") return;
	throw new ApiError(result === "unavailable" ? ErrorCode.TURNSTILE_UNAVAILABLE : ErrorCode.TURNSTILE_INVALID);
}
