import { Modal, Notice, type App, type TFile } from "obsidian";
import { renderSiliconFlowPrices } from "../providers/siliconflow-billing-modal";
import { formalBody } from "../transcript/transcript-validation";
import { clockTime, planCompletion, recordingTotals, type Inspection, type RunMode } from "./recording-completion";
import type { RecordingRow, RecordingScan, ScanScope } from "./recording-scan";

interface CheckActions {
	scan: (scope: ScanScope) => Promise<RecordingScan>;
	run: (rows: RecordingRow[], mode: RunMode, config: string) => Promise<string>;
	config: () => string;
	cost: (rows: RecordingRow[]) => string;
	model: () => string;
	changeModel: () => void;
	history: (file: TFile, onDone: () => void) => void;
	tasks: () => void;
}

function button(parent: HTMLElement, label: string, click: () => void, primary = false) {
	const el = parent.createEl("button", { text: label, cls: primary ? "mod-cta" : "" });
	el.addEventListener("click", click);
	return el;
}

function details(row: RecordingRow) {
	const plan = planCompletion(row, "all");
	const states = Object.values(row.inspection.analyses);
	const history = row.inspection.history.some(version => version.restorable);
	const transcript = row.busy ? "处理中" : plan.valid ? "已保存" : history ? "有历史稿" :
		row.task?.localTask?.processedSeconds ? "已存 " + clockTime(row.task.localTask.processedSeconds) :
		plan.review ? "待核对" : row.inspection.status === "pending" ? "中断待恢复" :
		row.inspection.status === "failed" || row.task?.status === "failed" ? "转写失败" : "缺少转写";
	const minutes = !plan.expected ? "无需纪要" : !plan.valid ? "等待转写" :
		states.includes("unverified") ? "需核对" : states.includes("stale") ? "待更新" :
		states.includes("failed") ? "生成失败" : plan.complete ? "已生成" : "缺少纪要";
	const action = row.busy ? "查看任务" : plan.review ? (history ? "查看历史" : "查看详情") :
		plan.resume ? "断点续转" : plan.transcribe ? "补转写" : plan.minutes.length ? "补生成纪要" : "查看结果";
	return { transcript, minutes, action };
}

export class RecordingCheckModal extends Modal {
	private readonly scanScope: ScanScope = { kind: "note", start: "", end: "" };
	private scan: RecordingScan = { rows: [], excluded: [] };
	private selection = new Set<RecordingRow>();
	private generation = 0;
	private processing = false;
	private message = "";
	private openNow = false;

	constructor(app: App, private note: TFile, private actions: CheckActions) { super(app); }
	onOpen() {
		this.openNow = true;
		this.modalEl.addClass("echo-notes-recording-check");
		void this.refresh();
	}
	onClose() {
		this.openNow = false;
		this.generation++;
		this.contentEl.empty();
	}

	private async refresh() {
		if (!this.openNow) return;
		const generation = ++this.generation;
		this.titleEl.setText("检查并补全录音");
		this.contentEl.empty();
		this.contentEl.createDiv({ text: "正在检查本地录音…", attr: { role: "status" } });
		try {
			const scan = await this.actions.scan({ ...this.scanScope });
			if (generation !== this.generation) return;
			this.scan = scan;
			this.selection = new Set(scan.rows.filter(r => this.scanScope.kind !== "selected" && planCompletion(r, "all").actionable));
			this.list();
		} catch {
			if (generation !== this.generation) return;
			this.contentEl.empty();
			this.contentEl.createEl("p", { text: "无法核对全部录音，请检查笔记是否已保存并重试。" });
			button(this.contentEl, "重试", () => { void this.refresh(); });
		}
	}

