import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { invalidInputResult, questionResult, serverExecute } from "./tool-execute.ts";
import {
	askInputSchema,
	askOptionProblems,
	explainInputBase,
	explainInputObject,
	explainInputProblems,
	parseOptionsIfString,
	probeQuizInputSchema,
	quizInputObject,
	quizInputProblems,
} from "../core/question-core.ts";
import { filterEnabledTools, type EnabledTools } from "../core/pending.ts";
import type { AdvanceMode, QuizFrequency } from "../core/settings.ts";
import {
	chapterEndProblem,
	FINISH_CHAPTER_TOOL,
	manualAdvanceProblem,
	ONE_POSE_PER_TURN_LINE,
	quizMeArmed,
	scanTeachingCadence,
} from "../core/teaching-cadence.ts";
import type { JobRecord } from "../core/contracts.ts";
import type { JobStore } from "../core/ports.ts";
import { jobTools, type DemoInput, type PdfInput, type ResearchInput, type VisualInput } from "./tools/jobs.ts";
import { planTools, type PlanToolContext } from "./tools/plan.ts";
import { probeDoneTool, type ProbeDoneContext } from "./tools/probe.ts";
import { proberGraphTools } from "./tools/graph.ts";
import { readTool } from "./tools/read.ts";
import { lsTool } from "./tools/ls.ts";
import { findTool } from "./tools/find.ts";
import { grepTool } from "./tools/grep.ts";
import { createShowImageTool } from "./tools/show-image.ts";
import { healToolRecord } from "./tools/heal.ts";
import type { GraphStore } from "../core/ports.ts";

export { jobTools };
export type { ProbeDoneContext } from "./tools/probe.ts";

/**
 * The agent-split tool composition (docs/archive/probe-teach-split.md §1): the
 * PROBER and the TEACHER are different agents with different tool sets.
 * The question tools share a NAME but are genuinely DIFFERENT tools —
 * the prober's quiz has NO nodeId field at all (its declaration is built
 * from quizInputBase; the model's schema never mentions nodeId), the
 * teacher's carries the validated position field.
 *
 * - Question tools (quiz / ask_user_question): CLIENT-ANSWERED. Their
 *   execute validates the authoring refinements (the cross-field rules no
 *   schema carries — quizInputProblems / askOptionProblems; a failure
 *   throws ToolInputError, which pi's loop converts to an error tool
 *   result the model retries on), then returns the synthetic
 *   "question posed" placeholder (questionResult: terminate: true — the
 *   turn ends; the call streams to the browser in `input-available`
 *   state; the learner answers in the dock; the client grades and sends
 *   the verdict with addToolOutput). Input schemas live in
 *   core/question-core. Question tools opt into SEQUENTIAL execution so
 *   parallel calls resolve in the model's call order (the dock's subject
 *   can never flip mid-turn).
 * - probe_done (src/agent/tools/probe.ts): SERVER-SIDE seam tool.
 * - planTools (src/agent/tools/plan.ts): SERVER-SIDE — author-once
 *   plan_init. Teacher only.
 * - jobTools (src/agent/tools/jobs.ts): SERVER-EXECUTED dispatch. Teacher
 *   only.
 */

/** GLM wobble guard (owner-approved, 2026-09-26): models sometimes emit
 *  `options` as a JSON-encoded string instead of an array; pi runs this
 *  BEFORE schema validation, so a double-encoded call lands instead of
 *  bouncing back as a validation error + wasted retry turn. NOTE: pi
 *  persists the tool call with its RAW arguments — the client coerces
 *  again in normalizeOptions (question-core), the same parseOptionsIfString.
 *  Anything unparseable passes through untouched: validation then reports
 *  honestly and the agent retries with a real error to learn from. */
function prepareQuestionArguments<T extends object>(args: unknown): T {
	if (args && typeof args === "object" && !Array.isArray(args)) {
		const o = args as { options?: unknown };
		if (typeof o.options === "string") {
			const parsed = parseOptionsIfString(o.options);
			if (parsed !== o.options) return { ...o, options: parsed } as T;
		}
		return o as T;
	}
	return args as T;
}

