/**
 * Teaching cadence (owner 2026-11-30; review round 2026-12-01): the
 * transcript-derived state behind the two cadence settings — agent.advance
 * ("auto" | "manual") and agent.quizFrequency ("perStep" | "chapterEnd" |
 * "onDemand").
 *
 * NO STORED STATE, by the plan-tree doctrine (contracts/plan.ts, 2026-09-11
 * pivot: structure only, everything else derives). The derivations:
 *
 *   manualChapter — manual advance's CURRENT CHAPTER, determined by the plan
 *                  itself: chapter 1 is the plan's first node (declaration
 *                  order), each Next-chapter click moves one node forward,
 *                  and a mid-course switch from auto mode inherits the
 *                  furthest chapter a check ever reached (the merge is inert
 *                  once manual is on — an out-of-chapter check is REFUSED,
 *                  and refused checks never happened). Advancing NEVER
 *                  depends on posing a question: the click itself is the
 *                  switch. Server validation and the client's plan view read
 *                  this one derivation, and the record's persistence makes
 *                  it refresh-recoverable.
 *   posedCounts   — SUCCESSFUL quizzing calls per node. Honest activation
 *                  (the cleanToolCallIds law): a call counts only when it
 *                  went THROUGH — the assistant completed, the call parsed,
 *                  and no error result refused it. Failed, aborted, and
 *                  refused calls never posed, so they move nothing and spend
 *                  nothing (review ruling).
 *   finished      — the EXPLICIT chapter-end events: successful
 *                  finish_chapter calls per node. chapterEnd practice is
 *                  judged by this event server-side, never by counting
 *                  alone (review ruling: a mid-chapter check must not eat
 *                  the chapter-end budget).
 *   arming        — a Next-chapter / Quiz-me click is a plain USER message
 *                  with canonical text (the HANDOFF_TEXT discipline: one
 *                  single-sourced string the model reads naturally). A
 *                  check is "unconsumed" while it postdates the last
 *                  SUCCESSFUL pose — the next successful pose consumes
 *                  it; failures keep it live for the retry WITHIN that
 *                  request. It does not hang: any later user message that
 *                  is not itself a request cancels it (the conversation
 *                  moved on; 2026-12-02 ruling). Verbal requests (「给我
 *                  出道题」类, guarded natural-language detection) arm the
 *                  same way as the button.
 *
 * Pure over LhMessage[] — server (tool validation, registry gating) and
 * tests share one seam. The markers are teaching-session affordances; the
 * scan simply never fires on practice records (no quiz/explain calls there).
 */

import type { UserMessage } from "@earendil-works/pi-ai";
import type { PlanTree } from "./contracts/plan.ts";
import type { LhMessage } from "./native-messages.ts";
import { newUserMessage } from "./native-messages.ts";
import { readPluginQuestionMessageAnnotation } from "./plugin-questions.ts";
import { parseQuestionInput } from "./tool-parts.ts";

/** The Next-chapter click's model-facing text (single-sourced like
 *  HANDOFF_TEXT): read by the model as the learner's own words. */
export const ADVANCE_CHAPTER_TEXT = "Move on to the next chapter now.";

/** The Quiz-me click's model-facing text — armed turns read it as the
 *  learner asking for a check on what was just taught. */
export const QUIZ_ME_TEXT = "Quiz me on what you just taught.";

/** Verbal quiz requests (owner rulings 2026-12-02, relayed ×3): the
 *  learner asking in his own words — 「给我出道题」「我想练一下刚讲的陀螺仪」
 *  — arms a check exactly like the button click.
 *
 *  Detection is START-ANCHORED and deliberately conservative (round-3
 *  acceptance: substring containment misfires on real speech — 「每次都要
 *  考我就很烦」「别讲完又用选择卡来考我」 are complaints, not requests; no
 *  negation-list patching can fix containment). The rule:
 *  - short message (a request is short), and
 *  - the request verb sits in the LEADING span (requests lead; complaints,
 *    why-questions, meta-mentions and "later" place it mid-sentence), and
 *  - no disqualifier cue anywhere (negation, meta-question, 待会/再考,
 *    annoyance).
 *  Anything ambiguous fails toward TEACHING (听讲优先) — the miss is cheap
 *  (the 考考我 button is the exact channel; the doctrine appendix says the
 *  same), a false arm is the failure onDemand exists to prevent. */