	private list() {
		const root = this.contentEl;
		root.empty();
		this.titleEl.setText("检查并补全录音");
		const bar = root.createDiv({ cls: "echo-notes-check-bar" });
		bar.createSpan({ text: this.scanScope.kind === "note" ? this.note.basename : "当前文件夹 · " + (this.note.parent?.path ?? "/") });
		const scope = bar.createEl("select", { attr: { "aria-label": "检查范围" } });
		for (const [value, text] of [["note","本篇笔记"],["folder","当前文件夹"],["date","指定日期"],["selected","选择录音"]]) {
			scope.createEl("option", { text, value });
		}
		scope.value = this.scanScope.kind;
		scope.onchange = () => {
			this.scanScope.kind = scope.value as ScanScope["kind"];
			this.message = "";
			if (this.scanScope.kind === "date") { this.scan = { rows: [], excluded: [] }; this.selection.clear(); this.list(); }
			else void this.refresh();
		};
		if (this.scanScope.kind === "date") {
			for (const [key, label] of [["start","开始日期"], ["end","结束日期"]] as const) {
				const input = bar.createEl("input", { type: "date", value: this.scanScope[key], attr: { "aria-label": label } });
				input.onchange = () => { this.scanScope[key] = input.value; this.selection.clear(); this.scan = { rows: [], excluded: [] }; this.list(); };
			}
			button(bar, "检查日期范围", () => {
				if (!this.scanScope.start || !this.scanScope.end || this.scanScope.start > this.scanScope.end) { new Notice("请选择有效的起止日期。"); return; }
				void this.refresh();
			});
		}
		const { rows, excluded } = this.scan;
		const summary = root.createDiv({ cls: "echo-notes-check-summary", attr: { role: "status" } });
		if (excluded.length) {
			const omitted = root.createEl("details");
			omitted.createEl("summary", { text: "仅统计已识别录音 · 查看排除项 " + excluded.length });
			for (const item of excluded) omitted.createDiv({ text: item });
		}
		const list = root.createDiv({ cls: "echo-notes-check-list" });
		if (rows.length) {
			const header = list.createDiv({ cls: "echo-notes-check-head" });
			for (const title of ["录音时间", "时长", "转写稿", "会议纪要", "建议操作"]) header.createSpan({ text: title });
		}
		const checks: { box: HTMLInputElement; row: RecordingRow }[] = [];
		for (const row of rows) {
			const line = list.createDiv({ cls: "echo-notes-check-row" });
			const label = line.createEl("label", { attr: { title: row.path } });
			const box = label.createEl("input", { type: "checkbox", attr: { "aria-label": row.path } });
			label.createEl("strong", { text: row.label });
			if (this.scanScope.kind !== "note" || rows.some(other => other !== row && row.label === other.label)) label.createEl("small", { text: row.file.name });
			box.checked = this.selection.has(row);
			box.disabled = !planCompletion(row, "all").actionable;
			checks.push({ box, row });
			const state = details(row);
			line.createSpan({ text: row.seconds ? Math.ceil(row.seconds / 60) + " 分钟" : "时长未知" });
			line.createSpan({ text: state.transcript, attr: { "aria-label": "转写稿 " + state.transcript } });
			line.createSpan({ text: state.minutes, attr: { "aria-label": "会议纪要 " + state.minutes } });
			button(line, state.action, () => {
				const plan = planCompletion(row, "all");
				if (row.busy) { this.close(); this.actions.tasks(); }
				else if (plan.review && row.inspection.history.length) this.actions.history(row.file, () => { void this.refresh(); });
				else if (plan.actionable) this.preview([row], "all");
				else if (row.inspection.file) { this.close(); void this.app.workspace.getLeaf(false).openFile(row.inspection.file); }
				else { this.close(); this.actions.tasks(); }
			});
			const latest = row.task;
			const risk = row.inspection.warnings[0] ?? (latest && (latest.status === "failed" || latest.status === "paused") ? latest.stage : undefined);
			if (risk) line.createEl("small", { text: risk });
		}
		const price = root.createDiv({ cls: "echo-notes-check-bar" });
		const selected = price.createSpan();
		button(price, this.actions.model() + " · 模型与计费", () => {
			root.empty();
			this.titleEl.setText("转写模型与计费");
			button(root, "返回清单", () => this.list()).focus();
			root.createEl("p", { text: this.actions.cost([]) });
			button(root, "更换模型", () => { this.close(); this.actions.changeModel(); });
			renderSiliconFlowPrices(root);
		});
		if (this.message) root.createDiv({ text: this.message, attr: { role: "status" } });
		const footer = root.createDiv({ cls: "echo-notes-check-bar echo-notes-check-actions" });
		button(footer,"取消",() => this.close());
		const actions = ([["transcript","仅补转写"],["minutes","仅补纪要"],["all","一键补全"]] as const).map(([mode,label]) =>
			({ mode, el: button(footer, label, () => this.preview([...this.selection], mode), mode === "all") }));
		const update = () => {
			const items = [...this.selection];
			const counts = recordingTotals(rows);
			summary.setText(rows.length ? "已完整 " + counts.complete + " / " + rows.length + "　转写 " + counts.transcripts + "/" + rows.length +
				"　纪要 " + counts.done + "/" + counts.expected + "　需核对 " + counts.review + "　失败 " + counts.failed : "无可处理录音");
			selected.setText("已选 " + items.length + " 场 · " + items.filter(r => planCompletion(r, "all").transcribe).length + " 场需转写");
			for (const { el, mode } of actions) el.disabled = !items.some(r => planCompletion(r, mode).actionable);
		};
		for (const { box, row } of checks) box.onchange = () => {
			if (box.checked) this.selection.add(row); else this.selection.delete(row);
			update();
		};
		update();
		scope.focus();
	}

