import { config } from "../config.ts";
import { toPublicCreator, type CreatorRow } from "../db/creators.ts";
import type { TeamRole } from "../db/team.ts";
import { sessionCookie } from "../lib/cookies.ts";
import type { AppContext } from "../types.ts";
import { createSession } from "./sessions.ts";

/** Who is signing in: the blog owner, or a team member of that blog. */
export type SignInIdentity = { kind: "owner" } | { kind: "member"; username: string; role: TeamRole; email: string };

/**
 * Opens a session, sets the session cookie and returns the body every sign-in
 * response shares.
 *
 * Registration and invitation acceptance call this too, so a new account is
 * signed in by the request that created it. Otherwise the panel would need a
 * follow-up login, and with Turnstile on, a second security check for it.
 */
export async function signIn(ctx: AppContext, creator: CreatorRow, identity: SignInIdentity) {
	const username = identity.kind === "owner" ? creator.username : identity.username;
	const session = await createSession(username, ctx.clientIp, ctx.req.headers.get("User-Agent") ?? undefined);
	ctx.header("Set-Cookie", sessionCookie(session.token, config.limits.sessionTtl));

	return {
		token: session.token,
		expiresAt: session.expiresAt,
		creator:
			identity.kind === "owner"
				? toPublicCreator(creator)
				: toPublicCreator(
						creator,
						{
							username: identity.username,
							role: identity.role,
							isOwner: false,
							canPublish: identity.role === "publisher",
							canEditAll: identity.role === "editor" || identity.role === "publisher",
						},
						identity.email,
					),
	};
}
