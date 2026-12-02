/**
 * Tests for custom prompt segments — "skills" (owner 2026-12-02): the
 * in-app 添加技能 flow. Covers the pure grammar (slug + slot allocation),
 * discovery (an override-dir file with no built-in counterpart lists as
 * custom; a BUILT-IN's override never does), the composed view (custom
 * flag, append-after-shared order, switch-only enabling), allSegmentPaths
 * membership (text PUT + switch-heal recognize skills), and the route
 * contract (POST create writes + enables; PUT edits; DELETE removes and
 * clears the switch).
 *
 * Same isolation law as prompt-overrides.test.ts: LH_DATA_DIR pins at
 * module load, this file OWNS its temp dir, and the REAL repo
 * data/prompts is only ever touched read-only (survival snapshot).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

// ── the seam, BEFORE any config-loading import ──────────────────────────────
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-prompt-skills-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { PROMPTS_OVERRIDE_DIR } = await import("../config.ts");
const {
	allSegmentPaths,
	effectivePromptSegments,
	listCustomSegments,
} = await import("../src/agent/prompt-segments.ts");
const {
	nextSkillPath,
	slugifySkillName,
	SKILL_PREFIX_FIRST,
	SKILL_PREFIX_LAST,
} = await import("../src/core/prompt-segments.ts");
const { promptOverrides } = await import("../src/store/prompt-overrides.ts");
const { POST: postCustom } = await import("../app/api/settings/prompts/custom/route.ts");
const { PUT: putPromptText, DELETE: deletePromptText } = await import("../app/api/settings/prompts/[...segment]/route.ts");
const { PUT: putSettingsSection } = await import("../app/api/settings/[section]/route.ts");
const { readSettingsRecord } = await import("../src/server/index.ts");
const teacherAgent = await import("../src/agent/teacher-agent.ts");

/** The REAL repo prompts dir this suite must never touch (read-only). */
const REPO_PROMPTS = path.resolve(import.meta.dirname, "../data/prompts");

function snapshotDir(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	const out: string[] = [];
	const walk = (rel: string) => {
		for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const child = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(child);
			else out.push(`${child}|${fs.statSync(path.join(dir, child)).size}`);
		}
	};
	walk("");
	return out;
}
const repoPromptsBefore = snapshotDir(REPO_PROMPTS);

function jsonRequest(body: unknown): Request {
	return new Request("http://localhost/api", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function createSkill(body: unknown): Promise<{ status: number; json: { path?: string; enabled?: boolean; error?: string } }> {
	const res = await postCustom(jsonRequest(body));
	return { status: res.status, json: await res.json() as typeof res extends never ? never : { path?: string; enabled?: boolean; error?: string } };
}

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
	assert.deepEqual(snapshotDir(REPO_PROMPTS), repoPromptsBefore, "the REAL data/prompts must survive the suite untouched");
});

describe("skill slug + slot grammar (pure)", () => {
	it("slugifies display names to the fragment grammar", () => {
		assert.equal(slugifySkillName("Teaching Style"), "teaching-style");
		assert.equal(slugifySkillName("  --weird__name--  "), "weird__name");
		assert.equal(slugifySkillName("教学方法"), "", "non-ASCII strips away; caller falls back");
		assert.equal(slugifySkillName("a".repeat(100)).length <= 40, true, "length capped");
	});

	it("allocates slots from the 90 range, skipping used prefixes, and exhausts", () => {
		assert.equal(SKILL_PREFIX_FIRST, 90);
		assert.equal(nextSkillPath(new Set(), "teacher", "alpha"), "teacher/90-alpha.md");
		const one = new Set(["teacher/90-alpha.md"]);
		assert.equal(nextSkillPath(one, "teacher", "beta"), "teacher/91-beta.md");
		assert.equal(nextSkillPath(one, "prober", "beta"), "prober/90-beta.md", "slots are per-agent");
		const builtins = new Set(["teacher/05-method.md", "teacher/20-teaching.md", "shared/10-voice.md"]);
		assert.equal(nextSkillPath(builtins, "teacher", "x"), "teacher/90-x.md", "built-in numbers never collide");
		const all = new Set(Array.from({ length: 10 }, (_, i) => `teacher/${90 + i}-used.md`));
		assert.equal(nextSkillPath(all, "teacher", "y"), null, "exhausted range = null, never overwrite");
		const slotNeighbor = new Set(["teacher/90-a.md", "teacher/92-c.md"]);
		assert.equal(nextSkillPath(slotNeighbor, "teacher", "b"), "teacher/91-b.md", "the first FREE slot fills the gap");
	});
});