const optionLetterDescription = "When single-select options are lettered, the result’s `optionOrder` maps each displayed letter to its one-based position in your original `options` array, and each selected answer includes its displayed `letter`.";

export const askUserQuestionTool: AgentTool<typeof askInputSchema> = {
	name: "ask_user_question",
	label: "ask_user_question",
	description:
		"Ask the learner a single question. NOT graded — there is no correct answer. " +
		"Use when requirements are ambiguous, preferences are needed, a decision would materially affect the lesson, " +
		"or you need an open-ended response. " + optionLetterDescription,
	parameters: askInputSchema,
	prepareArguments: prepareQuestionArguments,
	executionMode: "sequential",
	execute: async (_toolCallId, input) => {
		const problems = askOptionProblems(input.options ?? []);
		if (problems.length > 0) return invalidInputResult("ask_user_question", problems);
		return questionResult();
	},
};

// ─── the question tools ───────────────────────────────────────────────────────
//
// MECHANICAL DESCRIPTIONS ONLY (owner 2026-10-03): a tool's description
// carries what the tool DOES and how its fields work — nothing about what
// the questions should BE. The craft (option-building, free-recall
// grading, question roles) lives in the system prompt — a single-sourced
// chunk both agents compose (prompts/shared/20-question-tools.md and the
// teacher's question fragments), reversing the 2026-09-27 placement now
// that the question family has grown (predict/check roles, future
// quiz variants): duplicates stay honest by sharing SCHEMA ATOMS
// (question-core) + PROMPT CHUNKS, and each tool declares only its
// mechanical delta.
//
// ONE sanctioned exception (owner, 2026-10-12): each quiz tool's
// description ends with a COMPLETE example call — compact, phase-correct
// (probe carries no phase metadata; quiz leads with type+nodeId), doubling
// as the JSON-escaping exemplar (LaTeX backslashes double inside JSON
// strings). Placement ruling: WITH THE TOOL, beside its exact schema — a
// shared-prompt example is phase-ambiguous (the models fumbled exactly
// these metadata fields), per-agent prompt copies would drift. Serialized
// from ONE canonical body so the variants cannot disagree; craft doctrine
// stays in the prompts.

/** The canonical example body (owner-approved content, 2026-10-12): a
 *  compact applied question whose fields exercise the escaping hazards —
 *  braced commands (\frac, \cos), inline and display math, newlines —
 *  while doubling as an exemplar of good craft: uniform options, stable
 *  values, reasoning (explanation) committed before correctAnswer.
 *  JSON.stringify renders the wire text, so the escaping the model sees
 *  is by construction the correct one. Exported for the description pins. */
export const quizExampleBody = {
	question: "A signal is $y=\\sin(2x)$ and $\\frac{dx}{dt}=3$. What is $\\frac{dy}{dt}$?",
	options: [
		{ label: "$6\\cos(2x)$", value: "a" },
		{ label: "$2\\cos(2x)$", value: "b" },
		{ label: "$3\\cos(2x)$", value: "c" },
	],
	explanation:
		"The phase changes twice as fast as $x$; multiply by the sine's slope:\n$$\n\\frac{dy}{dt}=\\cos(2x)\\cdot2\\cdot3=6\\cos(2x)\n$$",
	correctAnswer: "a",
};

/** The quiz mechanics every variant shares; `delta` appends the variant's
 *  own fields (its NAME among them — the probe-phase tools self-reference
 *  as probe/recall, owner 2026-10-09). All mechanics, zero doctrine — plus
 *  the one sanctioned example (above). */
