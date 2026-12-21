import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { findCreator, insertCreator } from "../src/server/db/creators.ts";
import { sql } from "../src/server/db/index.ts";
import { migrate } from "../src/server/db/migrate.ts";
import { createTeamInvite, findTeamMember } from "../src/server/db/team.ts";
import { createApp } from "../src/server/index.ts";
import { ErrorCode } from "../src/server/lib/errors.ts";
import { CloudflareTurnstile, setTurnstileVerifier, type TurnstileAction, type TurnstileResult } from "../src/server/lib/turnstile.ts";

const OWNER = "turnstile-owner";
const NEW_OWNER = "turnstile-new";
const MEMBER = "turnstile-member";
const SUSPENDED = "turnstile-suspended";
const PASSWORD = "Correct-Horse-Battery-Staple-42!";

/** Records each call and answers with whatever `answer` currently says. */
function fakeVerifier(answer: () => TurnstileResult = () => "valid") {
	const calls: { token: unknown; action: TurnstileAction; clientIp?: string }[] = [];
	return {
		calls,
		verifier: {
			async verify(token: unknown, action: TurnstileAction, clientIp?: string): Promise<TurnstileResult> {
				calls.push({ token, action, clientIp });
				return typeof token === "string" && token.length > 0 ? answer() : "invalid";
			},
		},
	};
}