describe("custom segment discovery + view", () => {
	it("a created skill appears in the view and composes; a built-in override never lists as custom", async () => {
		const created = await createSkill({ agent: "teacher", name: "Teaching Style", text: "## 技能规则\n\n永远用反例引入新概念。" });
		assert.equal(created.status, 200);
		assert.equal(created.json.path, "teacher/90-teaching-style.md");
		assert.equal(created.json.enabled, true);
		assert.equal(fs.existsSync(path.join(PROMPTS_OVERRIDE_DIR, "teacher", "90-teaching-style.md")), true);
		// Creation enabled the switch in the record.
		assert.equal(readSettingsRecord()?.agent?.prompts?.["teacher/90-teaching-style.md"], true);

		// An override of a BUILT-IN is not a skill.
		promptOverrides.writeOverride("teacher/20-teaching.md", "my override");
		const customs = listCustomSegments("teacher").map((s) => s.path);
		assert.deepEqual(customs, ["teacher/90-teaching-style.md"]);
		assert.equal(listCustomSegments("prober").length, 0);

		// The view carries the skill AFTER the built-in assembly, flagged custom.
		const switches = readSettingsRecord()?.agent?.prompts ?? {};
		const view = effectivePromptSegments("teacher", switches);
		const last = view.at(-1)!;
		assert.equal(last.path, "teacher/90-teaching-style.md");
		assert.equal(last.custom, true);
		assert.equal(last.sourceText, "");
		assert.equal(last.enabled, true);
		assert.equal(last.shared, false);
		const sharedIdx = view.findIndex((s) => s.path.startsWith("shared/"));
		const skillIdx = view.length - 1;
		assert.equal(skillIdx > sharedIdx, true, "skills append after the shared appendix");

		// allSegmentPaths admits the skill → text PUT validates.
		assert.equal(new Set(allSegmentPaths()).has("teacher/90-teaching-style.md"), true);
		const putRes = await putPromptText(new Request("http://localhost/api", {
			method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "修订后的技能规则。" }),
		}) as unknown as Parameters<typeof putPromptText>[0], { params: Promise.resolve({ segment: ["teacher", "90-teaching-style.md"] }) });
		assert.equal(putRes.status, 200);
		assert.equal(promptOverrides.readOverride("teacher/90-teaching-style.md"), "修订后的技能规则。");

		// Composition: the enabled skill's text rides the teacher prompt.
		const composed = teacherAgent.composeInstructions("teacher", switches);
		assert.equal(composed.includes("修订后的技能规则。"), true);
	});

	it("an OFF skill stays out of the composition but keeps its file", async () => {
		const record = readSettingsRecord()!;
		// Section-scoped write: the BODY is the complete desired agent section
		// (route contract), not the whole record.
		const agentWithoutSkill = { ...record.agent, prompts: { ...record.agent?.prompts } };
		delete agentWithoutSkill.prompts["teacher/90-teaching-style.md"];
		await putSettingsSection(new Request("http://localhost/api", {
			method: "PUT", headers: { "content-type": "application/json" },
			body: JSON.stringify(agentWithoutSkill),
		}) as unknown as Parameters<typeof putSettingsSection>[0], { params: Promise.resolve({ section: "agent" }) });
		assert.equal(fs.existsSync(path.join(PROMPTS_OVERRIDE_DIR, "teacher", "90-teaching-style.md")), true, "OFF keeps the file");
		const composed = teacherAgent.composeInstructions("teacher", readSettingsRecord()?.agent?.prompts ?? {});
		assert.equal(composed.includes("修订后的技能规则。"), false);
		// The heal must NOT strip an ON skill that still has its file.
		const agentOn = { ...readSettingsRecord()!.agent, prompts: { "teacher/90-teaching-style.md": true } };
		const healedRes = await putSettingsSection(new Request("http://localhost/api", {
			method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(agentOn),
		}) as unknown as Parameters<typeof putSettingsSection>[0], { params: Promise.resolve({ section: "agent" }) });
		assert.equal(healedRes.status, 200);
		assert.equal(readSettingsRecord()?.agent?.prompts?.["teacher/90-teaching-style.md"], true, "an alive ON survives the heal");
	});
});

describe("create route contract", () => {
	it("rejects invalid agent, empty text, and oversized text", async () => {
		assert.equal((await createSkill({ agent: "shared", name: "x", text: "hi" })).status, 400);
		assert.equal((await createSkill({ agent: "teacher", name: "x", text: "   " })).status, 400);
		assert.equal((await createSkill({ agent: "teacher", name: "x", text: "a".repeat(65537) })).status, 400);
	});

	it("allocates the next free slot and falls back to the default slug", async () => {
		const second = await createSkill({ agent: "teacher", name: "教学方法", text: "第二条技能。" });
		assert.equal(second.status, 200);
		assert.equal(second.json.path, "teacher/91-skill.md", "non-ASCII name falls back to the default slug");
		const prober = await createSkill({ agent: "prober", name: "probe-style", text: "探测技能。" });
		assert.equal(prober.json.path, "prober/90-probe-style.md");
	});
});

describe("delete removes a skill entirely", () => {
	it("DELETE clears the switch and unlinks the file", async () => {
		const delRes = await deletePromptText(new Request("http://localhost/api", { method: "DELETE" }) as unknown as Parameters<typeof deletePromptText>[0], { params: Promise.resolve({ segment: ["prober", "90-probe-style.md"] }) });
		assert.equal(delRes.status, 200);
		assert.equal(fs.existsSync(path.join(PROMPTS_OVERRIDE_DIR, "prober", "90-probe-style.md")), false);
		assert.equal(readSettingsRecord()?.agent?.prompts?.["prober/90-probe-style.md"], undefined, "switch cleared with the file");
	});
});