function quizDescription(delta: { name: "quiz" | "probe"; nodeId: boolean; types: boolean }): string {
	const base =
		"Ask the learner a GRADED question with a known correct answer, then instantly grade and give feedback. " +
		"Unlike ask_user_question (which collects preferences/decisions with no right answer), " +
		delta.name +
		" always has a " +
		"correct answer supplied by you, marks the learner's selection right/wrong, reveals the correct answer, and " +
		"can show an explanation. Options-only: single-select or multi-select, plus an automatic 'I don't know' " +
		"choice so the learner can signal a genuine gap instead of guessing. An always-present optional thinking " +
		"field lets the learner attach his reasoning to ANY answer; it reaches you only when non-empty. " +
		"No free-text answers — for non-graded questions use ask_user_question instead. " +
		optionLetterDescription + " " +
		(delta.types
			? "Every call declares `type` — the question's role in the teaching cycle; the field's own description says when each kind fires. "
			: "") +
		(delta.nodeId
			? "Set `nodeId` (required) to the plan node this question is about — validated at call time against the session's plan map. For off-map checks use ask_user_question. "
			: "");
	// Phase-correct shape: the teach example LEADS with the required pair
	// (type, nodeId — the 2026-10-09 drop-order ruling); the probe example
	// carries no phase metadata at all, exactly like the probe schema.
	const example = delta.nodeId ? { type: "check" as const, nodeId: "chain-rule", ...quizExampleBody } : quizExampleBody;
	return (
		base +
		"\nExample arguments — copy the escaping exactly: inside JSON strings a LaTeX backslash is \\\\ and a newline is \\n.\n```json\n" +
		JSON.stringify(example, null, 2) +
		"\n```" +
		(delta.nodeId ? " The example's nodeId is illustrative — copy an exact id from this session's plan_init." : "")
	);
}

/** The explain mechanics (free-recall quizzing): the commitment rule is
 *  the GRADING CONTRACT — mechanics, not doctrine. The softer doctrine
 *  (near-miss reading, genuine gaps) lives in the shared prompt chunk.
 *  `name`: the teach tool self-references as explain, the probe variant
 *  as recall (owner 2026-10-09). */
function explainDescription(name: "explain" | "recall", nodeId: boolean): string {
	return (
		"Ask the learner to EXPLAIN something in his own words — a graded check with NO options: he types a free-text " +
		"answer. Unlike ask_user_question (no right answer), " +
		name +
		" always has one. THE COMMITMENT RULE: " +
		"correctAnswer is the FULL correct answer in your own words, reasoning included, COMMITTED before he ever " +
		"sees the question. When his answer returns, grade it strictly against the commitment — never revise it " +
		"after seeing his words. He sees the committed answer on submit. " +
		(nodeId
			? "Set `nodeId` (required) to the plan node this question is about — validated at call time against the session's plan map. "
			: "")
	);
}

/** The prober's multiple-choice quizzing tool — named `probe`, not
 *  `quiz` (owner, 2026-10-09): the probe and teach schemas differ
 *  (neither `type` nor `nodeId` exists while probing), and a shared name
 *  invited the model to carry its probe-phase call shape into teaching
 *  — the first teach quiz after plan_init dropped `nodeId` on exactly
 *  that habit (the tools_fails_2 incident). Distinct names make the
 *  phase boundary visible in the transcript itself: history written by
 *  `probe` never lies about what `quiz` requires. */
export const probeQuizTool: AgentTool<typeof probeQuizInputSchema> = {
	name: "probe",
	label: "probe",
	description: quizDescription({ name: "probe", nodeId: false, types: false }),
	parameters: probeQuizInputSchema,
	prepareArguments: prepareQuestionArguments,
	executionMode: "sequential",
	execute: async (_toolCallId, input) => {
		const problems = quizInputProblems(input);
		if (problems.length > 0) return invalidInputResult("probe", problems);
		return questionResult();
	},
};

/** The teacher's free-recall variant (nodeId-validated, same seam as the
 *  teach quiz — phases/plan recognize BOTH tool names). Carries the same
 *  onDemand pose latch as the quiz (one successful pose per click). */
export function teachExplainToolFor(
	ctx: Pick<PlanToolContext, "chatId" | "chatStore">,
	cadence?: TeachingCadenceSettings,
	turn?: TeachTurnState,
): AgentTool<typeof explainInputObject> {
	return {
		name: "explain",
		label: "explain",
		description: explainDescription("explain", true),
		parameters: explainInputObject,
		prepareArguments: prepareQuestionArguments,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			if (turn?.poseSpent()) return invalidInputResult("explain", [ONE_POSE_PER_TURN_LINE]);
			const problems = [...explainInputProblems(input), ...cadenceProblems(ctx, cadence, input.nodeId, turn)];
			const nodeIdProblemText = nodeIdProblem(ctx, input.nodeId);
			if (nodeIdProblemText) problems.push(nodeIdProblemText);
			if (problems.length > 0) return invalidInputResult("explain", problems);
			turn?.spendPose();
			return questionResult();
		},
	};
}

