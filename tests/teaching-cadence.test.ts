/**
 * Teaching cadence (owner 2026-11-30; review round 2026-12-01): the two
 * settings — agent.advance ("auto" | "manual") and agent.quizFrequency
 * ("perStep" | "chapterEnd" | "onDemand") — and every seam they flow
 * through, all transcript-derived (the plan-tree doctrine: no stored
 * cadence state anywhere):
 *
 *  - core/teaching-cadence.ts — the scan (manual chapter / per-node
 *    counts / marker positions / finish events) and the three pure
 *    predicates over it
 *  - core/input-events.ts     — the Next-chapter / Quiz-me clicks as
 *    canonical user messages (parse + appends + the practice 400)
 *  - the settings chain       — PUT body (strict), disk sanitizer (lenient
 *    drop), resolution (absent key → doctrine default)
 *  - agent/tools.ts           — execute-time validation (manual chapter,
 *    chapter-end event gate, the one-pose-per-request latch), the
 *    finish_chapter tool, and the onDemand REGISTRY gate
 *  - agent/plugin-question-tools.ts — the plugin teach questions ride the
 *    SAME constraints through PluginTeachCadence (registry gate included)
 *  - agent/teacher-agent.ts   — the model-facing prompt appendix
 *
 * The review round's five rulings, pinned hardest of all:
 *   1. manual advance's chapter comes from the plan + the clicks alone —
 *      a Next-chapter click switches to the successor with NO quiz posed.
 *   2. chapterEnd is judged by the EXPLICIT finish_chapter event — an
 *      unfinished chapter's check bounces even at count zero.
 *   3. every teaching question type (native AND plugin) shares ONE
 *      one-pose-per-request latch.
 *   4. failed / aborted / refused checks move nothing and spend nothing.
 *   5. (the client half lives in chat.tsx — the settings-saved refresh.)
 * The defaults contract: ABSENT keys leave every seam byte-identical to
 * the doctrine behavior (auto advance, per-step checks, full registry,
 * empty prompt appendix) — old sessions and bare test agents ride exactly
 * as before.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Agent, AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	ADVANCE_CHAPTER_TEXT,
	FINISH_CHAPTER_TOOL,
	ONE_POSE_PER_TURN_LINE,
	QUIZ_ME_TEXT,
	isAdvanceChapterMessage,
	isQuizMeMessage,
	chapterEndProblem,
	manualAdvanceProblem,
	quizMeArmed,
	scanTeachingCadence,
} from "../src/core/teaching-cadence.ts";
import { ChatInputError, inputAppends, parseChatInput } from "../src/core/input-events.ts";
import { newUserMessage } from "../src/core/native-messages.ts";
import { preparePluginQuestionType, type PluginQuestionTypeDefinition, type PluginQuestionVariant } from "../src/core/plugin-questions.ts";
import { sanitizeUserSettings } from "../src/core/settings.ts";
import { resolveSettings } from "../src/core/settings-resolution.ts";
import { parseAgentSettingsBody } from "../src/server/settings-body.ts";
import { PluginQuestionLedger } from "../src/agent/plugin-question-tools.ts";
import {
	createTeachTurnState,
	createTeacherTools,
	finishChapterToolFor,
	teachExplainToolFor,
	teachQuizToolFor,
	type PluginTeachCadence,
	type TeacherToolContext,
	type TeachingCadenceSettings,
} from "../src/agent/tools.ts";
import { teachingCadencePrompt } from "../src/agent/teacher-agent.ts";
import { chatStore } from "../src/store/chats.ts";
import { jobStore } from "../src/store/jobs.ts";
import { PATHS } from "../config.ts";

const dataDir = path.join(PATHS.root, "data");
fs.mkdirSync(dataDir, { recursive: true });

const createdChats: string[] = [];
after(() => {
	for (const id of createdChats) {
		try {
			fs.unlinkSync(path.join(PATHS.chats, `${id}.json`));
		} catch {
			/* scratch cleanup, best effort */
		}
	}
});

function newChat(title: string): string {
	const chat = chatStore.createChat(title);
	createdChats.push(chat.id);
	return chat.id;
}

const tree = {
	nodes: [
		{ id: "arith", title: "Arithmetic" },
		{ id: "expressions", title: "Expressions" },
	],
	edges: [{ from: "arith", to: "expressions" }],
	version: 1,
};

/** A settled assistant turn carrying one tagged quizzing call — the
 *  pose-counting shape the scan reads. The arguments PARSE as a real quiz
 *  input (honest activation demands it: a call that cannot parse never
 *  posed), nodeId swapped for the chapter under test. Plain literals, the
 *  call-ids idiom. */
const quizzingMsg = (id: string, nodeId: string, stopReason?: string): any => ({
	id,
	role: "assistant",
	content: [{ type: "toolCall", id: `c_${id}`, name: "quiz", arguments: { ...validQuiz, nodeId } }],
	...(stopReason ? { stopReason } : {}),
});

/** A REFUSED call's error result — the server's NO (invalidInputResult
 *  persisted): an error tool result is the refusal ledger's proof. */
const refusalMsg = (callId: string): any => ({
	id: `r_${callId}`,
	role: "toolResult",
	toolCallId: callId,
	isError: true,
});

/** A settled finish_chapter declaration — the explicit chapter-end event. */
const finishMsg = (id: string, nodeId: string, stopReason?: string): any => ({
	id,
	role: "assistant",
	content: [{ type: "toolCall", id: `c_${id}`, name: FINISH_CHAPTER_TOOL, arguments: { nodeId } }],
	...(stopReason ? { stopReason } : {}),
});

const validQuiz = {
	question: "What is 2 + 2?",
	options: [
		{ label: "3", value: "3" },
		{ label: "4", value: "4" },
	],
	correctAnswer: "4",
	explanation: "Arithmetic.",
	type: "check",
	nodeId: "arith",
};

