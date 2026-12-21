/**
 * The Turnstile action each protected form declares. The server only accepts a
 * token solved for the action it expects, so a token solved on the password
 * reset form cannot be spent on a sign-in attempt.
 */
export const TURNSTILE_ACTIONS = {
	login: "login",
	register: "register",
	passwordReset: "password_reset",
	emailConfirmation: "email_confirmation",
} as const;

export type TurnstileAction = (typeof TURNSTILE_ACTIONS)[keyof typeof TURNSTILE_ACTIONS];
