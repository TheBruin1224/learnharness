"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import { HostDialog } from "@/components/host-dialog";
import type { CloseOutcome } from "@/components/interaction-layers";
import { Button } from "@/components/ui/button";
import { PromptText } from "./prompt-text";
import { SettingsSegmentedControl } from "./controls";
import { parseSkillImport, SKILL_IMPORT_MAX_BYTES, slugifySkillName } from "./skill-import";
import type { PromptAgent } from "@/src/core";

export type PromptSaveOutcome = "saved" | "save-failed" | "activation-failed";
export type PromptDeleteOutcome = "deleted" | "delete-failed" | "settings-busy";
export type PromptCreateOutcome = "saved" | "save-failed";
export type PromptAgentChoice = Extract<PromptAgent, "teacher" | "prober" | "practice">;

export function PromptSegmentDialog({ name, source, override, mode, custom, returnFocusFallback, onSave, onCreate, onDelete, onClose }: {
	name: string;
	returnFocusFallback: HTMLElement;
	source: string;
	override: string | null;
	mode: "view" | "edit" | "create";
	/** A user-authored segment (skill): no default version exists — copy
	 *  and actions reword, and delete removes the skill itself. */
	custom?: boolean;
	onSave: (text: string, writeText: boolean) => Promise<PromptSaveOutcome>;
	onCreate?: (agent: PromptAgentChoice, name: string, text: string) => Promise<PromptCreateOutcome>;
	onDelete: () => Promise<PromptDeleteOutcome>;
	onClose: () => void;
}) {
	const editing = mode === "edit";
	const creating = mode === "create";
	const [savedText, setSavedText] = useState(override);
	const [text, setText] = useState(editing ? override ?? source : source);
	const [preview, setPreview] = useState(!editing);
	const [busy, setBusy] = useState<"save" | "delete" | null>(null);
	const pending = useRef(false);
	const [activationFailed, setActivationFailed] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [confirmDiscard, setConfirmDiscard] = useState(false);
	const keepEditing = useRef<HTMLButtonElement>(null);
	const returningToDraft = useRef(false);
	const closeButton = useRef<HTMLButtonElement>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const titleId = useId(), nameId = useId();
	// Create-mode state: role, display name, imported filename (kept only
	// for the preview line — the route derives the real path server-side).
	const [skillAgent, setSkillAgent] = useState<PromptAgentChoice>("teacher");
	const [skillName, setSkillName] = useState("");
	const [skillSource, setSkillSource] = useState("");
	const fileInput = useRef<HTMLInputElement>(null);
	const dirty = creating
		? text.trim().length > 0
		: editing && text !== (savedText ?? source);
	const title = creating
		? "添加技能"
		: !editing
			? "查看默认版本"
			: savedText === null
				? custom ? "编辑技能" : "添加覆盖版本"
				: custom ? "编辑技能" : "编辑覆盖版本";
	const slugPreview = slugifySkillName(skillName);

	useLayoutEffect(() => {
		if (confirmDiscard) keepEditing.current?.focus();
		else if (returningToDraft.current) {
			returningToDraft.current = false;
			(preview ? closeButton.current : field.current)?.focus();
		}
	}, [confirmDiscard, preview]);

	function resumeEditing() {
		returningToDraft.current = true;
		setConfirmDiscard(false);
	}

	function requestClose(): CloseOutcome {
		if (pending.current) return "blocked";
		if (confirmDiscard) {
			resumeEditing();
			return "handled-without-close";
		}
		if (dirty) {
			setConfirmDiscard(true);
			return "handled-without-close";
		}
		onClose();
		return "closed";
	}

	async function save() {
		if (pending.current || (!dirty && !activationFailed)) return;
		pending.current = true;
		setBusy("save");
		setError(null);
		if (creating) {
			try {
				const result = onCreate ? await onCreate(skillAgent, skillName, text) : "save-failed";
				if (result === "saved") onClose();
				else setError("无法创建技能。你的内容仍在。");
			} finally {
				pending.current = false;
				setBusy(null);
			}
			return;
		}
		try {
			const result = await onSave(text, dirty);
			if (result === "saved") onClose();
			else if (result === "activation-failed") {
				setSavedText(text);
				setActivationFailed(true);
				setError(custom ? "技能已保存，但未能启用。请在下方重试启用。" : "覆盖版本已保存，但未能启用。请在下方重试启用。");
			} else setError(custom ? "无法保存技能。你的修改仍在。" : "无法保存覆盖版本。你的修改仍在。");
		} finally {
			pending.current = false;
			setBusy(null);
		}
	}

	async function remove() {
		if (pending.current || savedText === null || dirty) return;
		pending.current = true;
		setBusy("delete");
		setError(null);
		try {
			const result = await onDelete();
			if (result === "deleted") onClose();
			else if (result === "settings-busy") setError(custom ? "设置仍在保存中。保存完成后再试一次移除技能。" : "设置仍在保存中。保存完成后再试一次删除覆盖版本。");
			else setError(custom ? "无法移除技能。" : "无法删除覆盖版本。");
		} finally {
			pending.current = false;
			setBusy(null);
		}
	}

	function importFile(file: File) {
		if (file.size > SKILL_IMPORT_MAX_BYTES) {
			setError(`文件超过 ${Math.round(SKILL_IMPORT_MAX_BYTES / 1024)} KB 上限。`);
			return;
		}
		void file.text().then((raw) => {
			const { name: frontName, body } = parseSkillImport(raw);
			setText(body);
			setPreview(false);
			if (!skillName.trim() && frontName) setSkillName(frontName);
			setSkillSource(file.name);
			setError(null);
		}).catch(() => setError("无法读取该文件。"));
	}

	return <HostDialog open onClose={requestClose} returnFocusFallback={returnFocusFallback} aria-labelledby={titleId} aria-describedby={nameId}
		backdropProps={{ className: "fixed inset-0 flex items-center justify-center bg-background/80" }}
		frame={<div aria-busy={busy !== null} data-testid="prompt-segment-dialog" className="settings-dialog-pop mx-4 flex h-[720px] max-h-[90dvh] w-full max-w-4xl flex-col overflow-hidden rounded-md border border-border bg-card font-ui shadow-xl" />}>
		<header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
			<div className="min-w-0">
				<h2 id={titleId} className="text-sm font-semibold">{title}</h2>
				<p id={nameId} className="mt-0.5 font-prose text-(length:--lh-prose-size) text-muted-foreground">{creating ? (skillSource || "支持直接导入 .md 技能文件，自动跳过文件头") : name}</p>
			</div>
			<SettingsSegmentedControl label="提示词显示方式" disabled={confirmDiscard}
				options={[{ value: "markdown", label: "Markdown" }, { value: "preview", label: "预览" }]}
				value={preview ? "preview" : "markdown"} onChange={next => setPreview(next === "preview")} />
		</header>
		{creating && <div className="flex shrink-0 flex-wrap items-end gap-x-6 gap-y-3 border-b border-border px-4 py-3">
			<label className="flex flex-col gap-1 text-xs text-muted-foreground">
				名称（用作文件名，只保留字母、数字和连字符）
				<input value={skillName} data-testid="skill-name-input" maxLength={80}
					onChange={event => { setSkillName(event.target.value); setError(null); }}
					className="h-8 w-64 rounded-md border border-border bg-background px-2 text-sm text-foreground outline-none focus-visible:outline-1 focus-visible:outline-ring" />
				<span className="text-[11px] text-muted-foreground/80">{slugPreview ? `teacher 片段名示例：${slugPreview}` : " "}</span>
			</label>
			<SettingsSegmentedControl label="应用于"
				options={[{ value: "teacher", label: "教师" }, { value: "prober", label: "探测" }, { value: "practice", label: "练习" }]}
				value={skillAgent} onChange={next => setSkillAgent(next as PromptAgentChoice)} />
			<input ref={fileInput} type="file" accept=".md,text/markdown,text/plain" className="hidden"
				data-testid="skill-import-input" onChange={event => {
					const file = event.target.files?.[0];
					if (file) importFile(file);
					event.target.value = "";
				}} />
			<Button type="button" variant="outline" size="sm" disabled={busy !== null} data-testid="skill-import-button"
				onClick={() => fileInput.current?.click()}>导入 .md 文件</Button>
		</div>}
		<div className="flex min-h-0 flex-1 flex-col px-4 pt-4" inert={confirmDiscard}>
			<PromptText text={text} preview={preview} fieldRef={field} onChange={editing || creating ? setText : undefined} busy={busy !== null} />
		</div>
		<footer className="flex shrink-0 flex-col gap-2 px-4 py-3">
			{error && <p role="alert" className="text-xs text-error">{error}</p>}
			{confirmDiscard ? <div className="flex flex-wrap items-center justify-between gap-2">
				<p role="status" className="text-xs">放弃未保存的修改？</p>
				<div className="ml-auto flex gap-2">
					<Button ref={keepEditing} type="button" variant="outline" size="sm" onClick={resumeEditing}>继续编辑</Button>
					<Button type="button" variant="destructive" size="sm" onClick={onClose}>放弃修改</Button>
				</div>
			</div> : <div className="flex flex-wrap items-center justify-between gap-2">
				{editing && savedText !== null && <button type="button" className="rounded-sm border border-destructive/50 bg-destructive/10 px-3 py-1.5 text-xs text-destructive transition-colors hover:bg-destructive/20 disabled:opacity-40" disabled={busy !== null || dirty} onClick={() => void remove()}>{busy === "delete" ? (custom ? "正在移除…" : "正在删除…") : custom ? "移除技能" : "删除覆盖版本"}</button>}
				<div className="ml-auto flex gap-2">
					<Button ref={closeButton} type="button" variant="ghost" size="sm" disabled={busy !== null} onClick={requestClose}>关闭</Button>
					{(editing || creating) && <Button type="button" size="sm" disabled={busy !== null || (creating ? text.trim().length === 0 : (!dirty && !activationFailed))} onClick={() => void save()}>
						{busy === "save" ? "正在保存…" : creating ? "创建并启用" : activationFailed && !dirty ? "重试启用" : "保存并启用"}
					</Button>}
				</div>
			</div>}
		</footer>
	</HostDialog>;
}
