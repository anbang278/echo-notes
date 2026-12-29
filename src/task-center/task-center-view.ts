import { LOCAL_TRANSCRIPT_SAVE_STAGE } from "../providers/local-task-lifecycle";
import { ItemView, Notice, setIcon, type WorkspaceLeaf } from "obsidian";
import type EchoNotesPlugin from "../main";
import { GettingStartedGuide } from "../getting-started/getting-started-guide";
import { renderStatusIndicator, type StatusIndicatorTone } from "../ui/status-indicator";
import {
	formatTaskBytes,
	formatTaskElapsedTime,
	summarizeTaskCounts,
	type EchoNotesTask,
	type EchoNotesTaskStatus
} from "./task-center-store";
import {
	filterTaskCenterTasks,
	formatGoogleTaskQualityGuidance,
	formatGoogleTaskTechnicalDetails,
	formatTranscriptBacklink,
	formatTaskDetailsForClipboard,
	getDefaultTaskCenterSection,
	getTaskFailureGuidance,
	getTaskNextStep,
	getTaskPathDisplayName,
	resolveGoogleTaskFailureDetails,
	resolveGoogleTaskQualitySummary,
	type TaskCenterSection
} from "./task-center-copy";

export const ECHO_NOTES_TASK_CENTER_VIEW_TYPE = "echo-notes-task-center";

export class EchoNotesTaskCenterView extends ItemView {
	private plugin: EchoNotesPlugin;
	private unsubscribers: Array<() => void> = [];
	private gettingStartedGuide: GettingStartedGuide | null = null;
	private statusFilter: EchoNotesTaskStatus | "all" = "all";
	private kindFilter: EchoNotesTask["kind"] | "all" = "all";
	private query = "";
	private activeSection: TaskCenterSection = "tasks";

	constructor(leaf: WorkspaceLeaf, plugin: EchoNotesPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return ECHO_NOTES_TASK_CENTER_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Echo Notes 任务中心";
	}

	getIcon(): string {
		return "list-checks";
	}

	async onOpen(): Promise<void> {
		this.activeSection = getDefaultTaskCenterSection(
			this.plugin.getGettingStartedGuideSnapshot().state.status
		);
		this.gettingStartedGuide = new GettingStartedGuide(
			() => this.plugin.getGettingStartedGuideSnapshot(),
			this.plugin.getGettingStartedGuideActions(),
			() => this.render()
		);
		this.unsubscribers = [
			this.plugin.subscribeTaskCenter(() => this.render()),
			this.plugin.subscribeGettingStarted(() => this.render())
		];
		this.render();
	}

	async onClose(): Promise<void> {
		for (const unsubscribe of this.unsubscribers) {
			unsubscribe();
		}
		this.unsubscribers = [];
		this.gettingStartedGuide?.destroy();
		this.gettingStartedGuide = null;
		this.contentEl.empty();
	}

	revealGettingStarted(): void {
		this.activeSection = "guide";
		this.gettingStartedGuide?.open();
	}

	private render(): void {
		if (this.activeSection === "guide" && !this.gettingStartedGuide?.isVisible()) {
			this.activeSection = "tasks";
		}

		this.contentEl.empty();
		this.contentEl.addClass("echo-notes-task-center");
		const panels = this.renderSectionTabs();
		if (this.activeSection === "guide") {
			this.gettingStartedGuide?.renderInto(panels.guide);
			return;
		}

		this.renderTaskList(panels.tasks);
	}