const validExplain = {
	question: "Carry the two — why?",
	correctAnswer: "Because the ones column overflowed.",
	type: "check",
	nodeId: "arith",
};

/** The call-boundary seam end to end (the question-tools helper, verbatim):
 *  TypeBox validation, then execute's own refinements as an isError result. */
async function boundaryParse(
	tool: { parameters: any; execute: (id: string, input: never) => Promise<unknown> },
	input: unknown,
): Promise<{ success: boolean; error?: AgentToolResult<{ tool: string; problems: string[] }> }> {
	if (!Value.Check(tool.parameters, input)) return { success: false };
	const result = (await tool.execute("tc", input as never)) as AgentToolResult<{
		tool: string;
		problems: string[];
	}>;
	if (result.isError) return { success: false, error: result };
	return { success: true };
}
const problemLines = (r?: AgentToolResult<{ tool: string; problems: string[] }>): string[] =>
	r?.details.problems ?? [];

const MANUAL: TeachingCadenceSettings = { advance: "manual", quizFrequency: "perStep" };
const CHAPTER_END: TeachingCadenceSettings = { advance: "auto", quizFrequency: "chapterEnd" };
const ON_DEMAND: TeachingCadenceSettings = { advance: "auto", quizFrequency: "onDemand" };
const DOCTRINE: TeachingCadenceSettings = { advance: "auto", quizFrequency: "perStep" };

function teacherCtx(chatId: string): TeacherToolContext {
	return { chatId, chatStore, jobStore, spawn: () => {} };
}

describe("scanTeachingCadence: the transcript-derived cadence state", () => {
	it("empty record: chapter 1 is the plan's first node — no quiz needed to stand there", () => {
		const scan = scanTeachingCadence(tree, []);
		assert.equal(scan.manualChapter, "arith");
		assert.equal(scan.lastPosedIndex, -1);
		assert.equal(scan.advanceIndex, -1);
		assert.equal(scan.quizMeIndex, -1);
		assert.equal(scan.quizzedCounts.size, 0);
		assert.equal(scan.finishedChapters.size, 0);
		assert.equal(scanTeachingCadence(undefined, []).manualChapter, null); // no plan yet
	});

	it("successful poses count per node and set lastPosedIndex", () => {
		const scan = scanTeachingCadence(tree, [
			quizzingMsg("m1", "arith"),
			quizzingMsg("m2", "arith"),
			quizzingMsg("m3", "expressions"),
		]);
		assert.equal(scan.quizzedCounts.get("arith"), 2);
		assert.equal(scan.quizzedCounts.get("expressions"), 1);
		assert.equal(scan.lastPosedIndex, 2);
	});

	it("HONEST ACTIVATION (review ruling 4): failed, aborted, malformed, and refused calls never posed", () => {
		const scan = scanTeachingCadence(tree, [
			quizzingMsg("m1", "expressions", "error"), // generation failed — the call never executed
			quizzingMsg("m2", "expressions", "aborted"), // aborted mid-flight
			{ ...quizzingMsg("m3", "expressions"), stopReason: "length" }, // truncated authoring
			{ ...quizzingMsg("m4", "expressions"), content: [{ type: "toolCall", id: "c_m4", name: "quiz", arguments: { nodeId: "expressions" }, argumentsError: "json" }] },
			quizzingMsg("m5", "expressions"), // clean generation, but…
			refusalMsg("c_m5"), // …the server REFUSED it (error result)
		]);
		assert.equal(scan.quizzedCounts.size, 0);
		assert.equal(scan.lastPosedIndex, -1);
		// And so nothing moved: the chapter is still the first node, the
		// click still armed.
		assert.equal(scan.manualChapter, "arith");
		assert.equal(quizMeArmed(scan), false); // no Quiz-me marker in this record
		const refused = scanTeachingCadence(tree, [newUserMessage(QUIZ_ME_TEXT), quizzingMsg("m5", "expressions"), refusalMsg("c_m5")]);
		assert.equal(quizMeArmed(refused), true); // a refused pose does not consume the click
	});

	it("a clean dangling call on a completed generation IS a pose (the learner's answer is the missing result)", () => {
		const scan = scanTeachingCadence(tree, [quizzingMsg("m1", "arith")]);
		assert.equal(scan.quizzedCounts.get("arith"), 1);
	});

	it("an off-tree nodeId moves nothing (a rewrite may drop nodes)", () => {
		const scan = scanTeachingCadence(tree, [
			quizzingMsg("m1", "arith"),
			quizzingMsg("m2", "gone-node"),
		]);
		assert.equal(scan.quizzedCounts.size, 1);
		assert.equal(scan.lastPosedIndex, 0);
	});

	it("marker positions land on their own indices; the match is exact text", () => {
		const messages = [
			newUserMessage("Lets learn."),
			quizzingMsg("m1", "arith"),
			newUserMessage(ADVANCE_CHAPTER_TEXT),
			newUserMessage(QUIZ_ME_TEXT),
		];
		const scan = scanTeachingCadence(tree, messages);
		assert.equal(scan.advanceIndex, 2);
		assert.equal(scan.quizMeIndex, 3);
		assert.ok(isAdvanceChapterMessage(messages[2]!));
		assert.ok(isQuizMeMessage(messages[3]!));
		// Near-miss text is an ordinary learner message, not the click.
		assert.equal(isAdvanceChapterMessage(newUserMessage(`${ADVANCE_CHAPTER_TEXT} Please.`)), false);
		assert.equal(scanTeachingCadence(tree, [newUserMessage("Lets learn.")]).advanceIndex, -1);
	});

	it("finish_chapter events: clean calls declare, refused and failed ones do not", () => {
		const scan = scanTeachingCadence(tree, [
			finishMsg("f1", "arith"),
			finishMsg("f2", "expressions", "aborted"),
			finishMsg("f3", "gone-node"),
			finishMsg("f4", "expressions"),
			refusalMsg("c_f4"),
		]);
		assert.equal(scan.finishedChapters.size, 1);
		assert.ok(scan.finishedChapters.has("arith"));
	});
});

