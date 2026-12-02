/**
 * POST /api/settings/prompts/custom — create a custom prompt segment (a
 * "skill", owner 2026-12-02): the in-app add entry the segment system
 * never had. Built-ins compose from src/agent/prompts and accept exactly
 * one override each; a skill is a user-authored fragment with no source
 * counterpart, so it needs its own create flow (the text PUT/DELETE
 * route then handles edits and removal like any override).
 *
 *   POST body {agent, name, text}
 *     → 200 {path, enabled: true} — file written, switch turned ON.
 *     → 400 invalid agent / name / text · 409 skill slots exhausted.
 *
 * Creation ENABLES the skill in the same operation (the caller's intent
 * when adding one is to use it — a created-but-off skill would look like
 * a silently broken button). The switch lands after the file: a crash
 * between the two leaves "off + file", a valid state, never an orphan.
 * Slot allocation and the slug live in the pure core grammar (one
 * definition shared with the client's filename preview); the route is
 * the write authority — client-computed paths are never trusted.
 */

import {
	nextSkillPath,
	slugifySkillName,
} from "@/src/core";
import {
	allSegmentPaths,
	promptOverrides,
	readSettingsRecord,
	writeSettingsRecord,
} from "@/src/server";

export const dynamic = "force-dynamic";

const AGENTS: ReadonlySet<string> = new Set(["prober", "teacher", "practice"]);
const MAX_SKILL_CHARS = 65536;

export async function POST(request: Request) {
	const body = (await request.json().catch(() => null)) as
		| { agent?: unknown; name?: unknown; text?: unknown }
		| null;
	if (!body || typeof body.agent !== "string" || !AGENTS.has(body.agent)) {
		return Response.json({ error: "agent must be prober, teacher, or practice" }, { status: 400 });
	}
	if (typeof body.name !== "string" || typeof body.text !== "string") {
		return Response.json({ error: "body must be {agent, name, text}" }, { status: 400 });
	}
	const text = body.text;
	if (text.trim().length === 0) {
		return Response.json({ error: "text must not be empty" }, { status: 400 });
	}
	if (text.length > MAX_SKILL_CHARS) {
		return Response.json({ error: `text exceeds ${MAX_SKILL_CHARS} characters` }, { status: 400 });
	}
	const agent = body.agent as "prober" | "teacher" | "practice";
	const slug = slugifySkillName(body.name) || "skill";
	const existing = new Set([...allSegmentPaths(), ...promptOverrides.listOverrides()]);
	const path = nextSkillPath(existing, agent, slug);
	if (path === null) {
		return Response.json({ error: `no free skill slots for ${agent} (90–99 all used)` }, { status: 409 });
	}
	promptOverrides.writeOverride(path, text);
	// Enable AFTER the file write (crash order: "off + file" is valid, the
	// reverse orphans an ON the heal would then strip on the next write).
	// First boot (no settings.json yet) bootstraps a minimal record — the
	// sanitizer fills the schema defaults; a created skill must not depend
	// on a settings write having happened first.
	const record = readSettingsRecord();
	const prompts = { ...(record?.agent?.prompts ?? {}) };
	prompts[path] = true;
	writeSettingsRecord(record ? { ...record, agent: { ...record.agent, prompts } } : { agent: { prompts } });
	return Response.json({ path, enabled: true });
}
