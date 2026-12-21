import { instanceConfig } from "./constants.ts";
import { el } from "./ui.ts";
import { TURNSTILE_ACTIONS, type TurnstileAction } from "../shared/turnstile.ts";

export { TURNSTILE_ACTIONS };

interface TurnstileApi {
	render(element: HTMLElement, options: Record<string, unknown>): string | undefined;
	reset(widgetId: string): void;
	remove(widgetId: string): void;
}

const UNAVAILABLE = "The security check could not load. Refresh the page and try again.";

export class TurnstileError extends Error {
	constructor(message = UNAVAILABLE) {
		super(message);
		this.name = "TurnstileError";
	}
}

let script: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
	if (script) return script;
	script = new Promise<TurnstileApi>((resolve, reject) => {
		const node = document.createElement("script");
		node.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
		node.async = true;
		node.onload = () => {
			const api = (window as Window & { turnstile?: TurnstileApi }).turnstile;
			if (api) resolve(api);
			else reject(new TurnstileError());
		};
		node.onerror = () => reject(new TurnstileError());
		document.head.append(node);
	}).catch((err: unknown) => {
		// Let a later form retry, e.g. after a network blip.
		script = null;
		throw err;
	});
	return script;
}

/**
 * The panel has no "view left" hook, so widgets whose form was replaced are
 * removed the next time a widget is created. Turnstile otherwise keeps a timer
 * running for each one.
 */
const live = new Set<TurnstileWidget>();

function sweep(): void {
	for (const widget of live) if (!widget.element.isConnected) widget.destroy();
}

export class TurnstileWidget {
	readonly element: HTMLDivElement = el("div", { class: "turnstile-widget" }, "Loading security check…");
	#api: TurnstileApi | null = null;
	#id: string | null = null;
	#value = "";
	#failed = false;
	#ready: Promise<boolean> | null = null;
	#waiting: { resolve: (value: string) => void; reject: (error: Error) => void } | null = null;
	#destroyed = false;

	constructor(
		private readonly siteKey: string,
		private readonly action: TurnstileAction,
	) {
		sweep();
		live.add(this);
	}

	/** Renders the widget. Call once the element is in the document. */
	mount(): void {
		if (this.#destroyed || this.#ready || !this.element.isConnected) return;
		this.#ready = loadTurnstile()
			.then((api) => {
				if (this.#destroyed || !this.element.isConnected) return false;
				this.#api = api;
				this.element.replaceChildren();
				this.#id =
					api.render(this.element, {
						sitekey: this.siteKey,
						action: this.action,
						size: "flexible",
						callback: (token: string) => {
							this.#value = token;
							this.#failed = false;
							this.#waiting?.resolve(token);
							this.#waiting = null;
						},
						"expired-callback": () => {
							this.#value = "";
						},
						"error-callback": () => {
							this.#value = "";
							this.#failed = true;
							this.#waiting?.reject(new TurnstileError("The security check failed. Please try again."));
							this.#waiting = null;
							// Handled here, so Turnstile does not also throw.
							return true;
						},
					}) ?? null;
				return this.#id !== null;
			})
			.catch(() => {
				if (!this.#destroyed) this.element.textContent = UNAVAILABLE;
				return false;
			});
	}

	/** Resolves with a token, waiting for the visitor to finish the check if they have not yet. */
	async token(): Promise<string> {
		if (!this.#ready) this.mount();
		if (!this.#ready || !(await this.#ready) || this.#destroyed) throw new TurnstileError();
		if (this.#failed) {
			this.reset();
			throw new TurnstileError("The security check failed. Please try again.");
		}
		if (this.#value) return this.#value;
		return new Promise<string>((resolve, reject) => {
			this.#waiting = { resolve, reject };
		});
	}

	/** Tokens are single-use: call after every submission the server has seen. */
	reset(): void {
		if (this.#destroyed) return;
		this.#value = "";
		this.#failed = false;
		if (this.#api && this.#id) this.#api.reset(this.#id);
	}

	destroy(): void {
		if (this.#destroyed) return;
		this.#destroyed = true;
		live.delete(this);
		this.#waiting?.reject(new TurnstileError());
		this.#waiting = null;
		if (this.#api && this.#id) this.#api.remove(this.#id);
		this.#id = null;
	}
}

export interface TurnstileField {
	/** Place this in the form. Empty and hidden while Turnstile is off. */
	readonly element: HTMLElement;
	/** The token to send, or undefined while Turnstile is off. */
	token(): Promise<string | undefined>;
	reset(): void;
}

/**
 * A security check for one form, or an inert placeholder when this instance
 * has Turnstile switched off. Callers do not need to tell the two apart.
 */
export function turnstileField(action: TurnstileAction): TurnstileField {
	const siteKey = instanceConfig().turnstileSiteKey;
	if (!siteKey) {
		const element = el("div");
		element.hidden = true;
		return { element, token: async () => undefined, reset: () => {} };
	}

	const widget = new TurnstileWidget(siteKey, action);
	// Mount once the view has been rendered into the document.
	requestAnimationFrame(() => widget.mount());
	return { element: widget.element, token: () => widget.token(), reset: () => widget.reset() };
}