describe("manualChapter: the plan-derived current chapter (review ruling 1)", () => {
	it("the Next-chapter click switches to the successor DIRECTLY — no quiz anywhere in the record", () => {
		const scan = scanTeachingCadence(tree, [newUserMessage(ADVANCE_CHAPTER_TEXT)]);
		assert.equal(scan.manualChapter, "expressions");
		// The server gate agrees (the acceptance path: click → teach chapter 2).
		assert.equal(manualAdvanceProblem(scan, "expressions"), null);
		assert.ok(manualAdvanceProblem(scan, "arith"));
	});

	it("extra clicks clamp at the plan's last chapter", () => {
		const scan = scanTeachingCadence(tree, [
			newUserMessage(ADVANCE_CHAPTER_TEXT),
			newUserMessage(ADVANCE_CHAPTER_TEXT),
			newUserMessage(ADVANCE_CHAPTER_TEXT),
		]);
		assert.equal(scan.manualChapter, "expressions");
	});

	it("MID-COURSE SWITCH (existing course flips to manual): the furthest chapter a check reached is inherited", () => {
		// An auto-era lesson already quizzing chapter 2 (expressions):
		const scan = scanTeachingCadence(tree, [quizzingMsg("m1", "expressions")]);
		assert.equal(scan.manualChapter, "expressions");
		// The merge is inert once manual is on: a click at chapter 2 stays
		// at the clamp (no third chapter to reach).
		const afterClick = scanTeachingCadence(tree, [quizzingMsg("m1", "expressions"), newUserMessage(ADVANCE_CHAPTER_TEXT)]);
		assert.equal(afterClick.manualChapter, "expressions");
	});

	it("refused and failed out-of-chapter checks never move the chapter (ruling 4)", () => {
		const scan = scanTeachingCadence(tree, [
			newUserMessage(ADVANCE_CHAPTER_TEXT), // chapter 2 (expressions)
			quizzingMsg("m1", "arith", "aborted"), // failed attempt on chapter 1
			quizzingMsg("m2", "arith"), // clean generation, but…
			refusalMsg("c_m2"), // …refused by the manual gate
		]);
		assert.equal(scan.manualChapter, "expressions");
	});
});

describe("manualAdvanceProblem: the stay-on-chapter rule", () => {
	it("the lesson opens on chapter 1 — a different node bounces immediately", () => {
		const problem = manualAdvanceProblem(scanTeachingCadence(tree, []), "expressions");
		assert.ok(problem);
		assert.match(problem, /stay on node "arith"/);
	});

	it("in-chapter calls pass — follow-ups and re-checks are the feature (连续追问)", () => {
		const scan = scanTeachingCadence(tree, [quizzingMsg("m1", "arith"), quizzingMsg("m2", "arith")]);
		assert.equal(manualAdvanceProblem(scan, "arith"), null);
	});

	it("out-of-chapter calls name the chapter the model must stay on", () => {
		const scan = scanTeachingCadence(tree, [quizzingMsg("m1", "arith")]);
		const problem = manualAdvanceProblem(scan, "expressions");
		assert.ok(problem);
		assert.match(problem, /stay on node "arith"/);
	});

	it("the Next-chapter click moves the rule to the successor", () => {
		const scan = scanTeachingCadence(tree, [quizzingMsg("m1", "arith"), newUserMessage(ADVANCE_CHAPTER_TEXT)]);
		assert.equal(manualAdvanceProblem(scan, "expressions"), null);
		assert.ok(manualAdvanceProblem(scan, "arith"));
	});

	it("a successful check on the current chapter changes nothing", () => {
		const scan = scanTeachingCadence(tree, [
			newUserMessage(ADVANCE_CHAPTER_TEXT),
			quizzingMsg("m1", "expressions"),
		]);
		assert.equal(scan.manualChapter, "expressions");
		assert.equal(manualAdvanceProblem(scan, "expressions"), null);
	});
});

describe("chapterEndProblem: the explicit chapter-end event (review ruling 2)", () => {
	it("an UNFINISHED chapter's check bounces even at count zero — counting alone is not the gate", () => {
		const scan = scanTeachingCadence(tree, []);
		const problem = chapterEndProblem(scan, "arith");
		assert.ok(problem);
		assert.match(problem, /still being taught/);
		assert.match(problem, new RegExp(FINISH_CHAPTER_TOOL));
	});

	it("the finish event unlocks the chapter's single check", () => {
		const scan = scanTeachingCadence(tree, [finishMsg("f1", "arith")]);
		assert.equal(chapterEndProblem(scan, "arith"), null);
	});

	it("a spent chapter is named in the rejection", () => {
		const scan = scanTeachingCadence(tree, [finishMsg("f1", "arith"), quizzingMsg("m1", "arith")]);
		const problem = chapterEndProblem(scan, "arith");
		assert.ok(problem);
		assert.match(problem, /node "arith" has already been checked/);
	});

	it("failed and refused checks spend nothing — the retry stays unlocked (ruling 4)", () => {
		const scan = scanTeachingCadence(tree, [
			finishMsg("f1", "arith"),
			quizzingMsg("m1", "arith", "aborted"),
			quizzingMsg("m2", "arith"),
			refusalMsg("c_m2"),
		]);
		assert.equal(chapterEndProblem(scan, "arith"), null);
	});

	it("a mid-chapter check that was REFUSED leaves no trace (章中拒绝章末题)", () => {
		const scan = scanTeachingCadence(tree, [
			quizzingMsg("m1", "arith"), // attempted mid-chapter, but…
			refusalMsg("c_m1"), // …the gate refused it: never posed, never spent
		]);
		assert.equal(scan.quizzedCounts.size, 0);
		// After the chapter IS finished, its first clean check still passes.
		const later = scanTeachingCadence(tree, [
			quizzingMsg("m1", "arith"),
			refusalMsg("c_m1"),
			finishMsg("f1", "arith"),
		]);
		assert.equal(chapterEndProblem(later, "arith"), null);
	});

	it("finishedNow: this request's own finish call unlocks the check before persistence lands", () => {
		const scan = scanTeachingCadence(tree, []);
		assert.ok(chapterEndProblem(scan, "arith"));
		assert.equal(chapterEndProblem(scan, "arith", new Set(["arith"])), null);
	});
});