/** The prober's free-recall variant (no nodeId — same pattern as the
 *  probe quiz). */
/** The prober's free-recall variant — named `recall`, not `explain`
 *  (owner, 2026-10-09), for the same phase-boundary reason as `probe`:
 *  the teach explain adds `type` and `nodeId`; a shared name carried the
 *  probe call shape into teaching. Old probe-phase records keep the
 *  `explain` name and parse identically (the display seam accepts
 *  both). */
export const probeExplainTool: AgentTool<typeof explainInputBase> = {
	name: "recall",
	label: "recall",
	description: explainDescription("recall", false),
	parameters: explainInputBase,
	prepareArguments: prepareQuestionArguments,
	executionMode: "sequential",
	execute: async (_toolCallId, input) => {
		const problems = explainInputProblems(input);
		if (problems.length > 0) return invalidInputResult("recall", problems);
		return questionResult();
	},
};

/** The prober's registry context: the probe's own needs (probe_done —
 *  ProbeDoneContext) PLUS the job-dispatch wiring, since the owner ruling
 *  (2026-09-20) puts research + pdf in the probe phase's registry too. */
export interface ProberToolContext extends ProbeDoneContext {
	/** Creates the job record (deduped by toolCallId). */
	jobStore: JobStore;
	/** Fire the background runner for a freshly created job. */
	spawn: (job: JobRecord, input: ResearchInput | DemoInput | VisualInput | PdfInput) => void;
	/** Retained search-status seam; research dispatch is available keylessly. */
	searchAvailable?: () => boolean;
	/** The prober's graph-map reader (wave 7): present = the two map tools
	 *  (list_sessions / list_propositions) are registered. The composition
	 *  root passes it only when graphToolsEnabled(effective) — the graph
	 *  master switch AND the agent.graphTools toggle (settings-resolution).
	 *  Absent = the gate is closed, no map tools (tests drive this seam). */
	graphStore?: GraphStore;
}

/** The prober's tool set: probe quiz (no nodeId) + ask + the learner-fs
 *  set + probe_done + the two phase-omnipresent job dispatch tools +
 *  (wave 7, gated) the graph-map reader. `enabled` is the resolved
 *  settings seam (core/pending.ts): any tool explicitly false is dropped
 *  from the registry. probe_done stays always-on regardless — it is how
 *  the phase ENDS; a prober that can never conclude is a lockout. */
