import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { migrate } from "../src/server/db/migrate.ts";
import { createApp } from "../src/server/index.ts";
import { Levels, logger } from "../src/server/lib/logger.ts";

beforeAll(async () => {
	await migrate();
});

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});

/** Sends one request and returns its status with every line the request logger wrote. */
async function request(path: string, init: RequestInit = {}) {
	const lines: Array<{ level: number; message: string }> = [];
	const spy = spyOn(logger, "log").mockImplementation((level: number, message: string) => {
		lines.push({ level, message });
	});
	spies.push(spy);
	const response = await createApp().handle(new Request(`http://localhost:3000${path}`, init));
	spy.mockRestore();
	return { status: response.status, lines };
}

describe("request logging", () => {
	test("logs a scanner probe as the 404 it was answered with, not a server error", async () => {
		const { status, lines } = await request("/.env");
		expect(status).toBe(404);
		expect(lines.some((line) => line.message.includes(" - 404 - "))).toBe(true);
		expect(lines.some((line) => line.message.includes(" - 500 - "))).toBe(false);
		expect(lines.some((line) => line.level === Levels.ERROR)).toBe(false);
	});

	test("logs a rejected API token as 401", async () => {
		const { status, lines } = await request("/api/v1/auth/me", { headers: { Authorization: "Bearer not-a-real-token" } });
		expect(status).toBe(401);
		expect(lines.some((line) => line.message.includes(" - 401 - "))).toBe(true);
		expect(lines.some((line) => line.level === Levels.ERROR)).toBe(false);
	});

	test("keeps the API error body the panel relies on", async () => {
		const response = await createApp().handle(new Request("http://localhost:3000/api/v1/auth/me"));
		const body = (await response.json()) as { error: unknown; info: unknown };
		expect(response.status).toBe(401);
		expect(typeof body.error).toBe("number");
		expect(typeof body.info).toBe("string");
	});
});