describe("quizMeArmed: the onDemand registry gate's signal", () => {
	it("no Quiz-me click ever: unarmed", () => {
		assert.equal(quizMeArmed(scanTeachingCadence(tree, [quizzingMsg("m1", "arith")])), false);
	});

	it("a click the last SUCCESSFUL pose already consumed: unarmed (单次考考我)", () => {
		const scan = scanTeachingCadence(tree, [
			newUserMessage(QUIZ_ME_TEXT),
			quizzingMsg("m1", "arith"),
		]);
		assert.equal(quizMeArmed(scan), false);
	});

	it("a click postdating the last successful pose: armed", () => {
		const scan = scanTeachingCadence(tree, [
			quizzingMsg("m1", "arith"),
			newUserMessage(QUIZ_ME_TEXT),
		]);
		assert.equal(quizMeArmed(scan), true);
	});

	it("a REFUSED pose does not consume the click — the retry stays armed (ruling 4)", () => {
		const scan = scanTeachingCadence(tree, [
			newUserMessage(QUIZ_ME_TEXT),
			quizzingMsg("m1", "arith"),
			refusalMsg("c_m1"),
		]);
		assert.equal(quizMeArmed(scan), true);
	});

	it("an ABORTED pose does not consume the click either", () => {
		const scan = scanTeachingCadence(tree, [
			newUserMessage(QUIZ_ME_TEXT),
			quizzingMsg("m1", "arith", "aborted"),
		]);
		assert.equal(quizMeArmed(scan), true);
	});
});

describe("createTeachTurnState: the per-request latch and finish events (ruling 3)", () => {
	it("onDemand: one spend engages the latch; finish events ride alongside", () => {
		const turn = createTeachTurnState(ON_DEMAND);
		assert.equal(turn.poseSpent(), false);
		turn.markFinished("arith");
		assert.equal(turn.finishedNow().has("arith"), true);
		assert.equal(turn.poseSpent(), false); // a finish is not a pose
		turn.spendPose();
		assert.equal(turn.poseSpent(), true);
	});

	it("chapterEnd latches too (one check per chapter → one pose per request)", () => {
		const turn = createTeachTurnState(CHAPTER_END);
		turn.spendPose();
		assert.equal(turn.poseSpent(), true);
	});

	it("perStep (doctrine) never latches — absent cadence either", () => {
		const doctrine = createTeachTurnState(DOCTRINE);
		doctrine.spendPose();
		assert.equal(doctrine.poseSpent(), false);
		const bare = createTeachTurnState();
		bare.spendPose();
		assert.equal(bare.poseSpent(), false);
	});
});

describe("the two clicks as input events", () => {
	it("parse round-trips both kinds", () => {
		assert.deepEqual(parseChatInput({ type: "advance-chapter" }), { type: "advance-chapter" });
		assert.deepEqual(parseChatInput({ type: "quiz-me" }), { type: "quiz-me" });
	});

	it("a teach record appends ONE canonical user message per click", () => {
		const advance = inputAppends({ messages: [], kind: "teach" }, parseChatInput({ type: "advance-chapter" }));
		assert.equal(advance.length, 1);
		assert.ok(isAdvanceChapterMessage(advance[0]!));
		const quizMe = inputAppends({ messages: [], kind: "teach" }, parseChatInput({ type: "quiz-me" }));
		assert.equal(quizMe.length, 1);
		assert.ok(isQuizMeMessage(quizMe[0]!));
	});

	it("practice sessions 400 honestly — no chapters there", () => {
		assert.throws(() => inputAppends({ messages: [], kind: "practice" }, parseChatInput({ type: "advance-chapter" })), ChatInputError);
		assert.throws(() => inputAppends({ messages: [], kind: "practice" }, parseChatInput({ type: "quiz-me" })), ChatInputError);
	});

	it("the appended marker actually moves the chapter (the wire-to-scan seam)", () => {
		const base = [quizzingMsg("m1", "arith")];
		const appends = inputAppends({ messages: base, kind: "teach" }, parseChatInput({ type: "advance-chapter" }));
		const moved = scanTeachingCadence(tree, [...base, ...appends]);
		assert.equal(moved.manualChapter, "expressions");
		assert.equal(manualAdvanceProblem(moved, "expressions"), null);
	});

	it("unknown input types still refuse at the parse boundary", () => {
		assert.throws(() => parseChatInput({ type: "nope" }), ChatInputError);
	});
});