export function createProberTools(
	ctx: ProberToolContext,
	enabled?: EnabledTools,
): Record<string, AgentTool<any>> {
	// probe_done is re-added AFTER the filter, always-on by construction — it
	// is how the phase ENDS; a prober that can never conclude is a lockout.
	const done = probeDoneTool(ctx);
	// The job tools build over the SAME context/gates as the teacher's
	// (one builder, one gating semantic); the prober carries a SUBSET:
	const jobs = jobTools({
		chatId: ctx.chatId,
		jobStore: ctx.jobStore,
		spawn: ctx.spawn,
		searchAvailable: ctx.searchAvailable,
	});
	// Quizzing mechanics (owner 2026-09-27): free-recall swaps the probe
	// quiz for the probe explain — one quizzing tool at a time, whichever
	// the settings arm. ask stays always-on. The registry keys are the
	// PHASE names (probe/recall, owner 2026-10-09) — distinct from the
	// teach tools so the schema boundary is visible to the model.
	const mechanics = quizMechanics(enabled);
	// The armed quizzing tool, widened to the registry's heterogeneous
	// AgentTool record BEFORE the filter (a conditional spread of two
	// differently-typed literals makes the whole object's type a union —
	// unusable as Record<string, AgentTool<any>> downstream).
	const quizzing: Record<string, AgentTool<any>> =
		mechanics === "free" ? { recall: probeExplainTool } : { probe: probeQuizTool };
	// healToolRecord (owner, 2026-10-09 — the whitehead generalization):
	// the standard argument heal over the WHOLE registry — every tool,
	// not just the one the latest wobble incident landed on.
	return healToolRecord({
		...filterEnabledTools(
			{
				...quizzing,
				ask_user_question: askUserQuestionTool,
				// The learner-filesystem set is always-on (user-decided 2026-09,
				// sources v1): the prober inspects and LOCATES learner-referenced
				// files while assessing the edge. Read-only by construction.
				read: readTool,
				ls: lsTool,
				find: findTool,
				grep: grepTool,
				// Job dispatch in the probe phase (owner ruling, 2026-09-20):
				// research + pdf are ALWAYS available in every phase — the
				// prober can verify facts or read learner PDFs while assessing.
				// demo/visual stay teach-phase-only (they need the lesson's plan
				// context). Same user-toggle filtering as the teacher; research
				// remains available without a search-provider key.
				...(jobs.research ? { research: jobs.research } : {}),
				pdf: jobs.pdf!,
				// The map reader (wave 7): present only when the settings gate
				// opened.
				...(ctx.graphStore
					? proberGraphTools({ chatStore: ctx.chatStore, graphStore: ctx.graphStore })
					: {}),
				...done,
			},
				withoutMechanics(enabled),
			),
			...done,
		});
}

// ─── the teacher's question tools (quiz carries the position field) ──────────

/** The nodeId-against-live-tree check the teacher's quiz chains after the
 *  shared authoring contract (the old superRefine, verbatim). */
function nodeIdProblem(ctx: Pick<PlanToolContext, "chatId" | "chatStore">, nodeId: string): string | null {
	const record = ctx.chatStore.getChat(ctx.chatId);
	const known = record?.tree?.nodes.map((n) => n.id) ?? [];
	if (!known.includes(nodeId)) {
		return (
			`nodeId "${nodeId}" matches no node in this session's plan map. ` +
			(known.length > 0
				? `Copy one of your plan_init slugs exactly (${known.slice(0, 5).join(", ")}${known.length > 5 ? ", …" : ""}).`
				: "No plan map exists yet — call plan_init before posing quizzes.")
		);
	}
	return null;
}

/** The resolved teaching cadence (owner 2026-11-30): what the settings
 *  seam hands the factories. Absent (bare agents, old tests) = the
 *  doctrine default — auto advance, per-step checks, nothing enforced. */
export interface TeachingCadenceSettings {
	advance: AdvanceMode;
	quizFrequency: QuizFrequency;
}

/** Per-request cadence state (review round 2026-12-01): the two facts a
 *  turn's own calls produce BEFORE persistence lands at turn end — the
 *  successful finish_chapter events (the chapter-end unlock must be
 *  visible to the SAME turn's check) and the onDemand pose latch (one
 *  successful pose per Quiz-me click, native and plugin questions alike).
 *  Question tools execute sequentially (executionMode), so the latch has
 *  no race; the object dies with the request and the record's persisted
 *  calls take over as the next request's truth. */
export interface TeachTurnState {
	/** The nodeIds successfully finish_chapter'd this request. */
	finishedNow(): ReadonlySet<string>;
	/** Record a successful finish_chapter (finishChapterToolFor). */
	markFinished(nodeId: string): void;
	/** The one-pose latch: ONE successful pose has landed this request.
	 *  Engages under onDemand and chapterEnd only (their own one-check
	 *  laws); perStep stays latched-never. */
	poseSpent(): boolean;
	/** Spend the latch (called at a successful pose, before its result). */
	spendPose(): void;
}