function post(path: string, body: Record<string, unknown>): Request {
	return new Request(`http://localhost:3000${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function envelope(response: Response) {
	return (await response.json()) as { error: number; info: string; data?: Record<string, unknown> };
}

async function createOwner(username: string, suspended = false): Promise<void> {
	await insertCreator({
		username,
		password: await Bun.password.hash(PASSWORD, { algorithm: "argon2id" }),
		email: `${username}@example.com`,
		title: "Turnstile Blog",
		description: "A sufficiently complete description for the Turnstile tests.",
		author: "Turnstile Owner",
		category: "Technology",
		language: "en",
		theme: "light",
	});
	if (suspended) await sql`UPDATE creators SET suspended_at = ${new Date().toISOString()} WHERE username = ${username}`;
}

const registration = {
	username: NEW_OWNER,
	password: PASSWORD,
	email: "turnstile-new@example.com",
	title: "Brand New Blog",
	description: "A sufficiently complete description for a brand new blog.",
	author: "New Author",
	category: "Technology",
	language: "en",
	theme: "light",
};

async function cleanup(): Promise<void> {
	const names = [OWNER, NEW_OWNER, MEMBER, SUSPENDED];
	await sql`DELETE FROM sessions WHERE username IN ${sql(names)}`;
	await sql`DELETE FROM team_members WHERE username IN ${sql(names)}`;
	await sql`DELETE FROM team_invites WHERE blog_username IN ${sql(names)}`;
	await sql`DELETE FROM creators WHERE username IN ${sql(names)}`;
}

beforeAll(async () => {
	await migrate();
	await cleanup();
	await createOwner(OWNER);
	await createOwner(SUSPENDED, true);
});

afterEach(() => setTurnstileVerifier(undefined));
afterAll(cleanup);

describe("CloudflareTurnstile", () => {
	const SECRET = "real-secret";
	const HOST = "blog.example.com";

	function siteverify(reply: Record<string, unknown> | Error, status = 200) {
		const sent: URLSearchParams[] = [];
		const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
			sent.push(new URLSearchParams(init?.body as URLSearchParams));
			if (reply instanceof Error) throw reply;
			return new Response(JSON.stringify(reply), { status });
		}) as typeof fetch;
		return { sent, impl };
	}

	test("accepts a token solved for this hostname and action, and sends the secret and client IP", async () => {
		const { sent, impl } = siteverify({ success: true, hostname: HOST, action: "login" });
		const result = await new CloudflareTurnstile(SECRET, HOST, impl).verify("token", "login", "203.0.113.9");
		expect(result).toBe("valid");
		expect(sent[0]?.get("secret")).toBe(SECRET);
		expect(sent[0]?.get("response")).toBe("token");
		expect(sent[0]?.get("remoteip")).toBe("203.0.113.9");
	});

	test("refuses a token solved for another form", async () => {
		const { impl } = siteverify({ success: true, hostname: HOST, action: "password_reset" });
		expect(await new CloudflareTurnstile(SECRET, HOST, impl).verify("token", "login")).toBe("invalid");
	});

	test("refuses a token solved on another site that shares the site key", async () => {
		const { impl } = siteverify({ success: true, hostname: "evil.example", action: "login" });
		expect(await new CloudflareTurnstile(SECRET, HOST, impl).verify("token", "login")).toBe("invalid");
	});

	test("refuses what Cloudflare rejects", async () => {
		const { impl } = siteverify({ success: false, "error-codes": ["timeout-or-duplicate"] });
		expect(await new CloudflareTurnstile(SECRET, HOST, impl).verify("token", "login")).toBe("invalid");
	});

	test("refuses missing, non-string and oversized tokens without asking Cloudflare", async () => {
		const { sent, impl } = siteverify({ success: true, hostname: HOST, action: "login" });
		const turnstile = new CloudflareTurnstile(SECRET, HOST, impl);
		for (const token of [undefined, null, "", 42, { token: "x" }, "x".repeat(2049)]) {
			expect(await turnstile.verify(token, "login")).toBe("invalid");
		}
		expect(sent).toHaveLength(0);
	});

	test("reports Cloudflare being unreachable or failing as unavailable, never valid", async () => {
		expect(await new CloudflareTurnstile(SECRET, HOST, siteverify(new Error("ECONNREFUSED")).impl).verify("t", "login")).toBe("unavailable");
		expect(await new CloudflareTurnstile(SECRET, HOST, siteverify({}, 500).impl).verify("t", "login")).toBe("unavailable");
	});

	test("skips the hostname and action checks only for Cloudflare's test secrets", async () => {
		const { impl } = siteverify({ success: true, hostname: "example.com", action: "" });
		expect(await new CloudflareTurnstile("1x0000000000000000000000000000000AA", HOST, impl).verify("t", "login")).toBe("valid");
		expect(await new CloudflareTurnstile(SECRET, HOST, impl).verify("t", "login")).toBe("invalid");
	});
});

describe("public config", () => {
	test("reports no site key while Turnstile is off", async () => {
		const body = await envelope(await createApp().handle(new Request("http://localhost:3000/api/v1/config")));
		expect(body.data?.turnstileSiteKey).toBeNull();
	});
});

describe("sign-in", () => {
	test("is refused without a token, before the password is looked at", async () => {
		const { calls, verifier } = fakeVerifier();
		setTurnstileVerifier(verifier);
		const response = await createApp().handle(post("/api/v1/auth/login", { username: OWNER, password: PASSWORD }));
		expect(response.status).toBe(403);
		expect((await envelope(response)).error).toBe(ErrorCode.TURNSTILE_INVALID);
		expect(response.headers.get("Set-Cookie")).toBeNull();
		expect(calls[0]?.action).toBe("login");
	});

	test("is refused with a retryable error when Cloudflare is unreachable", async () => {
		setTurnstileVerifier(fakeVerifier(() => "unavailable").verifier);
		const response = await createApp().handle(post("/api/v1/auth/login", { username: OWNER, password: PASSWORD, turnstileToken: "t" }));
		expect(response.status).toBe(503);
		expect((await envelope(response)).error).toBe(ErrorCode.TURNSTILE_UNAVAILABLE);
	});

	test("succeeds with a valid token", async () => {
		setTurnstileVerifier(fakeVerifier().verifier);
		const response = await createApp().handle(post("/api/v1/auth/login", { username: OWNER, password: PASSWORD, turnstileToken: "t" }));
		const body = await envelope(response);
		expect(body.error).toBe(0);
		expect(body.data?.token).toBeString();
		expect(response.headers.get("Set-Cookie")).toContain("bloggy_session=");
	});

	test("needs no token while Turnstile is off", async () => {
		const response = await createApp().handle(post("/api/v1/auth/login", { username: OWNER, password: PASSWORD }));
		expect((await envelope(response)).error).toBe(0);
	});
});

describe("registration", () => {
	test("does not reveal whether a username is taken without a token", async () => {
		const { calls, verifier } = fakeVerifier();
		setTurnstileVerifier(verifier);
		const response = await createApp().handle(post("/api/v1/auth/register", { ...registration, username: OWNER }));
		expect((await envelope(response)).error).toBe(ErrorCode.TURNSTILE_INVALID);
		expect(calls[0]?.action).toBe("register");
	});

	test("does not spend the token on input that fails the format checks", async () => {
		const { calls, verifier } = fakeVerifier();
		setTurnstileVerifier(verifier);
		const response = await createApp().handle(post("/api/v1/auth/register", { ...registration, username: "X", turnstileToken: "t" }));
		expect((await envelope(response)).error).toBe(ErrorCode.INVALID_USERNAME);
		expect(calls).toHaveLength(0);
	});

	test("signs the new owner in, so the panel needs no second check", async () => {
		setTurnstileVerifier(fakeVerifier().verifier);
		const response = await createApp().handle(post("/api/v1/auth/register", { ...registration, turnstileToken: "t" }));
		const body = await envelope(response);
		expect(response.status).toBe(201);
		expect(body.data?.emailConfirmationRequired).toBe(false);
		expect(body.data?.token).toBeString();
		expect((body.data?.creator as { username: string }).username).toBe(NEW_OWNER);
		expect(response.headers.get("Set-Cookie")).toContain("bloggy_session=");

		const me = await createApp().handle(new Request("http://localhost:3000/api/v1/auth/me", { headers: { Authorization: `Bearer ${body.data?.token}` } }));
		expect((await envelope(me)).error).toBe(0);
	});
});

describe("invitation acceptance", () => {
	test("signs the new member in with their own role", async () => {
		const { token } = await createTeamInvite(OWNER, "turnstile-member@example.com", "editor");
		const response = await createApp().handle(post("/api/v1/team/invitations/accept", { token, username: MEMBER, password: PASSWORD }));
		const body = await envelope(response);
		expect(response.status).toBe(201);
		expect(body.data?.blogUsername).toBe(OWNER);
		expect(body.data?.token).toBeString();
		const creator = body.data?.creator as { username: string; email: string; membership: { username: string; role: string; isOwner: boolean } };
		expect(creator.username).toBe(OWNER);
		expect(creator.email).toBe("turnstile-member@example.com");
		expect(creator.membership).toMatchObject({ username: MEMBER, role: "editor", isOwner: false });
	});

	test("is refused for a suspended blog, before any account is created", async () => {
		const { token } = await createTeamInvite(SUSPENDED, "late@example.com", "writer");
		const response = await createApp().handle(post("/api/v1/team/invitations/accept", { token, username: "turnstile-late", password: PASSWORD }));
		expect((await envelope(response)).error).toBe(ErrorCode.INVITE_INVALID);
		expect(await findTeamMember("turnstile-late")).toBeNull();
		expect(await findCreator(SUSPENDED)).not.toBeNull();
	});
});