describe("the settings chain: strict write, lenient read, doctrine defaults", () => {
	it("the PUT body accepts both keys and echoes them", () => {
		assert.deepEqual(
			parseAgentSettingsBody({ advance: "manual", quizFrequency: "onDemand" }),
			{ ok: true, settings: { advance: "manual", quizFrequency: "onDemand" } },
		);
	});

	it("the PUT body rejects out-of-enum values", () => {
		assert.equal(parseAgentSettingsBody({ advance: "skip" }).ok, false);
		assert.equal(parseAgentSettingsBody({ quizFrequency: "always" }).ok, false);
	});

	it("the disk sanitizer keeps the valid key and drops the junk", () => {
		const record = sanitizeUserSettings({ agent: { advance: "manual", quizFrequency: "sometimes" } });
		assert.deepEqual(record?.agent, { advance: "manual" });
	});

	it("resolution: absent keys → the doctrine defaults (old records)", () => {
		const effective = resolveSettings(null);
		assert.equal(effective.agent.advance, "auto");
		assert.equal(effective.agent.quizFrequency, "perStep");
	});

	it("resolution: explicit keys pass through untouched", () => {
		const effective = resolveSettings({ version: 1, agent: { advance: "manual", quizFrequency: "chapterEnd" } });
		assert.equal(effective.agent.advance, "manual");
		assert.equal(effective.agent.quizFrequency, "chapterEnd");
	});
});

describe("createTeacherTools: the registry gates", () => {
	it("unarmed onDemand turn: NO quizzing tool at all — the constraint is structural", () => {
		const chatId = newChat("cadence: unarmed onDemand");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [quizzingMsg("m1", "arith")]);
		const tools = createTeacherTools(teacherCtx(chatId), undefined, ON_DEMAND);
		assert.equal(tools.quiz, undefined);
		assert.equal(tools.explain, undefined);
		assert.equal(tools.finish_chapter, undefined); // not a chapterEnd session
		assert.ok(tools.ask_user_question); // dialogue never loses its tool
	});

	it("a trailing Quiz-me click arms the turn: the quiz returns; a REFUSED pose re-arms it", () => {
		const chatId = newChat("cadence: armed onDemand");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [quizzingMsg("m1", "arith"), newUserMessage(QUIZ_ME_TEXT)]);
		assert.ok(createTeacherTools(teacherCtx(chatId), undefined, ON_DEMAND).quiz);
		const retry = newChat("cadence: refused pose re-arms");
		chatStore.saveTree(retry, tree);
		chatStore.saveMessages(retry, [newUserMessage(QUIZ_ME_TEXT), quizzingMsg("m1", "arith"), refusalMsg("c_m1")]);
		assert.ok(createTeacherTools(teacherCtx(retry), undefined, ON_DEMAND).quiz);
	});

	it("chapterEnd registers the finish_chapter event tool", () => {
		const chatId = newChat("cadence: chapter-end registry");
		chatStore.saveTree(chatId, tree);
		const tools = createTeacherTools(teacherCtx(chatId), undefined, CHAPTER_END);
		assert.ok(tools.quiz);
		assert.equal(tools[FINISH_CHAPTER_TOOL]?.name, FINISH_CHAPTER_TOOL);
	});

	it("defaults contract: perStep and absent settings carry the full OLD registry — no finish tool", () => {
		const chatId = newChat("cadence: doctrine default");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [quizzingMsg("m1", "arith")]);
		assert.ok(createTeacherTools(teacherCtx(chatId), undefined, DOCTRINE).quiz);
		const bare = createTeacherTools(teacherCtx(chatId)); // bare agents, old sessions
		assert.ok(bare.quiz);
		assert.equal(bare.finish_chapter, undefined);
	});

	it("onDemand composes with free-recall mechanics: the armed tool is explain", () => {
		const chatId = newChat("cadence: armed free recall");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [newUserMessage(QUIZ_ME_TEXT)]);
		const tools = createTeacherTools(teacherCtx(chatId), { explain: true }, ON_DEMAND);
		assert.ok(tools.explain);
		assert.equal(tools.quiz, undefined);
	});
});

describe("finishChapterToolFor: the explicit chapter-end event at the call boundary", () => {
	it("a wrong nodeId bounces; the event tool follows the same nodeId contract", async () => {
		const chatId = newChat("cadence: finish bad node");
		chatStore.saveTree(chatId, tree);
		const res = await boundaryParse(finishChapterToolFor({ chatId, chatStore }, CHAPTER_END), { nodeId: "nope" });
		assert.equal(res.success, false);
		assert.match(problemLines(res.error).join("\n"), /matches no node/);
	});

	it("happy path: the ack lands and the SAME turn sees the unlock (ruling 2)", async () => {
		const chatId = newChat("cadence: finish happy");
		chatStore.saveTree(chatId, tree);
		const turn = createTeachTurnState(CHAPTER_END);
		const res = await boundaryParse(finishChapterToolFor({ chatId, chatStore }, CHAPTER_END, turn), { nodeId: "arith" });
		assert.equal(res.success, true);
		assert.equal(turn.finishedNow().has("arith"), true);
	});

	it("a double finish in one request bounces on the turn state", async () => {
		const chatId = newChat("cadence: finish twice");
		chatStore.saveTree(chatId, tree);
		const turn = createTeachTurnState(CHAPTER_END);
		const tool = finishChapterToolFor({ chatId, chatStore }, CHAPTER_END, turn);
		assert.equal((await boundaryParse(tool, { nodeId: "arith" })).success, true);
		const second = await boundaryParse(tool, { nodeId: "arith" });
		assert.equal(second.success, false);
		assert.match(problemLines(second.error).join("\n"), /exactly once per node/);
	});

	it("manual advance: only the CURRENT chapter may be finished", async () => {
		const chatId = newChat("cadence: finish manual");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [newUserMessage(ADVANCE_CHAPTER_TEXT)]); // chapter: expressions
		const cadence = { advance: "manual", quizFrequency: "chapterEnd" } as TeachingCadenceSettings;
		const wrong = await boundaryParse(finishChapterToolFor({ chatId, chatStore }, cadence), { nodeId: "arith" });
		assert.equal(wrong.success, false);
		assert.match(problemLines(wrong.error).join("\n"), /stay on node "expressions"/);
		const right = await boundaryParse(finishChapterToolFor({ chatId, chatStore }, cadence), { nodeId: "expressions" });
		assert.equal(right.success, true);
	});
});