export function createTeachTurnState(cadence?: TeachingCadenceSettings): TeachTurnState {
	// The latch engages only where "one check" is the cadence's own law:
	// onDemand (one per Quiz-me click) and chapterEnd (one per chapter —
	// and at most one chapter finishes per turn). perStep keeps the doctrine
	// shape, latched never.
	const latched = cadence?.quizFrequency === "onDemand" || cadence?.quizFrequency === "chapterEnd";
	const finished = new Set<string>();
	let spent = false;
	return {
		finishedNow: () => finished,
		markFinished: (nodeId) => {
			finished.add(nodeId);
		},
		poseSpent: () => latched && spent,
		spendPose: () => {
			if (latched) spent = true;
		},
	};
}

/** The plugin teach questions' cadence seam (review round 2026-12-01): the
 *  SAME constraints the native teach tools enforce, threaded into
 *  PluginQuestionLedger so every teaching question type — native quiz /
 *  explain or a plugin teach variant — shares one rule set and ONE pose
 *  latch per request. Built once per request in createTeacherAgent. */
export interface PluginTeachCadence {
	/** False on an unarmed onDemand turn: teach variants are not
	 *  registered at all — plugin parity with the native registry gate. */
	armed: boolean;
	/** The cadence problems for a teach question's nodeId (manual chapter +
	 *  chapter-end event rules), read live like the native tools'. */
	problemsFor: (nodeId: string) => string[];
	/** The shared per-request pose latch + same-turn finish events. */
	turn: TeachTurnState;
}

/** The cadence checks every teach question tool (native AND plugin) chains
 *  after the nodeId contract. Reads the LIVE record, so the chapter and
 *  counts are the turn-start truth; `turn` adds this request's own already-
 *  executed calls — the same-turn finish_chapter unlock — so a chapter-end
 *  check fired in the SAME turn as its finish event passes on the first
 *  try. Exported: createTeacherAgent composes it into PluginTeachCadence. */
export function cadenceProblems(
	ctx: Pick<PlanToolContext, "chatId" | "chatStore">,
	cadence: TeachingCadenceSettings | undefined,
	nodeId: string,
	turn?: TeachTurnState,
): string[] {
	if (!cadence) return [];
	const record = ctx.chatStore.getChat(ctx.chatId);
	const scan = scanTeachingCadence(record?.tree, record?.messages ?? []);
	const problems: string[] = [];
	if (cadence.advance === "manual") {
		const text = manualAdvanceProblem(scan, nodeId);
		if (text) problems.push(text);
	}
	if (cadence.quizFrequency === "chapterEnd") {
		const text = chapterEndProblem(scan, nodeId, turn?.finishedNow());
		if (text) problems.push(text);
	}
	return problems;
}

/** The onDemand registry gate, ONE truth for native and plugin alike: the
 *  turn carries quizzing tools only while an unconsumed Quiz-me marker
 *  postdates the last SUCCESSFUL pose (failures keep the click armed). */
export function teacherCadenceArmed(
	ctx: Pick<PlanToolContext, "chatId" | "chatStore">,
	cadence: TeachingCadenceSettings | undefined,
): boolean {
	if (cadence?.quizFrequency !== "onDemand") return true;
	const record = ctx.chatStore.getChat(ctx.chatId);
	return quizMeArmed(scanTeachingCadence(record?.tree, record?.messages ?? []));
}

/** Build the teach-side quiz tool for one request (exported for tests): the authoring contract
 *  + the per-session plan-nodeId validation (both run in execute — the
 *  grading contract is untouched). Reads the LIVE chat record, so rewrites
 *  mid-turn are honored, and with no tree yet every nodeId is rejected.
 *  nodeId is REQUIRED (owner ruling 2026-09-26): the untagged ad-hoc quiz is
 *  gone — off-map checks route through ask_user_question, and the teach
 *  seam (first tagged quiz) is structurally guaranteed.
 *  `turn` carries the onDemand pose latch: the FIRST successful pose in an
 *  armed request spends it; the second bounces (review round 2026-12-01) —
 *  the native half of the constraint the plugin teach questions share. */
