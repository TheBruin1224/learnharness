/**
 * The pure prompt-segment grammar (P2 reconciliation, 2026-09-19):
 * segment-path validation + the shared segment types, ZERO fs. Discovery
 * (reading the agent's prompt tree) lives in the agent layer
 * (src/agent/prompt-segments.ts — the canonical loader composeInstructions
 * composes through); the override-file CRUD lives in the store adapter
 * (src/store/prompt-overrides.ts). Both import THIS grammar so the
 * mirror-layout rules are defined exactly once.
 *
 * Path grammar: "system-prompt.md" (the shared base), "shared/<fragment>"
 * (sources v1: fragments composed by BOTH agents), "prober/<fragment>" /
 * "teacher/<fragment>" — where <fragment> is numeric-prefixed + .md
 * (e.g. 20-teaching.md). POSIX-relative, no traversal, no nesting.
 */

/** A prompt fragment: numeric order key + .md (e.g. 20-teaching.md). Nothing else loads. */
export const FRAGMENT_RE = /^\d+-[\w.-]+\.md$/;

/** Which agent's prompt directory to compose. */
/** Practice (2026-10-04): composes ONLY its own directory — no shared
 *  teaching base, no shared fragments (the doctrine contradicts the
 *  teaching philosophy; its 00-base.md plays the base role). */
export type PromptAgent = "prober" | "teacher" | "practice";

/** One segment of one agent's composed prompt. */
export interface PromptSegmentInfo {
	/** The override/store key — mirrors the source layout ("system-prompt.md",
	 *  "shared/05-learner-files.md", "teacher/20-teaching.md"). Stable across
	 *  agents: the base and shared/ fragments use the SAME path in both
	 *  agents' lists. */
	path: string;
	/** The source text (what the segment runs without an override). */
	sourceText: string;
	/** The user's override text, or null when no file exists on disk. */
	overrideText: string | null;
	/** Effective state: the settings switch AND the file both present. */
	enabled: boolean;
	/** True for segments BOTH agents compose — the base and shared/ fragments. */
	shared: boolean;
	/** True for user-authored segments ("skills", 2026-12-02): a file under
	 *  the override dir with no built-in source counterpart. There is no
	 *  default version to fall back to — the file IS the content, the
	 *  switch alone turns it on/off, and deleting it removes the skill. */
	custom?: boolean;
}

/** Validate a segment path against the mirror-layout rules (see module
 *  doc). Exported for the routes, which also check membership in the
 *  CURRENT source segment list. */
export function isValidSegmentPath(segmentPath: string): boolean {
	if (segmentPath === "system-prompt.md") return true;
	const m = /^(prober|teacher|practice|shared)\/([\w.-]+\.md)$/.exec(segmentPath);
	if (!m || m[2] === undefined) return false;
	return FRAGMENT_RE.test(m[2]);
}

/* ── Custom segments ("skills", owner 2026-12-02) ──────────────────────────
 * A skill is a user-authored fragment living under the override dir with
 * no built-in counterpart. It reuses the SAME path grammar as overrides
 * (numeric-prefixed .md — the regexes above, unchanged); only the naming
 * policy differs, and it lives here so client preview, the create route,
 * and the discovery all agree on it exactly once. Zero fs by the module
 * law — the routes wire these to the store and the record. */

/** Skill fragment names get a numeric slot from this range — well past the
 *  built-in numbering so a future built-in never collides with a skill. */
export const SKILL_PREFIX_FIRST = 90;
export const SKILL_PREFIX_LAST = 99;

/** Turn a free-form display name into the fragment's slug part: lowercase
 *  ASCII letters/digits/hyphens only (the FRAGMENT_RE grammar), runs of
 *  anything else collapsed to one hyphen. Empty result = caller falls
 *  back to a default slug; the route is the authority, this mirrors it. */
export function slugifySkillName(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[-_]+/, "")
		.slice(0, 40)
		.replace(/[-_]+$/, "");
}

/** The next free skill path for an agent, scanning the slot range upward:
 *  a slot is taken if ANY known path uses its numeric prefix (keeps the
 *  skills contiguous), then the exact file must be free too. Null = the
 *  range is exhausted — the create route answers 409, never a silent
 *  overwrite. `existing` = built-in segment paths ∪ override paths. */
export function nextSkillPath(existing: ReadonlySet<string>, agent: PromptAgent, slug: string): string | null {
	const usedPrefixes = new Set<number>();
	for (const p of existing) {
		const m = new RegExp(`^${agent}/(\\d+)-[\\w.-]+\\.md$`).exec(p);
		if (m && m[1] !== undefined) usedPrefixes.add(Number(m[1]));
	}
	for (let n = SKILL_PREFIX_FIRST; n <= SKILL_PREFIX_LAST; n++) {
		if (usedPrefixes.has(n)) continue;
		const candidate = `${agent}/${n}-${slug}.md`;
		if (!existing.has(candidate)) return candidate;
	}
	return null;
}