describe("teachQuizToolFor / teachExplainToolFor: cadence enforcement at the call boundary", () => {
	it("defaults contract: no cadence — an out-of-chapter quiz passes (auto doctrine, old sessions)", async () => {
		const chatId = newChat("cadence: absent");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [quizzingMsg("m1", "arith")]);
		const res = await boundaryParse(teachQuizToolFor({ chatId, chatStore }), { ...validQuiz, nodeId: "expressions" });
		assert.equal(res.success, true);
	});

	it("manual: an out-of-chapter quiz is bounced with the chapter's name", async () => {
		const chatId = newChat("cadence: manual reject");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [quizzingMsg("m1", "arith")]);
		const res = await boundaryParse(teachQuizToolFor({ chatId, chatStore }, MANUAL), { ...validQuiz, nodeId: "expressions" });
		assert.equal(res.success, false);
		assert.match(problemLines(res.error).join("\n"), /stay on node "arith"/);
	});

	it("manual: same-chapter follow-ups and re-checks stay welcome (连续追问)", async () => {
		const chatId = newChat("cadence: manual same-node");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [quizzingMsg("m1", "arith"), quizzingMsg("m2", "arith")]);
		const res = await boundaryParse(teachQuizToolFor({ chatId, chatStore }, MANUAL), { ...validQuiz, nodeId: "arith" });
		assert.equal(res.success, true);
	});

	it("manual: the Next-chapter click switches the rule to the successor (点击下一章)", async () => {
		const chatId = newChat("cadence: manual advanced");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [quizzingMsg("m1", "arith"), newUserMessage(ADVANCE_CHAPTER_TEXT)]);
		const res = await boundaryParse(teachQuizToolFor({ chatId, chatStore }, MANUAL), { ...validQuiz, nodeId: "expressions" });
		assert.equal(res.success, true);
	});

	it("chapterEnd: a mid-chapter check bounces on the finish-event rule; the same-turn finish unlocks it", async () => {
		const chatId = newChat("cadence: chapter-end event flow");
		chatStore.saveTree(chatId, tree);
		const turn = createTeachTurnState(CHAPTER_END);
		const quiz = teachQuizToolFor({ chatId, chatStore }, CHAPTER_END, turn);
		const finish = finishChapterToolFor({ chatId, chatStore }, CHAPTER_END, turn);
		const midChapter = await boundaryParse(quiz, { ...validQuiz, nodeId: "arith" });
		assert.equal(midChapter.success, false);
		assert.match(problemLines(midChapter.error).join("\n"), /still being taught/);
		assert.equal((await boundaryParse(finish, { nodeId: "arith" })).success, true);
		const unlocked = await boundaryParse(quiz, { ...validQuiz, nodeId: "arith" });
		assert.equal(unlocked.success, true); // finish → check, one request
		const secondPose = await boundaryParse(quiz, { ...validQuiz, nodeId: "arith" });
		assert.equal(secondPose.success, false); // ONE pose per request (ruling 3)
		assert.match(problemLines(secondPose.error).join("\n"), /ONE quizzing check/);
	});

	it("chapterEnd: a chapter's second check bounces across turns (the persisted count)", async () => {
		const chatId = newChat("cadence: chapter-end budget");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [finishMsg("f1", "arith"), quizzingMsg("m1", "arith")]);
		const again = await boundaryParse(teachQuizToolFor({ chatId, chatStore }, CHAPTER_END), { ...validQuiz, nodeId: "arith" });
		assert.equal(again.success, false);
		assert.match(problemLines(again.error).join("\n"), /already been checked/);
	});

	it("COMBINATION manual × chapterEnd: one call surfaces BOTH problems", async () => {
		const chatId = newChat("cadence: manual + chapter-end");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [quizzingMsg("m1", "arith")]);
		const res = await boundaryParse(
			teachQuizToolFor({ chatId, chatStore }, { advance: "manual", quizFrequency: "chapterEnd" }),
			{ ...validQuiz, nodeId: "expressions" },
		);
		assert.equal(res.success, false);
		const msg = problemLines(res.error).join("\n");
		assert.match(msg, /stay on node "arith"/); // the manual chapter
		assert.match(msg, /still being taught/); // the chapter-end event gate
	});

	it("onDemand: the latch bounces the SECOND pose in one request; a refused attempt keeps the latch (失败重试)", async () => {
		const chatId = newChat("cadence: on-demand latch");
		chatStore.saveTree(chatId, tree);
		const turn = createTeachTurnState(ON_DEMAND);
		const quiz = teachQuizToolFor({ chatId, chatStore }, ON_DEMAND, turn);
		// A REFUSED attempt (out-of-chapter? no — onDemand allows any node; use
		// a bad authoring input instead) must NOT spend the latch:
		const refused = await boundaryParse(quiz, { ...validQuiz, nodeId: "nope-node" });
		assert.equal(refused.success, false); // nodeId contract refusal
		assert.equal(turn.poseSpent(), false);
		const first = await boundaryParse(quiz, { ...validQuiz, nodeId: "arith" });
		assert.equal(first.success, true);
		assert.equal(turn.poseSpent(), true);
		const second = await boundaryParse(quiz, { ...validQuiz, nodeId: "arith" });
		assert.equal(second.success, false);
		assert.match(problemLines(second.error).join("\n"), new RegExp(ONE_POSE_PER_TURN_LINE));
	});

	it("the teach explain chains the same cadence AND the same latch (free recall is equally constrained)", async () => {
		const chatId = newChat("cadence: explain manual reject");
		chatStore.saveTree(chatId, tree);
		chatStore.saveMessages(chatId, [quizzingMsg("m1", "arith")]);
		const res = await boundaryParse(teachExplainToolFor({ chatId, chatStore }, MANUAL), { ...validExplain, nodeId: "expressions" });
		assert.equal(res.success, false);
		assert.match(problemLines(res.error).join("\n"), /stay on node "arith"/);
		const turn = createTeachTurnState(ON_DEMAND);
		const explain = teachExplainToolFor({ chatId, chatStore }, ON_DEMAND, turn);
		assert.equal((await boundaryParse(explain, validExplain)).success, true);
		const second = await boundaryParse(explain, validExplain);
		assert.equal(second.success, false);
		assert.match(problemLines(second.error).join("\n"), /ONE quizzing check/);
	});
});