export function teachQuizToolFor(
	ctx: Pick<PlanToolContext, "chatId" | "chatStore">,
	cadence?: TeachingCadenceSettings,
	turn?: TeachTurnState,
): AgentTool<typeof quizInputObject> {
	return {
		name: "quiz",
		label: "quiz",
		description: quizDescription({ name: "quiz", nodeId: true, types: true }),
		parameters: quizInputObject,
		prepareArguments: prepareQuestionArguments,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			if (turn?.poseSpent()) return invalidInputResult("quiz", [ONE_POSE_PER_TURN_LINE]);
			const problems = [...quizInputProblems(input), ...cadenceProblems(ctx, cadence, input.nodeId, turn)];
			const nodeIdProblemText = nodeIdProblem(ctx, input.nodeId);
			if (nodeIdProblemText) problems.push(nodeIdProblemText);
			if (problems.length > 0) return invalidInputResult("quiz", problems);
			turn?.spendPose();
			return questionResult();
		},
	};
}

/** finish_chapter (review round 2026-12-01): the EXPLICIT chapter-end event
 *  under chapterEnd cadence — the teacher's declaration that a plan node's
 *  steps are taught, which unlocks the node's single end-of-chapter check
 *  IN THE SAME TURN (the turn state carries the event past the still-
 *  unpersisted record). Server-side refusal discipline: a wrong nodeId, an
 *  out-of-chapter finish under manual advance, or a repeat finish returns
 *  invalidInputResult — an isError result never counts as an event. */
const finishChapterInputSchema = Type.Object({
	nodeId: Type.String({
		description: "The plan node whose steps are fully taught — copy the id exactly from your plan_init.",
	}),
});

export function finishChapterToolFor(
	ctx: Pick<PlanToolContext, "chatId" | "chatStore">,
	cadence?: TeachingCadenceSettings,
	turn?: TeachTurnState,
): AgentTool<typeof finishChapterInputSchema> {
	return {
		name: FINISH_CHAPTER_TOOL,
		label: FINISH_CHAPTER_TOOL,
		description:
			"Declare one plan node's teaching COMPLETE — the explicit chapter-end event. Call it exactly once per " +
			"node, when the node's steps are all taught; under chapter-end quizzing it unlocks that node's single " +
			"end-of-chapter check in the same turn. It is not a question and does not end the turn.",
		parameters: finishChapterInputSchema,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const record = ctx.chatStore.getChat(ctx.chatId);
			const scan = scanTeachingCadence(record?.tree, record?.messages ?? []);
			const problems: string[] = [];
			const nodeIdProblemText = nodeIdProblem(ctx, input.nodeId);
			if (nodeIdProblemText) problems.push(nodeIdProblemText);
			if (cadence?.advance === "manual") {
				const text = manualAdvanceProblem(scan, input.nodeId);
				if (text) problems.push(text);
			}
			// Once per node — the persisted scan plus this request's own calls
			// (a same-turn double finish is caught by the turn state).
			if (scan.finishedChapters.has(input.nodeId) || turn?.finishedNow().has(input.nodeId)) {
				problems.push(`Node "${input.nodeId}" is already declared finished — finish_chapter fires exactly once per node.`);
			}
			if (problems.length > 0) return invalidInputResult(FINISH_CHAPTER_TOOL, problems);
			turn?.markFinished(input.nodeId);
			return {
				content: [
					{
						type: "text",
						text: `Chapter "${input.nodeId}" declared finished — its end-of-chapter check is unlocked.`,
					},
				],
				details: { ok: true },
			};
		},
	};
}

export interface TeacherToolContext extends PlanToolContext {
	/** Job-tool wiring (sub-agent dispatch): the job store + the runner's
	 *  spawn seam. The composition root injects both. */
	jobStore: JobStore;
	/** Fire the background runner for a freshly created job. The tool input
	 *  rides along — the spawn fires mid-stream, before the tool part is
	 *  persisted to the transcript (a transcript scan would race it). */
	spawn: (job: JobRecord, input: ResearchInput | DemoInput | VisualInput | PdfInput) => void;
	/** Retained search-status seam; research dispatch is available keylessly. */
	searchAvailable?: () => boolean;
}