	private renderSectionTabs(): Record<TaskCenterSection, HTMLElement> {
		const tabsEl = this.contentEl.createDiv({ cls: "echo-notes-task-center-tabs" });
		tabsEl.setAttribute("role", "tablist");
		tabsEl.setAttribute("aria-label", "任务中心视图");
		const definitions: ReadonlyArray<{ id: TaskCenterSection; label: string; icon: string }> = [
			{ id: "guide", label: "新人指引", icon: "compass" },
			{ id: "tasks", label: "任务列表", icon: "list-checks" }
		];
		const panels = {} as Record<TaskCenterSection, HTMLElement>;

		for (const [index, definition] of definitions.entries()) {
			const active = definition.id === this.activeSection;
			const tabId = `echo-notes-task-center-tab-${definition.id}`;
			const panelId = `echo-notes-task-center-panel-${definition.id}`;
			const buttonEl = tabsEl.createEl("button", {
				cls: `echo-notes-task-center-tab${active ? " is-active" : ""}`,
				attr: {
					type: "button",
					role: "tab",
					id: tabId,
					"aria-selected": String(active),
					"aria-controls": panelId,
					tabindex: active ? "0" : "-1"
				}
			});
			const iconEl = buttonEl.createSpan({ cls: "echo-notes-task-center-tab-icon" });
			iconEl.setAttribute("aria-hidden", "true");
			setIcon(iconEl, definition.icon);
			buttonEl.createSpan({ text: definition.label });
			buttonEl.addEventListener("click", () => this.activateSection(definition.id));
			buttonEl.addEventListener("keydown", (event) => {
				let targetIndex: number;
				switch (event.key) {
					case "ArrowLeft":
						targetIndex = (index - 1 + definitions.length) % definitions.length;
						break;
					case "ArrowRight":
						targetIndex = (index + 1) % definitions.length;
						break;
					case "Home":
						targetIndex = 0;
						break;
					case "End":
						targetIndex = definitions.length - 1;
						break;
					default:
						return;
				}
				event.preventDefault();
				this.activateSection(definitions[targetIndex].id, true);
			});
		}

		for (const definition of definitions) {
			const active = definition.id === this.activeSection;
			const panelEl = this.contentEl.createDiv({ cls: "echo-notes-task-center-panel" });
			panelEl.id = `echo-notes-task-center-panel-${definition.id}`;
			panelEl.setAttribute("role", "tabpanel");
			panelEl.setAttribute("aria-labelledby", `echo-notes-task-center-tab-${definition.id}`);
			panelEl.hidden = !active;
			panels[definition.id] = panelEl;
		}
		return panels;
	}

	private activateSection(section: TaskCenterSection, focusTab = false): void {
		this.activeSection = section;
		if (section === "guide") {
			this.gettingStartedGuide?.open();
		} else {
			this.render();
		}
		if (focusTab) {
			window.requestAnimationFrame(() => {
				this.contentEl.querySelector<HTMLButtonElement>(`#echo-notes-task-center-tab-${section}`)?.focus();
			});
		}
	}

