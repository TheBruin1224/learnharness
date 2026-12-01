import type {
  PluginFrontendContext, PluginModelValue, PluginThinkingPickerProps, PluginStandardComposerProps,
  PluginSettingsSchema, PluginWidgetHandle,
  PluginThinkingPickerProps as ThinkingProps, PluginButtonProps,
} from "learnharness-plugin-api";
import { Scope, button, element, example, family, note, readout, row } from "./dom.ts";
import { mountOverlayExamples, openPageSurfaceDemo } from "./surfaces.ts";
import { mountTreeDemo } from "./tree.ts";

type Thinking = PluginThinkingPickerProps["value"];
export const FAMILY_IDS = ["pickers", "composer", "dictation", "standard-composer", "buttons", "settings", "markdown", "tree", "worker-results", "menus", "dialogs", "surfaces"] as const;

export function mountGallery(container: HTMLElement, ctx: PluginFrontendContext, signal: AbortSignal): () => void {
  const scope = new Scope(signal);
  if (signal.aborted) return scope.dispose;
  const root = element("div", undefined, "ui-showcase");
  root.dataset.showcase = "gallery";
  container.append(root);
  scope.own(() => root.remove());
  note(root, "宿主 UI 示例。取值与回调读数都是此视图的本地状态，离开时即重置。发送与停止只模拟本地状态，不会调用模型。听写是真实的，只有在你明确启动时才会使用所配置的语音提供商。");
  const ui = ctx.ui;

  family(ui, root, scope, "pickers", "选择器", (body, life) => {
    note(body, "模型与思考控件使用真实的宿主目录。它们的联动选择只保留在此分区内；核心默认值不会被更改。");
    let model: PluginModelValue | undefined;
    let thinking: Thinking;
    let lastCallback = "none";
    const show = readout(body, "pickers");
    let thinkingPicker: PluginWidgetHandle<ThinkingProps>;
    const modelPicker = life.widget(ui.mountModelPicker(example(body, "model-picker", "模型"), {
      value: model, onChange(value) {
        if (life.signal.aborted) return;
        model = value; thinking = undefined; lastCallback = "model.onChange (thinking cleared)";
        modelPicker.update({ value: model });
        thinkingPicker.update({ model, value: thinking }); render();
      },
    }, { signal: life.signal }));
    thinkingPicker = life.widget(ui.mountThinkingPicker(example(body, "thinking-picker", "此模型的思考"), {
      model, value: thinking, onChange(value) {
        if (life.signal.aborted) return;
        thinking = value; lastCallback = "thinking.onChange";
        thinkingPicker.update({ value }); render();
      },
    }, { signal: life.signal }));
    let knowledge: readonly string[] = [];
    note(body, "选择只保留在此演示本地。宿主选择器还提供来源管理操作；那些会影响你的真实来源。");
    const knowledgePicker = life.widget(ui.mountKnowledgePicker(example(body, "knowledge-picker", "知识选择"), {
      value: knowledge, onChange(value) {
        if (life.signal.aborted) return;
        knowledge = [...value]; lastCallback = "knowledge.onChange";
        knowledgePicker.update({ value: knowledge }); render();
      },
    }, { signal: life.signal }));
    function render() { show({ model: model ?? null, thinking: thinking ?? null, knowledge, lastCallback }); }
    render();
  });

  family(ui, root, scope, "composer", "输入框", (body, life) => {
    note(body, "发送会进入本地忙碌状态并保留你的草稿。草稿非空的忙碌期间，宿主会保持发送可用以便插话。清空草稿即可露出停止，或使用完成模拟——它在整个忙碌期间都可用。不会发送或保存任何内容。");
    let value = ""; let busy = false; let sends = 0; let lastCallback = "none";
    const show = readout(body, "composer");
    const composer = life.widget(ui.mountComposer(example(body, "composer", "独立输入框"), {
      value, placeholder: "输入一个本地草稿", autoFocus: false, canSend: false,
      onChange(next) { if (!life.signal.aborted) { value = next; lastCallback = "onChange"; render(); } },
      onSend() { if (!life.signal.aborted && value.trim()) { busy = true; sends++; lastCallback = "onSend (local simulation)"; render(); } },
      onStop() { if (!life.signal.aborted) { busy = false; lastCallback = "onStop (local simulation)"; render(); } },
    }, { signal: life.signal }));
    const complete = button(ui, body, life, "complete-composer", { label: "完成模拟", disabled: true, variant: "outline", onClick() { busy = false; lastCallback = "simulation completed"; render(); } });
    function render() { composer.update({ value, busy, canSend: !!value.trim() }); complete.update({ disabled: !busy }); show({ draft: value, busy, sends, lastCallback }); }
    render();
  });

  family(ui, root, scope, "dictation", "听写", (body, life) => {
    note(body, "真实听写：明确选择「听写」或麦克风才会使用你配置的语音提供商。这会把音频发送给该提供商，可能产生费用。任何内容都不会自动启动。结束会等待最终转写送达；取消只影响此控件的录音，不影响其他使用者。");
    let transcript = ""; let deliveries = 0; let lastCallback = "none";
    const show = readout(body, "dictation");
    const dictation = ui.mountDictation(example(body, "dictation", "宿主听写控件"), {
      onTranscript(text) { if (!life.signal.aborted) { transcript = join(transcript, text); deliveries++; lastCallback = "onTranscript"; render(); } },
    }, { signal: life.signal });
    life.own(() => dictation.dispose());
    const controls = row(body);
    button(ui, controls, life, "dictate", { label: "听写", onClick() { lastCallback = "toggle requested (not recording status)"; render(); dictation.toggle(); } });
    button(ui, controls, life, "finish-dictation", { label: "结束听写", variant: "outline", async onClick() {
      await dictation.finish();
      if (!life.signal.aborted) { lastCallback = "finish resolved after final delivery"; render(); }
    } });
    button(ui, controls, life, "cancel-dictation", { label: "取消听写", variant: "outline", onClick() { dictation.cancel(); lastCallback = "cancel requested"; render(); } });
    function render() { show({ transcript, deliveries, lastCallback }); }
    render();
  });

  family(ui, root, scope, "standard-composer", "标准输入框", (body, life) => {
    note(body, "独立的本地模型、思考与草稿状态。在这个本地模拟之前，发送会通过宿主 API 等待最终听写送达，并保留你的草稿。草稿非空的忙碌期间，宿主会保持发送可用以便插话。清空草稿即可露出停止，或使用完成模拟——它在整个忙碌期间都可用。麦克风会明确启动使用你所配置语音提供商的真实听写；它可能发送音频并产生费用。");
    let value = ""; let model: PluginModelValue | undefined; let thinking: Thinking;
    let busy = false; let sends = 0; let deliveries = 0; let lastCallback = "none"; let lastSent = "";
    const show = readout(body, "standard-composer");
    let composer: PluginWidgetHandle<PluginStandardComposerProps>;
    let complete: PluginWidgetHandle<PluginButtonProps>;
    const props = (): PluginStandardComposerProps => ({
      composer: {
        value, busy, autoFocus: false, placeholder: "独立的本地草稿",
        onChange(next) { if (!life.signal.aborted) { value = next; lastCallback = "composer.onChange"; render(); } },
        onSend() { if (!life.signal.aborted && value.trim()) { lastSent = value; busy = true; sends++; lastCallback = "composer.onSend (after final dictation; local simulation)"; render(); } },
        onStop() { if (!life.signal.aborted) { busy = false; lastCallback = "composer.onStop (local simulation)"; render(); } },
      },
      model: { value: model, onChange(next) { if (!life.signal.aborted) { model = next; thinking = undefined; lastCallback = "model.onChange (thinking cleared)"; render(); } } },
      thinking: { model, value: thinking, onChange(next) { if (!life.signal.aborted) { thinking = next; lastCallback = "thinking.onChange"; render(); } } },
      dictation: { onTranscript(text) { if (!life.signal.aborted) { value = join(value, text); deliveries++; lastCallback = "dictation.onTranscript (draft updated)"; render(); } } },
    });
    composer = life.widget(ui.mountStandardComposer(example(body, "standard-composer", "宿主标准输入框"), props(), { signal: life.signal }));
    complete = button(ui, body, life, "complete-standard-composer", { label: "完成模拟", variant: "outline", disabled: true, onClick() { busy = false; lastCallback = "simulation completed"; render(); } });
    function render() { composer.update(props()); complete.update({ disabled: !busy }); show({ draft: value, model: model ?? null, thinking: thinking ?? null, busy, sends, deliveries, lastSent, lastCallback }); }
    render();
  });

  family(ui, root, scope, "buttons", "按钮", (body, life) => {
    note(body, "宿主按钮目前不会在异步回调等待期间自动显示进行中或禁用样式。此示例的进行中读数与「完成异步示例」控件都是演示的本地状态。");
    let clicks = 0; let lastCallback = "none"; let pending: (() => void) | undefined;
    const show = readout(body, "buttons");
    const variants = row(body);
    for (const variant of ["default", "destructive", "outline", "secondary", "ghost", "link"] as const) {
      button(ui, variants, life, `button-variant-${variant}`, { label: variant, variant, onClick() { clicks++; lastCallback = `variant: ${variant}`; render(); } });
    }
    const sizes = row(body);
    for (const size of ["default", "xs", "sm", "lg", "icon", "icon-xs", "icon-sm", "icon-lg"] as const) {
      const icon = size.startsWith("icon");
      const slot = example(sizes, `button-size-${size}`, size);
      life.widget(ui.mountButton(slot, { label: icon ? "+" : size, title: icon ? `添加示例（${size}）` : `${size} 尺寸`, size, variant: "outline", onClick() { clicks++; lastCallback = `size: ${size}`; render(); } }, { signal: life.signal }));
    }
    note(body, "徽章使用插件提供的文本和单一颜色，并带有 15% 的背景着色。这些是静态示例，不是评分结果。");
    const badges = row(body);
    for (const [id, props] of [
      ["neutral", { text: "中性" }],
      ["green", { text: "测试通过", color: "#22c55e" }],
      ["red", { text: "测试失败", color: "#ef4444" }],
      ["amber", { text: "含提示", color: "#f59e0b" }],
    ] as const) {
      life.widget(ui.mountBadge(example(badges, `badge-${id}`), props, { signal: life.signal }));
    }
    button(ui, body, life, "button-disabled", { label: "已禁用", disabled: true, onClick() { throw new Error("已禁用的示例不会执行"); } });
    const actions = row(body);
    button(ui, actions, life, "button-async", { label: "开始异步示例", onClick() {
      if (pending || life.signal.aborted) return;
      lastCallback = "async callback pending";
      const promise = new Promise<void>(resolve => { pending = resolve; });
      render();
      return promise;
    } });
    const complete = button(ui, actions, life, "complete-button-async", { label: "完成异步示例", variant: "outline", disabled: true, onClick() { finish(); lastCallback = "async callback completed"; render(); } });
    function finish() { const resolve = pending; pending = undefined; resolve?.(); }
    life.own(finish);
    function render() { complete.update({ disabled: !pending }); show({ clicks, pending: !!pending, lastCallback }); }
    render();
  });

  family(ui, root, scope, "settings", "设置行", (body, life) => {
    note(body, "所有取值都保留在本地。文本必须包含至少三个非空白字符。数字与滑块的取值必须是其显示范围内的整数。无效编辑会在 onChange 之前被宿主拒绝。");
    let enabled = true; let text = "示例"; let choice = "first"; let count = 3; let amount = 50; let lastCallback = "none";
    const show = readout(body, "settings");
    const update = (key: string, apply: () => void) => { if (!life.signal.aborted) { apply(); lastCallback = `${key}.onChange`; render(); } };
    const schema = (): PluginSettingsSchema => ({ rows: [
      { key: "toggle", type: "toggle", label: "开关示例", description: "一个本地布尔值。", value: enabled, onChange: value => update("toggle", () => { enabled = value; }) },
      { key: "text", type: "text", label: "文本示例", description: "至少三个非空白字符。", value: text, validate: value => value.trim().length < 3 ? "请至少输入三个非空白字符。" : undefined, onChange: value => update("text", () => { text = value; }) },
      { key: "dropdown", type: "dropdown", label: "下拉示例", description: "从两个本地选项中选择一个。", value: choice, options: [{ value: "first", label: "第一个选项" }, { value: "second", label: "第二个选项" }], onChange: value => update("dropdown", () => { choice = value; }) },
      { key: "number", type: "number", label: "数字示例", description: "1 到 10 的整数。", value: count, min: 1, max: 10, step: 1, validate: value => Number.isInteger(value) ? undefined : "请输入一个整数。", onChange: value => update("number", () => { count = value; }) },
      { key: "slider", type: "slider", label: "滑块示例", description: "0 到 100 的整数。", value: amount, min: 0, max: 100, step: 1, validate: value => Number.isInteger(value) ? undefined : "请选择一个整数。", onChange: value => update("slider", () => { amount = value; }) },
      { key: "disabled", type: "text", label: "禁用示例", description: "此行不可编辑。", value: "不可用", disabled: true, onChange() {} },
    ] });
    const settings = life.widget(ui.mountSettingsRows(example(body, "settings-rows"), schema(), { signal: life.signal }));
    function render() { settings.update(schema()); show({ enabled, text, choice, count, amount, lastCallback }); }
    render();
  });

  family(ui, root, scope, "markdown", "Markdown", (body, life) => {
    note(body, "静态宿主渲染：正文、代码、表格、数学公式与 Mermaid。没有图片、远程资源或模型调用。");
    life.widget(ui.mountMarkdown(example(body, "markdown"), { text: MARKDOWN }, { signal: life.signal }));
    readout(body, "markdown")({ mode: "static", lastCallback: "none" });
  });

  family(ui, root, scope, "tree", "目录 / 树", (body, life) => mountTreeDemo(ui, body, life));

  family(ui, root, scope, "worker-results", "Worker 结果", (body, life) => {
    note(body, "十二个静态示例：全部四种终止状态搭配全部三种呈现形式。不会启动任何 worker。");
    const statusLabels = { succeeded: "已完成", failed: "失败", cancelled: "已取消", interrupted: "已中断" } as const;
    for (const status of ["succeeded", "failed", "cancelled", "interrupted"] as const) {
      for (const presentation of ["collapsed", "card", "plain"] as const) {
        life.widget(ui.mountWorkerResult(example(body, `worker-${status}-${presentation}`, `${status} / ${presentation}`), {
          label: "示例 worker", status, presentation,
          text: `**静态示例：**${statusLabels[status]}。未运行任何 worker。`,
        }, { signal: life.signal }));
      }
    }
    readout(body, "worker-results")({ examples: 12, workersStarted: 0, lastCallback: "none" });
  });

  family(ui, root, scope, "menus", "菜单", (body, life) => mountOverlayExamples(ui, body, life, "menus"));
  family(ui, root, scope, "dialogs", "对话框", (body, life) => mountOverlayExamples(ui, body, life, "dialogs"));
  family(ui, root, scope, "surfaces", "浮层", (body, life) => {
    note(body, "在当前页面主体之上打开一个非模态宿主浮层。它的页面顶栏或浮动侧栏控件留在外面；侧栏与全局对话框保持可用。离开页面会关闭浮层。");
    note(body, "同样的演示也可以从原生教学或练习会话的「UI Showcase 浮层」顶栏操作进入。两者都包含背景预设、保留文本、嵌套浮层以及浮层之上的菜单/对话框。Escape 与焦点完全由宿主管辖。");
    let opens = 0; let closed = 0; let lastCallback = "none";
    const show = readout(body, "surfaces");
    const render = () => show({ target: "current page", opens, closed, lastCallback });
    button(ui, body, life, "open-surface", { label: "打开浮层", variant: "outline", onClick() {
      if (life.signal.aborted) return;
      opens++; lastCallback = "openSurface (current page body)"; render();
      life.widget(openPageSurfaceDemo(ui, life.signal, () => {
        if (life.signal.aborted) return;
        closed++; lastCallback = "surface.onClose"; render();
      }));
    } });
    render();
  });
  return scope.dispose;
}

function join(current: string, text: string): string { return current ? `${current}\n${text}` : text; }

const MARKDOWN = `一个**宿主渲染**的段落，包含*强调*、行内 \`code\` 和一个短列表：

- 完整的静态内容
- 仅使用内置渲染器

\`\`\`ts
const message: string = "Hello, gallery";
console.log(message);
\`\`\`

| 示例 | 值 |
| --- | --- |
| 本地状态 | 临时 |
| 模型调用 | 无 |

行内数学：$a^2 + b^2 = c^2$。

$$
\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}
$$

\`\`\`mermaid
flowchart LR
  A[本地输入] --> B[宿主组件]
  B --> C[本地回调]
\`\`\`
`;