	private preview(selected: RecordingRow[], mode: RunMode) {
		const rows = selected.filter(r => planCompletion(r, mode).actionable);
		if (!rows.length) return;
		const config = this.actions.config();
		const root = this.contentEl;
		root.empty();
		this.titleEl.setText("核对本次处理");
		button(root, "返回清单", () => this.list()).focus();
		const list = root.createEl("ul");
		for (const row of rows) {
			const plan = planCompletion(row, mode);
			const action = plan.transcribe ? (plan.resume ? "从已保存进度继续" : "转写") : "";
			list.createEl("li", { text: row.path + " · " + [action, plan.minutes.length ? "生成纪要" : ""].filter(Boolean).join("，再") });
		}
		const audio = rows.filter(r => planCompletion(r, mode).transcribe);
		root.createEl("p", { text: audio.length ? this.actions.cost(audio) : "仅使用已保存的转写稿，不重新上传音频。" });
		if (rows.some(r => planCompletion(r, mode).minutes.length)) root.createEl("p", { text: "纪要将发送转写正文至所选 AI 分析服务，费用另计。" });
		const footer = root.createDiv({ cls: "echo-notes-check-bar echo-notes-check-actions" });
		button(footer, "取消", () => this.list());
		if (audio.length) button(footer, "更换模型", () => { this.close(); this.actions.changeModel(); });
		button(footer, "开始处理", () => {
			if (this.processing) return;
			this.processing = true;
			root.empty();
			root.createDiv({ text: "正在处理所选录音，关闭窗口后可在任务中心查看。", attr: { role: "status" } });
			button(root, "查看任务", () => { this.close(); this.actions.tasks(); });
			void this.actions.run(rows, mode, config).then(message => { this.message = message; })
				.catch(() => { this.message = "核对或保存未完成，请查看任务后重试。"; })
				.finally(() => { this.processing = false; void this.refresh(); });
		}, true);
	}
}

export class TranscriptVersionsModal extends Modal {
	constructor(app: App, private inspection: Inspection, private apply: (id: string, keep: boolean) => Promise<void>) { super(app); }
	onOpen() {
		this.modalEl.addClass("echo-notes-recording-check");
		this.titleEl.setText("历史转写版本");
		const root = this.contentEl;
		root.empty();
		if (!this.inspection.history.length) root.createEl("p", { text: "没有可验证的旧稿，无法恢复。" });
		for (const entry of this.inspection.history) {
			const panel = root.createEl("details");
			const candidate = entry.kind === "candidate";
			panel.createEl("summary", { text: [candidate ? "待对照新稿" : "历史版本", new Date(entry.createdAt).toLocaleString(), entry.model].join(" · ") });
			const action = panel.createDiv({ cls: "echo-notes-check-bar" });
			const run = async (keep: boolean) => {
				const buttons = action.querySelectorAll("button");
				buttons.forEach(el => el.disabled = true);
				try { await this.apply(entry.id, keep); this.close(); }
				catch (error) {
					new Notice(error instanceof Error ? error.message : "版本校验失败，已保留当前稿。");
					buttons.forEach(el => el.disabled = false);
				}
			};
			if (candidate) button(action, "保留当前稿", () => { void run(true); });
			if (entry.restorable) button(action, candidate ? "应用新稿" : "恢复此版本", () => { void run(false); }, true);
			else panel.createDiv({ text: "归属或正文无法验证，暂不可恢复。" });
			if (this.inspection.file) {
				const current = panel.createEl("details");
				current.createEl("summary", { text: "对照当前稿" });
				const text = current.createEl("pre");
				void this.app.vault.read(this.inspection.file).then(content => text.setText(formalBody(content) || content)).catch(() => text.setText("无法读取当前稿"));
			}
			panel.createEl("pre", { text: entry.content });
		}
		button(root, "关闭", () => this.close());
	}
}