const QUIZ_REQUEST_LEAD_KEYWORDS = [
	"考考我", "考我一下", "考我", "测测我", "出道题", "出几道题", "出一题", "来道题",
	"来一题", "来个题", "来道练习", "我想练", "我要练", "给我出", "给我练",
	"quizme", "testme",
];
const QUIZ_REQUEST_DISQUALIFIERS = [
	"不想", "别", "先别", "不用", "算了", "什么意思", "啥意思", "意思是",
	"待会", "等会", "再考", "讨厌", "烦",
];

export function isVerbalQuizRequestText(text: string): boolean {
	const cleaned = text
		.trim()
		.replace(/^[「'"“‘（(【\s]+/, "")
		.replace(/[\s，。！？!?.,'"」’”]+$/g, "");
	if (cleaned.length === 0 || cleaned.length > 60) return false;
	const normalized = cleaned.toLowerCase().replace(/\s+/g, "");
	if (QUIZ_REQUEST_DISQUALIFIERS.some((cue) => normalized.includes(cue))) return false;
	return QUIZ_REQUEST_LEAD_KEYWORDS.some((keyword) => normalized.startsWith(keyword.replace(/\s+/g, "")));
}

function isQuizRequestMessage(message: LhMessage): boolean {
	if (!isMarkerMessage(message, QUIZ_ME_TEXT)) {
		if ((message as { role?: string }).role !== "user") return false;
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") return isVerbalQuizRequestText(content);
		if (!Array.isArray(content) || content.length === 0) return false;
		const first = content[0] as { type?: string; text?: unknown };
		return first.type === "text" && typeof first.text === "string" && isVerbalQuizRequestText(first.text);
	}
	return true;
}

/** The chapter-end declaration tool (chapterEnd cadence, review round
 *  2026-12-01): the teacher's EXPLICIT event that a plan node's steps are
 *  taught — the server-side gate the chapter-end check is judged by. */
export const FINISH_CHAPTER_TOOL = "finish_chapter";

/** The one-pose-per-request rejection (review round 2026-12-01): under
 *  onDemand and chapterEnd cadence alike, the SECOND successful pose
 *  attempt within one request — native quiz, explain, or a plugin teach
 *  question — bounces on this line. The first clean pose ends the turn;
 *  this is the belt for the mixed batch that still runs. */
export const ONE_POSE_PER_TURN_LINE =
	"The ONE quizzing check allowed on this turn was already posed. " +
	"Resume teaching; the next check waits for the learner's next Quiz-me click or the next finished chapter.";

export function newAdvanceChapterMessage(): LhMessage & UserMessage {
	return newUserMessage(ADVANCE_CHAPTER_TEXT);
}

export function newQuizMeMessage(): LhMessage & UserMessage {
	return newUserMessage(QUIZ_ME_TEXT);
}

/** Exact-marker match on a plain user message (canonical text discipline:
 *  a learner TYPING the same sentence means the same thing — the match is
 *  the feature, not a collision). Text-only user messages store content
 *  as the bare string (nativeInlineImageContent's legacy shape); explicit
 *  images make it a block array — both are accepted. */
function isMarkerMessage(message: LhMessage, text: string): boolean {
	if ((message as { role?: string }).role !== "user") return false;
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content === text;
	if (!Array.isArray(content) || content.length === 0) return false;
	const first = content[0] as { type?: string; text?: unknown };
	return first.type === "text" && first.text === text;
}

export function isAdvanceChapterMessage(message: LhMessage): boolean {
	return isMarkerMessage(message, ADVANCE_CHAPTER_TEXT);
}

export function isQuizMeMessage(message: LhMessage): boolean {
	return isMarkerMessage(message, QUIZ_ME_TEXT);
}

/** One quizzing-tool call's nodeId (the derivePlanStatusesLh predicate:
 *  native quiz/explain names + posed plugin teach snapshots, tree ids
 *  only), lifted per content block. */
function taggedNodeOf(message: LhMessage, contentIndex: number, block: { name?: string; arguments?: unknown }): string | null {
	const annotation = readPluginQuestionMessageAnnotation(message, contentIndex);
	if (annotation.status !== "absent") {
		if (annotation.status !== "posed" || annotation.snapshot.variant !== "teach") return null;
		const nodeId = (annotation.snapshot.input as { nodeId?: unknown } | undefined)?.nodeId;
		return typeof nodeId === "string" && nodeId ? nodeId : null;
	}
	if (block.name !== "quiz" && block.name !== "explain") return null;
	const nodeId = (block.arguments as { nodeId?: unknown } | undefined)?.nodeId;
	return typeof nodeId === "string" && nodeId ? nodeId : null;
}

export interface TeachingCadenceScan {
	/** Manual advance's current chapter — the plan node the lesson is on.
	 *  Null only while no plan tree exists. Advancing is click-driven; a
	 *  question never moves it (out-of-chapter checks are refused). */
	manualChapter: string | null;
	/** Message index of the most recent Next-chapter marker; -1 never. */
	advanceIndex: number;
	/** Message index of the most recent Quiz-me marker; -1 never. */
	quizMeIndex: number;
	/** Message index of the most recent SUCCESSFUL quizzing call; -1 before
	 *  any. Failed/aborted/refused calls never reach this. */
	lastPosedIndex: number;
	/** SUCCESSFUL quizzing calls per node — what spent what. */
	quizzedCounts: ReadonlyMap<string, number>;
	/** Nodes carrying a successful finish_chapter event — the explicit
	 *  chapter-end declarations chapterEnd practice is judged by. */
	finishedChapters: ReadonlySet<string>;
}

/** One pass over the record: the manual chapter, marker positions, and the
 *  honest-activation counts. `tree` bounds the valid ids (a rewrite may
 *  drop nodes — calls on gone ids move nothing, exactly like
 *  derivePlanStatusesLh). */
export function scanTeachingCadence(
	tree: PlanTree | undefined,
	messages: readonly LhMessage[],
): TeachingCadenceScan {
	const ids = tree ? new Set(tree.nodes.map((node) => node.id)) : null;
	const indexOf = tree ? new Map(tree.nodes.map((node, index) => [node.id, index] as const)) : null;
	// The refusal ledger: error tool results are the refused calls' proof —
	// an invalidInputResult is the server saying NO, and "no" never posed.
	const errored = new Set<string>();
	for (const message of messages) {
		if ((message as { role?: string }).role !== "toolResult") continue;
		const result = message as { isError?: boolean; toolCallId?: unknown };
		if (result.isError === true && typeof result.toolCallId === "string") errored.add(result.toolCallId);
	}
	const counts = new Map<string, number>();
	const finished = new Set<string>();
	let chapterRun = 0; // the plan's first node is chapter 1 from the start
	let advanceIndex = -1;
	let quizMeIndex = -1;
	let lastPosedIndex = -1;
	for (const [index, message] of messages.entries()) {
		if (isAdvanceChapterMessage(message)) {
			advanceIndex = index;
			chapterRun += 1; // the click IS the switch — one chapter per click
		} else if (isQuizRequestMessage(message)) {
			// The button click OR a verbal 「给我出道题」-class request — same
			// arming, same one-pose consumption.
			quizMeIndex = index;
		} else if ((message as { role?: string }).role === "user") {
			// An unconsumed request does NOT hang into the future (owner
			// ruling 2026-12-02, relayed): the moment it names is the NEXT
			// response. Any later user message that is not itself a request
			// — a concept question, a withdrawal like 「先别考」 — means the
			// conversation moved on; the old arming dies here. The request's
			// OWN turn keeps its technical retry (the registry/latch were
			// fixed at that request's build; the refusal ledger still rules).
			quizMeIndex = -1;
		}
		if ((message as { role?: string }).role !== "assistant") continue;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		// A failed/aborted generation never executed its calls — every
		// quizzing verdict below keys on this guard first.
		const stop = (message as { stopReason?: string }).stopReason;
		const generationFailed = stop === "error" || stop === "aborted";
		for (const [contentIndex, block] of (content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown; argumentsError?: unknown }>).entries()) {
			if (block.type !== "toolCall" || typeof block.id !== "string") continue;
			if (block.name === FINISH_CHAPTER_TOOL) {
				if (generationFailed || errored.has(block.id)) continue;
				const nodeId = (block.arguments as { nodeId?: unknown } | undefined)?.nodeId;
				if (typeof nodeId === "string" && (!ids || ids.has(nodeId))) finished.add(nodeId);
				continue;
			}
			const nodeId = taggedNodeOf(message, contentIndex, block);
			if (nodeId === null) continue;
			if (ids && !ids.has(nodeId)) continue; // off-tree — moves nothing
			// HONEST ACTIVATION: completed generation + parseable call + no
			// refusal. A dangling-but-valid call on a completed generation
			// IS a pose (the learner's answer is the missing result); a
			// malformed call (argumentsError / unparseable / stop "length")
			// never displayed as a question and never posed.
			const posed = readPluginQuestionMessageAnnotation(message, contentIndex).status === "posed"
				? !generationFailed && !errored.has(block.id)
				: !generationFailed && stop !== "pending" && stop !== "length" && !block.argumentsError &&
					parseQuestionInput(block.name!, block.arguments) !== undefined && !errored.has(block.id);
			if (!posed) continue;
			if (indexOf) chapterRun = Math.max(chapterRun, indexOf.get(nodeId) ?? 0); // auto-era inheritance; inert under manual (out-of-chapter is refused)
			lastPosedIndex = index;
			counts.set(nodeId, (counts.get(nodeId) ?? 0) + 1);
		}
	}
	const manualChapter =
		tree && tree.nodes.length > 0
			? tree.nodes[Math.min(chapterRun, tree.nodes.length - 1)]!.id
			: null;
	return { manualChapter, advanceIndex, quizMeIndex, lastPosedIndex, quizzedCounts: counts, finishedChapters: finished };
}

/** Manual advance's rejection text for a chapter-scoped call on `nodeId`,
 *  or null when it is allowed. The chapter comes from the plan + the
 *  learner's clicks alone — a question never moves it, so this is also
 *  what keeps failed or refused checks from "changing" the chapter. */
export function manualAdvanceProblem(scan: TeachingCadenceScan, nodeId: string): string | null {
	if (scan.manualChapter === null || scan.manualChapter === nodeId) return null;
	return (
		`Manual chapter advance is on — stay on node "${scan.manualChapter}" (follow-ups and re-checks on it are fine). ` +
		"The learner moves to the next chapter explicitly; teach and check only the current chapter until then."
	);
}

/** ChapterEnd's rejection: the server judges chapter-end practice by the
 *  EXPLICIT finish_chapter event — a check is spendable only on a finished
 *  chapter, and only once. Count-limiting alone is not the gate (review
 *  ruling): an unfinished chapter's check bounces even at count zero.
 *  `finishedNow` adds the current request's own already-executed finish
 *  calls (the record persists at turn END), so the check fired in the SAME
 *  turn as its chapter's finish event passes on the first try. */
export function chapterEndProblem(scan: TeachingCadenceScan, nodeId: string, finishedNow?: ReadonlySet<string>): string | null {
	if ((scan.quizzedCounts.get(nodeId) ?? 0) > 0) {
		return (
			`Chapter-end quizzing is on — node "${nodeId}" has already been checked once. ` +
			"Teach on or wrap up the chapter; the next check belongs to the next node."
		);
	}
	if (!scan.finishedChapters.has(nodeId) && !finishedNow?.has(nodeId)) {
		return (
			`Chapter-end quizzing is on — node "${nodeId}" is still being taught. ` +
			`Call ${FINISH_CHAPTER_TOOL} with its nodeId once its steps are done; the chapter's single check unlocks then.`
		);
	}
	return null;
}

/** OnDemand's registry gate: the Quiz-me marker is unconsumed (postdates
 *  the last SUCCESSFUL pose), so this turn may carry the quizzing tools.
 *  Failed/aborted/refused poses do not consume the click — the retry stays
 *  armed until one lands. */
export function quizMeArmed(scan: TeachingCadenceScan): boolean {
	return scan.quizMeIndex >= 0 && scan.quizMeIndex > scan.lastPosedIndex;
}
