import { describe, expect, test } from "bun:test";
import type { CreatorRow } from "../src/server/db/creators.ts";
import { renderCreatorPage, renderMainPage } from "../src/server/ssr/pages.ts";
import { BIMI_LOGO_ASSET, BLOG_CSS_ASSET, BLOG_JS_ASSET, LOGO_PNG_ASSET, LOGO_SVG_ASSET, PUBLIC_ASSETS } from "../src/server/lib/public-assets.ts";
import { createApp } from "../src/server/index.ts";

function creator(overrides: Partial<CreatorRow> = {}): CreatorRow {
	return {
		username: "alice",
		password: "hash",
		email: "alice@example.com",
		email_verified_at: "2026-01-01T00:00:00.000Z",
		totp_secret: null,
		backup_codes: null,
		title: "Alice builds things",
		description: "Practical notes about software, teams, and thoughtful products.",
		author: "Alice Example",
		category: "Technology",
		language: "en",
		social: null,
		theme: "light",
		theme_colors: null,
		avatar_type: null,
		created_at: "2026-01-01T00:00:00.000Z",
		accessed_at: "2026-01-01T00:00:00.000Z",
		is_admin: 0,
		suspended_at: null,
		...overrides,
	};
}

describe("public homepage", () => {
	test("offers sign in and registration from the homepage", () => {
		const html = renderMainPage([creator()], ["Technology"]);
		expect(html).toContain('href="/panel">Sign in</a>');
		expect(html).toContain('href="/panel/register">Create account</a>');
		expect(html).toContain('href="/panel/register">Create your blog');
	});

	test("shows the creator's blog and panel instead when signed in", () => {
		const html = renderMainPage([creator()], ["Technology"], undefined, { username: "alice" });
		expect(html).toContain('href="/creator/alice">My blog</a>');
		expect(html).toContain('href="/panel">Open panel</a>');
		expect(html).toContain('href="/panel">Go to your panel');
		expect(html).not.toContain(">Sign in</a>");
		expect(html).not.toContain("Create account");
		expect(html).not.toContain("Create your blog");
	});

	test("renders shareable topic filters and marks the active topic", () => {
		const html = renderMainPage([creator()], ["Art and Design", "Technology"], "Technology");
		expect(html).toContain("/?topic=Art%20and%20Design");
		expect(html).toContain('class="topic-pill active" href="/?topic=Technology" aria-current="page"');
		expect(html).toContain("Technology blogs · Bloggy");
	});

	test("does not add account actions to creator pages", () => {
		const html = renderCreatorPage(creator(), []);
		expect(html).not.toContain('href="/panel"');
		expect(html).not.toContain('href="/panel/register"');
	});

	test("allows creator websites to receive Bloggy referral traffic", () => {
		const html = renderCreatorPage(creator({ social: JSON.stringify({ website: "https://alice.example.com" }) }), []);
		expect(html).toContain('rel="me noopener"');
		expect(html).not.toContain("noreferrer");
	});

	test("references content-fingerprinted assets", () => {
		const homepage = renderMainPage([creator()], ["Technology"]);
		const listing = renderCreatorPage(creator(), [], {}, { page: 1, total: 2, perPage: 1 });

		expect(homepage).toContain(`href="${BLOG_CSS_ASSET.path}"`);
		expect(homepage).toContain(`src="${LOGO_SVG_ASSET.path}"`);
		expect(homepage).toContain(`${LOGO_PNG_ASSET.path}`);
		expect(listing).toContain(`src="${BLOG_JS_ASSET.path}"`);
		expect(homepage).not.toContain('href="/assets/blog.css"');
	});

	test("caches fingerprinted assets immutably and revalidates legacy aliases", async () => {
		const app = createApp();
		for (const asset of PUBLIC_ASSETS) {
			const immutable = await app.handle(new Request(`http://localhost:3000${asset.path}`));
			expect(immutable.status).toBe(200);
			expect(immutable.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
			expect(immutable.headers.get("ETag")).toBe(asset.etag);

			const revalidated = await app.handle(new Request(`http://localhost:3000${asset.legacyPath}`, { headers: { "If-None-Match": asset.etag } }));
			expect(revalidated.status).toBe(304);
			expect(revalidated.headers.get("Cache-Control")).toBe("no-cache");
		}
	});

	test("serves the BIMI logo at a fixed path in the SVG Tiny PS profile", async () => {
		const app = createApp();
		const response = await app.handle(new Request("http://localhost:3000/bimi.svg"));
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
		expect(response.headers.get("Cache-Control")).toBe("no-cache");

		const svg = await response.text();
		const root = svg.slice(0, svg.indexOf(">") + 1);
		expect(root).toContain('version="1.2"');
		expect(root).toContain('baseProfile="tiny-ps"');
		expect(root).toContain('viewBox="0 0 24 24"');
		// The profile forbids these on the root element.
		expect(root).not.toMatch(/\s(x|y|width|height)=/);
		expect(svg).toContain("<title>Bloggy</title>");
		// Nothing the profile forbids anywhere in the file.
		expect(svg).not.toMatch(/<(script|image|a|foreignObject|style)\b|\son[a-z]+=|href=/i);
		// Mail clients crop the logo themselves, so the background must fill the square.
		expect(svg).toContain('<rect width="24" height="24" fill="#4f46e5"/>');
		expect(new TextEncoder().encode(svg).byteLength).toBeLessThan(32_768);

		const revalidated = await app.handle(new Request("http://localhost:3000/bimi.svg", { headers: { "If-None-Match": BIMI_LOGO_ASSET.etag } }));
		expect(revalidated.status).toBe(304);
	});
});
