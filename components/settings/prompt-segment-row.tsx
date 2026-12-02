"use client";

import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Toggle } from "./controls";

export function promptSegmentName(path: string): string {
	const name = (path.split("/").at(-1) ?? "").replace(/\.[^.]+$/, "").replace(/^[\d-]+/, "").replace(/-+/g, " ");
	return name.charAt(0).toUpperCase() + name.slice(1);
}

export function PromptSegmentRow({ path, usageHint, hasOverride, enabled, busy, switching, error, custom, onView, onEdit, onToggle }: {
	path: string;
	usageHint?: string;
	hasOverride: boolean;
	enabled: boolean;
	busy: boolean;
	switching: boolean;
	error?: string;
	/** A user-authored skill: no default version exists (hide 查看默认),
	 *  the edit button always reads 编辑技能, and the usage line is a plain
	 *  on/off — there is no default to fall back to. */
	custom?: boolean;
	onView: (row: HTMLDivElement) => void;
	onEdit: (row: HTMLDivElement) => void;
	onToggle: (enabled: boolean) => void;
}) {
	const name = promptSegmentName(path);
	const row = useRef<HTMLDivElement>(null);
	return <div ref={row} role="group" aria-label={name} tabIndex={-1} data-testid={`prompt-segment-${path}`} className="border-t border-border/50 py-2 font-ui focus-visible:outline-1 focus-visible:outline-ring">
		<div data-testid={`prompt-row-${path}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
			<div className="min-w-0 flex-1 basis-44">
				<p className="font-prose text-(length:--lh-prose-size) text-foreground">{name}{custom && <span className="ml-2 rounded-sm border border-border/70 px-1 py-px align-middle text-[10px] uppercase tracking-wide text-muted-foreground">技能</span>}</p>
				{usageHint && <p className="mt-0.5 text-xs text-muted-foreground">{usageHint}</p>}
			</div>
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				{!custom && <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => { if (row.current) onView(row.current); }}>查看默认</Button>}
				<Button type="button" size="xs" variant="outline" className={cn("w-[17ch]", switching && !busy && "disabled:opacity-100")} disabled={busy || switching} onClick={() => { if (row.current) onEdit(row.current); }}>
					{custom ? "编辑技能" : hasOverride ? "编辑覆盖版本" : "+ 添加覆盖版本"}
				</Button>
				<div className="flex items-center gap-2 sm:ml-2">
					<span className="w-[20ch] text-xs text-muted-foreground">{custom
						? <>使用中：<span className="text-foreground">{enabled ? "开" : "关"}</span></>
						: <>使用中：<span className="text-foreground">{enabled ? "你的版本" : "默认"}</span></>}</span>
					<span className={cn("flex", !hasOverride && !custom && "opacity-40")}>
						<Toggle label={custom ? `启用技能 ${name}` : `对 ${name} 使用你的覆盖版本`} title={custom ? "启用或停用该技能" : "使用你的覆盖版本而非默认版本"} testid={`toggle-use-your-override-for-${name.toLowerCase().replace(/[^a-z0-9一-鿿]+/g, "-")}`} checked={enabled} disabled={(!hasOverride && !custom) || busy || switching} onChange={onToggle} />
					</span>
				</div>
			</div>
		</div>
		{error && <p role="alert" className="mt-1 text-xs text-error">{error}</p>}
	</div>;
}