describe("PluginQuestionLedger: the plugin teach questions share the cadence (rulings 2–4)", () => {
	/** A teach-capable plugin definition + the ledger harness (the
	 *  grading-core idiom): fake agent, one bound call, execute. */
	function harness(cadence?: PluginTeachCadence, variant: PluginQuestionVariant = "teach") {
		const definition = preparePluginQuestionType({
			id: "example",
			label: "Example",
			contractVersion: 1,
			showThinking: false,
			questionSchema: Type.Object({ source: Type.String() }),
			answerSchema: Type.Any(),
			probe: { toolName: "ask_example", description: "Ask an example" },
			teach: { toolName: "teach_example", description: "Teach an example" },
		} as PluginQuestionTypeDefinition);
		const ledger = new PluginQuestionLedger(
			[{ pluginId: "fixture", definition, variant, signal: new AbortController().signal, requireActive() {} }],
			"chat",
			() => true,
			cadence,
		);
		let listener!: (event: AgentEvent) => void;
		ledger.bind({ subscribe(callback: typeof listener) { listener = callback; } } as unknown as Agent);
		const args = { type: "check", nodeId: "arith", question: "Question?", payload: { source: "source" } };
		const call = { type: "toolCall", id: "call", name: "teach_example", arguments: args };
		const assistant = { role: "assistant", content: [call] } as unknown as AgentMessage;
		listener({ type: "message_start", message: assistant });
		/** The occurrence binding is single-use and identity-bound — every
		 *  execute needs its exact arguments object bound first. */
		const bind = (attempt: object) => ledger.validatedCall({ toolCall: call, assistantMessage: assistant, args: attempt } as never);
		bind(args);
		return { ledger, args, call, assistant, bind };
	}

	it("no cadence: the teach variant registers (old callers, defaults contract)", () => {
		assert.equal(harness().ledger.tools.length, 1);
	});

	it("an UNARMED cadence registers NO teach variant — plugin parity with the native registry gate", () => {
		const cadence: PluginTeachCadence = { armed: false, problemsFor: () => [], turn: createTeachTurnState(ON_DEMAND) };
		assert.equal(harness(cadence).ledger.tools.length, 0);
		// Probe variants stay always-on (the prober is cadence-exempt).
		const probeLedger = harness(cadence, "probe");
		assert.equal(probeLedger.ledger.tools.length, 1);
		assert.equal(probeLedger.ledger.tools[0]!.name, "ask_example");
	});

	it("an armed cadence chains problemsFor into the plugin pose (the manual rule, plugin-side)", async () => {
		const chatId = newChat("cadence: plugin manual");
		chatStore.saveTree(chatId, tree);
		const cadence: PluginTeachCadence = {
			armed: true,
			problemsFor: (nodeId) => {
				const scan = scanTeachingCadence(tree, chatStore.getChat(chatId)?.messages ?? []);
				const problem = manualAdvanceProblem(scan, nodeId);
				return problem ? [problem] : [];
			},
			turn: createTeachTurnState(MANUAL),
		};
		const { ledger, args, bind } = harness(cadence);
		const refused = { ...args, nodeId: "expressions" };
		bind(refused);
		const refusal = await ledger.tools[0]!.execute("call", refused);
		assert.equal((refusal as { isError?: boolean }).isError, true);
		bind(args);
		const posed = await ledger.tools[0]!.execute("call", args);
		assert.equal((posed as { isError?: boolean }).isError, undefined);
	});

	it("the SHARED latch: one successful plugin pose per request, and a native pose spends it too", async () => {
		const chatId = newChat("cadence: plugin latch");
		chatStore.saveTree(chatId, tree);
		const turn = createTeachTurnState(ON_DEMAND);
		const cadence: PluginTeachCadence = { armed: true, problemsFor: () => [], turn };
		const { ledger, args, bind } = harness(cadence);
		const first = await ledger.tools[0]!.execute("call", args);
		assert.equal((first as { isError?: boolean }).isError, undefined);
		assert.equal(turn.poseSpent(), true);
		bind(args);
		const second = await ledger.tools[0]!.execute("call", args);
		assert.equal((second as { isError?: boolean }).isError, true);
		const lines = ((second as AgentToolResult<{ tool: string; problems: string[] }>).details.problems ?? []).join("\n");
		assert.match(lines, new RegExp(ONE_POSE_PER_TURN_LINE));
		// Cross-family: a native quiz AFTER the plugin pose bounces on the
		// same latch (one click, ONE question, whatever asks it).
		const native = teachQuizToolFor({ chatId, chatStore }, ON_DEMAND, turn);
		const nativeRes = await boundaryParse(native, validQuiz);
		assert.equal(nativeRes.success, false);
		assert.match(problemLines(nativeRes.error).join("\n"), /ONE quizzing check/);
	});

	it("a posed plugin question COUNTS in the scan (annotation status posed = proof)", async () => {
		const cadence: PluginTeachCadence = { armed: true, problemsFor: () => [], turn: createTeachTurnState(ON_DEMAND) };
		const { ledger, args, assistant } = harness(cadence);
		await ledger.tools[0]!.execute("call", args);
		const settled = ledger.settled([assistant], [{ ...assistant, id: "assistant" } as AgentMessage])[0] as unknown as Record<string, unknown>;
		const scan = scanTeachingCadence(tree, [settled as never, newUserMessage(QUIZ_ME_TEXT)]);
		// The marker PRECEDED the settled message in this array: unarmed.
		assert.equal(quizMeArmed(scanTeachingCadence(tree, [settled as never])), false);
		// A marker AFTER the plugin pose: armed — the pose consumed the old one.
		assert.equal(quizMeArmed(scan), true);
	});
});