	private renderTaskList(containerEl: HTMLElement): void {
		const allTasks = this.plugin.getTaskCenterTasks();
		const counts = summarizeTaskCounts(allTasks);
		const tasks = filterTaskCenterTasks(allTasks, {
			status: this.statusFilter,
			kind: this.kindFilter,
			query: this.query
		});

		const headerEl = containerEl.createDiv({ cls: "echo-notes-task-center-header" });
		const titleWrapEl = headerEl.createDiv({ cls: "echo-notes-task-center-title-wrap" });
		titleWrapEl.createDiv({ cls: "echo-notes-task-center-title", text: "任务概览" });
		titleWrapEl.createDiv({
			cls: "echo-notes-task-center-summary",
			text: `运行中 ${counts.running} · 已暂停 ${counts.paused} · 失败 ${counts.failed} · 完成 ${counts.success} · 已取消 ${counts.cancelled}`
		});

		const actionsEl = headerEl.createDiv({ cls: "echo-notes-task-center-actions" });
		this.createIconButton(actionsEl, "refresh-cw", "刷新", () => this.render());
		this.createIconButton(actionsEl, "trash-2", "清除已结束任务", () => {
			this.plugin.clearFinishedTaskCenterTasks();
		});

		if (allTasks.length === 0) {
			const emptyEl = containerEl.createDiv({ cls: "echo-notes-task-center-empty" });
			emptyEl.createEl("p", { text: "暂无任务。完成一次转写或分析后，任务会自动出现在这里。" });
			const guideButton = emptyEl.createEl("button", {
				cls: "mod-cta",
				text: "打开新人指引",
				attr: { type: "button" }
			});
			guideButton.addEventListener("click", () => this.activateSection("guide", true));
			return;
		}

		const filtersEl = containerEl.createDiv({ cls: "echo-notes-task-center-filters" });
		const searchEl = filtersEl.createEl("input", {
			cls: "echo-notes-task-center-search",
			attr: { type: "search", placeholder: "搜索任务、文件或阶段", "aria-label": "搜索任务、文件或阶段" }
		});
		searchEl.value = this.query;
		searchEl.addEventListener("input", () => {
			this.query = searchEl.value;
		});
		searchEl.addEventListener("change", () => this.render());
		searchEl.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				this.render();
			}
		});
		this.createFilterSelect(filtersEl, "任务类型", this.kindFilter, {
			all: "全部类型",
			transcription: "转写",
			analysis: "AI 分析",
			memory: "记忆"
		}, (value) => {
			this.kindFilter = value as EchoNotesTask["kind"] | "all";
			this.render();
		});
		this.createFilterSelect(filtersEl, "任务状态", this.statusFilter, {
			all: "全部状态",
			running: "运行中",
			failed: "失败",
			success: "完成",
			skipped: "已跳过",
			paused: "已暂停",
			cancelled: "已取消"
		}, (value) => {
			this.statusFilter = value as EchoNotesTaskStatus | "all";
			this.render();
		});
		filtersEl.createSpan({
			cls: "echo-notes-task-center-filter-summary",
			text: tasks.length === allTasks.length ? "" : `显示 ${tasks.length}/${allTasks.length} 个任务`
		});

		if (tasks.length === 0) {
			containerEl.createDiv({
				cls: "echo-notes-task-center-empty",
				text: "没有匹配的任务，请调整筛选条件。"
			});
			return;
		}

		const listEl = containerEl.createDiv({ cls: "echo-notes-task-center-list" });
		for (const task of tasks) {
			this.renderTask(listEl, task);
		}
	}

	private renderTask(containerEl: HTMLElement, task: EchoNotesTask): void {
		const copyLanguage = this.plugin.settings.copyLanguage ?? "zh";
		const englishGoogle = task.provider === "google-transcribe" && copyLanguage === "en";
		const needsBoundDiagnosticSession =
			task.provider === "google-transcribe" &&
			task.status === "failed" &&
			Boolean(task.diagnosticSessionId) &&
			(
				!task.googleFailure ||
				(task.googleFailure.failureKind === "invalid_response" &&
					task.googleFailure.httpStatus === undefined &&
					Boolean(task.traceId?.trim()))
			);
		const boundSession = needsBoundDiagnosticSession
			? this.plugin.getDiagnosticSessionById(task.diagnosticSessionId)
			: undefined;
		const resolvedGoogleFailure = task.provider === "google-transcribe" && task.status !== "success"
			? resolveGoogleTaskFailureDetails(task, boundSession)
			: undefined;
		const resolvedGoogleQuality = task.provider === "google-transcribe"
			? resolveGoogleTaskQualitySummary(task)
			: undefined;

		const taskEl = containerEl.createDiv({ cls: `echo-notes-task-card is-${task.status}` });
		const mainEl = taskEl.createDiv({ cls: "echo-notes-task-card-main" });
		const headerEl = mainEl.createDiv({ cls: "echo-notes-task-card-header" });
		const statusEl = headerEl.createSpan({ cls: "echo-notes-task-status" });
		renderStatusIndicator(statusEl, {
			tone: getStatusTone(task.status),
			text: getStatusLabel(task.status)
		}, setIcon);
		headerEl.createDiv({ cls: "echo-notes-task-kind", text: getTaskKindLabel(task.kind) });

		const stageText =
			englishGoogle && task.stage === "转写失败"
				? "Transcription failed"
				: englishGoogle && task.stage === "转写完成"
					? "Transcription complete"
					: englishGoogle && task.stage === "已取消 Google 转写"
						? "Google transcription cancelled"
						: englishGoogle && task.stage === "配置或来源已变化，已中止 Google 转写"
							? "Settings or source changed; Google transcription aborted"
							: task.stage;
		mainEl.createDiv({ cls: "echo-notes-task-title", text: task.title });
		mainEl.createDiv({ cls: "echo-notes-task-stage", text: stageText });
		const nextStepPrefix = englishGoogle ? "Next step: " : "下一步：";
		mainEl.createDiv({
			cls: "echo-notes-task-next-step",
			text: `${nextStepPrefix}${getTaskNextStep(task, { boundDiagnosticSession: boundSession, copyLanguage })}`
		});

		const detailsEl = mainEl.createEl("details", { cls: "echo-notes-task-details" });
		detailsEl.createEl("summary", { text: "任务详情" });
		const metaEl = detailsEl.createDiv({ cls: "echo-notes-task-meta" });
		this.renderMeta(metaEl, "服务商", task.provider ?? "未记录");
		this.renderMeta(metaEl, "模型", task.model ?? "未记录");
		if (task.kind === "transcription") {
			this.renderMeta(metaEl, "音频大小", formatTaskBytes(task.bytes));
		}
		this.renderMeta(metaEl, "耗时", formatTaskElapsedTime(task));
		if (task.totalSegments) {
			const completedSegments = resolvedGoogleFailure?.completedSegments ?? task.completedSegments;
			const segmentValue =
				task.provider === "google-transcribe" && completedSegments !== undefined && task.status !== "success"
					? englishGoogle
						? `${task.currentSegment ?? 0}/${task.totalSegments} (${completedSegments} completed)`
						: `${task.currentSegment ?? 0}/${task.totalSegments}（已完成 ${completedSegments}）`
					: `${task.currentSegment ?? 0}/${task.totalSegments}`;
			this.renderMeta(
				metaEl,
				task.kind === "transcription" ? "分段" : "分块",
				segmentValue
			);
		}
		if (task.sourcePath) {
			this.renderPathMeta(metaEl, "来源", task.sourcePath);
		}
		if (task.backlink) {
			this.renderMeta(metaEl, "来源回链", formatTranscriptBacklink(task.backlink));
		}
		this.renderPathMeta(metaEl, task.outputPath ? "输出" : "目标", task.outputPath ?? task.targetPath);
		if (task.traceId) {
			this.renderMeta(metaEl, "Trace ID", task.traceId, true);
		}
		if (task.remoteTask) {
			this.renderMeta(metaEl, "百炼任务", `${task.remoteTask.status} · ${task.remoteTask.taskId}`, true);
		}

		const shouldRenderErrorBox = task.provider === "google-transcribe"
			? task.status !== "success" && Boolean(task.error || resolvedGoogleFailure)
			: Boolean(task.error);

		if (shouldRenderErrorBox) {
			const guidance = getTaskFailureGuidance(task.kind, task.error ?? "", {
				task,
				boundDiagnosticSession: boundSession,
				copyLanguage
			});
			const errorEl = mainEl.createDiv({ cls: "echo-notes-task-error" });
			errorEl.createDiv({
				cls: "echo-notes-task-error-cause",
				text: englishGoogle ? `Cause: ${guidance.causedBy}` : `发生原因：${guidance.causedBy}`
			});
			errorEl.createDiv({
				cls: "echo-notes-task-error-next",
				text: englishGoogle ? `Guidance: ${guidance.nextStep}` : `处理建议：${guidance.nextStep}`
			});
			const details = errorEl.createEl("details", { cls: "echo-notes-task-error-details" });
			details.createEl("summary", { text: englishGoogle ? "Technical details" : "技术详情" });
			details.createEl("pre", {
				text: task.provider === "google-transcribe"
					? formatGoogleTaskTechnicalDetails(task, boundSession, copyLanguage)
					: (task.error ?? "")
			});
		}

		if (task.provider === "google-transcribe" && task.status === "success" && resolvedGoogleQuality) {
			const qualityGuidance = formatGoogleTaskQualityGuidance(task, copyLanguage);
			if (qualityGuidance) {
				const qualityEl = mainEl.createDiv({ cls: "echo-notes-task-quality" });
				qualityEl.createDiv({
					cls: "echo-notes-task-quality-title",
					text: qualityGuidance.title
				});
				qualityEl.createDiv({
					cls: "echo-notes-task-quality-summary",
					text: qualityGuidance.summary
				});
				const details = qualityEl.createEl("details", { cls: "echo-notes-task-quality-details" });
				details.createEl("summary", { text: englishGoogle ? "Technical details" : "技术详情" });
				details.createEl("pre", { text: qualityGuidance.technicalDetails });
			}
		}

		const actionsEl = taskEl.createDiv({ cls: "echo-notes-task-card-actions" });
		this.createIconButton(actionsEl, "file-search", "打开任务文件", () => {
			void this.plugin.openTaskCenterTask(task);
		});
		this.createIconButton(actionsEl, "copy", "复制任务详情", async () => {
			try {
				await navigator.clipboard.writeText(
					formatTaskDetailsForClipboard(task, { boundDiagnosticSession: boundSession, copyLanguage })
				);
				new Notice("任务详情已复制。");
			} catch {
				new Notice("任务详情复制失败。");
			}
		});
		this.createIconButton(actionsEl, "package", "导出诊断包", () => {
			this.plugin.openDiagnosticExport(task);
		});
		if (task.kind === "memory" && task.status === "success" && task.outputPath) {
			this.createTextAction(actionsEl, "clipboard-check", "立即审核", () => {
				void this.plugin.reviewMemoryCandidatePath(task.outputPath!);
			});
		}
		if (task.provider === "meetingsense" && task.status === "running" && task.meetingSensePhase !== "saving") {
			this.createTextAction(actionsEl, "square", "停止本地等待", () => this.plugin.stopMeetingSenseWait(task.id));
		}
		if (task.provider === "google-transcribe" && task.status === "running") {
			this.createTextAction(actionsEl, "square", "停止后续上传", () => this.plugin.cancelGoogleTranscribeTask(task.id));
		}
		if (task.status === "running" && task.localTask?.recoveryId && task.localTask.phase === "transcribing") {
			this.createTextAction(actionsEl, "pause", "暂停", () => { void this.plugin.pauseTaskCenterLocalTask(task.id); });
		}
		if (task.provider === "local-openai-compatible" && (task.status === "running" || task.status === "paused" || (task.status === "failed" && task.localTask)) && !(task.status === "running" && (task.localTask?.phase === "saving" || task.stage === LOCAL_TRANSCRIPT_SAVE_STAGE))) {
			this.createTextAction(actionsEl, "square", task.localTask ? "取消本地任务" : "停止本地连接", () => {
				void this.plugin.cancelTaskCenterLocalTask(task.id).catch(() => new Notice("本地取消状态保存失败，请在任务中心重试。"));
			});
		}
		if (task.status === "running" && task.remoteTask?.status === "PENDING") {
			this.createTextAction(actionsEl, "cloud-off", "取消云端任务", () => {
				void this.plugin.cancelTaskCenterRemoteTask(task.id);
			});
		} else if (task.status === "running" && task.remoteTask?.status === "RUNNING") {
			this.createTextAction(actionsEl, "pause", "停止本地等待", () => {
				void this.plugin.confirmAndPauseTaskCenterRemoteTask(task.id);
			});
		} else if (task.status === "paused" && task.remoteTask && task.retry) {
			this.createTextAction(actionsEl, "play", "继续跟踪", () => {
				void this.plugin.retryTaskCenterTask(task.id).then((resumed) => {
					if (!resumed) {
						new Notice("当前任务无法继续跟踪。");
					}
				});
			});
		} else if (task.retry && (task.status === "failed" || task.status === "paused" || task.localTask?.phase === "cleanup-pending" || (task.status === "running" && task.retry.allowWhileRunning))) {
			this.createIconButton(actionsEl, "rotate-ccw", task.retry.label, async () => {
				const retried = await this.plugin.retryTaskCenterTask(task.id);
				if (!retried) {
					new Notice("当前任务无法重试。");
				}
			});
		}
	}

	private createFilterSelect(
		containerEl: HTMLElement,
		label: string,
		value: string,
		options: Record<string, string>,
		onChange: (value: string) => void
	): void {
		const selectEl = containerEl.createEl("select", {
			cls: "echo-notes-task-center-filter",
			attr: { "aria-label": label }
		});
		for (const [optionValue, optionLabel] of Object.entries(options)) {
			selectEl.createEl("option", { value: optionValue, text: optionLabel });
		}
		selectEl.value = value;
		selectEl.addEventListener("change", () => onChange(selectEl.value));
	}

	private createTextAction(
		containerEl: HTMLElement,
		icon: string,
		label: string,
		onClick: () => void
	): HTMLButtonElement {
		const buttonEl = containerEl.createEl("button", {
			cls: "echo-notes-task-text-action",
			attr: { type: "button", "aria-label": label, title: label }
		});
		setIcon(buttonEl, icon);
		buttonEl.createSpan({ text: label });
		buttonEl.addEventListener("click", onClick);
		return buttonEl;
	}

	private renderMeta(containerEl: HTMLElement, label: string, value: string, technical = false): void {
		const itemEl = containerEl.createDiv({ cls: "echo-notes-task-meta-item" });
		itemEl.createSpan({ cls: "echo-notes-task-meta-label", text: `${label}:` });
		itemEl.createSpan({
			cls: `echo-notes-task-meta-value${technical ? " is-technical" : ""}`,
			text: value
		});
	}

	private renderPathMeta(containerEl: HTMLElement, label: string, path: string): void {
		const itemEl = containerEl.createDiv({ cls: "echo-notes-task-meta-item is-path" });
		itemEl.createSpan({ cls: "echo-notes-task-meta-label", text: `${label}:` });
		itemEl.createSpan({
			cls: "echo-notes-task-meta-value",
			text: getTaskPathDisplayName(path),
			attr: { title: path }
		});
	}

	private createIconButton(
		containerEl: HTMLElement,
		icon: string,
		title: string,
		onClick: (event: MouseEvent) => Promise<void> | void
	): HTMLButtonElement {
		const buttonEl = containerEl.createEl("button", {
			cls: "clickable-icon echo-notes-task-icon-button",
			attr: {
				"aria-label": title,
				title
			}
		});
		buttonEl.type = "button";
		setIcon(buttonEl, icon);
		buttonEl.addEventListener("click", (event) => {
			void onClick(event);
		});
		return buttonEl;
	}
}

function getTaskKindLabel(kind: EchoNotesTask["kind"]): string {
	switch (kind) {
		case "transcription":
			return "转写";
		case "analysis":
			return "分析";
		case "memory":
			return "记忆";
	}
}

function getStatusLabel(status: EchoNotesTaskStatus): string {
	switch (status) {
		case "running":
			return "进行中";
		case "success":
			return "完成";
		case "failed":
			return "失败";
		case "skipped":
			return "已跳过";
		case "paused":
			return "已暂停";
		case "cancelled":
			return "已取消";
	}
}

function getStatusTone(status: EchoNotesTaskStatus): StatusIndicatorTone {
	switch (status) {
		case "running":
			return "running";
		case "success":
			return "success";
		case "failed":
			return "failed";
		case "skipped":
			return "neutral";
		case "paused":
			return "neutral";
		case "cancelled":
			return "neutral";
	}
}