/**
 * Per-request teacher tool registry: teach questions (validated nodeId) +
 * plan tools + job tools, all closing over the ctx.
 *
 * `enabled` is the resolved settings seam (core/pending.ts EnabledTools —
 * Platform's chat-handler wiring passes it through from settings). Today
 * only the sub-agent tools (research/demo/visual) are user-toggleable, but
 * the filtering is GENERIC: any name explicitly false is dropped, so
 * future toggleables (question-tool variants, …) need no change here.
 * Absent/undefined = enabled — tests and old records see today's set.
 */
/** The quizzing mechanics (owner 2026-09-27): `tools.explain === true` in
 *  the resolved settings ⇒ free-recall checks (explain armed, quiz dropped)
 *  — anything else ⇒ multiple choice, exactly today's set. Mechanics-
 *  managed, NOT individually toggleable: quiz/explain never pass through
 *  filterEnabledTools (the 2026-09-19 wedge ruling stands — a quiz-less
 *  prober collapses its assessment flow). */
export function quizMechanics(enabled?: EnabledTools): "choice" | "free" {
	return enabled?.explain === true ? "free" : "choice";
}

/** Strip the mechanics keys so filterEnabledTools can never drop the
 *  quizzing tools (the derivation above is their only switch). */
function withoutMechanics(enabled?: EnabledTools): EnabledTools | undefined {
	if (!enabled) return undefined;
	const { explain: _e, quiz: _q, ...rest } = enabled;
	return rest;
}

export function createTeacherTools(
	ctx: TeacherToolContext,
	enabled?: EnabledTools,
	cadence?: TeachingCadenceSettings,
	turn?: TeachTurnState,
): Record<string, AgentTool<any>> {
	// Quizzing mechanics (owner 2026-09-27): free-recall swaps the teach
	// quiz for the teach explain — one quizzing tool at a time, whichever
	// the settings arm. ask stays always-on.
	const mechanics = quizMechanics(enabled);
	// The per-request turn state: the pose latch + the same-turn finish
	// events (review 2026-12-01). createTeacherAgent passes the ONE state
	// shared with the plugin teach questions; a bare call self-creates.
	const turnState = turn ?? createTeachTurnState(cadence);
	// On-demand quizzing (owner 2026-11-30): the REGISTRY gate — the
	// quizzing tools exist only on ARMED turns (an unconsumed Quiz-me
	// marker postdates the last SUCCESSFUL pose; failures keep it armed).
	// Unarmed turns carry no quiz and no explain, so the constraint is
	// structural: the model cannot pose a check it has no tool for. ask
	// stays always-on; the prober's assessment never passes through here.
	const armed = teacherCadenceArmed(ctx, cadence);
	// Same widening as the prober's (see above) — the conditional spread of
	// two differently-typed literals collapses into an unusable union type.
	const quizzing: Record<string, AgentTool<any>> = !armed
		? {}
		: mechanics === "free"
			? { explain: teachExplainToolFor(ctx, cadence, turnState) }
			: { quiz: teachQuizToolFor(ctx, cadence, turnState) };
	// The chapter-end event tool rides the registry only under chapterEnd
	// cadence — absent settings keep the registry byte-identical.
	const finisher: Record<string, AgentTool<any>> =
		cadence?.quizFrequency === "chapterEnd" ? { [FINISH_CHAPTER_TOOL]: finishChapterToolFor(ctx, cadence, turnState) } : {};
	// healToolRecord — same standard as the prober's registry (above).
	return healToolRecord(
		filterEnabledTools(
			{
			...finisher,
			...quizzing,
			ask_user_question: askUserQuestionTool,
			// The learner-filesystem set is always-on (user-decided 2026-09,
			// sources v1): the teacher locates and reads learner-referenced
			// files on its own terms — nothing auto-injects. Read-only by
			// construction (fs-shared.ts).
			read: readTool,
			ls: lsTool,
			find: findTool,
			grep: grepTool,
			// The learner-image display twin of read (issue #363): teacher
			// only, always on — it shows the learner their own file.
			show_image: createShowImageTool(ctx),
			...planTools(ctx),
			...jobTools({ chatId: ctx.chatId, jobStore: ctx.jobStore, spawn: ctx.spawn, searchAvailable: ctx.searchAvailable }),
		},
		withoutMechanics(enabled),
		),
	);
}