describe("teachingCadencePrompt: the model-facing appendix", () => {
	it("prober sessions and absent settings append nothing", () => {
		assert.equal(teachingCadencePrompt("prober", MANUAL), "");
		assert.equal(teachingCadencePrompt("teacher"), "");
	});

	it("defaults contract: the doctrine values append nothing either", () => {
		assert.equal(teachingCadencePrompt("teacher", DOCTRINE), "");
	});

	it("each non-default value contributes its block", () => {
		assert.match(teachingCadencePrompt("teacher", MANUAL), /learner-controlled/);
		assert.match(teachingCadencePrompt("teacher", CHAPTER_END), /chapter-end cadence/);
		assert.match(teachingCadencePrompt("teacher", ON_DEMAND), /on demand/);
	});

	it("the chapter-end block teaches the finish_chapter event; the on-demand block teaches the retry", () => {
		assert.match(teachingCadencePrompt("teacher", CHAPTER_END), new RegExp(FINISH_CHAPTER_TOOL));
		assert.match(teachingCadencePrompt("teacher", ON_DEMAND), /refused attempt may be retried/);
	});

	it("manual × chapterEnd joins both blocks with the divider", () => {
		const prompt = teachingCadencePrompt("teacher", { advance: "manual", quizFrequency: "chapterEnd" });
		assert.match(prompt, /learner-controlled/);
		assert.match(prompt, /chapter-end cadence/);
		assert.ok(prompt.includes("\n\n---\n\n"));
	});
});

describe("onDemand verbal arming + the 陀螺偏 regression (owner 2026-12-02, relayed ×2)", () => {
	const CONCEPT_QUESTION = "陀螺偏又是什么传感器。我好想对传感器不是很了解。";

	it("a concept question NEVER arms — the unarmed scan is the structural half of the fix", () => {
		const scan = scanTeachingCadence(tree, [newUserMessage(CONCEPT_QUESTION)]);
		assert.equal(scan.quizMeIndex, -1, "no marker, no verbal request → unarmed");
		assert.equal(quizMeArmed(scan), false);
	});

	it("natural phrasing arms — 照抄口令 is NOT required (acceptance round 2)", () => {
		for (const text of ["给我出道题", "我想练一下刚讲的陀螺仪", " 考考我 ", "Quiz me!", "出道题", "来一题吧"]) {
			const scan = scanTeachingCadence(tree, [newUserMessage(text)]);
			assert.equal(quizMeArmed(scan), true, `「${text}」 should arm`);
		}
	});

	it("round-3 REAL-USER counterexamples never arm — complaints/why/meta/later are not requests", () => {
		for (const text of [
			"每次chat他都要考我就很烦",
			"别讲完又用选择卡或者文字反问来考我",
			"你为什么每次都要考我？我还有疑问。",
			"先给我讲明白，再考我",
			"待会再考我",
			"我不想练",
			"“出道题”是什么意思",
			CONCEPT_QUESTION,
		]) {
			const scan = scanTeachingCadence(tree, [newUserMessage(text)]);
			assert.equal(quizMeArmed(scan), false, `「${text}」 must not arm`);
		}
	});

	it("an unconsumed request does NOT hang: any later non-request user message cancels it", () => {
		const withdrawal = scanTeachingCadence(tree, [newUserMessage("出道题"), newUserMessage("先别考，我对陀螺偏还有疑问")]);
		assert.equal(quizMeArmed(withdrawal), false, "「先别考」 resumes teaching; the old request is gone");
		const movedOn = scanTeachingCadence(tree, [newUserMessage("出道题"), newUserMessage("对了，地图那边我还想再问问")]);
		assert.equal(quizMeArmed(movedOn), false);
		// …but the request's OWN turn keeps the technical retry (refusal ≠ cancel).
		const sameTurnRetry = scanTeachingCadence(tree, [newUserMessage("出道题"), quizzingMsg("m1", "expressions"), refusalMsg("c_m1")]);
		assert.equal(quizMeArmed(sameTurnRetry), true);
	});

	it("ONE request buys ONE check: a posed check consumes the arming", () => {
		const armed = scanTeachingCadence(tree, [newUserMessage("出道题"), quizzingMsg("m1", "arith")]);
		assert.equal(quizMeArmed(armed), false, "the successful pose consumed the request");
	});

	it("the appendix names natural triggers, forbids the ask-card vehicle, suspends the per-step cycle, and teaches the conservative bias", () => {
		const prompt = teachingCadencePrompt("teacher", ON_DEMAND);
		assert.match(prompt, /考考我/);
		assert.match(prompt, /给我出道题/);
		assert.match(prompt, /he never needs an incantation/);
		assert.match(prompt, /clearly points at NOW/);
		assert.match(prompt, /TEACH FIRST/);
		assert.match(prompt, /ask_user_question choice-card used as a test/);
		assert.match(prompt, /SUSPENDS the per-step predict/);
		assert.match(prompt, /ONE armed request buys exactly ONE check/);
		assert.match(prompt, /先别考/);
		assert.match(prompt, /待会再考/);
	});
});
