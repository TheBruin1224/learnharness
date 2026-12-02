/**
 * Skill-import parsing (custom segments, owner 2026-12-02): the pure half
 * of the 添加技能 dialog's file import. An AI-assistant SKILL.md carries a
 * YAML frontmatter block (name/description) the prompt system has no use
 * for — the compose pipeline wants the body alone, and the name field
 * doubles as the dialog's prefill. Pure string work, exported for tests;
 * the create route re-derives the filename from the name server-side
 * (the client never ships a path).
 */

/** Strip a leading `--- … ---` frontmatter block; pick up `name:` on the
 *  way. Tolerates \r\n and a missing closing fence (whole head = junk →
 *  body falls back to the original text). */
export function parseSkillImport(raw: string): { name: string; body: string } {
	const head = /^---[\t ]*\r?\n([\s\S]*?)\r?\n---[\t ]*(?:\r?\n|$)/.exec(raw);
	if (!head || head[1] === undefined) return { name: "", body: raw };
	const nameLine = head[1].split(/\r?\n/).find((line) => /^name:[\t ]*/.test(line));
	const name = nameLine?.replace(/^name:[\t ]*/, "").trim().replace(/^["']|["']$/g, "") ?? "";
	return { name, body: raw.slice(head[0].length).replace(/^\r?\n/, "") };
}

/** Max bytes for an imported file — the dialog reads client-side and the
 *  create route re-checks length; this bound keeps a mis-picked file from
 *  freezing the textarea (64 KiB, same cap as the route). */
export const SKILL_IMPORT_MAX_BYTES = 65536;

/** Re-exported so the dialog's import line stays single-sourced: the
 *  filename preview and the server's allocation share one slug rule. */
export { slugifySkillName } from "@/src/core";
