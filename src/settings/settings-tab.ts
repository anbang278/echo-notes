import { mountAsrDiscovery, type AsrDiscoveryDraft, type AsrDiscoveryHandle } from "../local-asr/discovery-ui";
import {
	App,
	FileSystemAdapter,
	Modal,
	Notice,
	Platform,
	PluginSettingTab,
	Scope,
	Setting,
	setIcon,
	ToggleComponent,
	type SettingDefinitionItem
} from "obsidian";
import type EchoNotesPlugin from "../main";
import {
	SILICONFLOW_CUSTOM_MODEL_DESCRIPTION,
	SILICONFLOW_LEGACY_TELESPEECH_MODEL_ID,
	SILICONFLOW_TRANSCRIPTION_MODEL_OPTIONS,
	SILICONFLOW_TRANSCRIPTION_MODELS,
	formatSiliconFlowModelDisplayLabel,
	getSiliconFlowModelOption
} from "../providers/siliconflow-model-catalog";
import { renderSiliconFlowPrices } from "../providers/siliconflow-billing-modal";
import { siliconFlowRate, siliconFlowPriceLabel, UNKNOWN_ASR_PRICE, SILICONFLOW_PAID_AT, SILICONFLOW_GSR_REVIEW_AT } from "../providers/siliconflow-pricing";
import { isEligibleLocalMlxEndpoint, LocalMlxCapabilityCache, normalizeLoopbackOrigin } from "../providers/local-mlx-jobs";
import { createLoopbackHttpAdapter } from "../network/loopback-http-adapter";
import { DUAL_MODEL_PROOFREADING_MODELS, validateDualModelConfiguration } from "../proofreading/proofreading";
import { validateRecordingStorage } from "../audio/recording-storage-path";
import {
	getProviderCapabilitySummary,
	getTranscriptionProviderCapability
} from "../providers/provider-capabilities";
import {
	diagnoseTranscriptionProviderSettings,
	validateGoogleTranscribeApiKey,
	validateMeetingSenseAddress,
	validateMeetingSenseKey,
	type ProviderDiagnosticItem,
	type ProviderDiagnosticSeverity
} from "../providers/provider-diagnostics";
import { captureHotkeyFromKeyboardEvent } from "../getting-started/getting-started-hotkeys";
import { diagnoseAnalysisProviderSettings } from "../analysis/analysis-diagnostics";
import {
	OPENAI_OFFICIAL_MODELS,
	OPENAI_OFFICIAL_PRICE_CHECKED_AT,
	OPENAI_OFFICIAL_PRICING_URL,
	formatOpenAIOfficialModelLabel,
	getOpenAIOfficialModelOption
} from "../analysis/openai-model-catalog";
import { diagnoseMemoryProviderSettings } from "../memory/memory-provider";
import { getSanitizedErrorMessage } from "../security/redaction";
import { getMeetingSenseBaseUrl, MEETINGSENSE_MODEL } from "../security/meetingsense-endpoint";
import {
	clearStatusIndicator,
	renderStatusIndicator,
	type StatusIndicatorTone
} from "../ui/status-indicator";
import { SettingsSpotlight, type SettingsSpotlightStep } from "./settings-spotlight";
import { GoogleModelSwitchController } from "./google-model-switch";
import type { MemoryInboxContext } from "../memory/memory-service";
import { ALIYUN_ASR_MODELS } from "../providers/aliyun-model-upgrade";
import {
	ANALYSIS_PROVIDER_DEFAULTS,
	ANALYSIS_PROVIDER_LABELS,
	AGENTPLAN_ANALYSIS_MODELS,
	ALIYUN_FILETRANS_MODEL,
	isAliyunFiletransModel,
	ALIYUN_TRANSCRIPTION_MODELS,
	MEMORY_PROVIDER_LABELS,
	LOCAL_OPENAI_DIARIZATION_MODEL,
	LOCAL_OPENAI_MOSS_MODEL,
	LOCAL_OPENAI_MODEL_OPTIONS,
	OPENCODE_GO_ANALYSIS_BASE_URL,
	OPENCODE_GO_ANALYSIS_MODELS,
	ANALYSIS_TEMPLATE_CATEGORIES,
	COPY_LANGUAGE_LABELS,
	DEFAULT_ANALYSIS_TEMPLATE_VERSION,
	DEFAULT_ANALYSIS_SYSTEM_PROMPT,
	GOOGLE_TRANSCRIBE_API_KEYS_URL,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_MODEL_OPTIONS,
	GOOGLE_TRANSCRIBE_PROJECTS_URL,
	GOOGLE_TRANSCRIBE_RATE_LIMIT_URL,
	OFFLINE_TRANSCRIPTION_PROVIDER_OPTIONS,
	PROVIDER_DEFAULTS,
	PROVIDER_LABELS,
	TRANSCRIPTION_LANGUAGE_LABELS,
	createCustomAnalysisTemplate,
	formatGoogleTranscribeModelDisplayLabel,
	formatHotkey,
	getAnalysisTemplateCategoryDefinition,
	getGoogleTranscribeModelOption,
	groupAnalysisTemplatesByCategory,
	getLocalModelOption,
	getOfflineTranscriptionProviderDefaults,
	getTranscriptionProviderOption,
	getMosiTranscriptionModel,
	getOpenCodeGoAnalysisModelOption,
	isAnalysisProviderId,
	isMemoryProviderId,
	isOfflineTranscriptionProviderId,
	isOpenCodeGoAnalysisModelId,
	normalizeGoogleTranscribeLanguage,
	normalizeGoogleTranscribeModel,
	normalizeTranscriptionLanguageForProvider,
	resolveGoogleTranscribeModelPolicy,
	switchOfflineTranscriptionProvider,
	validateLocalOpenAIBaseUrl,
	parseRecognitionKeywordsInput,
	restoreDefaultAnalysisTemplate,
	type AnalysisProviderId,
	type AnalysisTemplateConfig,
	type AnalysisTemplateCategoryId,
	type AgentPlanSpeakerLabelStyle,
	type CopyLanguage,
	type EchoNotesHotkeySetting,
	type InsertStyle,
	type MemoryMode,
	type MemoryProviderId,
	type OfflineTranscriptionProviderId,
	type OpenCodeGoAnalysisModelOption,
	type OutputStrategy,
	type RecordingStorageSettings,
	type RecordingStorageStrategy,
	type TranscriptionConfig
} from "./settings";
import {
	createAppLocalStorageStore,
	defaultLocalAsrReadinessUrl,
	normalizeLocalAsrServiceKey,
	validateLocalAsrLifecycleDraft,
	type LocalAsrLifecycleDraft,
	normalizeLocalAsrLifecycleSettings,
	readLocalAsrProfile,
	saveLocalAsrProfile,
} from "../local-asr";

type SettingsStage = "transcription" | "analysis" | "memory";

type TranscriptionSettingsSection = "service" | "advanced" | "output" | "automation";
type AnalysisSettingsSection = "model" | "processing" | "templates";
type MemorySettingsSection = "model" | "config" | "maintenance";

export type EchoNotesSettingsDestination =
	| "transcription-service"
	| "analysis-model"
	| "memory-model"
	| "memory-center"
	| "transcription-recording"
	| "transcription-local-asr";

export type EchoNotesSettingsGuide = "provider-api-key";

export interface EchoNotesSettingsNavigationOptions {
	guide?: EchoNotesSettingsGuide;
	onGuideFinished?: () => void;
	memoryCenterTab?: "overview" | "inbox";
}

type SettingsGuideStep = "analysis-enable" | "provider" | "api-key";

type ActiveSettingsGuide = {
	destination: Extract<EchoNotesSettingsDestination, "transcription-service" | "analysis-model" | "memory-model">;
	step: SettingsGuideStep;
};

type SettingsSectionDefinition<T extends string> = {
	id: T;
	label: string;
};

type TranscriptionCapabilityState = "enabled" | "disabled" | "fixed" | "blocked" | "unsupported";

type TranscriptionCapabilityId = "shortcuts" | "fusion" | "speaker" | "hotwords" | "context" | "local-asr";

type TranscriptionCapabilityView = {
	id: "speaker" | "timestamp" | "hotwords" | "context" | "chunking" | "streaming";
	label: string;
	supported: boolean;
	state?: TranscriptionCapabilityState;
	stateLabel?: string;
};

type SettingsWorkflowStep =
	| { id: SettingsStage; label: string; enabled: true }
	| { id: "agent"; label: string; enabled: false; status: string };

const SETTINGS_WORKFLOW_STEPS: readonly SettingsWorkflowStep[] = [
	{ id: "transcription", label: "录音转写", enabled: true },
	{ id: "analysis", label: "AI 分析", enabled: true },
	{ id: "memory", label: "记忆提取", enabled: true },
	{ id: "agent", label: "外部 Agent", enabled: false, status: "规划中" }
];

const ENABLED_SETTINGS_STAGES: readonly SettingsStage[] = ["transcription", "analysis", "memory"];

const ECHO_NOTES_README_URL =
	"https://github.com/anbang278/echo-notes/blob/main/README.zh-CN.md";

const TRANSCRIPTION_SETTINGS_SECTIONS: readonly SettingsSectionDefinition<TranscriptionSettingsSection>[] = [
	{ id: "service", label: "转写服务" },
	{ id: "advanced", label: "能力增强" },
	{ id: "output", label: "输出规则" },
	{ id: "automation", label: "自动化与日志" }
];

const ANALYSIS_SETTINGS_SECTIONS: readonly SettingsSectionDefinition<AnalysisSettingsSection>[] = [
	{ id: "model", label: "模型配置" },
	{ id: "processing", label: "处理策略" },
	{ id: "templates", label: "模板管理" }
];

const MEMORY_SETTINGS_SECTIONS: readonly SettingsSectionDefinition<MemorySettingsSection>[] = [
	{ id: "model", label: "模型配置" },
	{ id: "config", label: "配置与规则" },
	{ id: "maintenance", label: "维护" }
];

export class EchoNotesSettingTab extends PluginSettingTab {
	private localAsrDrafts = new Map<string, LocalAsrLifecycleDraft>();
	private localAsrConfigOpen = false;
	private localAsrDiscoveryDrafts = new Map<string, AsrDiscoveryDraft>();
	private localAsrDiscoveryHandle?: AsrDiscoveryHandle;
	private siliconFlowModelWriteGeneration = 0;
	private readonly googleModelSwitch = new GoogleModelSwitchController();
	private priceTimer?: number;
	private localProbe?: AbortController;
	private refreshModelInfo?: () => void;
	private refreshFusionPrice?: () => void;
	private refreshGooglePolicyNotice?: (modelId: string) => void;
	private refreshGoogleReminderUi?: () => Promise<void>;
	private syncGoogleAutomationConfirmUi?: (suppressed: boolean) => void;
	private googleReminderSyncGeneration = 0;
	private plugin: EchoNotesPlugin;
	private settingsContainerEl: HTMLElement | null = null;
	private activeSettingsStage: SettingsStage = "transcription";
	private activeTranscriptionSettingsSection: TranscriptionSettingsSection = "service";
	private activeTranscriptionCapability: TranscriptionCapabilityId = "shortcuts";
	private activeAnalysisSettingsSection: AnalysisSettingsSection = "model";
	private activeMemorySettingsSection: MemorySettingsSection = "model";
	private activeAnalysisTemplateCategory: AnalysisTemplateCategoryId = "general";
	private settingsRenderSequence = 0;
	private readonly settingsSpotlight: SettingsSpotlight;
	private activeSettingsGuide: ActiveSettingsGuide | null = null;
	private settingsGuideSyncTimer: number | null = null;
	private settingsGuideFinished: (() => void) | null = null;
	private deferredSaveTimers = new Map<string, number>();
	private deferredSaveCallbacks = new Map<string, () => Promise<boolean>>();
	private pendingTranscriptionSaves = new Map<string, Promise<boolean>>();
	private analysisModelSaveGeneration = 0;
	private customTranscriptionModelProvider: OfflineTranscriptionProviderId | null = null;
	private stopActiveHotkeyCapture: (() => void) | null = null;

	constructor(app: App, plugin: EchoNotesPlugin) {
		super(app, plugin);
		this.plugin = plugin;
		this.settingsSpotlight = new SettingsSpotlight(app);
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				name: "Echo Notes settings",
				searchable: false,
				render: (setting) => {
					const settingEl = setting.settingEl;
					settingEl.empty();
					settingEl.addClass("echo-notes-settings-definition-row");
					const hostEl = settingEl.createDiv({
						cls: "echo-notes-settings-definition-host"
					});
					// Obsidian 1.13+ renders plugin settings inside a new declarative wrapper
					// (.setting-items / .setting-group) that introduces a light gray card-like
					// surface. Scope the reset to Echo Notes so we do not pollute other plugins.
					const settingItemsEl = settingEl.closest(".setting-items");
					settingItemsEl?.addClass("echo-notes-settings-root-wrapper");
					const settingGroupEl = settingEl.closest(".setting-group");
					settingGroupEl?.addClass("echo-notes-settings-root-wrapper");
					this.renderSettings(hostEl);
					return () => {
						if (this.settingsContainerEl === hostEl) {
							this.stopModelUpdates();
							this.settingsSpotlight.close();
							this.settingsContainerEl = null;
						}
						hostEl.remove();
						settingItemsEl?.removeClass("echo-notes-settings-root-wrapper");
						settingGroupEl?.removeClass("echo-notes-settings-root-wrapper");
						if (!settingEl.querySelector(":scope > .echo-notes-settings-definition-host")) {
							settingEl.removeClass("echo-notes-settings-definition-row");
							if (!settingItemsEl?.querySelector(":scope > .echo-notes-settings-definition-host")) {
								settingItemsEl?.removeClass("echo-notes-settings-root-wrapper");
								settingGroupEl?.removeClass("echo-notes-settings-root-wrapper");
							}
						}
					};
				}
			}
		];
	}

	display(): void {
		this.renderSettings(this.containerEl);
	}

	hide(): void {
		this.stopModelUpdates();
		this.localAsrDiscoveryHandle?.dispose();
		this.closeSettingsGuide(true);
		this.stopActiveHotkeyCapture?.();
		this.clearDeferredSaveTimers();
		this.customTranscriptionModelProvider = null;
		super.hide();
	}

	showDestination(
		destination: EchoNotesSettingsDestination,
		options: EchoNotesSettingsNavigationOptions = {}
	): void {
		switch (destination) {
			case "transcription-service":
				this.activeSettingsStage = "transcription";
				this.activeTranscriptionSettingsSection = "service";
				break;
			case "analysis-model":
				this.activeSettingsStage = "analysis";
				this.activeAnalysisSettingsSection = "model";
				break;
			case "memory-model":
				this.activeSettingsStage = "memory";
				this.activeMemorySettingsSection = "model";
				break;
			case "memory-center":
				this.activeSettingsStage = "memory";
				this.activeMemorySettingsSection = "config";
				void this.plugin.openMemoryCenter(options.memoryCenterTab ?? "overview");
				break;
			case "transcription-local-asr":
				this.activeSettingsStage = "transcription";
				this.activeTranscriptionSettingsSection = "advanced";
				this.activeTranscriptionCapability = "local-asr";
				break;
			case "transcription-recording":
				this.activeSettingsStage = "transcription";
				this.activeTranscriptionSettingsSection = "advanced";
				this.activeTranscriptionCapability = "shortcuts";
				break;
		}
		if (options.guide === "provider-api-key" &&
			destination !== "transcription-recording" &&
			destination !== "transcription-local-asr" &&
			destination !== "memory-center") {
			this.activeSettingsGuide = {
				destination,
				step: destination === "analysis-model" && !this.plugin.settings.analysisEnabled
					? "analysis-enable"
					: "provider"
			};
			this.settingsGuideFinished = options.onGuideFinished ?? null;
		} else {
			this.closeSettingsGuide();
		}
		if (this.settingsContainerEl?.isConnected) {
			this.refreshSettings();
		}
	}

	closeSettingsGuide(notifyFinished = false): void {
		if (this.settingsGuideSyncTimer !== null) {
			window.clearTimeout(this.settingsGuideSyncTimer);
			this.settingsGuideSyncTimer = null;
		}
		this.activeSettingsGuide = null;
		this.settingsSpotlight.close();
		const onFinished = this.settingsGuideFinished;
		this.settingsGuideFinished = null;
		if (notifyFinished) {
			onFinished?.();
		}
	}

	private stopModelUpdates(): void {
		if (this.priceTimer !== undefined) window.clearTimeout(this.priceTimer);
		this.priceTimer = undefined;
		this.localProbe?.abort();
		this.localProbe = undefined;
		this.refreshModelInfo = undefined;
		this.refreshFusionPrice = undefined;
		this.refreshGooglePolicyNotice = undefined;
		this.refreshGoogleReminderUi = undefined;
		this.syncGoogleAutomationConfirmUi = undefined;
		this.googleReminderSyncGeneration += 1;
	}

	private schedulePriceChange(): void {
		const now = Date.now();
		const next = [SILICONFLOW_PAID_AT, SILICONFLOW_GSR_REVIEW_AT].find((at) => at > now);
		if (!next || this.plugin.settings.offlineTranscription.provider !== "siliconflow") return;
		this.priceTimer = window.setTimeout(() => {
			if (!this.settingsContainerEl?.isConnected) return;
			this.refreshModelInfo?.();
			this.refreshFusionPrice?.();
			this.schedulePriceChange();
		}, Math.min(2_147_483_647, next - now + 1));
	}

	private renderSettings(containerEl: HTMLElement): void {
		this.stopModelUpdates();
		this.localAsrDiscoveryHandle?.dispose();
		this.localAsrDiscoveryHandle = undefined;
		this.stopActiveHotkeyCapture?.();
		// Memory settings views are recreated on each render; no persistent subviews to destroy.
		this.settingsContainerEl = containerEl;
		containerEl.closest<HTMLElement>(".modal-content")?.addClass("echo-notes-settings-modal-content");
		containerEl.empty();
		const shellEl = containerEl.createDiv({ cls: "echo-notes-settings-shell" });
		const renderId = ++this.settingsRenderSequence;
		this.renderSettingsIntroduction(shellEl, renderId);
		const workflowEl = this.renderSettingsWorkflow(shellEl, renderId);

		const transcriptionPanelEl = shellEl.createDiv({ cls: "echo-notes-settings-panel" });
		transcriptionPanelEl.id = `echo-notes-settings-panel-${renderId}-transcription`;
		transcriptionPanelEl.setAttribute("role", "tabpanel");
		transcriptionPanelEl.setAttribute(
			"aria-labelledby",
			`echo-notes-settings-step-${renderId}-transcription`
		);
		this.renderTranscriptionSettings(transcriptionPanelEl, renderId);
		this.schedulePriceChange();
		this.markUniformSettingsFields(transcriptionPanelEl);

		const analysisPanelEl = shellEl.createDiv({ cls: "echo-notes-settings-panel" });
		analysisPanelEl.id = `echo-notes-settings-panel-${renderId}-analysis`;
		analysisPanelEl.setAttribute("role", "tabpanel");
		analysisPanelEl.setAttribute(
			"aria-labelledby",
			`echo-notes-settings-step-${renderId}-analysis`
		);
		this.renderAnalysisSettings(analysisPanelEl, renderId);
		this.markUniformSettingsFields(analysisPanelEl);

		const memoryPanelEl = shellEl.createDiv({ cls: "echo-notes-settings-panel" });
		memoryPanelEl.id = `echo-notes-settings-panel-${renderId}-memory`;
		memoryPanelEl.setAttribute("role", "tabpanel");
		memoryPanelEl.setAttribute(
			"aria-labelledby",
			`echo-notes-settings-step-${renderId}-memory`
		);
		this.renderMemorySettings(memoryPanelEl, renderId);
		this.markUniformSettingsFields(memoryPanelEl);

		this.activateSettingsStage(
			workflowEl,
			{
				transcription: transcriptionPanelEl,
				analysis: analysisPanelEl,
				memory: memoryPanelEl
			},
			this.activeSettingsStage,
			false
		);
		this.scheduleSettingsGuideSync();
	}

	private renderSettingsIntroduction(containerEl: HTMLElement, renderId: number): void {
		const guide = this.plugin.getGettingStartedGuideSnapshot();
		const newcomer = guide.state.status === "not-started";
		const headingId = `echo-notes-settings-intro-title-${renderId}`;
		const introEl = containerEl.createEl("section", {
			cls: "echo-notes-settings-intro",
			attr: { "aria-labelledby": headingId }
		});
		const headingContent = createFragment();
		const titleMarkEl = headingContent.createSpan({ cls: "echo-notes-settings-intro-title-mark" });
		titleMarkEl.setAttribute("aria-hidden", "true");
		setIcon(titleMarkEl, "audio-waveform");
		headingContent.createSpan({ text: newcomer ? "记录行动，构建面向未来的 AI Memory" : "Echo Notes 设置" });
		const headingSetting = new Setting(introEl)
			.setName(headingContent)
			.setClass("echo-notes-settings-intro-heading")
			.setHeading();
		const headingEl = headingSetting.nameEl;
		headingEl.addClass("echo-notes-settings-intro-title");
		headingEl.id = headingId;
	const conceptEl = introEl.createEl("p", { cls: "echo-notes-settings-intro-copy" });
	conceptEl.createSpan({
		text: "Echo Notes 以录音为入口，将转写与 AI 分析沉淀为 Vault 中可搜索、可链接、可长期复用的 Markdown 上下文，并为未来的 Personal Agent 构建个人记忆。 "
	});
		const readmeLinkEl = conceptEl.createEl("a", {
			cls: "echo-notes-settings-intro-link echo-notes-settings-intro-inline-action",
			text: "查看完整设计理念",
			attr: {
				href: ECHO_NOTES_README_URL,
				target: "_blank",
				rel: "noopener noreferrer"
			}
		});
		const iconEl = readmeLinkEl.createSpan({ cls: "echo-notes-settings-intro-link-icon" });
		iconEl.setAttribute("aria-hidden", "true");
		setIcon(iconEl, "external-link");
		conceptEl.createSpan({
			cls: "echo-notes-settings-intro-link-separator",
			text: "·",
			attr: { "aria-hidden": "true" }
		});
		const gettingStartedButtonEl = conceptEl.createEl("button", {
			cls: "echo-notes-settings-intro-guide-link echo-notes-settings-intro-inline-action",
			attr: { type: "button" }
		});
		gettingStartedButtonEl.createSpan({
			cls: "echo-notes-settings-intro-guide-link-label",
			text: "新人指引"
		});
		const gettingStartedIconEl = gettingStartedButtonEl.createSpan({
			cls: "echo-notes-settings-intro-guide-link-icon"
		});
		gettingStartedIconEl.setAttribute("aria-hidden", "true");
		setIcon(gettingStartedIconEl, "compass");
		gettingStartedButtonEl.addEventListener("click", () => void this.plugin.openGettingStarted());
		if (newcomer) {
			containerEl.createEl("p", {
				cls: "echo-notes-settings-intro-guide",
				text: "操作指引：请按下方工作流选择阶段，再进入对应分类完成必要配置。"
			});
		}
	}

	private renderSettingsWorkflow(containerEl: HTMLElement, renderId: number): HTMLElement {
		const guide = this.plugin.getGettingStartedGuideSnapshot();
		const readiness: Record<SettingsStage, boolean> = {
			transcription: guide.readiness.transcriptionReady,
			analysis: guide.readiness.analysisReady,
			memory: guide.readiness.memoryReady
		};
		const workflowEl = containerEl.createDiv({ cls: "echo-notes-settings-workflow" });
		workflowEl.setAttribute("role", "tablist");
		workflowEl.setAttribute("aria-label", "Echo Notes 工作流设置");

		SETTINGS_WORKFLOW_STEPS.forEach((step, index) => {
			const buttonEl = workflowEl.createEl("button", {
				cls: `echo-notes-settings-step${step.enabled ? "" : " is-future"}`,
				attr: { type: "button", role: "tab" }
			});
			buttonEl.id = `echo-notes-settings-step-${renderId}-${step.id}`;
			buttonEl.dataset.settingsStage = step.id;
			buttonEl.createSpan({
				cls: "echo-notes-settings-step-number",
				text: String(index + 1)
			});
			const labelEl = buttonEl.createSpan({ cls: "echo-notes-settings-step-label" });
			labelEl.createSpan({ text: step.label });
			if (step.enabled) {
				const status = readiness[step.id] ? "可用" : "需配置";
				labelEl.createSpan({
					cls: `echo-notes-settings-step-status${readiness[step.id] ? " is-ready" : ""}`,
					text: status,
					attr: { "aria-label": `状态：${status}` }
				});
			}

			if (!step.enabled) {
				buttonEl.disabled = true;
				buttonEl.tabIndex = -1;
				buttonEl.setAttribute("aria-disabled", "true");
				buttonEl.setAttribute("aria-selected", "false");
				labelEl.createSpan({
					cls: "echo-notes-settings-step-status",
					text: step.status,
					attr: { "aria-label": `状态：${step.status}` }
				});
				return;
			}

			buttonEl.setAttribute(
				"aria-controls",
				`echo-notes-settings-panel-${renderId}-${step.id}`
			);
			buttonEl.addEventListener("click", () => {
				this.closeSettingsGuide();
				this.activateSettingsStageFromWorkflow(workflowEl, step.id);
			});
			buttonEl.addEventListener("keydown", (event) => {
				this.handleSettingsStageKeydown(event, workflowEl, step.id);
			});
		});

		return workflowEl;
	}

	private activateSettingsStageFromWorkflow(workflowEl: HTMLElement, stage: SettingsStage): void {
		const containerEl = workflowEl.parentElement;
		const transcriptionPanelEl = containerEl?.querySelector<HTMLElement>(
			'.echo-notes-settings-panel[role="tabpanel"][id$="-transcription"]'
		);
		const analysisPanelEl = containerEl?.querySelector<HTMLElement>(
			'.echo-notes-settings-panel[role="tabpanel"][id$="-analysis"]'
		);
		const memoryPanelEl = containerEl?.querySelector<HTMLElement>(
			'.echo-notes-settings-panel[role="tabpanel"][id$="-memory"]'
		);
		if (!transcriptionPanelEl || !analysisPanelEl || !memoryPanelEl) {
			return;
		}

		this.activateSettingsStage(
			workflowEl,
			{
				transcription: transcriptionPanelEl,
				analysis: analysisPanelEl,
				memory: memoryPanelEl
			},
			stage
		);
	}

	private activateSettingsStage(
		workflowEl: HTMLElement,
		panels: Record<SettingsStage, HTMLElement>,
		stage: SettingsStage,
		moveFocus = true
	): void {
		this.activeSettingsStage = stage;
		if (stage !== "transcription") this.localAsrDiscoveryHandle?.cancel();
		if (stage === "transcription") void this.refreshGoogleReminderUi?.();
		for (const candidate of ENABLED_SETTINGS_STAGES) {
			const isActive = candidate === stage;
			const buttonEl = workflowEl.querySelector<HTMLButtonElement>(
				`[data-settings-stage="${candidate}"]`
			);
			buttonEl?.toggleClass("is-active", isActive);
			buttonEl?.setAttribute("aria-selected", String(isActive));
			if (buttonEl) {
				buttonEl.tabIndex = isActive ? 0 : -1;
			}
			panels[candidate].hidden = !isActive;
		}

		if (moveFocus) {
			workflowEl
				.querySelector<HTMLButtonElement>(`[data-settings-stage="${stage}"]`)
				?.focus();
		}
	}

	private handleSettingsStageKeydown(
		event: KeyboardEvent,
		workflowEl: HTMLElement,
		stage: SettingsStage
	): void {
		let targetIndex: number;
		const currentIndex = ENABLED_SETTINGS_STAGES.indexOf(stage);
		switch (event.key) {
			case "ArrowLeft":
				targetIndex = (currentIndex - 1 + ENABLED_SETTINGS_STAGES.length) % ENABLED_SETTINGS_STAGES.length;
				break;
			case "ArrowRight":
				targetIndex = (currentIndex + 1) % ENABLED_SETTINGS_STAGES.length;
				break;
			case "Home":
				targetIndex = 0;
				break;
			case "End":
				targetIndex = ENABLED_SETTINGS_STAGES.length - 1;
				break;
			default:
				return;
		}

		event.preventDefault();
		this.closeSettingsGuide();
		this.activateSettingsStageFromWorkflow(workflowEl, ENABLED_SETTINGS_STAGES[targetIndex]);
	}

	private renderSettingsSectionTabs<T extends string>(
		containerEl: HTMLElement,
		renderId: number,
		namespace: SettingsStage,
		ariaLabel: string,
		sections: readonly SettingsSectionDefinition<T>[],
		activeSection: T,
		renderSection: (section: T, panelEl: HTMLElement) => void,
		onActiveSectionChange: (section: T) => void
	): void {
		const tabsEl = containerEl.createDiv({ cls: "echo-notes-settings-section-tabs" });
		tabsEl.setAttribute("role", "tablist");
		tabsEl.setAttribute("aria-label", ariaLabel);
		tabsEl.setAttribute("aria-orientation", "horizontal");
		tabsEl.style.setProperty("--echo-notes-settings-section-columns", String(sections.length));

		const buttonEls = new Map<T, HTMLButtonElement>();
		const panelEls = new Map<T, HTMLElement>();
		const activate = (section: T, moveFocus = true): void => {
			onActiveSectionChange(section);
			for (const candidate of sections) {
				const isActive = candidate.id === section;
				const buttonEl = buttonEls.get(candidate.id);
				const panelEl = panelEls.get(candidate.id);
				buttonEl?.toggleClass("is-active", isActive);
				buttonEl?.setAttribute("aria-selected", String(isActive));
				if (buttonEl) {
					buttonEl.tabIndex = isActive ? 0 : -1;
				}
				if (panelEl) {
					panelEl.hidden = !isActive;
				}
			}
			if (moveFocus) {
				buttonEls.get(section)?.focus();
			}
		};

		for (const [index, section] of sections.entries()) {
			const tabId = `echo-notes-settings-section-${renderId}-${namespace}-${section.id}`;
			const panelId = `echo-notes-settings-section-panel-${renderId}-${namespace}-${section.id}`;
			const buttonEl = tabsEl.createEl("button", {
				cls: "echo-notes-settings-section-tab",
				text: section.label,
				attr: {
					type: "button",
					role: "tab",
					id: tabId,
					"aria-controls": panelId
				}
			});
			buttonEl.dataset.settingsSection = section.id;
			buttonEls.set(section.id, buttonEl);
			buttonEl.addEventListener("click", () => {
				this.closeSettingsGuide();
				activate(section.id);
			});
			buttonEl.addEventListener("keydown", (event) => {
				let targetIndex: number;
				switch (event.key) {
					case "ArrowLeft":
						targetIndex = (index - 1 + sections.length) % sections.length;
						break;
					case "ArrowRight":
						targetIndex = (index + 1) % sections.length;
						break;
					case "Home":
						targetIndex = 0;
						break;
					case "End":
						targetIndex = sections.length - 1;
						break;
					default:
						return;
				}
				event.preventDefault();
				this.closeSettingsGuide();
				activate(sections[targetIndex].id);
			});

			const panelEl = containerEl.createDiv({ cls: "echo-notes-settings-section-panel" });
			panelEl.id = panelId;
			panelEl.setAttribute("role", "tabpanel");
			panelEl.setAttribute("aria-labelledby", tabId);
			panelEls.set(section.id, panelEl);
			renderSection(section.id, panelEl);
			this.markUniformSettingsFields(panelEl);
		}

		activate(activeSection, false);
	}

	private markUniformSettingsFields(containerEl: HTMLElement): void {
		containerEl.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
			'.setting-item-control > input[type="text"], ' +
			'.setting-item-control > input[type="password"], ' +
			'.setting-item-control > input[type="number"], ' +
			'.setting-item-control > input[type="url"], ' +
			'.setting-item-control > input[type="search"], ' +
			'.setting-item-control > select'
		).forEach((fieldEl) => fieldEl.addClass("echo-notes-settings-field"));
		containerEl.querySelectorAll<HTMLElement>(".setting-item").forEach((settingEl) => {
			const controlEl = settingEl.querySelector<HTMLElement>(":scope > .setting-item-control");
			settingEl.toggleClass("echo-notes-settings-compact-row", Boolean(
				controlEl?.children.length === 1 && controlEl.firstElementChild?.matches(".checkbox-container")
			));
		});
	}

	private renderRecordingStorageSettings(containerEl: HTMLElement): void {
		this.renderBasicHeading(containerEl, "录音文件");
		const locationSetting = new Setting(containerEl)
			.setName("录音存放位置")
			.setDesc("适用于 Echo Notes 实时录音及核心录音机的快捷键、命令和麦克风按钮。仅影响新录音，不移动已有文件。核心录音按保存时的笔记归档；实时录音按开始时的笔记归档。")
			.addDropdown((dropdown) => dropdown
				.addOption("obsidian", "跟随 Obsidian 附件设置")
				.addOption("same-folder", "当前笔记同目录")
				.addOption("note-subfolder", "当前笔记下指定子目录")
				.addOption("custom-folder", "库内固定目录")
				.setValue(this.plugin.settings.recordingStorage.strategy)
				.onChange(async (value) => {
					this.plugin.settings.recordingStorage = {
						...this.plugin.settings.recordingStorage,
						strategy: value as RecordingStorageStrategy
					};
					await this.plugin.saveSettings();
					this.refreshSettings();
				}));
		locationSetting.settingEl.addClass("echo-notes-recording-storage-setting");

		const storage = this.plugin.settings.recordingStorage;
		if (storage.strategy !== "note-subfolder" && storage.strategy !== "custom-folder") {
			return;
		}
		const field: keyof Pick<RecordingStorageSettings, "subfolder" | "customFolder"> =
			storage.strategy === "note-subfolder" ? "subfolder" : "customFolder";
		const folderSetting = new Setting(containerEl)
			.setName(field === "subfolder" ? "录音子目录" : "录音固定目录")
			.setDesc(field === "subfolder"
				? "相对于所属笔记的目录，例如 Recordings 或 附件/录音；没有来源笔记时，以库根目录为基准。目录不存在时自动创建，同名文件自动编号。"
				: "相对于库根目录，例如 Recordings 或 附件/录音；填写 . 表示库根目录。目录不存在时自动创建，同名文件自动编号。");
		folderSetting.settingEl.addClass("echo-notes-recording-storage-setting");
		const errorEl = folderSetting.descEl.createDiv({
			cls: "echo-notes-recording-storage-error",
			attr: { role: "status", "aria-live": "polite", id: `echo-notes-recording-storage-error-${this.settingsRenderSequence}` }
		});
		folderSetting.addText((text) => {
			const showError = (message: string | null): void => {
				errorEl.setText(message ? `${message} 修改后请移出输入框或按 Enter 保存。` : "");
				errorEl.hidden = !message;
				text.inputEl.setAttribute("aria-invalid", String(Boolean(message)));
			};
			let draftValue = storage[field];
			text.setPlaceholder("Recordings").setValue(draftValue).onChange((value) => {
				draftValue = value;
				showError(validateRecordingStorage({ ...storage, [field]: value }));
			});
			text.inputEl.setAttribute("aria-label", field === "subfolder" ? "录音子目录" : "录音固定目录");
			text.inputEl.setAttribute("aria-describedby", errorEl.id);
			showError(validateRecordingStorage(storage));
			const commit = (): void => {
				const next = { ...this.plugin.settings.recordingStorage, [field]: draftValue.trim() };
				const error = validateRecordingStorage(next);
				showError(error);
				if (error || next[field] === this.plugin.settings.recordingStorage[field]) {
					return;
				}
				const previous = this.plugin.settings.recordingStorage;
				this.plugin.settings.recordingStorage = next;
				text.setValue(next[field]);
				void this.plugin.saveSettings().catch(() => {
					if (JSON.stringify(this.plugin.settings.recordingStorage) === JSON.stringify(next)) {
						this.plugin.settings.recordingStorage = previous;
					}
					showError("录音目录配置未能保存，请重试。");
				});
			};
			text.inputEl.addEventListener("blur", commit);
			text.inputEl.addEventListener("keydown", (event) => {
				if (event.key === "Enter" && !event.isComposing) {
					event.preventDefault();
					commit();
				}
			});
		});
	}

	private renderTranscriptionOutputSettings(containerEl: HTMLElement): void {
		this.renderRecordingStorageSettings(containerEl);
		this.renderBasicHeading(containerEl, "转写稿输出");
		new Setting(containerEl)
			.setName("输出目录策略")
			.setDesc("仅控制 transcript 生成位置，录音文件使用上方独立的存放设置。括号内为配置文件中的英文枚举值。")
			.addDropdown((dropdown) =>
				dropdown
					.addOption("same-name-subfolder", "同名子目录（same-name-subfolder）")
					.addOption("same-folder", "音频同目录（same-folder）")
					.addOption("custom-folder", "自定义目录（custom-folder）")
					.setValue(this.plugin.settings.outputStrategy)
					.onChange(async (value) => {
						this.plugin.settings.outputStrategy = value as OutputStrategy;
						await this.plugin.saveSettings();
						this.refreshSettings();
					})
			);

		new Setting(containerEl)
			.setName("自定义输出目录")
			.setDesc("仅在“自定义目录（custom-folder）”策略下使用。为避免不同目录的同名音频互相覆盖，transcript 文件名会追加源路径短 hash。")
			.addText((text) =>
				text
					.setPlaceholder("Transcripts")
					.setValue(this.plugin.settings.customOutputFolder)
					.onChange(async (value) => {
						this.plugin.settings.customOutputFolder = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("插入链接样式")
			.setDesc("选择插入到原笔记的 transcript 链接样式。")
			.addDropdown((dropdown) =>
				dropdown
					.addOption("linkOnly", "普通内部链接（LinkOnly）")
					.addOption("callout", "提示块样式（callout）")
					.setValue(this.plugin.settings.insertStyle)
					.onChange(async (value) => {
						this.plugin.settings.insertStyle = value as InsertStyle;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("文案语言")
			.setDesc("控制插回原笔记的链接别名，以及转写稿正文中的标题和字段文案。")
			.addDropdown((dropdown) =>
				Object.entries(COPY_LANGUAGE_LABELS)
					.reduce((control, [value, label]) => control.addOption(value, label), dropdown)
					.setValue(this.plugin.settings.copyLanguage)
					.onChange(async (value) => {
						this.plugin.settings.copyLanguage = value as CopyLanguage;
						await this.plugin.saveSettings();
						this.refreshSettings();
					})
			);

	}

	private renderTranscriptionAutomationSettings(containerEl: HTMLElement): void {
		const provider = this.plugin.settings.offlineTranscription.provider;
		const meetingSense = provider === "meetingsense";
		const googleTranscribe = provider === "google-transcribe";
		const manualUploadOnly = meetingSense || googleTranscribe;
		const en = this.plugin.settings.copyLanguage === "en";
		const manualOnly = meetingSense
			? (en
				? "MeetingSense requires manual confirmation for each upload. Your other providers keep their settings."
				: "MeetingSense 需要手动确认上传，后台任务会跳过。其他服务商仍沿用原有设置。")
			: this.formatGoogleAutomationConfirmDescription(false, en);
		let confirmToggle: ToggleComponent | null = null;
		let syncingConfirmToggle = false;
		const confirmSetting = new Setting(containerEl)
			.setName("手动转写前确认上传")
			.setDesc(manualUploadOnly ? manualOnly : "开启后，手动转写会先显示服务商、Base URL、模型和文件大小；自动化转写会跳过需要确认的上传，避免后台发送音频。")
			.addToggle((toggle) => {
				confirmToggle = toggle;
				return toggle
					.setValue(manualUploadOnly || this.plugin.settings.confirmBeforeTranscription)
					.setDisabled(manualUploadOnly)
					.onChange(async (value) => {
						if (manualUploadOnly || syncingConfirmToggle) return;
						this.plugin.settings.confirmBeforeTranscription = value;
						await this.plugin.saveSettings();
					});
			});
		if (googleTranscribe) {
			this.syncGoogleAutomationConfirmUi = (suppressed: boolean) => {
				if (!confirmSetting.settingEl.isConnected || !confirmToggle) return;
				syncingConfirmToggle = true;
				try {
					confirmToggle.setValue(!suppressed);
					confirmToggle.setDisabled(true);
				} finally {
					syncingConfirmToggle = false;
				}
				confirmSetting.setDesc(this.formatGoogleAutomationConfirmDescription(suppressed, en));
			};
			// Ensure the automation panel reflects the live local reminder state even if opened directly.
			void this.refreshGoogleReminderUi?.();
		}

		new Setting(containerEl)
			.setName("跳过已存在 transcript")
			.setDesc("开启后不会重复调用转写，但仍会尝试补充 transcript 链接。")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.skipExistingTranscript)
					.onChange(async (value) => {
						this.plugin.settings.skipExistingTranscript = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("自动识别 Markdown 音频链接")
			.setDesc(
				meetingSense
					? (en ? "Select the link and transcribe it manually." : "请选中音频链接，手动发起转写。")
					: googleTranscribe
						? (en
							? `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} does not run background uploads. Select the audio link and transcribe it manually. Switching away restores your previous setting.`
							: `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} 不支持后台自动上传；请选中音频链接后手动发起转写。切换到其他服务商后会恢复原有设置。`)
						: "监听笔记变更，发现新增音频链接后将音频后台上传到当前转写服务商，并自动生成转写稿和补充链接。带有 Echo Notes 隐私标记的笔记会跳过自动化。"
			)
			.addToggle((toggle) =>
				toggle
					.setValue(!manualUploadOnly && this.plugin.settings.autoTranscribeOnAudioLink)
					.setDisabled(manualUploadOnly)
					.onChange(async (value) => {
						if (manualUploadOnly) return;
						this.plugin.settings.autoTranscribeOnAudioLink = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("自动识别新音频文件")
			.setDesc(
				meetingSense
					? (en ? "New recordings are not uploaded automatically." : "新增录音不会自动上传。")
					: googleTranscribe
						? (en
							? `New recordings are not uploaded automatically to ${GOOGLE_TRANSCRIBE_DISPLAY_NAME}. Start transcription manually instead. Switching away restores your previous setting.`
							: `新增录音不会自动上传到 ${GOOGLE_TRANSCRIBE_DISPLAY_NAME}；请手动发起转写。切换到其他服务商后会恢复原有设置。`)
						: "监听 Vault 新增音频文件，并在后台上传到当前转写服务商以自动生成转写稿；该模式没有来源笔记隐私标记，也不会回写来源笔记。"
			)
			.addToggle((toggle) =>
				toggle
					.setValue(!manualUploadOnly && this.plugin.settings.autoTranscribeOnAudioCreated)
					.setDisabled(manualUploadOnly)
					.onChange(async (value) => {
						if (manualUploadOnly) return;
						this.plugin.settings.autoTranscribeOnAudioCreated = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("显示详细日志")
			.setDesc("开启后在开发者控制台输出更多调试信息。")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.verboseLog)
					.onChange(async (value) => {
						this.plugin.settings.verboseLog = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("保留脱敏诊断记录")
			.setDesc("默认开启，自动保留最近 20 次且最长 7 天的转写、AI 分析与 Echo Memory 诊断事件。不会自动上传，也不保存正文、音频或密钥。")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.isDiagnosticRetentionEnabled())
					.onChange(async (value) => {
						this.plugin.setDiagnosticRetentionEnabled(value);
						await this.plugin.saveSettings();
					})
			)
			.addButton((button) =>
				button
					.setButtonText("导出近期诊断包")
					.onClick(() => this.plugin.openDiagnosticExport())
			)
			.addExtraButton((button) =>
				button
					.setIcon("trash-2")
					.setTooltip("清空已保存的诊断记录")
					.onClick(() => {
						void this.plugin.clearDiagnosticRecords();
					})
			);
	}

	private renderTranscriptionSettings(containerEl: HTMLElement, renderId: number): void {
		new Setting(containerEl)
			.setName("转写模式")
			.setDesc(
				this.isGettingStartedOfflineTranscriptionGuide()
					? "新人体验固定检查离线转写配置，不会自动更改你当前选择的转写模式。"
					: "实时转写由 Echo Notes 直接采集麦克风并持续写入转写稿；离线转写用于 Vault 中已有的音频文件。"
			)
			.addDropdown((dropdown) =>
				dropdown
					.addOption("realtime", "实时转写")
					.addOption("offline", "离线转写")
					.setValue(this.plugin.settings.transcriptionMode)
					.onChange(async (value) => {
						const activeProvider = this.getSelectedTranscriptionConfig().provider;
						if ((activeProvider === "meetingsense" || activeProvider === "google-transcribe") &&
							(!await this.flushDeferredTextSaves("transcription-") || !containerEl.isConnected)) {
							dropdown.setValue(this.plugin.settings.transcriptionMode);
							return;
						}
						this.plugin.settings.transcriptionMode = value === "realtime" ? "realtime" : "offline";
						await this.plugin.saveSettings();
						this.refreshSettings();
					})
			);

		this.renderSettingsSectionTabs(
			containerEl,
			renderId,
			"transcription",
			"录音转写配置分类",
			TRANSCRIPTION_SETTINGS_SECTIONS,
			this.activeTranscriptionSettingsSection,
			(section, panelEl) => {
				switch (section) {
					case "service":
						this.renderTranscriptionServiceSettings(panelEl);
						break;
					case "advanced":
						this.renderTranscriptionAdvancedSettings(panelEl);
						break;
					case "output":
						this.renderTranscriptionOutputSettings(panelEl);
						break;
					case "automation":
						this.renderTranscriptionAutomationSettings(panelEl);
						break;
				}
			},
			(section) => {
				this.activeTranscriptionSettingsSection = section;
				if (section !== "advanced") this.localAsrDiscoveryHandle?.cancel();
				if (section === "service" || section === "automation") void this.refreshGoogleReminderUi?.();
			}
		);
	}

	/** A local model change can switch transport, so finish saving the old profile before redrawing either selector. */
	private async changeOfflineSelection(
		containerEl: HTMLElement,
		select: HTMLSelectElement,
		previousValue: string,
		provider: OfflineTranscriptionProviderId,
		localModel?: string
	): Promise<void> {
		if (select.disabled || !select.isConnected) return;
		const restoreFocus = select.matches(":focus");
		const controls = Array.from(containerEl.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button"));
		const disabled = controls.map(control => control.disabled);
		controls.forEach(control => { control.disabled = true; });
		const oldCustom = this.customTranscriptionModelProvider;
		let previous: Pick<EchoNotesPlugin["settings"], "offlineTranscription" | "offlineTranscriptionByProvider" | "lastLocalTranscriptionProvider"> | undefined;
		try {
			if (!await this.flushDeferredTextSaves("transcription-") || !containerEl.isConnected) {
				select.value = previousValue;
				return;
			}
			const settings = this.plugin.settings;
			previous = {
				offlineTranscription: settings.offlineTranscription,
				offlineTranscriptionByProvider: settings.offlineTranscriptionByProvider,
				lastLocalTranscriptionProvider: settings.lastLocalTranscriptionProvider
			};
			this.customTranscriptionModelProvider = localModel === "__custom__" ? "local-openai-compatible" : null;
			if (localModel !== "__custom__" || settings.offlineTranscription.provider !== provider) {
				switchOfflineTranscriptionProvider(settings, provider);
				if (provider === "local-openai-compatible" && localModel && localModel !== "__custom__") {
					settings.offlineTranscription.model = localModel;
				}
				await this.plugin.saveSettings();
			}
			if (containerEl.isConnected) this.refreshSettings();
		} catch (error) {
			if (previous && this.plugin.settings.offlineTranscription.provider === provider) {
				Object.assign(this.plugin.settings, previous);
				this.customTranscriptionModelProvider = oldCustom;
			}
			new Notice(`${localModel ? "转写模型" : "转写服务商"}保存失败：${getSanitizedErrorMessage(error)}`);
			if (containerEl.isConnected) this.refreshSettings();
		} finally {
			controls.forEach((control, index) => { control.disabled = disabled[index] ?? false; });
			const owner = select.ownerDocument;
			if (restoreFocus && owner.activeElement === owner.body) {
				const selector = localModel ? "select[data-local-transcription-model]" : '[data-echo-notes-guide-target="transcription-provider"] select';
				this.settingsContainerEl?.querySelector<HTMLSelectElement>(selector)?.focus({ preventScroll: true });
			}
		}
	}

	private renderTranscriptionServiceSettings(containerEl: HTMLElement): void {
		const config = this.getSelectedTranscriptionConfig();
		const isRealtime = this.getSelectedTranscriptionMode() === "realtime";
		const isMosi = !isRealtime && config.provider === "mosi";
		const isGoogleTranscribe = !isRealtime && config.provider === "google-transcribe";
		const isAgentPlan = config.provider === "volcengine-agentplan";
		const isLocalOpenAI = config.provider === "local-openai-compatible";
		const isMeetingSense = config.provider === "meetingsense";
		const en = this.plugin.settings.copyLanguage === "en";
		if (config.provider !== "siliconflow" && !isLocalOpenAI) {
			this.customTranscriptionModelProvider = null;
		}
		this.renderBasicHeading(containerEl, "连接配置");

		const providerSetting = new Setting(containerEl)
			.setName("服务商")
			.setDesc(
				isRealtime
					? "实时转写目前固定使用火山引擎 AgentPlan。"
					: isMeetingSense
						? (en ? "SenseVoice requires the company network. Each confirmed recording goes to the company Windows service. Transcripts are not forwarded automatically."
							: "SenseVoice 仅限公司内网。确认后将整场录音上传到公司 Windows 服务，稿件不会自动发送给外部分析或记忆服务。")
						: isGoogleTranscribe
							? (en
								? "Manually transcribes existing recordings; prompts before upload by default and skips background automation."
								: "手动转写已有录音；默认上传前提醒确认，不支持后台自动上传。")
							: "选择用于 Vault 中已有音频文件转写的服务商。"
			)
			.addDropdown((dropdown) => {
				if (isRealtime) {
					return dropdown
						.addOption("volcengine-agentplan", PROVIDER_LABELS["volcengine-agentplan"])
						.setValue("volcengine-agentplan")
						.setDisabled(true);
				}

				for (const [value, label] of Object.entries(OFFLINE_TRANSCRIPTION_PROVIDER_OPTIONS)) {
					dropdown.addOption(value, getProviderOptionLabel(value, label));
				}
				const selected = getTranscriptionProviderOption(config.provider);
				return dropdown.setValue(selected).onChange(async value => {
					if (!isOfflineTranscriptionProviderId(value) || value === "meetingsense") return;
					const provider = value === "local-openai-compatible" ? this.plugin.settings.lastLocalTranscriptionProvider : value;
					await this.changeOfflineSelection(containerEl, dropdown.selectEl, selected, provider);
				});
			});
		providerSetting.settingEl.dataset.echoNotesGuideTarget = "transcription-provider";

		if (isGoogleTranscribe) {
			this.renderGoogleTranscribeModelSetting(containerEl, config, en);
			this.renderGoogleTranscribeNotice(containerEl, config.model, en);
		}

		const apiKey = this.plugin.getApiKey(config.provider, config.baseUrl);
		const apiKeyDescription = createFragment();
		apiKeyDescription.appendText(isMeetingSense
			? (en ? "Set the approved Base URL below in Advanced settings first. SecretStorage binds your personal key to that address."
				: "请先在下方「高级配置」填写公司核准的 Base URL。个人密钥由 SecretStorage 保存，更换地址后需重新填写。")
			: isGoogleTranscribe
				? (en
					? `Stored exclusively for ${GOOGLE_TRANSCRIBE_DISPLAY_NAME} in Obsidian SecretStorage. Never written to plugin settings or shared with other providers.`
					: `仅用于 ${GOOGLE_TRANSCRIBE_DISPLAY_NAME}，独立保存到 Obsidian SecretStorage，不会写入插件设置文件，也不会复用其他服务商或旧分析密钥。`)
				: isLocalOpenAI
					? "本机服务无需认证时可留空。填写后仅保存到当前服务商的 Obsidian SecretStorage，不会复用其他服务商密钥。"
					: "按服务商隔离保存到 Obsidian SecretStorage，不会写入插件设置文件。");
		this.appendProviderSignupLink(apiKeyDescription, config.provider);
		const apiKeySetting = new Setting(containerEl)
			.setName(isAgentPlan ? "AgentPlan 专属 API Key" : isLocalOpenAI ? "API Key（可选）" : "API Key")
			.setDesc(apiKeyDescription);
		apiKeySetting.settingEl.dataset.echoNotesGuideTarget = "transcription-api-key";
		const apiKeyStatusEl = this.createSecretSaveStatus(apiKeySetting, apiKey);
		if (isLocalOpenAI && !apiKey) {
			renderStatusIndicator(apiKeyStatusEl, { tone: "neutral", text: "无需认证时可留空" }, setIcon);
		}
		if (!isMeetingSense) apiKeySetting.addText((text) => {
			text.inputEl.type = "password";
			if (isGoogleTranscribe) {
				text.inputEl.autocomplete = "off";
			}
			text
				.setPlaceholder(isLocalOpenAI ? "可选：本机服务的 API Key" : isGoogleTranscribe ? "Google AI Studio API Key" : "sk-...")
				.setValue(apiKey);
			this.bindDeferredTextSave(apiKeySetting, `transcription-api-key:${config.provider}`, text.inputEl, async (value) => {
				if (this.getSelectedTranscriptionConfig().provider !== config.provider) return;
				await this.plugin.saveApiKey(config.provider, value);
				this.setSecretSaveStatus(apiKeyStatusEl, value ? "saved" : "cleared");
				if (isGoogleTranscribe) {
					void this.refreshGoogleReminderUi?.();
				}
			}, (value) => {
				if (!value) return undefined;
				if (isGoogleTranscribe) {
					return validateGoogleTranscribeApiKey(value, this.plugin.settings.copyLanguage);
				}
				return !isLocalOpenAI && value.length < 8 ? "API Key 少于 8 个字符，请确认是否完整。" : undefined;
			}, apiKeyStatusEl);
			return text;
		});
		if (!isMeetingSense) apiKeySetting.controlEl.append(apiKeyStatusEl);

		if (isGoogleTranscribe) {
			this.renderGoogleUploadReminderSetting(containerEl, en);
		}

		if (!isRealtime && config.provider === "aliyun-bailian") {
			new Setting(containerEl)
				.setName("转写模型")
				.setDesc(`当前模型 ${config.model}。3.1 北京区参考价为输入 0.8 元/百万 Token、输出 2.7 元/百万 Token。长录音版通过百炼临时存储异步转写。`)
				.addDropdown((dropdown) => {
					for (const model of ALIYUN_TRANSCRIPTION_MODELS) {
						dropdown.addOption(
							model,
							model === ALIYUN_FILETRANS_MODEL ? `${ALIYUN_ASR_MODELS[model].name}（新装默认）` : ALIYUN_ASR_MODELS[model].name
						);
					}
					return dropdown.setValue(config.model).onChange(async (value) => {
						this.plugin.settings.offlineTranscription.model = value;
						await this.plugin.saveSettings();
						this.refreshSettings();
					});
				});

			if (this.plugin.settings.aliyunFiletrans31UpgradeNoticeDismissed) {
				new Setting(containerEl)
					.setName("3.1 升级提醒")
					.setDesc("提醒已关闭。恢复后，下次手动用旧版发起转写时可选择新版。")
					.addButton((button) => button.setButtonText("恢复提醒").onClick(async () => {
						button.setDisabled(true);
						this.plugin.settings.aliyunFiletrans31UpgradeNoticeDismissed = false;
						try {
							await this.plugin.saveSettings();
						} catch (error) {
							this.plugin.settings.aliyunFiletrans31UpgradeNoticeDismissed = true;
							new Notice(`提醒设置保存失败：${getSanitizedErrorMessage(error)}`);
						}
						this.refreshSettings();
					}));
			}

		} else if (!isRealtime && (isLocalOpenAI || isMeetingSense)) {
			this.renderLocalOpenAIModelSetting(containerEl, config);
		} else if (!isRealtime && config.provider === "siliconflow") {
			const isOfficialModel = SILICONFLOW_TRANSCRIPTION_MODELS.some((model) => model === config.model);
			const isChoosingCustomModel = !isOfficialModel || this.customTranscriptionModelProvider === config.provider;
			const modelSetting = new Setting(containerEl)
				.setName("转写模型")
				.setDesc("按录音场景选择模型，括号内为主要特点。离线转写处理已有音频，仍需联网调用硅基流动。");
			const modelDescriptionEl = modelSetting.descEl.createDiv({
				cls: "echo-notes-siliconflow-model-description",
				attr: { role: "note" }
			});
			const description = modelDescriptionEl.createDiv();
			const note = modelDescriptionEl.createDiv({ cls: "echo-notes-siliconflow-model-note" });
			const cost = modelDescriptionEl.createDiv({ cls: "echo-notes-asr-current-price", attr: { "aria-live": "polite" } });
			const details = containerEl.createEl("details", { cls: "echo-notes-asr-price-details" });
			details.createEl("summary", { text: "查看七款转写模型与计费" });
			const prices = details.createDiv();
			modelDescriptionEl.id = `echo-notes-siliconflow-model-description-${this.settingsRenderSequence}`;
			modelSetting.addDropdown((dropdown) => {
				for (const option of SILICONFLOW_TRANSCRIPTION_MODEL_OPTIONS) {
					dropdown.addOption(option.id, formatSiliconFlowModelDisplayLabel(option, config.baseUrl));
				}
				dropdown.addOption("__custom__", "自定义模型");
				dropdown.selectEl.dataset.siliconflowModelSelect = "true";
				this.refreshModelInfo = () => {
					const current = this.plugin.settings.offlineTranscription;
					const option = getSiliconFlowModelOption(current.model);
					const rate = siliconFlowRate(current.model, current.baseUrl);
					description.setText(option?.description ?? (current.model === SILICONFLOW_LEGACY_TELESPEECH_MODEL_ID
						? "当前为旧版保留的模型 ID，已按自定义模型继续保留；可用性以服务商实际服务为准。"
						: SILICONFLOW_CUSTOM_MODEL_DESCRIPTION));
					note.setText(option?.note ?? `当前生效模型：${current.model}`);
					cost.setText(rate?.detail ?? UNKNOWN_ASR_PRICE);
					for (const entry of Array.from(dropdown.selectEl.options)) {
						const preset = getSiliconFlowModelOption(entry.value);
						if (preset) entry.text = formatSiliconFlowModelDisplayLabel(preset, current.baseUrl);
					}
					prices.empty();
					renderSiliconFlowPrices(prices);
				};
				this.refreshModelInfo();
				dropdown.selectEl.setAttribute("aria-describedby", modelDescriptionEl.id);
				return dropdown
					.setValue(isChoosingCustomModel ? "__custom__" : config.model)
					.onChange(async (value) => {
						if (value === "__custom__") {
							this.customTranscriptionModelProvider = "siliconflow";
							this.refreshSettings();
							return;
						}
						this.customTranscriptionModelProvider = null;
						const timer = this.deferredSaveTimers.get("transcription-custom-model");
						if (timer !== undefined) window.clearTimeout(timer);
						this.deferredSaveTimers.delete("transcription-custom-model");
						try {
							await this.saveSiliconFlowModel(value);
						} catch (error) {
							new Notice(`模型保存失败：${getSanitizedErrorMessage(error)}`);
						}
						this.refreshSettings();
					});
			});

			if (this.plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed) {
				new Setting(containerEl)
					.setName("模型升级提醒")
					.setDesc("已关闭此提醒；下一次使用当前默认模型时不会自动提示。")
					.addButton((button) => button
						.setButtonText("恢复提醒")
						.onClick(async () => {
							button.setDisabled(true);
							this.plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = false;
							try {
								await this.plugin.saveSettings();
							} catch (error) {
								this.plugin.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = true;
								new Notice(`提醒设置保存失败：${getSanitizedErrorMessage(error)}`);
							}
							this.refreshSettings();
						}));
			}
			if (isChoosingCustomModel) {
				const customModelSetting = new Setting(containerEl)
					.setName("自定义转写模型")
					.setDesc("填写后会覆盖上方官方模型选择；切回官方模型不会删除曾使用过的服务商 API Key。");
				customModelSetting.addText((text) => {
					text
						.setPlaceholder("例如未来新增的 organization/model-ID")
						.setValue(isOfficialModel ? "" : config.model);
					this.bindDeferredTextSave(customModelSetting, "transcription-custom-model", text.inputEl, async (value) => {
						this.customTranscriptionModelProvider = "siliconflow";
						if (!text.inputEl.isConnected) return;
						await this.saveSiliconFlowModel(value);
						this.refreshModelInfo?.();
						this.refreshFusionPrice?.();
					}, (value) => value ? undefined : "模型 ID 不能为空。");
					return text;
				});
			}
		} else if (!isGoogleTranscribe) {
			const modelSetting = new Setting(containerEl)
				.setName("转写模型")
				.setDesc(
					isRealtime
						? "AgentPlan 实时转写固定使用 doubao-seed-asr-2.0。"
						: isMosi
							? this.plugin.settings.mosiSpeakerDiarizationEnabled
								? "已开启说话人分离，固定使用 moss-transcribe-diarize。"
								: "已关闭说话人分离，固定使用普通转写模型 moss-transcribe。"
							: "离线转写模型名称。"
				);
			modelSetting.addText((text) => {
				const fixedModel = isRealtime || isMosi || isAgentPlan;
				text
					.setPlaceholder(this.getProviderDefaults().model)
					.setValue(config.model)
					.setDisabled(fixedModel);
				if (!fixedModel) {
					this.bindDeferredTextSave(
						modelSetting,
						"transcription-model",
						text.inputEl,
						async (value) => {
							this.plugin.settings.offlineTranscription.model = value;
							await this.plugin.saveSettings();
						},
						(value) => value ? undefined : "模型 ID 不能为空。"
					);
				}
				return text;
			});
		}

		this.renderProviderDiagnostics(containerEl);

		const advancedEl = this.renderAdvancedSection(
			containerEl,
			"高级配置（Base URL、语言与自检）",
			() => undefined
		);
		const baseUrlSetting = new Setting(advancedEl)
			.setName("Base URL")
			.setDesc(this.getBaseUrlDescription());
		if (isMeetingSense) {
			this.bindMeetingSenseCredentials(baseUrlSetting, apiKeySetting, apiKeyStatusEl, config.baseUrl);
		} else baseUrlSetting.addText((text) => {
			const fixedBaseUrl = isRealtime || isMosi || isAgentPlan || isGoogleTranscribe;
			text
				.setPlaceholder(this.getProviderDefaults().baseUrl)
				.setValue(isGoogleTranscribe ? GOOGLE_TRANSCRIBE_BASE_URL : config.baseUrl)
				.setDisabled(fixedBaseUrl);
			if (!fixedBaseUrl) {
				this.bindDeferredTextSave(
					baseUrlSetting,
					"transcription-base-url",
					text.inputEl,
					async (value) => {
						this.plugin.settings.offlineTranscription.baseUrl = value;
						await this.plugin.saveSettings();
						this.refreshModelInfo?.();
						this.refreshFusionPrice?.();
						if (isLocalOpenAI && containerEl.isConnected) {
							// Refresh the destination without detaching the source field or jump button on blur.
							const panel = this.settingsContainerEl?.querySelector<HTMLElement>('.echo-notes-settings-section-panel[id$="-transcription-advanced"]');
							if (panel) {
								this.localAsrDiscoveryHandle?.dispose();
								panel.empty();
								this.renderTranscriptionAdvancedSettings(panel);
								this.markUniformSettingsFields(panel);
							}
						}
					},
					(value) => isLocalOpenAI ? validateLocalOpenAIBaseUrl(value) : validateBaseUrl(value)
				);
			}
			return text;
		});

		new Setting(advancedEl)
			.setName("默认转写语言")
			.setDesc(
				isMeetingSense
					? (en ? "Chinese by default. Select auto to detect the language." : "默认中文。选择自动识别后，由服务判断录音语言。")
					: isGoogleTranscribe
						? (en
							? "Automatic detection (auto) by default; supports Simplified Mandarin Chinese (zh) and English (en)."
							: "默认自动识别（auto）；支持简体中文普通话（zh）和英语（en）。")
						: isLocalOpenAI
							? "中文为主的会议可选择中文（zh）；auto 会自动判断，中英混合可先比较两者。不会自动改变当前选择。"
							: isAgentPlan
								? this.getTranscriptionLanguageDescription()
								: `${this.getTranscriptionLanguageDescription()} 如需其他代码，可使用下方自定义语言代码。`
			)
			.addDropdown((dropdown) => {
				if (isMeetingSense) {
					dropdown.addOption("zh", en ? "Chinese (zh)" : TRANSCRIPTION_LANGUAGE_LABELS.zh);
					dropdown.addOption("auto", en ? "Automatic (auto)" : TRANSCRIPTION_LANGUAGE_LABELS.auto);
				} else if (isGoogleTranscribe) {
					dropdown.addOption("auto", en ? "Automatic (auto)" : TRANSCRIPTION_LANGUAGE_LABELS.auto);
					dropdown.addOption("zh", en ? "Chinese (zh)" : TRANSCRIPTION_LANGUAGE_LABELS.zh);
					dropdown.addOption("en", en ? "English (en)" : TRANSCRIPTION_LANGUAGE_LABELS.en);
				} else {
					for (const [value, label] of Object.entries(TRANSCRIPTION_LANGUAGE_LABELS)) {
						if (!isLocalOpenAI || ["auto", "zh", "en"].includes(value)) dropdown.addOption(value, label);
					}
					if (!Object.prototype.hasOwnProperty.call(TRANSCRIPTION_LANGUAGE_LABELS, config.language) ||
						(isLocalOpenAI && !["auto", "zh", "en"].includes(config.language))) {
						dropdown.addOption(config.language, `自定义：${config.language}`);
					}
				}
				return dropdown
					.setValue(isGoogleTranscribe ? normalizeGoogleTranscribeLanguage(config.language) : config.language || "auto")
					.onChange(async (value) => {
						const current = this.getSelectedTranscriptionConfig();
						if (current.provider !== config.provider) return;
						current.language = normalizeTranscriptionLanguageForProvider(current.provider, value || "auto");
						await this.plugin.saveSettings();
						if (isAgentPlan && current.language !== value) {
							new Notice("AgentPlan 说话人分离仅支持 auto 或中文，已自动切换为 auto。");
							this.refreshSettings();
						}
					});
			});

		if (!isRealtime && !isAgentPlan && !isMeetingSense && !isGoogleTranscribe) {
			const languageSetting = new Setting(advancedEl)
				.setName("自定义语言代码")
				.setDesc("填写当前离线服务商支持的语言代码；清空不会改变当前语言。");
			languageSetting.addText((text) => {
				const customLanguage = Object.prototype.hasOwnProperty.call(TRANSCRIPTION_LANGUAGE_LABELS, config.language)
					? "" : config.language;
				text.setPlaceholder("例如 cmn、yue、fr").setValue(customLanguage);
				this.bindDeferredTextSave(languageSetting, "transcription-language", text.inputEl, async (value) => {
					const current = this.getSelectedTranscriptionConfig();
					if (!value || current.provider !== config.provider) return;
					current.language = value;
					await this.plugin.saveSettings();
				});
				return text;
			});
		}

		if (isLocalOpenAI) {
			new Setting(advancedEl).setName("本地服务自动启停")
				.setDesc("高级能力：识别安装目录并配置按需启停，在「能力增强」中管理。")
				.setClass("echo-notes-local-asr-jump")
				.addButton(button => button.setButtonText("前往能力增强 →").onClick(async () => {
					if (!await this.flushDeferredTextSaves("transcription-")) return;
					this.showDestination("transcription-local-asr");
					this.settingsContainerEl?.querySelector<HTMLElement>('[data-capability-tab="local-asr"]')?.focus({ preventScroll: true });
					this.settingsContainerEl?.querySelector('[aria-label="录音转写配置分类"]')?.scrollIntoView({ block: "start" });
				}));
		}

		if (isRealtime) {
			this.renderBasicHeading(containerEl, "录音与输入");
			containerEl.createDiv({
				cls: "echo-notes-transcription-input-description",
				text: "选择 Echo Notes 实时采集使用的麦克风；输入设备不会改变模型能力。"
			});
			this.renderTranscriptionRecordingSettings(containerEl);
		}

	}

	private formatGoogleTranscribeModelDescription(modelId: string, lang: CopyLanguage): string {
		const option = getGoogleTranscribeModelOption(modelId) ?? GOOGLE_TRANSCRIBE_MODEL_OPTIONS[0];
		const policy = resolveGoogleTranscribeModelPolicy(option.id);
		return lang === "en"
			? `${option.description.en} Direct upload up to ${policy.directMaxDurationMinutes} min; longer audio splits locally into ~${policy.targetSegmentMinutes} min segments (max ${policy.maxSegmentMinutes} min).`
			: `${option.description.zh} 直传上限 ${policy.directMaxDurationMinutes} 分钟；超限按约 ${policy.targetSegmentMinutes} 分钟分段（每段最长 ${policy.maxSegmentMinutes} 分钟）。`;
	}

	private formatGoogleTranscribePolicyNoticeText(modelId: string, en: boolean): string {
		const policy = resolveGoogleTranscribeModelPolicy(modelId);
		return en
			? `${policy.modelId} supports up to ${policy.maxSpeakers} speakers and direct upload up to ${policy.directMaxDurationMinutes} minutes (<100 MB JSON); longer or unknown-duration audio splits locally into ~${policy.targetSegmentMinutes}-minute segments (max ${policy.maxSegmentMinutes} minutes, <${policy.maxLocalSegmentJsonMegabytes} MB JSON), and speaker numbers reset per segment.`
			: `当前模型 ${policy.modelId} 支持最多 ${policy.maxSpeakers} 位说话人，已知时长不超过 ${policy.directMaxDurationMinutes} 分钟（单次 JSON 低于 100 MB）可直传；超限或时长未知时按约 ${policy.targetSegmentMinutes} 分钟本地分段上传（每段最长 ${policy.maxSegmentMinutes} 分钟、单段 JSON 低于 ${policy.maxLocalSegmentJsonMegabytes} MB），编号仅在段内有效。`;
	}

	private renderGoogleTranscribeModelSetting(
		containerEl: HTMLElement,
		config: TranscriptionConfig,
		en: boolean
	): void {
		const lang: CopyLanguage = en ? "en" : "zh";
		const selectedModel = normalizeGoogleTranscribeModel(config.model);
		this.googleModelSwitch.syncCommittedModel(selectedModel);
		const modelSetting = new Setting(containerEl)
			.setName("转写模型")
			.setDesc(this.formatGoogleTranscribeModelDescription(selectedModel, lang));
		modelSetting.addDropdown((dropdown) => {
			for (const option of GOOGLE_TRANSCRIBE_MODEL_OPTIONS) {
				dropdown.addOption(option.id, formatGoogleTranscribeModelDisplayLabel(option, lang));
			}
			dropdown.selectEl.dataset.googleModelSelect = "true";
			return dropdown
				.setValue(selectedModel)
				.onChange(async (value) => {
					const saveKey = "transcription-google-model";
					const pending = this.googleModelSwitch.select(value, {
						getCurrentProvider: () => this.plugin.settings.offlineTranscription.provider,
						getCurrentModel: () => this.plugin.settings.offlineTranscription.model,
						setCurrentModel: (model) => {
							this.plugin.settings.offlineTranscription.model = model;
						},
						saveSettings: () => this.plugin.saveSettings(),
						syncUi: (model) => {
							if (!dropdown.selectEl.isConnected) {
								return;
							}
							dropdown.setValue(model);
							modelSetting.setDesc(this.formatGoogleTranscribeModelDescription(model, lang));
							this.refreshGooglePolicyNotice?.(model);
							void this.refreshGoogleReminderUi?.();
						},
						onSaveError: (error) => {
							new Notice(`模型保存失败：${getSanitizedErrorMessage(error)}`);
						}
					}).then(() => true);
					this.pendingTranscriptionSaves.set(saveKey, pending);
					try {
						await pending;
					} finally {
						if (this.pendingTranscriptionSaves.get(saveKey) === pending) {
							this.pendingTranscriptionSaves.delete(saveKey);
						}
					}
				});
		});
	}

	private renderGoogleTranscribeNotice(containerEl: HTMLElement, selectedModel: string, en: boolean): void {
		const calloutEl = containerEl.createDiv({
			cls: "echo-notes-settings-fusion-callout",
			attr: { role: "note", "data-google-transcribe-notice": "true" }
		});
		calloutEl.createEl("strong", {
			text: en
				? `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} notice`
				: `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} 使用说明`
		});
		const listEl = calloutEl.createEl("ul");
		const points = en
			? [
				"Available in the US; not currently available in mainland China.",
				"Projects eligible for Google's Free Tier have a free quota; Paid Tier or billing-enabled projects may incur charges. Tier, quota, and billing cannot be determined from an API Key alone. Using a dedicated Free Tier API Key is recommended.",
				"Under Google's unpaid service terms, submitted audio and outputs may be used to improve products and may be reviewed by humans. Do not upload personal, sensitive, or confidential content."
			]
			: [
				"美国可用，中国大陆地区暂未开放。",
				"符合 Google Free Tier 条件的项目有免费额度，付费或已开通计费的项目可能产生费用；无法仅凭 API Key 判断层级、额度或账单。建议使用专用 Free Tier API Key。",
				"免费服务条款下，提交的音频和转写结果可能用于产品改进及人工审阅，请勿上传个人、敏感或机密内容。"
			];
		for (const point of points) {
			listEl.createEl("li", { text: point });
		}
		const policyLiEl = listEl.createEl("li", {
			text: this.formatGoogleTranscribePolicyNoticeText(selectedModel, en),
			attr: { "data-google-policy-notice": "true" }
		});
		this.refreshGooglePolicyNotice = (modelId: string) => {
			if (!policyLiEl.isConnected) return;
			policyLiEl.setText(this.formatGoogleTranscribePolicyNoticeText(modelId, en));
		};
		const linksEl = calloutEl.createEl("p");
		linksEl.appendText(en ? "Official AI Studio portals: " : "官方管理入口：");
		const portals = en
			? [
				{ text: "API Keys", href: GOOGLE_TRANSCRIBE_API_KEYS_URL },
				{ text: "Projects (check tier)", href: GOOGLE_TRANSCRIBE_PROJECTS_URL },
				{ text: "Rate Limit (check quota)", href: GOOGLE_TRANSCRIBE_RATE_LIMIT_URL }
			]
			: [
				{ text: "API Keys", href: GOOGLE_TRANSCRIBE_API_KEYS_URL },
				{ text: "Projects（核对层级）", href: GOOGLE_TRANSCRIBE_PROJECTS_URL },
				{ text: "Rate Limit（查看配额）", href: GOOGLE_TRANSCRIBE_RATE_LIMIT_URL }
			];
		portals.forEach((portal, index) => {
			if (index > 0) {
				linksEl.appendText(" · ");
			}
			linksEl.createEl("a", {
				text: portal.text,
				attr: {
					href: portal.href,
					target: "_blank",
					rel: "noopener noreferrer"
				}
			});
		});
	}

	private formatGoogleAutomationConfirmDescription(suppressed: boolean, en: boolean): string {
		if (suppressed) {
			return en
				? `Upload reminders are currently skipped in this Vault for this model, key, and analysis target, so this toggle is shown off. Your global setting stays locked and unchanged (restored when switching providers); click Restore upload reminders in Transcription service to prompt again.`
				: `当前模型、密钥与分析目标已在本机此库记住免提醒，因此此处显示为关闭。此全局开关保持锁定且不会改动你原有设置（切换其他服务商后恢复）；如需重新开启上传前提醒，请前往「转写服务」点击「恢复上传提醒」。`;
		}
		return en
			? `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} runs manual transcriptions only, prompts before upload right now, and skips background automation. Your global setting stays locked and unchanged (restored when switching providers); you can remember skipping reminders in the dialog and restore them anytime in Transcription service.`
			: `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} 仅支持手动发起转写，当前会在上传前提醒确认，后台自动任务会跳过。此全局开关保持锁定且不会改动你原有设置（切换其他服务商后恢复）；可在弹窗记住本机免提醒，并在「转写服务」随时恢复上传提醒。`;
	}

	private renderGoogleUploadReminderSetting(containerEl: HTMLElement, en: boolean): void {
		const reminderSetting = new Setting(containerEl)
			.setName(en ? "Upload confirmation reminder" : "上传确认提醒")
			.setClass("echo-notes-google-reminder-setting");
		reminderSetting.settingEl.dataset.googleUploadReminderSetting = "true";

		const descTextEl = reminderSetting.descEl.createDiv({
			cls: "echo-notes-google-reminder-desc"
		});
		const statusRowEl = reminderSetting.descEl.createDiv({
			cls: "echo-notes-google-reminder-status-row",
			attr: { "aria-live": "polite" }
		});
		const statusIndicatorEl = statusRowEl.createSpan({
			cls: "echo-notes-google-reminder-status",
			attr: { "data-google-upload-reminder-status": "remind" }
		});

		let restoreButtonEl: HTMLButtonElement | null = null;
		let resetInFlight = false;
		const syncReminderUi = async (persistFailureReason: string | null = null): Promise<void> => {
			const generation = ++this.googleReminderSyncGeneration;
			if (!reminderSetting.settingEl.isConnected) return;
			let snapshot: Awaited<ReturnType<EchoNotesPlugin["getGoogleUploadReminderStatus"]>>;
			try {
				snapshot = await Promise.resolve(this.plugin.getGoogleUploadReminderStatus());
			} catch {
				snapshot = {
					status: "storage_unreadable",
					suppressed: false,
					hasStoredPreference: false,
					reason: "storage-unreadable"
				};
			}
			if (generation !== this.googleReminderSyncGeneration || !reminderSetting.settingEl.isConnected) {
				return;
			}
			if (this.plugin.settings.offlineTranscription.provider !== "google-transcribe") {
				return;
			}

			const effectiveSuppressed = persistFailureReason === null && snapshot.status === "suppressed" && snapshot.suppressed;
			this.syncGoogleAutomationConfirmUi?.(effectiveSuppressed);

			statusIndicatorEl.dataset.googleUploadReminderStatus = persistFailureReason ? "reset_not_persisted" : snapshot.status;
			statusIndicatorEl.dataset.googleUploadReminderReason = snapshot.reason;
			let tone: StatusIndicatorTone;
			let statusText: string;
			let detailText: string;
			let canRestore: boolean;

			if (persistFailureReason !== null) {
				tone = "failed";
				statusText = en
					? "Reset not persisted (reminding this session only)"
					: "清除未持久化（仅当前会话强制提醒）";
				detailText = en
					? `Could not clear the local upload reminder entry (${persistFailureReason}); this reset was not persisted to local storage. Reminders stay forced on for this session—check local storage and retry after restart.`
					: `未能清除本机当前 Vault 的上传提醒记录（${persistFailureReason}），本次恢复未持久化。当前会话已按安全默认强制提醒，请检查本地存储并在重启后复核。`;
				canRestore = true;
			} else if (effectiveSuppressed) {
				tone = "warning";
				statusText = en
					? "Skipped for current setup (this Vault only)"
					: "已记住本机免提醒（仅本机当前 Vault）";
				detailText = en
					? "You chose \"I understand, don't remind me again\" in this Vault on this device for the current model, key, and AI analysis target. Later manual uploads to the same target skip the confirmation dialog; background auto-upload stays off and HTTP 503 retries are never remembered."
					: "当前模型、密钥与 AI 分析配置已在本机当前 Vault 记住“我已知晓，不再提醒”。后续相同目标的手动转写（含批量与重试）将跳过上传确认弹窗；后台自动上传仍关闭，HTTP 503 重发绝不记住。";
				canRestore = true;
			} else if (snapshot.status === "storage_unreadable") {
				tone = "warning";
				statusText = en
					? "Local preference unreadable (reminding by default)"
					: "本机记录不可读（已按默认提醒处理）";
				detailText = en
					? "Could not reliably read the local preference in this Vault, so manual uploads still show the confirmation reminder. Click Restore upload reminders to clear the unreadable entry."
					: "无法可信读取本机当前 Vault 的免提醒记录，已按安全默认继续在手动上传前提醒确认。可点击「恢复上传提醒」尝试清除异常记录。";
				canRestore = true;
			} else if (snapshot.hasStoredPreference) {
				tone = "neutral";
				statusText = en
					? "Default: remind before manual upload"
					: "默认：手动上传前提醒";
				detailText = en
					? "The saved local preference does not match the current model, key, or AI analysis target (or was invalidated), so manual uploads will show the confirmation reminder again. You can also clear the previous local entry."
					: "已保存的本机免提醒记录与当前模型、密钥或 AI 分析配置不匹配（或已失效），手动上传前仍会提醒确认。你也可以清除旧的本机记录。";
				canRestore = true;
			} else {
				tone = "neutral";
				statusText = en
					? "Default: remind before manual upload"
					: "默认：手动上传前提醒";
				detailText = en
					? "Manual uploads show the confirmation dialog by default. Check \"I understand, don't remind me again\" in the dialog to skip reminders only in this Vault on this device for the same model, key, and AI analysis target."
					: "默认在手动上传前显示确认弹窗。可在确认弹窗中勾选“我已知晓，不再提醒”，仅在本机当前 Vault 记住当前模型、密钥与 AI 分析目标的免提醒选择。";
				canRestore = false;
			}

			descTextEl.setText(detailText);
			renderStatusIndicator(statusIndicatorEl, { tone, text: statusText }, setIcon);
			if (restoreButtonEl) {
				const disabled = resetInFlight || !canRestore;
				restoreButtonEl.disabled = disabled;
				restoreButtonEl.setAttribute("aria-disabled", String(disabled));
			}
		};

		reminderSetting.addButton((button) => {
			button
				.setButtonText(en ? "Restore upload reminders" : "恢复上传提醒")
				.onClick(async () => {
					if (resetInFlight) return;
					resetInFlight = true;
					const actionGeneration = ++this.googleReminderSyncGeneration;
					if (restoreButtonEl) {
						restoreButtonEl.disabled = true;
						restoreButtonEl.setAttribute("aria-disabled", "true");
					}
					try {
						const result = await Promise.resolve(this.plugin.resetGoogleUploadReminder());
						if (actionGeneration !== this.googleReminderSyncGeneration || !reminderSetting.settingEl.isConnected) {
							return;
						}
						resetInFlight = false;
						if (result.ok && result.persisted) {
							await syncReminderUi(null);
							new Notice(
								en
									? "Google AI Studio upload reminders restored. The confirmation dialog will appear again before manual uploads."
									: "已恢复 Google AI Studio 上传提醒：下次手动上传前将重新显示确认弹窗。"
							);
						} else {
							const reason = result.error ? getSanitizedErrorMessage(result.error) : (en ? "local storage unavailable" : "本地存储不可用");
							await syncReminderUi(reason);
							new Notice(
								result.message || (
									en
										? `Could not clear the local upload reminder entry; this reset was not persisted (${reason}). Reminders are forced on for this session—check local storage after restart.`
										: `未能清除本机上传提醒记录，本次恢复未持久化（${reason}）。当前会话已强制恢复提醒，重启后请再次检查。`
								)
							);
						}
					} catch (error) {
						if (actionGeneration !== this.googleReminderSyncGeneration || !reminderSetting.settingEl.isConnected) {
							return;
						}
						resetInFlight = false;
						const reason = getSanitizedErrorMessage(error);
						await syncReminderUi(reason);
						new Notice(
							en
								? `Could not clear the local upload reminder entry; this reset was not persisted (${reason}). Reminders are forced on for this session—check local storage after restart.`
								: `未能清除本机上传提醒记录，本次恢复未持久化（${reason}）。当前会话已强制恢复提醒，重启后请再次检查。`
						);
					} finally {
						resetInFlight = false;
					}
				});
			restoreButtonEl = button.buttonEl;
			restoreButtonEl.dataset.googleRestoreReminderButton = "true";
		});

		this.refreshGoogleReminderUi = () => syncReminderUi(null);
		void syncReminderUi(null);
	}

	private bindMeetingSenseCredentials(addressSetting: Setting, keySetting: Setting, status: HTMLElement, baseUrl: string): void {
		const desktop = !Platform.isMobile && this.app.vault.adapter instanceof FileSystemAdapter;
		const language = this.plugin.settings.copyLanguage;
		const en = language === "en";
		const keyId = "transcription-api-key:meetingsense";
		let keyInput: HTMLInputElement;
		let boundAddress: string | undefined;
		const bind = (address: string): void => {
			boundAddress = desktop ? getMeetingSenseBaseUrl(address) : undefined;
			keyInput.disabled = !boundAddress;
			keyInput.removeAttribute("aria-invalid");
			keyInput.value = boundAddress ? this.plugin.getApiKey("meetingsense", boundAddress) : "";
			if (boundAddress) {
				this.setSecretSaveStatus(status, keyInput.value ? "saved" : "empty");
			} else {
				renderStatusIndicator(status, {
					tone: "neutral",
					text: desktop
						? (en ? "Save the approved address first" : "请先保存获准的内网地址")
						: (en ? "Use a local desktop Vault" : "请使用桌面端本地库")
				}, setIcon);
			}
		};
		keySetting.addText(text => {
			keyInput = text.inputEl;
			keyInput.type = "password";
			keyInput.autocomplete = "off";
			keyInput.setAttribute("aria-label", en ? "Personal API Key" : "个人 API Key");
			text.setPlaceholder(en ? "Personal API Key" : "个人 API Key");
			bind(baseUrl);
			this.bindDeferredTextSave(keySetting, keyId, keyInput, async value => {
				const address = boundAddress;
				if (!address || this.getSelectedTranscriptionConfig().provider !== "meetingsense") return;
				if (value !== this.plugin.getApiKey("meetingsense", address)) {
					await this.plugin.saveApiKey("meetingsense", value, address);
				}
				if (boundAddress === address) this.setSecretSaveStatus(status, value ? "saved" : "cleared");
			}, value => validateMeetingSenseKey(value, language), status);
		});
		keySetting.controlEl.append(status);
		addressSetting.addText(text => {
			text.setValue(baseUrl).setPlaceholder("https://…/v1").setDisabled(!desktop);
			text.inputEl.setAttribute("aria-label", "Base URL");
			text.inputEl.addEventListener("input", () => {
				// Cancel the old key's 80 ms blur write before a different endpoint can be saved.
				if (!boundAddress || getMeetingSenseBaseUrl(text.inputEl.value) === boundAddress) return;
				const timer = this.deferredSaveTimers.get(keyId);
				if (timer !== undefined) window.clearTimeout(timer);
				this.deferredSaveTimers.delete(keyId);
				bind("");
			});
			this.bindDeferredTextSave(addressSetting, "transcription-base-url", text.inputEl, async value => {
				const address = value ? getMeetingSenseBaseUrl(value) : "";
				const current = this.getSelectedTranscriptionConfig();
				if (!desktop || address === undefined || current.provider !== "meetingsense") return;
				const previous = current.baseUrl;
				if (address !== previous) {
					await this.plugin.saveApiKey("meetingsense", "", previous);
					const latest = this.getSelectedTranscriptionConfig();
					if (!text.inputEl.isConnected || text.inputEl.value.trim() !== value ||
						latest.provider !== "meetingsense" || latest.baseUrl !== previous) return;
					latest.baseUrl = address;
					try {
						await this.plugin.saveSettings();
					} catch (error) {
						const active = this.plugin.settings.offlineTranscription;
						if (active.provider === "meetingsense" && active.baseUrl === address) active.baseUrl = previous;
						const profile = this.plugin.settings.offlineTranscriptionByProvider.meetingsense;
						if (profile?.baseUrl === address) profile.baseUrl = previous;
						throw error;
					}
				}
				if (text.inputEl.isConnected && text.inputEl.value.trim() === value && boundAddress !== address) bind(address);
			}, value => value ? validateMeetingSenseAddress(value, language) : undefined);
		});
	}

	private renderLocalOpenAIModelSetting(containerEl: HTMLElement, config: TranscriptionConfig): void {
		const meetingSense = config.provider === "meetingsense";
		const en = this.plugin.settings.copyLanguage === "en";
		const option = getLocalModelOption(config);
		const custom = !meetingSense && (option === "__custom__" || this.customTranscriptionModelProvider === "local-openai-compatible");
		const selected = custom ? "__custom__" : option;
		new Setting(containerEl)
			.setName("转写模型")
			.setDesc(meetingSense
				? (en ? "MeetingSense automatically separates speakers and returns timestamps. No speaker count is needed."
					: "MeetingSense 自动区分发言人，保留每段发言的时间范围，无需填写人数。")
				: (en ? "Choose a model on this computer or SenseVoice on the company network. Each keeps its own address and key."
					: "选择本机模型或公司内网的 SenseVoice。本机与内网分别保存地址和密钥。"))
			.addDropdown(dropdown => {
				for (const model of LOCAL_OPENAI_MODEL_OPTIONS) dropdown.addOption(model.id, model.label);
				dropdown.addOption(MEETINGSENSE_MODEL, "SenseVoice");
				dropdown.addOption("__custom__", "自定义模型");
				dropdown.selectEl.dataset.localTranscriptionModel = "true";
				return dropdown.setValue(selected).onChange(async value => {
					if (!value) return;
					const provider = value === MEETINGSENSE_MODEL ? "meetingsense" : "local-openai-compatible";
					await this.changeOfflineSelection(containerEl, dropdown.selectEl, selected, provider, value);
				});
			});
		if (meetingSense) return;
		if (custom) {
			const setting = new Setting(containerEl).setName("自定义转写模型")
				.setDesc("填写本机服务提供的模型 ID；不会自动下载或切换服务端模型。");
			setting.addText((text) => {
				text.setPlaceholder("例如本地服务返回的模型 ID").setValue(option === "__custom__" ? config.model : "");
				this.bindDeferredTextSave(setting, "transcription-local-custom-model", text.inputEl,
					async (value) => { await this.saveLocalOpenAIModel(value); this.refreshModelInfo?.(); },
					(value) => value ? undefined : "模型 ID 不能为空。");
				return text;
			});
		}
		const capabilities = new Setting(containerEl).setName("本地模型能力");
		const status = capabilities.descEl.createDiv({ attr: { role: "status", "aria-live": "polite" } });
		capabilities.addButton((button) => {
			this.refreshModelInfo = () => {
				this.localProbe?.abort();
				const current = this.plugin.settings.offlineTranscription;
				const eligible = isEligibleLocalMlxEndpoint(current.baseUrl);
				const moss = current.model === LOCAL_OPENAI_MOSS_MODEL;
				const port = !validateLocalOpenAIBaseUrl(current.baseUrl) ? new URL(current.baseUrl).port : "";
				const canCheck = !Platform.isMobile && eligible && (moss ? port === "18083" : port !== "18083");
				button.setDisabled(!canCheck);
				const speakers = current.model === LOCAL_OPENAI_DIARIZATION_MODEL ? "最多 4 位匿名说话人。" :
					moss ? "支持说话人分离，人数上限未声明。" : "说话人能力以服务声明为准。";
				const limits = moss && port === "18082" ? "旧版 MOSS 单次最多 30 分钟、256 MiB，无分段断点。"
					: moss && !canCheck ? "配套服务使用 http://127.0.0.1:18083/v1，请核对高级配置和独立密钥。"
					: moss ? "配套 MOSS 单次推理最多 30 分钟，能力核验后可自动分段和断点续转。"
					: "文件大小、时长及断点能力由服务声明。";
				status.setText(Platform.isMobile ? "本地转写和自动启停仅支持桌面端。" :
					`本地处理。 ${speakers}${limits} 自动启停需单独配置。检查仅访问已配置的本机服务，不启动服务或上传音频。`);
			};
			this.refreshModelInfo();
			button.setButtonText("核对服务能力").onClick(async () => {
				const { baseUrl, model, provider } = this.plugin.settings.offlineTranscription;
				if (Platform.isMobile || provider !== "local-openai-compatible" || !isEligibleLocalMlxEndpoint(baseUrl)) return;
				const http = createLoopbackHttpAdapter();
				if (!http) { status.setText("当前设备无法核对本地服务，请在桌面版检查。"); return; }
				this.localProbe?.abort();
				const controller = this.localProbe = new AbortController();
				status.setText("正在核对本机服务声明…");
				button.setDisabled(true);
				try {
					const info = await new LocalMlxCapabilityCache().probe(http, normalizeLoopbackOrigin(baseUrl), model,
						controller.signal, this.plugin.getApiKey(provider));
					if (controller.signal.aborted || !status.isConnected) return;
					const speaker = model === LOCAL_OPENAI_DIARIZATION_MODEL ? "最多 4 位匿名说话人。" :
						model === LOCAL_OPENAI_MOSS_MODEL ? "说话人人数上限未声明。" : "";
					status.setText(info ? `本地服务已核验。单文件最多 ${Number((info.maxFileBytes / 1048576).toFixed(2))} MiB、${Number((info.maxDurationSeconds / 60).toFixed(2))} 分钟。 ${info.autoSegment ? "自动分段，单段至多 30 分钟，可暂停和断点续转。" : "支持分块上传和同实例任务恢复。"}${speaker} 自动启停需单独配置。`
						: "未收到可验证的模型能力。请检查服务是否已启动，以及地址和模型是否匹配。");
				} catch (error) {
					if (!controller.signal.aborted) status.setText(getSanitizedErrorMessage(error));
				} finally {
					if (!controller.signal.aborted) button.setDisabled(false);
				}
			});
		});
	}

	/** Device-local form: drafts never replace an enabled, valid profile until committed. */
	private renderLocalAsrLifecycleSection(containerEl: HTMLElement, config: TranscriptionConfig): void {
		const serviceBlock = containerEl.createDiv({ cls: "echo-notes-local-asr-service-block" });
		new Setting(serviceBlock).setName("本地服务自动启停").setHeading();
		if (Platform.isMobile) {
			const message = serviceBlock.createDiv({ cls: "echo-notes-local-asr-mobile-message" });
			message.createEl("strong", { text: "仅桌面端支持目录识别与自动启停" });
			message.createEl("p", { text: "请在安装 ASR 服务的电脑上配置。当前设备不会读取目录或执行命令。", cls: "echo-notes-local-asr-desc" });
			return;
		}
		const baseUrl = config.baseUrl;
		const serviceKey = normalizeLocalAsrServiceKey("local-openai-compatible", baseUrl);
		const store = createAppLocalStorageStore(this.plugin.app);
		let saved = normalizeLocalAsrLifecycleSettings(undefined);
		let loadError = false;
		try { saved = readLocalAsrProfile(store, "local-openai-compatible", baseUrl); } catch { loadError = true; }
		const values: LocalAsrLifecycleDraft = this.localAsrDrafts.get(serviceKey) ?? {
			startCommand: saved.startCommand, stopCommand: saved.stopCommand, workingDirectory: saved.workingDirectory,
			readinessUrl: saved.readinessUrl || defaultLocalAsrReadinessUrl(baseUrl),
			startupTimeoutSeconds: String(saved.startupTimeoutSeconds),
			idleTimeoutSeconds: String(saved.idleTimeoutSeconds), shutdownTimeoutSeconds: String(saved.shutdownTimeoutSeconds)
		};
		const inputs = new Map<keyof LocalAsrLifecycleDraft, HTMLInputElement>();
		const toggleRow = serviceBlock.createDiv({ cls: "echo-notes-local-asr-toggle-row" });
		const toggleLabel = toggleRow.createDiv();
		const label = toggleLabel.createEl("label", { text: "自动管理本地服务", cls: "echo-notes-local-asr-setting-name" });
		toggleLabel.createEl("p", { cls: "echo-notes-local-asr-desc", text: "转写前按需启动，只关闭本次由 Echo Notes 启动的服务。" });
		const validationErrorEl = serviceBlock.createEl("p", {
			cls: "echo-notes-local-asr-error", attr: { id: "echo-notes-local-asr-error", role: "alert" }
		});
		validationErrorEl.hide();
		const statusEl = serviceBlock.createDiv({ cls: "echo-notes-local-asr-status", attr: { role: "status", "aria-live": "polite" } });
		const title = statusEl.createEl("strong");
		const detail = statusEl.createEl("p", { cls: "echo-notes-local-asr-desc" });
		const summary = serviceBlock.createEl("p", { cls: "echo-notes-local-asr-summary" });
		const discoveryHost = serviceBlock.createDiv();
		let synchronizeToggle = (): void => {};
		const disclosure = serviceBlock.createDiv({ cls: "echo-notes-local-asr-config-details" });
		const button = disclosure.createEl("button", {
			text: "手动配置与高级参数", cls: "echo-notes-local-asr-config-toggle",
			attr: { type: "button", "aria-controls": "echo-notes-local-asr-config-fields" }
		});
		const fields = disclosure.createDiv({
			cls: "echo-notes-local-asr-fields",
			attr: { id: "echo-notes-local-asr-config-fields", role: "group", "aria-label": "启停配置" }
		});
		const setOpen = (open: boolean): void => {
			this.localAsrConfigOpen = open;
			button.setAttribute("aria-expanded", String(open));
			fields.toggle(open);
		};
		setOpen(this.localAsrConfigOpen);
		button.addEventListener("click", () => setOpen(button.getAttribute("aria-expanded") !== "true"));
		const renderSaved = (): void => {
			title.setText(loadError ? "本机配置读取失败" : saved.enabled ? "已启用，等待转写" : "自动管理已关闭");
			detail.setText(saved.enabled
				? "保存与启用不会启动服务。下一次需要转写时按需启动。"
				: "从安装目录识别启停配置，确认后再启用；保存配置不会执行命令。");
			summary.setText(`${saved.startCommand && saved.stopCommand ? "已配置启动与关闭命令" : "尚未配置启停命令"} · 空闲 ${saved.idleTimeoutSeconds} 秒后关闭`);
		};
		const showError = (message?: string, field?: keyof LocalAsrLifecycleDraft, focus = false): void => {
			validationErrorEl.setText(message ?? "");
			validationErrorEl.toggle(Boolean(message));
			for (const [key, input] of inputs) input.setAttribute("aria-invalid", String(key === field));
			if (message && focus) {
				setOpen(true);
				inputs.get(field ?? "startCommand")?.focus();
			}
		};
		const persist = (enabled: boolean, focus = false, disabling = false): boolean => {
			const current = this.getSelectedTranscriptionConfig();
			if (!serviceBlock.isConnected || current.provider !== "local-openai-compatible" ||
				normalizeLocalAsrServiceKey(current.provider, current.baseUrl) !== serviceKey) return false;
			if (loadError) {
				// Retry the read before accepting edits; never turn an unread map into an empty one.
				try {
					saved = readLocalAsrProfile(store, "local-openai-compatible", baseUrl);
					loadError = false;
					this.localAsrDrafts.delete(serviceKey);
					this.refreshSettings();
				} catch { showError("无法读取本机配置，请重开设置后重试。", undefined, focus); }
				return false;
			}
			if (!disabling) {
				const error = validateLocalAsrLifecycleDraft(values, baseUrl, enabled);
				if (error) {
					showError(error.message + (saved.enabled ? " 当前修改未生效，继续使用已保存配置。" : ""), error.field, focus);
					return false;
				}
			}
			const next = disabling ? { ...saved, enabled: false } : normalizeLocalAsrLifecycleSettings({ ...values, enabled });
			try { saveLocalAsrProfile(store, "local-openai-compatible", baseUrl, next); } catch {
				showError("无法保存本机配置，请重试。当前修改未生效。", undefined, focus);
				return false;
			}
			saved = next;
			showError();
			renderSaved();
			return true;
		};
		const commandFields = fields.createDiv({ cls: "echo-notes-local-asr-command-group" });
		const behaviorFields = fields.createDiv({ cls: "echo-notes-local-asr-behavior-group" });
		const grid = behaviorFields.createDiv({ cls: "echo-notes-local-asr-parameter-grid" });
		const addField = (parent: HTMLElement, name: string, key: keyof LocalAsrLifecycleDraft, description?: string, minimum?: number): void => {
			const setting = new Setting(parent).setName(name).setClass("echo-notes-local-asr-field");
			if (description) setting.setDesc(description);
			const id = `echo-notes-local-asr-${key}`;
			setting.nameEl.id = `${id}-label`;
			setting.addText((text) => {
				text.setValue(values[key]).onChange((value) => {
					values[key] = value;
					this.localAsrDrafts.set(serviceKey, values);
					const error = validateLocalAsrLifecycleDraft(values, baseUrl, saved.enabled);
					showError(error ? error.message + (saved.enabled ? " 当前修改未生效，继续使用已保存配置。" : "") : undefined, error?.field);
				});
				text.inputEl.id = id;
				text.inputEl.setAttribute("aria-labelledby", setting.nameEl.id);
				text.inputEl.setAttribute("aria-describedby", "echo-notes-local-asr-error");
				text.inputEl.setAttribute("autocomplete", "off");
				text.inputEl.spellcheck = false;
				if (minimum !== undefined) {
					text.inputEl.type = "number";
					text.inputEl.min = String(minimum);
					text.inputEl.max = "86400";
					text.inputEl.step = "1";
				} else {
					text.inputEl.addClass("echo-notes-local-asr-command-input");
					text.setPlaceholder(key === "workingDirectory" ? "留空使用用户主目录" : key === "readinessUrl" ? defaultLocalAsrReadinessUrl(baseUrl) : `填写本机服务的${name}`);
				}
				inputs.set(key, text.inputEl);
				text.inputEl.addEventListener("blur", () => { persist(saved.enabled); });
				return text;
			});
			if (description) setting.settingEl.append(setting.descEl);
		};
		addField(commandFields, "启动命令", "startCommand", "支持启动脚本或持续运行的服务命令。");
		addField(commandFields, "关闭命令", "stopCommand", "仅停止这组命令管理的 ASR 服务。");
		addField(commandFields, "工作目录", "workingDirectory");
		addField(behaviorFields, "就绪检查地址", "readinessUrl", "模型就绪后才上传音频；请使用当前服务的就绪接口。");
		// Readiness precedes the parameter grid in the approved layout.
		behaviorFields.append(grid);
		addField(grid, "启动等待时间（秒）", "startupTimeoutSeconds", undefined, 1);
		addField(grid, "空闲关闭时间（秒）", "idleTimeoutSeconds", "全部转写结束后计时；0 表示立即关闭。", 0);
		addField(grid, "关闭等待时间（秒）", "shutdownTimeoutSeconds", undefined, 1);
		const toggleSetting = new Setting(toggleRow).setClass("echo-notes-local-asr-toggle-control");
		toggleSetting.infoEl.hide();
		toggleSetting.addToggle((toggle) => {
			let synchronizing = false;
			const syncToggle = (): void => {
				synchronizing = true;
				toggle.setValue(saved.enabled);
				const checkbox = toggle.toggleEl.querySelector("input");
				if (checkbox) checkbox.checked = saved.enabled;
				synchronizing = false;
				toggle.toggleEl.setAttribute("aria-checked", String(saved.enabled));
			};
			synchronizeToggle = syncToggle;
			toggle.onChange(async (enabled) => {
				if (synchronizing) return;
				// Flush an address edit before binding this action to its service. Await the native click.
				await this.flushDeferredTextSaves("transcription-");
				if (!serviceBlock.isConnected) return;
				persist(enabled, true, !enabled);
				syncToggle();
			});
			toggle.toggleEl.setAttribute("role", "switch");
			toggle.toggleEl.setAttribute("aria-label", "自动管理本地服务");
			const input = toggle.toggleEl.querySelector("input");
			if (input) { input.id = "echo-notes-local-asr-enabled"; label.htmlFor = input.id; }
			syncToggle();
		});
		serviceBlock.createEl("p", {
			cls: "echo-notes-local-asr-note",
			text: "配置仅保存在当前设备、当前 Vault。命令以当前用户权限执行；保存配置不会执行命令。建议用于专门的 ASR 服务。"
		});
		const discoveryState = this.localAsrDiscoveryDrafts.get(serviceKey) ?? { directory: saved.workingDirectory };
		this.localAsrDiscoveryDrafts.set(serviceKey, discoveryState);
		this.localAsrDiscoveryHandle = mountAsrDiscovery(discoveryHost, {
			app: this.app, baseUrl, state: discoveryState,
			isCurrent: () => {
				const current = this.getSelectedTranscriptionConfig();
				return serviceBlock.isConnected && this.activeSettingsStage === "transcription" && this.activeTranscriptionSettingsSection === "advanced" &&
					this.activeTranscriptionCapability === "local-asr" && current.provider === "local-openai-compatible" &&
					normalizeLocalAsrServiceKey(current.provider, current.baseUrl) === serviceKey;
			},
			getValues: () => values,
			hasEdits: () => this.localAsrDrafts.has(serviceKey),
			openManual: () => setOpen(true),
			apply: (patch) => {
				if (loadError) return "无法读取本机配置，请重开设置后重试。";
				const draft = { ...values, ...patch };
				const error = validateLocalAsrLifecycleDraft(draft, baseUrl, false);
				if (error) return error.message;
				const next = normalizeLocalAsrLifecycleSettings({ ...draft, enabled: false });
				try { saveLocalAsrProfile(store, "local-openai-compatible", baseUrl, next); }
				catch { return "无法保存本机配置，当前配置与草稿已保留，请重试。"; }
				Object.assign(values, draft); saved = next;
				this.localAsrDrafts.set(serviceKey, values);
				for (const [key, input] of inputs) input.value = values[key];
				showError(); synchronizeToggle(); renderSaved();
				return undefined;
			}
		});
		renderSaved();
		const initialError = validateLocalAsrLifecycleDraft(values, baseUrl, saved.enabled);
		if (loadError) showError("无法读取本机配置，请重开设置后重试。");
		else if (this.localAsrDrafts.has(serviceKey) && initialError) showError(initialError.message, initialError.field);
	}

	private async saveLocalOpenAIModel(value: string): Promise<void> {
		const current = this.plugin.settings.offlineTranscription;
		if (current.provider !== "local-openai-compatible") return;
		const previous = current.model;
		const baseUrl = current.baseUrl;
		current.model = value;
		try {
			await this.plugin.saveSettings();
		} catch (error) {
			const latest = this.plugin.settings.offlineTranscription;
			if (latest.provider === "local-openai-compatible" && latest.baseUrl === baseUrl && latest.model === value) {
				latest.model = previous;
			}
			throw error;
		}
	}

	private renderTranscriptionRecordingSettings(containerEl: HTMLElement): void {
		if (this.plugin.settings.transcriptionMode === "realtime") {
			const devices = this.plugin.getCachedAudioInputDevices();
			const microphoneSetting = new Setting(containerEl)
				.setName("麦克风")
				.setDesc("默认使用系统输入设备。刷新设备时会申请麦克风权限；已选设备失效时自动回退系统默认。")
				.addDropdown((dropdown) => {
					dropdown.addOption("", "系统默认麦克风");
					for (const device of devices) {
						dropdown.addOption(device.deviceId, device.label || `麦克风 ${dropdown.selectEl.options.length}`);
					}
					return dropdown
						.setValue(this.plugin.settings.realtimeTranscription.inputDeviceId)
						.onChange(async (value) => {
							this.plugin.settings.realtimeTranscription.inputDeviceId = value;
							await this.plugin.saveSettings();
						});
				})
				.addButton((button) =>
					button.setButtonText("刷新麦克风").onClick(async () => {
						try {
							await this.plugin.refreshAudioInputDevices();
							this.refreshSettings();
						} catch (error) {
							new Notice(`读取麦克风失败：${getSanitizedErrorMessage(error)}`);
						}
					})
				);
			microphoneSetting.controlEl.addClass("echo-notes-settings-control-composite");
		}
	}

	private renderTranscriptionAdvancedSettings(containerEl: HTMLElement): void {
		const config = this.getSelectedTranscriptionConfig();
		const mode = this.getSelectedTranscriptionMode();
		const capability = getTranscriptionProviderCapability(config.provider, mode, config.model);
		const capabilityViews = this.getTranscriptionCapabilityViews(config, capability);
		const renderId = this.settingsRenderSequence;

		this.renderTranscriptionServiceContext(containerEl, config);

		const headingEl = containerEl.createDiv({ cls: "echo-notes-settings-capabilities-heading" });
		const headingCopyEl = headingEl.createDiv();
		new Setting(headingCopyEl)
			.setName("能力增强")
			.setClass("echo-notes-settings-capabilities-title")
			.setHeading();
		headingCopyEl.createEl("p", { text: "选择一项能力查看和调整配置；选择卡片不会启用能力或保存设置。" });
		const capabilityCount = headingEl.createSpan({ cls: "echo-notes-settings-capabilities-count" });

		const definitions: ReadonlyArray<{ id: TranscriptionCapabilityId; label: string; description: string; state: string }> = [
			{
				id: "shortcuts",
				label: "快捷键配置",
				description: "核心录音机与批量转写快捷键",
				state: this.getShortcutCapabilityState()
			},
			{
				id: "fusion",
				label: "融合转写",
				description: "双路转写与人工校对",
				state: config.provider === "meetingsense" || config.provider === "google-transcribe" ? "当前模型不支持"
					: this.plugin.settings.dualModelProofreading.enabled ? "已开启" : "未开启"
			},
			{
				id: "speaker",
				label: "说话人分离",
				description: "区分发言人并设置标签样式",
				state: this.getCapabilityStateLabel(capabilityViews.find((item) => item.id === "speaker"))
			},
			{
				id: "hotwords",
				label: "术语增强",
				description: "提升专有名词与项目名识别",
				state: this.getCapabilityStateLabel(capabilityViews.find((item) => item.id === "hotwords"))
			},
			{
				id: "context",
				label: "上下文增强",
				description: "发送已批准的上下文提示",
				state: this.getCapabilityStateLabel(capabilityViews.find((item) => item.id === "context"))
			},
			...(config.provider === "local-openai-compatible" && mode === "offline" ? [{
				id: "local-asr" as const, label: "本地服务自动启停", description: "识别安装目录并配置按需启停", state: "本机配置"
			}] : [])
		];
		capabilityCount.setText(`${definitions.length} 项能力`);
		if (!definitions.some(item => item.id === this.activeTranscriptionCapability)) this.activeTranscriptionCapability = "shortcuts";

		const tabsEl = containerEl.createDiv({ cls: "echo-notes-settings-capability-tabs" });
		tabsEl.setAttribute("role", "tablist");
		tabsEl.setAttribute("aria-label", "转写能力增强");
		const activate = (id: TranscriptionCapabilityId, moveFocus = true): void => {
			if (id === this.activeTranscriptionCapability) return;
			const commitActivation = (): void => {
				this.stopActiveHotkeyCapture?.();
				this.localAsrDiscoveryHandle?.dispose();
				this.localAsrDiscoveryHandle = undefined;
				this.activeTranscriptionCapability = id;
				const panelEl = containerEl.querySelector<HTMLElement>(".echo-notes-settings-capability-panel:not([hidden])");
				if (!panelEl) {
					this.refreshSettings();
					return;
				}
				const scrollTop = this.settingsContainerEl?.scrollTop ?? 0;
				panelEl.empty();
				panelEl.id = `echo-notes-settings-capability-panel-${renderId}-${id}`;
				panelEl.setAttribute("aria-labelledby", `echo-notes-settings-capability-tab-${renderId}-${id}`);
				for (const tabEl of Array.from(tabsEl.querySelectorAll<HTMLButtonElement>("[data-capability-tab]"))) {
					const selected = tabEl.dataset.capabilityTab === id;
					tabEl.toggleClass("is-active", selected);
					tabEl.setAttribute("aria-selected", String(selected));
					tabEl.tabIndex = selected ? 0 : -1;
					tabEl.setAttribute("aria-controls", panelEl.id);
				}
				this.renderTranscriptionCapabilityPanel(panelEl, id, config, capability);
				window.requestAnimationFrame(() => {
					if (this.settingsContainerEl) this.settingsContainerEl.scrollTop = scrollTop;
					if (moveFocus) tabsEl.querySelector<HTMLButtonElement>(`[data-capability-tab="${id}"]`)?.focus({ preventScroll: true });
				});
			};
			const activeInput = document.activeElement instanceof HTMLInputElement ? document.activeElement : null;
			if (!activeInput) {
				commitActivation();
				return;
			}
			activeInput.blur();
			window.setTimeout(() => {
				if (activeInput.isConnected && activeInput.closest(".echo-notes-settings-capability-panel")
					?.querySelector(".echo-notes-inline-validation.is-failed")) {
					activeInput.focus();
					return;
				}
				commitActivation();
			}, 100);
		};
		definitions.forEach((definition, index) => {
			const selected = definition.id === this.activeTranscriptionCapability;
			const buttonEl = tabsEl.createEl("button", {
				cls: `echo-notes-settings-capability-tab${selected ? " is-active" : ""}`,
				attr: {
					type: "button",
					role: "tab",
					"aria-selected": String(selected),
					"aria-controls": `echo-notes-settings-capability-panel-${renderId}-${definition.id}`,
					tabindex: selected ? "0" : "-1",
					"data-capability-tab": definition.id
				}
			});
			buttonEl.id = `echo-notes-settings-capability-tab-${renderId}-${definition.id}`;
			const titleEl = buttonEl.createDiv({ cls: "echo-notes-settings-capability-tab-title" });
			titleEl.createSpan({ text: definition.label });
			titleEl.createSpan({ cls: "echo-notes-settings-capability-tab-state", text: definition.state });
			buttonEl.addEventListener("click", () => activate(definition.id));
			buttonEl.addEventListener("keydown", (event) => {
				let target: number;
				switch (event.key) {
					case "ArrowLeft": target = (index - 1 + definitions.length) % definitions.length; break;
					case "ArrowRight": target = (index + 1) % definitions.length; break;
					case "Home": target = 0; break;
					case "End": target = definitions.length - 1; break;
					default: return;
				}
				event.preventDefault();
				activate(definitions[target].id);
			});
		});

		const selectedDefinition = definitions.find((definition) => definition.id === this.activeTranscriptionCapability) ?? definitions[0];
		const panelEl = containerEl.createEl("section", {
			cls: "echo-notes-settings-capability-panel",
			attr: {
				id: `echo-notes-settings-capability-panel-${renderId}-${selectedDefinition.id}`,
				role: "tabpanel",
				"aria-labelledby": `echo-notes-settings-capability-tab-${renderId}-${selectedDefinition.id}`
			}
		});
		for (const tabEl of Array.from(tabsEl.querySelectorAll<HTMLButtonElement>("[data-capability-tab]"))) {
			tabEl.setAttribute("aria-controls", panelEl.id);
		}
		this.renderTranscriptionCapabilityPanel(panelEl, selectedDefinition.id, config, capability);
	}

	private renderTranscriptionCapabilityPanel(
		containerEl: HTMLElement,
		id: TranscriptionCapabilityId,
		config: TranscriptionConfig,
		capability: ReturnType<typeof getTranscriptionProviderCapability>
	): void {
		switch (id) {
			case "local-asr": this.renderLocalAsrLifecycleSection(containerEl, config); break;
			case "shortcuts": this.renderQuickRecordingPanel(containerEl); break;
			case "fusion": this.renderFusionTranscriptionPanel(containerEl); break;
			case "speaker": this.renderSpeakerCapabilityPanel(containerEl, config, capability); break;
			case "hotwords": this.renderHotwordCapabilityPanel(containerEl, config, capability); break;
			case "context": this.renderContextCapabilityPanel(containerEl, config, capability); break;
		}
		// 能力卡按需重绘，不能依赖首次渲染时的统一字段扫描。
		// 否则下拉框会按原生内容宽度收缩，只显示箭头。
		this.markUniformSettingsFields(containerEl);
	}

	private getShortcutCapabilityState(): string {
		const configured = [
			this.plugin.getOfficialAudioRecorderStartHotkey(),
			this.plugin.getOfficialAudioRecorderStopHotkey(),
			this.plugin.settings.transcribeAllAudioHotkey
		].filter(Boolean).length;
		if (this.plugin.isOfficialAudioRecorderEnabled() !== true) return "需开启录音机";
		return configured > 0 ? `已配置 ${configured}/3` : "待配置";
	}

	private getCapabilityStateLabel(view?: TranscriptionCapabilityView): string {
		if (!view?.supported) return "当前服务不支持";
		if (view.stateLabel) return view.stateLabel;
		switch (view.state) {
			case "enabled": return "已开启";
			case "fixed": return "始终开启";
			case "blocked": return "需初始化";
			default: return "未开启";
		}
	}

	private renderCapabilityPanelHeading(containerEl: HTMLElement, title: string, description: string): Setting {
		const setting = new Setting(containerEl).setName(title).setDesc(description);
		setting.setClass("echo-notes-settings-capability-panel-heading");
		return setting;
	}

	private renderFusionTranscriptionPanel(containerEl: HTMLElement): void {
		const config = this.plugin.settings.offlineTranscription;
		if (config.provider === "meetingsense" || config.provider === "google-transcribe") {
			const heading = this.renderCapabilityPanelHeading(
				containerEl,
				"融合转写",
				config.provider === "meetingsense"
					? (this.plugin.settings.copyLanguage === "en"
						? "Only the company service receives this recording. A second model and external proofreading are disabled."
						: "录音只发送到公司内网服务，不调用第二个模型或外部校对。")
					: (this.plugin.settings.copyLanguage === "en"
						? `Dual-model fusion transcription is not supported for ${GOOGLE_TRANSCRIBE_DISPLAY_NAME}.`
						: `${GOOGLE_TRANSCRIBE_DISPLAY_NAME} 不支持双模型融合转写。`)
			);
			this.renderTranscriptionCapabilityStatus(heading, { state: "unsupported", stateLabel: "当前模型不支持" });
			return;
		}
		const feature = this.plugin.settings.dualModelProofreading;
		const heading = this.renderCapabilityPanelHeading(containerEl, "融合转写", "对同一录音生成两份原始转写，默认阅读主稿；差异在校对面板中人工选择。仅复用 AI 分析连接进行文本校对，不会创建第二套密钥。");
		const validation = config.provider === "siliconflow"
			? validateDualModelConfiguration(config.model, feature.auxiliaryModel)
			: "双模型转写目前只支持硅基流动离线转写。";
		heading.addToggle((toggle) => toggle.setValue(feature.enabled).setDisabled(Boolean(validation)).onChange(async (value) => {
			if (value && validation) { new Notice(validation); return; }
			feature.enabled = value;
			await this.plugin.saveSettings();
			this.refreshSettings();
		}));
		if (validation) {
			this.renderTranscriptionCapabilityEmptyState(containerEl, validation, "前往转写服务", () => this.navigateToTranscriptionService());
			return;
		}
		const auxiliary = new Setting(containerEl).setName("辅助模型");
		auxiliary.addDropdown((dropdown) => {
			for (const model of DUAL_MODEL_PROOFREADING_MODELS) dropdown.addOption(model, model);
			this.refreshFusionPrice = () => {
				const { baseUrl, model } = this.plugin.settings.offlineTranscription;
				const selected = this.plugin.settings.dualModelProofreading.auxiliaryModel;
				auxiliary.setDesc(`主辅模型必须不同，分别计费。主模型 ${siliconFlowRate(model, baseUrl)?.detail ?? UNKNOWN_ASR_PRICE} 辅助模型 ${siliconFlowRate(selected, baseUrl)?.detail ?? UNKNOWN_ASR_PRICE}`);
				for (const entry of Array.from(dropdown.selectEl.options)) entry.text = siliconFlowPriceLabel(entry.value, baseUrl) + entry.value;
			};
			this.refreshFusionPrice();
			dropdown.setValue(feature.auxiliaryModel).onChange(async (value) => {
				const error = validateDualModelConfiguration(config.model, value);
				if (error) { new Notice(error); dropdown.setValue(feature.auxiliaryModel); return; }
				feature.auxiliaryModel = value; await this.plugin.saveSettings(); this.refreshFusionPrice?.();
			});
		});
		new Setting(containerEl).setName("转写时提示常用词").setDesc("仅发送作用域匹配且已批准的人工词；不使用易错写法作为热词。")
			.addToggle((toggle) => toggle.setValue(feature.useGlossaryForTranscription).onChange(async (value) => { feature.useGlossaryForTranscription = value; await this.plugin.saveSettings(); }));
		new Setting(containerEl).setName("校对时使用常用词").setDesc("将相关常用词随文本发送给已配置的 AI 分析连接；不要求开启分析或 memory。")
			.addToggle((toggle) => toggle.setValue(feature.useGlossaryForProofreading).onChange(async (value) => { feature.useGlossaryForProofreading = value; await this.plugin.saveSettings(); }));
		new Setting(containerEl).setName("校对策略").setDesc("低风险仅保留可追溯的小范围建议；金额、日期、否定和责任归属始终交由人工确认。")
			.addDropdown((dropdown) => dropdown.addOption("auto-low-risk", "低风险自动校对").addOption("review-all", "全部人工校对")
				.setValue(feature.strategy).onChange(async (value) => { feature.strategy = value === "review-all" ? "review-all" : "auto-low-risk"; await this.plugin.saveSettings(); }));
		const calloutEl = containerEl.createDiv({ cls: "echo-notes-settings-fusion-callout", attr: { role: "note" } });
		calloutEl.createEl("p", { text: "启用后，同一音频会发送至两次硅基流动识别；校对文本及相关词条会发送至当前 AI 分析服务商。这会增加请求和费用，且不保证准确率提升。" });
	}

	private renderSpeakerCapabilityPanel(
		containerEl: HTMLElement,
		config: TranscriptionConfig,
		capability: ReturnType<typeof getTranscriptionProviderCapability>
	): void {
		const mode = this.getSelectedTranscriptionMode();
		const isMosi = mode !== "realtime" && config.provider === "mosi";
		const isAgentPlan = config.provider === "volcengine-agentplan";
		const view = this.getTranscriptionCapabilityViews(config, capability).find((item) => item.id === "speaker")!;
		if (config.provider === "meetingsense") {
			const heading = this.renderCapabilityPanelHeading(containerEl, "说话人分离", this.plugin.settings.copyLanguage === "en"
				? "Speaker numbers and time ranges are included automatically. Speaker numbers apply only to this recording."
				: "自动区分发言人，并显示每段发言的时间范围。编号仅对本次录音有效。");
			this.renderTranscriptionCapabilityStatus(heading, view);
			return;
		}
		const heading = this.renderCapabilityPanelHeading(containerEl, "说话人分离", "区分不同发言人，并控制转写稿中的说话人标记。");
		let enabled = false;
		if (!capability.supportsSpeakerDiarization) {
			this.renderTranscriptionCapabilityStatus(heading, { state: "unsupported", stateLabel: "当前模型不支持" });
			this.renderTranscriptionCapabilityEmptyState(containerEl, "切换到支持说话人分离的服务或模型后，可在这里配置。", "前往转写服务", () => this.navigateToTranscriptionService());
			return;
		}
		if (isMosi) {
			enabled = this.plugin.settings.mosiSpeakerDiarizationEnabled;
			heading.addToggle((toggle) => toggle.setValue(enabled).onChange(async (value) => {
				this.plugin.settings.mosiSpeakerDiarizationEnabled = value;
				this.plugin.settings.offlineTranscription.model = getMosiTranscriptionModel(value);
				await this.plugin.saveSettings();
				this.refreshSettings();
			}));
		} else if (isAgentPlan || config.provider === "local-openai-compatible" || config.provider === "google-transcribe") {
			enabled = true;
			this.renderTranscriptionCapabilityStatus(heading, view);
		} else if (config.provider === "aliyun-bailian" && isAliyunFiletransModel(config.model)) {
			const filetrans = config.aliyunFiletrans!;
			enabled = filetrans.diarizationEnabled;
			heading.addToggle((toggle) => toggle.setValue(enabled).onChange(async (value) => {
				const current = this.plugin.settings.offlineTranscription.aliyunFiletrans;
				if (!current) return;
				current.diarizationEnabled = value;
				await this.plugin.saveSettings();
				this.refreshSettings();
			}));
			const countSetting = new Setting(containerEl).setName("说话人数").setDesc("留空由百炼自动判断；可填写 2～100 作为参考人数。");
			countSetting.addText((text) => {
				text.setPlaceholder("自动").setValue(filetrans.speakerCount?.toString() ?? "").setDisabled(!enabled);
				this.bindDeferredTextSave(countSetting, "aliyun-filetrans-speaker-count", text.inputEl, async (value) => {
					const current = this.plugin.settings.offlineTranscription.aliyunFiletrans;
					if (!current) return;
					if (value) current.speakerCount = Number(value); else delete current.speakerCount;
					await this.plugin.saveSettings();
				}, (value) => !value.trim() || (Number.isInteger(Number(value)) && Number(value) >= 2 && Number(value) <= 100)
					? undefined : "请输入 2～100 的整数，或留空自动判断。");
				return text;
			});
		}
		const labelSetting = new Setting(containerEl).setName("说话人标签样式").setDesc("选择仅显示说话人编号，或同时附带时间范围。");
		labelSetting.addDropdown((dropdown) => dropdown.addOption("speaker", "仅说话人").addOption("speaker-with-time", "说话人＋时间")
			.setValue(this.plugin.settings.agentPlanSpeakerLabelStyle).setDisabled(!enabled).onChange(async (value) => {
				this.plugin.settings.agentPlanSpeakerLabelStyle = value as AgentPlanSpeakerLabelStyle;
				await this.plugin.saveSettings();
			}));
		const previewEl = containerEl.createDiv({ cls: "echo-notes-settings-speaker-preview", attr: { role: "note" } });
		previewEl.createDiv({ cls: "echo-notes-settings-speaker-preview-label", text: "效果预览（示例）" });
		previewEl.createEl("p", { text: enabled
			? (this.plugin.settings.agentPlanSpeakerLabelStyle === "speaker-with-time" ? "说话人 1 · 00:00–00:08  我们先确认今天的目标。" : "说话人 1  我们先确认今天的目标。")
			: "开启说话人分离后，这里会展示标签格式示例。" });
	}

	private renderHotwordCapabilityPanel(
		containerEl: HTMLElement,
		config: TranscriptionConfig,
		capability: ReturnType<typeof getTranscriptionProviderCapability>
	): void {
		if (config.provider === "local-openai-compatible" && capability.supportsNativeHotwords) {
			this.renderLocalEnhancementPanel(containerEl, config, "hotwordEnhancementEnabled");
			return;
		}
		const heading = this.renderCapabilityPanelHeading(containerEl, "术语增强", "提高专有名词、人名和项目名的识别稳定性。仅发送作用域匹配且已批准的内容。");
		if (!(capability.supportsNativeHotwords && config.provider === "aliyun-bailian" && isAliyunFiletransModel(config.model))) {
			this.renderTranscriptionCapabilityStatus(heading, { state: "unsupported", stateLabel: "当前模型不支持" });
			this.renderTranscriptionCapabilityEmptyState(containerEl, "当前模型不提供原生热词接口。切换服务或模型后可用。", "前往转写服务", () => this.navigateToTranscriptionService());
			return;
		}
		const filetrans = config.aliyunFiletrans!;
		const initialized = this.plugin.settings.memoryInitialized;
		heading.addToggle((toggle) => toggle.setValue(filetrans.hotwordEnhancementEnabled).setDisabled(!initialized).onChange(async (value) => {
			const current = this.plugin.settings.offlineTranscription.aliyunFiletrans;
			if (!current) return;
			current.hotwordEnhancementEnabled = value;
			await this.plugin.saveSettings();
			this.refreshSettings();
		}));
		if (!initialized) this.renderMemoryInitializationCallout(containerEl);
		const enabled = initialized && filetrans.hotwordEnhancementEnabled;
		const manual = new Setting(containerEl).setName("人工术语").setDesc("正在读取 Markdown 配置…")
			.addButton((button) => button.setButtonText("打开配置文件").setDisabled(!enabled).onClick(() => void this.plugin.openTranscriptionEnhancementManualFile()));
		const candidates = new Setting(containerEl).setName("AI 术语候选").setDesc("正在读取待审核数量…")
			.addButton((button) => button.setButtonText("审核候选").setDisabled(!enabled).onClick(() => void this.plugin.openTranscriptionEnhancementManager()));
		void this.plugin.getTranscriptionEnhancementSummary().then((summary) => {
			if (!manual.settingEl.isConnected) return;
			manual.setDesc(`已配置 ${summary.manualTermCount} 个人工术语；仅作用域匹配项会进入请求。`);
			candidates.setDesc(`${summary.pendingCandidateCount} 个待审核；已批准候选直接生效并保留来源与历史。`);
		}).catch((error) => {
			if (!manual.settingEl.isConnected) return;
			manual.setDesc(`配置错误：${getSanitizedErrorMessage(error)}`);
			candidates.setDesc("配置无效时本次将完全跳过术语增强。");
		});
		this.renderTranscriptionExampleReset(containerEl);
	}

	private renderContextCapabilityPanel(
		containerEl: HTMLElement,
		config: TranscriptionConfig,
		capability: ReturnType<typeof getTranscriptionProviderCapability>
	): void {
		if (config.provider === "local-openai-compatible" && capability.supportsContextEnhancement) {
			this.renderLocalEnhancementPanel(containerEl, config, "contextEnhancementEnabled");
			return;
		}
		const heading = this.renderCapabilityPanelHeading(containerEl, "上下文增强", "使用已批准的固定 Prompt 和记忆内容；发起转写时会把生效内容发送给当前服务商，共用 400 字预算。");
		if (!(capability.supportsContextEnhancement && config.provider === "aliyun-bailian" && isAliyunFiletransModel(config.model))) {
			this.renderTranscriptionCapabilityStatus(heading, { state: "unsupported", stateLabel: "当前模型不支持" });
			this.renderTranscriptionCapabilityEmptyState(containerEl, "当前模型不提供上下文增强接口。切换服务或模型后可用。", "前往转写服务", () => this.navigateToTranscriptionService());
			return;
		}
		const filetrans = config.aliyunFiletrans!;
		const initialized = this.plugin.settings.memoryInitialized;
		heading.addToggle((toggle) => toggle.setValue(filetrans.contextEnhancementEnabled).setDisabled(!initialized).onChange(async (value) => {
			const current = this.plugin.settings.offlineTranscription.aliyunFiletrans;
			if (!current) return;
			current.contextEnhancementEnabled = value;
			await this.plugin.saveSettings();
			this.refreshSettings();
		}));
		if (!initialized) this.renderMemoryInitializationCallout(containerEl);
		const enabled = initialized && filetrans.contextEnhancementEnabled;
		const manual = new Setting(containerEl).setName("人工 prompt 与作用域").setDesc("正在读取 Markdown 配置…")
			.addButton((button) => button.setButtonText("打开配置文件").setDisabled(!enabled).onClick(() => void this.plugin.openTranscriptionEnhancementManualFile()));
		new Setting(containerEl).setName("预览实际内容").setDesc("优先使用当前活动 Markdown 笔记的作用域；无活动笔记时仅全局。")
			.addButton((button) => button.setButtonText("预览生效内容").setDisabled(!enabled).onClick(() => void this.plugin.openTranscriptionEnhancementPreview()));
		void this.plugin.getTranscriptionEnhancementSummary().then((summary) => {
			if (manual.settingEl.isConnected) manual.setDesc(`已配置 ${summary.manualPromptCount} 条固定 Prompt；与已批准记忆共用 400 字预算。`);
		}).catch((error) => {
			if (manual.settingEl.isConnected) manual.setDesc(`配置错误：${getSanitizedErrorMessage(error)}`);
		});
		this.renderTranscriptionExampleReset(containerEl);
	}

	private renderLocalEnhancementPanel(
		containerEl: HTMLElement, config: TranscriptionConfig,
		key: "hotwordEnhancementEnabled" | "contextEnhancementEnabled"
	): void {
		const hotwords = key === "hotwordEnhancementEnabled";
		const heading = this.renderCapabilityPanelHeading(containerEl, hotwords ? "热词增强" : "会议背景",
			hotwords ? "仅使用人工批准且作用域匹配的词条。最多 100 个、合计 1000 字；权重仅用于筛选优先级。"
				: "仅使用人工批准且作用域匹配的背景，最多 400 字；不会自动加入 Memory 内容。");
		const initialized = this.plugin.settings.memoryInitialized;
		const enabled = initialized && Boolean(config.localEnhancement?.[key]);
		heading.addToggle((toggle) => toggle.setValue(enabled).setDisabled(!initialized).onChange(async (value) => {
			const current = this.plugin.settings.offlineTranscription;
			if (current.provider !== "local-openai-compatible") return;
			current.localEnhancement ??= { hotwordEnhancementEnabled: false, contextEnhancementEnabled: false };
			current.localEnhancement[key] = value;
			await this.plugin.saveSettings();
			this.refreshSettings();
		}));
		if (!initialized) this.renderMemoryInitializationCallout(containerEl);
		const manual = new Setting(containerEl).setName(hotwords ? "人工术语" : "人工会议背景").setDesc("正在读取人工配置…")
			.addButton((button) => button.setButtonText("打开配置文件").setDisabled(!enabled).onClick(() => void this.plugin.openTranscriptionEnhancementManualFile()));
		new Setting(containerEl).setName("预览生效内容").setDesc("仅在本机使用。转写前核验服务能力；服务不支持时会提示。预览含预算省略数量。")
			.addButton((button) => button.setButtonText("预览生效内容").setDisabled(!enabled).onClick(() => void this.plugin.openTranscriptionEnhancementPreview()));
		void this.plugin.getTranscriptionEnhancementSummary().then((summary) => {
			if (manual.settingEl.isConnected) manual.setDesc(hotwords
				? `已配置 ${summary.manualTermCount} 个人工术语；仅已批准且作用域匹配项参与筛选。`
				: `已配置 ${summary.manualPromptCount} 条人工背景；仅已批准且作用域匹配项参与筛选。`);
		}).catch((error) => {
			if (manual.settingEl.isConnected) manual.setDesc(`配置错误：${getSanitizedErrorMessage(error)}。请修正后再转写。`);
		});
	}

	private renderTranscriptionExampleReset(containerEl: HTMLElement): void {
		if (!this.plugin.settings.memoryInitialized) return;
		new Setting(containerEl).setName("教学示例").setDesc("清空当前人工术语、固定 prompt 和 AI 候选，重新生成不会生效的教学示例。操作前会在 99 系统目录保存完整备份。")
			.addButton((button) => {
				button.setButtonText("重置并生成示例").onClick(() => void this.plugin.resetTranscriptionEnhancementExamples());
				button.buttonEl.addClass("mod-warning");
				return button;
			});
	}

	private renderTranscriptionServiceContext(
		containerEl: HTMLElement,
		config: TranscriptionConfig
	): void {
		const contextEl = containerEl.createEl("section", {
			cls: "echo-notes-transcription-context",
			attr: { "aria-label": "当前转写服务" }
		});
		contextEl.createDiv({ cls: "echo-notes-transcription-context-title", text: "当前转写服务" });
		const identityEl = contextEl.createDiv({ cls: "echo-notes-transcription-context-identity" });
		const serviceEl = identityEl.createDiv({ cls: "echo-notes-transcription-context-service" });
		serviceEl.createDiv({
			cls: "echo-notes-transcription-context-provider",
			text: this.getProviderLabel(config.provider).replace(/^【[^】]+】\\s*/, "")
		});
		serviceEl.createSpan({ cls: "echo-notes-transcription-context-current", text: "当前模型" });
		serviceEl.createEl("code", { cls: "echo-notes-transcription-context-model", text: config.model });
		const switchEl = identityEl.createEl("button", { text: "切换服务", attr: { type: "button" } });
		switchEl.addClass("echo-notes-transcription-context-switch");
		switchEl.addEventListener("click", () => this.navigateToTranscriptionService());
	}

	private renderTranscriptionContextDetail(containerEl: HTMLElement, label: string, value: string): void {
		const rowEl = containerEl.createDiv({ cls: "echo-notes-transcription-context-detail" });
		rowEl.createSpan({ cls: "echo-notes-transcription-context-detail-label", text: label });
		rowEl.createSpan({ cls: "echo-notes-transcription-context-detail-value", text: value });
	}

	private renderTranscriptionCapabilityCard(
		containerEl: HTMLElement,
		id: string,
		title: string,
		description: string
	): { cardEl: HTMLElement; headerSetting: Setting; bodyEl: HTMLElement } {
		const cardEl = containerEl.createEl("section", {
			cls: "echo-notes-transcription-capability-card",
			attr: { "data-capability-card": id, "aria-label": title }
		});
		const headerSetting = new Setting(cardEl)
			.setName(title)
			.setDesc(description);
		headerSetting.setClass("echo-notes-transcription-capability-card-header");
		headerSetting.nameEl.addClass("echo-notes-transcription-capability-card-title");
		headerSetting.descEl.addClass("echo-notes-transcription-capability-card-description");
		const bodyEl = cardEl.createDiv({ cls: "echo-notes-transcription-capability-card-body" });
		bodyEl.id = `echo-notes-transcription-capability-${this.settingsRenderSequence}-${id}-body`;
		return { cardEl, headerSetting, bodyEl };
	}

	private bindTranscriptionCapabilityDisclosure(
		toggle: ToggleComponent,
		bodyEl: HTMLElement,
		expanded: boolean
	): void {
		toggle.toggleEl.setAttribute("aria-controls", bodyEl.id);
		toggle.toggleEl.setAttribute("aria-expanded", String(expanded));
	}

	private renderTranscriptionCapabilityStatus(
		setting: Setting,
		view: Pick<TranscriptionCapabilityView, "state" | "stateLabel">,
		impact?: string
	): void {
		const showState = view.state === "fixed" || view.state === "blocked" || view.state === "unsupported";
		if (!showState && !impact) {
			return;
		}
		setting.setClass("echo-notes-transcription-capability-setting");
		const statusEl = setting.descEl.createDiv({ cls: "echo-notes-transcription-capability-state" });
		if (showState) {
			statusEl.createSpan({
				cls: `echo-notes-transcription-capability-status is-${view.state}`,
				text: view.stateLabel ?? (view.state === "fixed" ? "始终开启" : "暂不可用")
			});
		}
		if (impact) {
			statusEl.createSpan({ cls: "echo-notes-transcription-capability-impact", text: impact });
		}
	}

	private renderTranscriptionCapabilityEmptyState(
		containerEl: HTMLElement,
		description: string,
		actionLabel: string,
		onAction: () => void
	): void {
		const emptyEl = containerEl.createDiv({
			cls: "echo-notes-transcription-capability-empty",
			attr: { role: "note" }
		});
		emptyEl.createDiv({ cls: "echo-notes-transcription-capability-empty-copy", text: description });
		const buttonEl = emptyEl.createEl("button", {
			cls: "echo-notes-transcription-capability-action",
			text: actionLabel,
			attr: { type: "button" }
		});
		buttonEl.addEventListener("click", onAction);
	}

	private renderMemoryInitializationCallout(containerEl: HTMLElement): void {
		const calloutEl = containerEl.createDiv({
			cls: "echo-notes-transcription-capability-prerequisite",
			attr: { role: "note" }
		});
		calloutEl.createDiv({
			cls: "echo-notes-transcription-capability-prerequisite-copy",
			text: "初始化记忆库后才能选择并审核可发送的术语与上下文。"
		});
		const buttonEl = calloutEl.createEl("button", {
			cls: "echo-notes-transcription-capability-action",
			text: "打开记忆中心",
			attr: { type: "button" }
		});
		buttonEl.addEventListener("click", () => this.navigateToMemoryOverview());
	}

	private navigateToTranscriptionService(): void {
		this.activeSettingsStage = "transcription";
		this.activeTranscriptionSettingsSection = "service";
		this.refreshSettings();
		this.focusSettingsTarget('[data-echo-notes-guide-target="transcription-provider"] select');
	}

	private navigateToMemoryOverview(): void {
		void this.plugin.openMemoryCenter();
	}

	private focusSettingsTarget(selector: string): void {
		window.requestAnimationFrame(() => {
			const targetEl = this.settingsContainerEl?.querySelector<HTMLElement>(selector);
			targetEl?.scrollIntoView({ block: "center" });
			targetEl?.focus();
		});
	}

	private getTranscriptionCapabilityViews(
		config: TranscriptionConfig,
		capability: ReturnType<typeof getTranscriptionProviderCapability>
	): TranscriptionCapabilityView[] {
		const isAliyunFiletrans = config.provider === "aliyun-bailian" && isAliyunFiletransModel(config.model);
		const filetrans = isAliyunFiletrans ? config.aliyunFiletrans : undefined;
		const enhancementFlags = config.provider === "local-openai-compatible" ? config.localEnhancement : filetrans;
		const speakerEnabled = config.provider === "volcengine-agentplan" ||
			config.provider === "google-transcribe" ||
			(config.provider === "local-openai-compatible" && (config.model === LOCAL_OPENAI_DIARIZATION_MODEL || config.model === LOCAL_OPENAI_MOSS_MODEL)) ||
			(config.provider === "mosi" && this.plugin.settings.mosiSpeakerDiarizationEnabled) ||
			Boolean(filetrans?.diarizationEnabled);
		const featureView = (
			id: TranscriptionCapabilityView["id"],
			label: string,
			supported: boolean,
			state?: TranscriptionCapabilityState
		): TranscriptionCapabilityView => ({
			id,
			label,
			supported,
			state: supported ? state : undefined
		});
		const speaker = featureView(
			"speaker",
			"说话人分离",
			capability.supportsSpeakerDiarization,
			speakerEnabled ? "enabled" : "disabled"
		);
		if (config.provider === "volcengine-agentplan" || config.provider === "meetingsense" || config.provider === "google-transcribe" ||
			(config.provider === "local-openai-compatible" && capability.supportsSpeakerDiarization)) {
			speaker.state = "fixed";
			speaker.stateLabel = config.provider === "local-openai-compatible" ? "随模型启用" : "始终开启";
		}
		const hotwords = featureView(
			"hotwords",
			"热词增强",
			Boolean(capability.supportsNativeHotwords),
			enhancementFlags?.hotwordEnhancementEnabled ? "enabled" : "disabled"
		);
		const context = featureView(
			"context",
			"上下文增强",
			Boolean(capability.supportsContextEnhancement),
			enhancementFlags?.contextEnhancementEnabled ? "enabled" : "disabled"
		);
		for (const item of [hotwords, context]) {
			if (item.supported && !this.plugin.settings.memoryInitialized) {
				item.state = "blocked";
				item.stateLabel = "等待初始化 Echo Memory";
			}
		}
		return [
			speaker,
			featureView("timestamp", "时间戳", capability.supportsTimestamp),
			hotwords,
			context,
			featureView("chunking", "长音频分段", capability.supportsChunking),
			featureView("streaming", "实时流式", capability.supportsStreaming)
		];
	}

	private getProviderLabel(provider: string): string {
		return PROVIDER_LABELS[provider as keyof typeof PROVIDER_LABELS] ?? provider;
	}

	private renderQuickRecordingPanel(containerEl: HTMLElement): void {
		const recorderEnabled = this.plugin.isOfficialAudioRecorderEnabled();
		const heading = this.renderCapabilityPanelHeading(
			containerEl,
			"快捷键配置",
			"配置 Obsidian 核心录音机与 Echo Notes 批量转写快捷键。实时模式下这些快捷键仍控制核心录音机，不控制 Echo Notes 实时采集。"
		);
		this.renderTranscriptionCapabilityStatus(heading, recorderEnabled === true
			? { state: "fixed", stateLabel: "始终开启" }
			: { state: "blocked", stateLabel: recorderEnabled === false ? "正在自动开启" : "需要手动开启" });
		const statusEl = heading.descEl.querySelector<HTMLElement>(".echo-notes-transcription-capability-status");
		const renderRecorderRecovery = (label: string): void => {
			if (containerEl.querySelector(".echo-notes-quick-recording-recovery")) {
				return;
			}
			const recoveryEl = containerEl.createDiv({
				cls: "echo-notes-transcription-capability-prerequisite echo-notes-quick-recording-recovery",
				attr: { role: "note" }
			});
			containerEl.prepend(recoveryEl);
			recoveryEl.createDiv({
				cls: "echo-notes-transcription-capability-prerequisite-copy",
				text: `${label}。请在 Obsidian 核心插件中开启“录音机”。`
			});
			const actionEl = recoveryEl.createEl("button", {
				cls: "echo-notes-transcription-capability-action",
				text: "打开核心插件设置",
				attr: { type: "button" }
			});
			actionEl.addEventListener("click", () => void this.plugin.openObsidianSettings("core"));
		};

		this.renderHotkeyCaptureSetting(
			containerEl,
			"开始录音",
			"在当前笔记中启动 Obsidian 核心录音机。",
			"audio-recorder:start",
			this.plugin.getOfficialAudioRecorderStartHotkey(),
			(hotkey) => this.plugin.setOfficialAudioRecorderStartHotkey(hotkey)
		);
		this.renderHotkeyCaptureSetting(
			containerEl,
			"停止录音",
			"停止录音并将音频插入当前笔记。",
			"audio-recorder:stop",
			this.plugin.getOfficialAudioRecorderStopHotkey(),
			(hotkey) => this.plugin.setOfficialAudioRecorderStopHotkey(hotkey)
		);
		this.renderHotkeyCaptureSetting(
			containerEl,
			"转写当前笔记全部音频",
			"触发 Echo Notes 批量转写当前笔记中的音频。",
			`${this.plugin.manifest.id}:transcribe-all-audio-files-in-current-note`,
			this.plugin.settings.transcribeAllAudioHotkey,
			(hotkey) => this.plugin.setTranscribeAllAudioHotkey(hotkey)
		);
		if (!this.plugin.canWriteObsidianShortcutBindings()) {
			this.renderTranscriptionCapabilityEmptyState(
				containerEl,
				"当前 Obsidian 版本无法由 Echo Notes 写入快捷键，请在系统快捷键设置中配置。",
				"打开快捷键设置",
				() => void this.plugin.openObsidianSettings("hotkeys")
			);
		}
		if (recorderEnabled !== true) {
			void this.plugin.ensureOfficialAudioRecorderEnabled().then((result) => {
				if (!containerEl.isConnected || !statusEl) {
					return;
				}
				statusEl.removeClass("is-blocked");
				if (result === "enabled") {
					statusEl.addClass("is-fixed");
					statusEl.setText("始终开启");
					return;
				}
				statusEl.addClass("is-blocked");
				statusEl.setText(result === "failed" ? "自动开启失败" : "需要手动开启");
				renderRecorderRecovery(result === "failed" ? "自动开启失败" : "无法自动开启");
			});
		}
	}

	private renderHotkeyCaptureSetting(
		containerEl: HTMLElement,
		name: string,
		description: string,
		commandId: string,
		currentHotkey: EchoNotesHotkeySetting,
		applyHotkey: (hotkey: EchoNotesHotkeySetting) => Promise<boolean>
	): void {
		let hotkey = currentHotkey;
		let saving = false;
		const writable = this.plugin.canWriteObsidianShortcutBindings();
		const hotkeySetting = new Setting(containerEl)
			.setName(name)
			.setDesc(description)
			.setClass("echo-notes-quick-recording-hotkey");
		const validationEl = hotkeySetting.descEl.createDiv({ cls: "echo-notes-hotkey-validation" });
		const controlsEl = hotkeySetting.controlEl;
		controlsEl.addClass("echo-notes-quick-recording-hotkey-controls");
		const captureEl = controlsEl.createEl("button", {
			cls: "echo-notes-quick-recording-hotkey-capture",
			attr: { type: "button" }
		});
		const captureLabelEl = captureEl.createSpan();
		const clearEl = controlsEl.createEl("button", {
			cls: "clickable-icon echo-notes-quick-recording-hotkey-clear",
			attr: { type: "button", title: `清除“${name}”快捷键`, "aria-label": `清除“${name}”快捷键` }
		});
		setIcon(clearEl, "x");
		const updateControls = (recording = false): void => {
			const label = recording ? "请按组合键 · Esc 取消" : formatHotkey(hotkey) || "记录热键";
			captureLabelEl.setText(label);
			captureEl.setAttribute("aria-label", recording ? `${name}：请按组合键，按 Esc 取消` : `${name}：${label}`);
			captureEl.toggleClass("is-recording", recording);
			captureEl.disabled = !writable || saving;
			captureEl.setAttribute("aria-busy", String(saving));
			clearEl.hidden = !hotkey;
			clearEl.disabled = !writable || saving;
		};
		const renderMessage = (tone: "success" | "failed", text: string): void => {
			renderStatusIndicator(validationEl, { tone, text, live: "polite" }, setIcon);
		};
		const saveHotkey = async (nextHotkey: EchoNotesHotkeySetting): Promise<void> => {
			saving = true;
			updateControls();
			const applied = await applyHotkey(nextHotkey);
			if (applied) {
				hotkey = nextHotkey;
				renderMessage("success", nextHotkey ? "快捷键已保存" : "快捷键已清除");
			} else {
				renderMessage("failed", "快捷键未保存，请检查提示后重试。");
			}
			saving = false;
			updateControls();
			captureEl.focus();
		};
		let keymapScope: Scope | null = null;
		const stopCapture = (): void => {
			window.removeEventListener("keydown", handleKeydown, true);
			if (keymapScope) {
				this.app.keymap.popScope(keymapScope);
				keymapScope = null;
			}
			if (this.stopActiveHotkeyCapture === stopCapture) {
				this.stopActiveHotkeyCapture = null;
			}
			updateControls();
		};
		const handleKeydown = (event: KeyboardEvent): void => {
			if (event.key === "Tab") {
				stopCapture();
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			if (event.key === "Escape") {
				stopCapture();
				captureEl.focus();
				return;
			}
			const captured = captureHotkeyFromKeyboardEvent(event);
			if (!captured) {
				return;
			}
			const conflicts = this.plugin.getHotkeyConflicts(commandId, captured);
			stopCapture();
			if (conflicts.length > 0) {
				renderMessage("failed", `快捷键冲突：已被 ${conflicts.join("、")} 使用，请重新记录。`);
				captureEl.focus();
				return;
			}
			void saveHotkey(captured);
		};
		captureEl.addEventListener("click", () => {
			if (!writable || saving) {
				return;
			}
			this.stopActiveHotkeyCapture?.();
			clearStatusIndicator(validationEl);
			this.stopActiveHotkeyCapture = stopCapture;
			keymapScope = new Scope(this.app.scope);
			keymapScope.register([], "Escape", () => {
				stopCapture();
				captureEl.focus();
				return false;
			});
			keymapScope.register([], "Tab", () => {
				stopCapture();
				return true;
			});
			this.app.keymap.pushScope(keymapScope);
			window.addEventListener("keydown", handleKeydown, true);
			updateControls(true);
			captureEl.focus();
		});
		clearEl.addEventListener("click", () => {
			if (hotkey && writable && !saving) {
				void saveHotkey(null);
			}
		});
		updateControls();
	}

	private renderAnalysisSettings(containerEl: HTMLElement, renderId: number): void {
		const analysisEnabledSetting = new Setting(containerEl)
			.setName("启用 AI 纪要分析")
			.setDesc("开启后显示分析模型配置和分析模板设置，并允许对转写稿生成 AI 纪要。")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.analysisEnabled)
					.onChange(async (value) => {
						this.plugin.settings.analysisEnabled = value;
						await this.plugin.saveSettings();
						this.refreshSettings();
					})
			);
		analysisEnabledSetting.settingEl.dataset.echoNotesGuideTarget = "analysis-enabled";

		if (!this.plugin.settings.analysisEnabled) {
			return;
		}

		this.renderSettingsSectionTabs(
			containerEl,
			renderId,
			"analysis",
			"AI 分析配置分类",
			ANALYSIS_SETTINGS_SECTIONS,
			this.activeAnalysisSettingsSection,
			(section, panelEl) => {
				switch (section) {
					case "model":
						this.renderAnalysisModelSettings(panelEl);
						break;
					case "processing":
						this.renderAnalysisProcessingSettings(panelEl);
						break;
					case "templates":
						this.renderAnalysisTemplateSettings(panelEl, renderId);
						break;
				}
			},
			(section) => {
				this.activeAnalysisSettingsSection = section;
			}
		);
	}

	private renderAnalysisModelSettings(containerEl: HTMLElement): void {
		this.renderBasicHeading(containerEl, "模型配置");
		let analysisProviderSelectEl: HTMLSelectElement | null = null;
		const analysisProviderSetting = new Setting(containerEl)
			.setName("分析服务商")
			.setDesc("用于对转写稿生成纪要的服务商。部分服务商使用各自的专属模型和接口，默认仍为阿里百炼。")
			.addDropdown((dropdown) => {
				analysisProviderSelectEl = dropdown.selectEl;
				return Object.entries(ANALYSIS_PROVIDER_LABELS)
					.reduce((control, [value, label]) => control.addOption(value, label), dropdown)
					.setValue(this.plugin.settings.analysisProvider)
					.onChange(async (value) => {
						if (!isAnalysisProviderId(value)) {
							return;
						}
						this.analysisModelSaveGeneration += 1;
						const previous = {
							analysisProvider: this.plugin.settings.analysisProvider,
							analysisBaseUrl: this.plugin.settings.analysisBaseUrl,
							analysisModel: this.plugin.settings.analysisModel
						};
						const controls = Array.from(containerEl.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button"));
						const disabled = controls.map((control) => control.disabled);
						controls.forEach((control) => { control.disabled = true; });
						try {
							if (!await this.flushDeferredTextSaves("analysis-")) {
								dropdown.setValue(previous.analysisProvider);
								return;
							}
							previous.analysisBaseUrl = this.plugin.settings.analysisBaseUrl;
							previous.analysisModel = this.plugin.settings.analysisModel;
							this.plugin.settings.analysisProvider = value;
							this.applyAnalysisProviderDefaults(value);
							await this.plugin.saveSettings();
							this.refreshSettings();
						} catch (error) {
							Object.assign(this.plugin.settings, previous);
							dropdown.setValue(previous.analysisProvider);
							new Notice(`分析服务商保存失败：${getSanitizedErrorMessage(error)}`);
							this.refreshSettings();
						} finally {
							controls.forEach((control, index) => { control.disabled = disabled[index] ?? false; });
						}
					});
			});
		analysisProviderSetting.settingEl.dataset.echoNotesGuideTarget = "analysis-provider";

		const isAgentPlanAnalysis = this.plugin.settings.analysisProvider === "volcengine-agentplan";
		const isOpenCodeGoAnalysis = this.plugin.settings.analysisProvider === "opencode-go";
		const isOpenAIOfficialAnalysis = this.plugin.settings.analysisProvider === "openai-official";
		const usesFixedAnalysisBaseUrl = isAgentPlanAnalysis || isOpenCodeGoAnalysis || isOpenAIOfficialAnalysis;
		const en = this.plugin.settings.copyLanguage === "en";
		const analysisApiKeyDescription = createFragment();
		analysisApiKeyDescription.appendText(
			isAgentPlanAnalysis
				? "必须使用 AgentPlan 控制台创建的专属 API Key，并与其他用途的密钥隔离保存。"
				: isOpenCodeGoAnalysis
					? (en
						? "Use an OpenCode Go workspace API Key, stored per provider for AI analysis only. If Use balance is enabled in console, extra balance may be charged."
						: "使用 OpenCode Go 工作空间 API Key，仅用于 AI 分析并隔离保存。控制台开启 Use balance 时，超额可能扣减余额。")
				: "用于调用当前分析服务商，按服务商隔离保存到 Obsidian SecretStorage。"
		);
		this.appendProviderSignupLink(analysisApiKeyDescription, this.plugin.settings.analysisProvider);
		const analysisApiKeySetting = new Setting(containerEl)
			.setName(
				isAgentPlanAnalysis
					? "AgentPlan 分析专属 API Key"
					: isOpenCodeGoAnalysis
						? "OpenCode Go 分析 API Key"
						: "分析 API Key"
			)
			.setDesc(analysisApiKeyDescription);
		analysisApiKeySetting.settingEl.dataset.echoNotesGuideTarget = "analysis-api-key";
		const analysisApiKeyStatusEl = this.createSecretSaveStatus(
			analysisApiKeySetting,
			this.plugin.getAnalysisApiKey()
		);
		analysisApiKeySetting.addText((text) => {
			text.inputEl.type = "password";
			text
				.setPlaceholder("sk-...")
				.setValue(this.plugin.getAnalysisApiKey());
			this.bindDeferredTextSave(analysisApiKeySetting, "analysis-api-key", text.inputEl, async (value) => {
				await this.plugin.saveAnalysisApiKey(value);
				this.setSecretSaveStatus(analysisApiKeyStatusEl, value ? "saved" : "cleared");
			}, (value) => value && value.length < 8 ? "API Key 少于 8 个字符，请确认是否完整。" : undefined, analysisApiKeyStatusEl);
			return text;
		});
		analysisApiKeySetting.controlEl.append(analysisApiKeyStatusEl);
		const analysisModelSetting = new Setting(containerEl)
			.setName("分析模型")
			.setDesc(
				isAgentPlanAnalysis
					? "选择 AgentPlan 套餐当前支持的文本生成模型；Kimi K3 仅 Medium 及以上套餐可用。"
					: isOpenCodeGoAnalysis
						? formatOpenCodeGoModelDescription(
							getOpenCodeGoAnalysisModelOption(this.plugin.settings.analysisModel),
							en
						)
					: "用于生成纪要分析的文本模型。"
			);
		if (isOpenAIOfficialAnalysis) {
			const updatePriceDescription = (): void => {
				const option = getOpenAIOfficialModelOption(this.plugin.settings.analysisModel);
				if (!option) return;
				const description = createFragment();
				description.appendText(`${formatOpenAIOfficialModelLabel(option)}。USD / 百万 tokens，Standard 标准短上下文参考价，核验于 ${OPENAI_OFFICIAL_PRICE_CHECKED_AT}。缓存、长上下文等按官方计费，分块分析会多次调用。`);
				description.createEl("a", {
					text: "OpenAI 官方价格",
					attr: { href: OPENAI_OFFICIAL_PRICING_URL, target: "_blank", rel: "noopener noreferrer" }
				});
				analysisModelSetting.setDesc(description);
			};
			updatePriceDescription();
			analysisModelSetting.addDropdown((dropdown) => {
				for (const option of OPENAI_OFFICIAL_MODELS) {
					dropdown.addOption(option.id, formatOpenAIOfficialModelLabel(option));
				}
				return dropdown.setValue(this.plugin.settings.analysisModel).onChange(async (value) => {
					this.plugin.settings.analysisModel = value;
					await this.plugin.saveSettings();
					updatePriceDescription();
				});
			});
		} else if (isOpenCodeGoAnalysis) {
			analysisModelSetting.controlEl.addClass("echo-notes-settings-control-feedback");
			const modelValidationEl = analysisModelSetting.controlEl.createDiv({
				cls: "echo-notes-inline-validation"
			});
			const placeholderLabel = en ? "Select a model" : "请选择模型";
			const reselectWarningText = en
				? "Saved model is unavailable. Select an available model above to resume analysis and proofreading."
				: "原保存模型已不可用，请重新选择可用模型以恢复分析与校对。";
			let selectElRef: HTMLSelectElement | null = null;
			let placeholderOptionEl: HTMLOptionElement | null = null;

			const syncOpenCodeGoModelState = (): void => {
				const currentOption = getOpenCodeGoAnalysisModelOption(this.plugin.settings.analysisModel);
				analysisModelSetting.setDesc(formatOpenCodeGoModelDescription(currentOption, en));
				if (currentOption) {
					if (placeholderOptionEl) {
						placeholderOptionEl.remove();
						placeholderOptionEl = null;
					}
					if (selectElRef) {
						selectElRef.value = currentOption.id;
						selectElRef.setAttribute("aria-invalid", "false");
					}
					clearStatusIndicator(modelValidationEl);
					modelValidationEl.hidden = true;
				} else {
					if (selectElRef) {
						if (!placeholderOptionEl) {
							placeholderOptionEl = selectElRef.createEl("option", {
								value: OPENCODE_GO_RESELECT_PLACEHOLDER_VALUE,
								text: placeholderLabel,
								attr: {
									disabled: "true",
									"data-echo-notes-placeholder": "opencode-go-reselect"
								}
							});
							selectElRef.prepend(placeholderOptionEl);
						}
						selectElRef.value = OPENCODE_GO_RESELECT_PLACEHOLDER_VALUE;
						selectElRef.setAttribute("aria-invalid", "true");
					}
					modelValidationEl.hidden = false;
					renderStatusIndicator(
						modelValidationEl,
						{ tone: "warning", text: reselectWarningText, live: "polite" },
						setIcon
					);
				}
			};

			analysisModelSetting.addDropdown((dropdown) => {
				selectElRef = dropdown.selectEl;
				for (const option of OPENCODE_GO_ANALYSIS_MODELS) {
					dropdown.addOption(option.id, option.label);
				}
				syncOpenCodeGoModelState();
				return dropdown.onChange(async (value) => {
					if (!isOpenCodeGoAnalysisModelId(value)) {
						syncOpenCodeGoModelState();
						return;
					}
					const previousModel = this.plugin.settings.analysisModel;
					if (value === previousModel) {
						syncOpenCodeGoModelState();
						return;
					}
					const saveGeneration = ++this.analysisModelSaveGeneration;
					const lockedControls = [dropdown.selectEl, analysisProviderSelectEl].filter(
						(control): control is HTMLSelectElement => Boolean(control)
					);
					const previousDisabled = lockedControls.map((control) => control.disabled);
					lockedControls.forEach((control) => { control.disabled = true; });
					try {
						this.plugin.settings.analysisModel = value;
						await this.plugin.saveSettings();
						if (
							saveGeneration !== this.analysisModelSaveGeneration ||
							this.plugin.settings.analysisProvider !== "opencode-go"
						) {
							return;
						}
						syncOpenCodeGoModelState();
					} catch (error) {
						if (
							saveGeneration !== this.analysisModelSaveGeneration ||
							this.plugin.settings.analysisProvider !== "opencode-go"
						) {
							return;
						}
						this.plugin.settings.analysisModel = previousModel;
						syncOpenCodeGoModelState();
						new Notice(
							en
								? `Failed to save OpenCode Go model: ${getSanitizedErrorMessage(error)}`
								: `OpenCode Go 分析模型保存失败：${getSanitizedErrorMessage(error)}`
						);
					} finally {
						if (saveGeneration === this.analysisModelSaveGeneration) {
							lockedControls.forEach((control, index) => {
								if (control.isConnected) {
									control.disabled = previousDisabled[index] ?? false;
								}
							});
						}
					}
				});
			});
			analysisModelSetting.controlEl.append(modelValidationEl);
		} else if (isAgentPlanAnalysis) {
			analysisModelSetting.addDropdown((dropdown) => {
				for (const option of AGENTPLAN_ANALYSIS_MODELS) {
					dropdown.addOption(option.id, option.label);
				}
				if (!AGENTPLAN_ANALYSIS_MODELS.some((option) => option.id === this.plugin.settings.analysisModel)) {
					dropdown.addOption(
						this.plugin.settings.analysisModel,
						`当前自定义模型：${this.plugin.settings.analysisModel}`
					);
				}
				return dropdown
					.setValue(this.plugin.settings.analysisModel)
					.onChange(async (value) => {
						this.plugin.settings.analysisModel = value;
						await this.plugin.saveSettings();
					});
			});
		} else {
			analysisModelSetting.addText((text) => {
				text
					.setPlaceholder(this.getAnalysisProviderDefaults().analysisModel)
					.setValue(this.plugin.settings.analysisModel)
					.onChange(() => undefined);
				this.bindDeferredTextSave(analysisModelSetting, "analysis-model", text.inputEl, async (value) => {
					this.plugin.settings.analysisModel = value;
					await this.plugin.saveSettings();
				}, (value) => value ? undefined : "模型不能为空。");
				return text;
			});
		}

		const advancedEl = this.renderAdvancedSection(containerEl, "高级配置（Base URL 与自检）", () => undefined);
		const baseUrlSetting = new Setting(advancedEl)
			.setName("分析 Base URL")
			.setDesc(
				isOpenAIOfficialAnalysis
					? "OpenAI 官方基础地址，使用 Responses API（/responses）。"
					: isAgentPlanAnalysis
					? "AgentPlan OpenAI-compatible Chat API 专属地址；使用普通方舟地址不会抵扣 AgentPlan 套餐额度。"
					: isOpenCodeGoAnalysis
						? (en
							? "Fixed official OpenCode Go base URL (read-only). Routes by selected model without switching to pay-as-you-go endpoints."
							: "OpenCode Go 官方固定地址（只读），按所选模型自动路由，不切换至按量接口。")
					: "OpenAI-compatible chat completions 基础地址。请确认所选服务商支持 {Base URL}/chat/completions。"
			);
		baseUrlSetting.addText((text) => {
			text
				.setPlaceholder(this.getAnalysisProviderDefaults().analysisBaseUrl)
				.setValue(isOpenCodeGoAnalysis ? OPENCODE_GO_ANALYSIS_BASE_URL : this.plugin.settings.analysisBaseUrl)
				.setDisabled(usesFixedAnalysisBaseUrl);
			if (!usesFixedAnalysisBaseUrl) {
				this.bindDeferredTextSave(baseUrlSetting, "analysis-base-url", text.inputEl, async (value) => {
					this.plugin.settings.analysisBaseUrl = value;
					await this.plugin.saveSettings();
				}, (value) => validateBaseUrl(value));
			}
			return text;
		});

		new Setting(advancedEl)
			.setName("分析配置自检")
			.setDesc("本地检查分析 API Key、Base URL、HTTPS 和模型；不会发送转写稿，也不会调用服务商。")
			.addButton((button) =>
				button.setButtonText("检查分析配置").onClick(() => {
					const result = diagnoseAnalysisProviderSettings(this.plugin.settings, this.plugin.getAnalysisApiKey());
					new ProviderDiagnosticsModal(this.app, result.providerLabel, result.canAttemptAnalysis, result.items).open();
				})
			);
	}

	private renderAnalysisProcessingSettings(containerEl: HTMLElement): void {
		new Setting(containerEl)
			.setName("AI 分析前脱敏 transcript")
			.setDesc("仅在发送给分析模型前遮盖敏感信息，Vault 中的原始转写稿不会被改写。")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.redactTranscriptBeforeAnalysis)
					.onChange(async (value) => {
					this.plugin.settings.redactTranscriptBeforeAnalysis = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("长文本分块分析")
			.setDesc("超过分块字符数时，先逐块提取，再汇总为一份去重后的最终纪要；会产生多次模型调用。")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.analysisLongTextEnabled).onChange(async (value) => {
					this.plugin.settings.analysisLongTextEnabled = value;
					await this.plugin.saveSettings();
					this.refreshSettings();
				})
			);

		if (this.plugin.settings.analysisLongTextEnabled) {
			const advancedEl = this.renderAdvancedSection(containerEl, "高级配置（分块参数）", () => undefined);
			const chunkSetting = new Setting(advancedEl)
				.setName("分析分块字符数")
				.setDesc("范围 4,000～100,000。默认 24,000；值越小兼容性越高，但调用次数和成本越高。");
			chunkSetting.addText((text) => {
				text
					.setPlaceholder("24000")
					.setValue(String(this.plugin.settings.analysisChunkCharacters))
					.onChange(() => undefined);
					this.bindDeferredTextSave(chunkSetting, "analysis-chunk-characters", text.inputEl, async (value) => {
						const parsed = Number(value);
						this.plugin.settings.analysisChunkCharacters = Math.min(100000, Math.max(4000, Math.round(parsed)));
						await this.plugin.saveSettings();
					}, (value) => {
						const parsed = Number(value);
						return Number.isInteger(parsed) && parsed >= 4000 && parsed <= 100000 ? undefined : "请输入 4,000～100,000 的整数。";
					});
				return text;
			});
			return;
		}
	}

	private renderMemorySettings(containerEl: HTMLElement, renderId: number): void {
		this.renderSettingsSectionTabs(
			containerEl,
			renderId,
			"memory",
			"Echo Memory 配置分类",
			MEMORY_SETTINGS_SECTIONS,
			this.activeMemorySettingsSection,
			(section, panelEl) => {
				switch (section) {
					case "model":
						this.renderMemoryModelSettings(panelEl);
						break;
					case "config":
						this.renderMemoryExtractionPanel(panelEl);
						break;
					case "maintenance":
						this.renderMemoryMaintenanceSettings(panelEl);
						break;
				}
			},
			(section) => {
				this.activeMemorySettingsSection = section;
			}
		);
	}

		private renderMemoryExtractionPanel(containerEl: HTMLElement): void {
	const diagnostics = diagnoseMemoryProviderSettings({
		provider: this.plugin.settings.memoryProvider,
		baseUrl: this.plugin.settings.memoryBaseUrl,
		model: this.plugin.settings.memoryModel,
		apiKey: this.plugin.getMemoryApiKey()
	});
	const initialized = this.plugin.settings.memoryInitialized;
	const canAttempt = diagnostics.canAttempt && initialized;
	const modelName = this.plugin.settings.memoryModel.trim() || this.getMemoryProviderDefaults().analysisModel;

	// 1. 状态条：已就绪时把 banner 和 onboarding 清单折叠成一行
	const statusLine = containerEl.createDiv({
		cls: `echo-notes-memory-status-line${canAttempt ? " is-ready" : " is-warning"}`,
		attr: { role: "status", "aria-live": "polite" }
	});
	statusLine.createSpan({ cls: "echo-notes-memory-status-dot" });
	const statusText = statusLine.createSpan({ cls: "echo-notes-memory-status-text" });
	statusText.textContent = canAttempt
		? `已就绪 · ${modelName}`
		: "需要处理 · 请完成记忆配置";

	// 2. 未就绪时展示完整 onboarding 引导卡
	if (!canAttempt) {
		this.renderMemorySetupCard(containerEl, diagnostics, initialized);
	}

	// 3. 已初始化后展示待审核概览条（审核中心唯一入口）
	if (initialized) {
		const reviewStrip = containerEl.createDiv({ cls: "echo-notes-memory-review-strip" });
		reviewStrip.textContent = "正在读取待审核候选…";
		void this.plugin.getMemoryInboxContext()
			.then((context) => this.renderMemoryReviewSummaryStrip(reviewStrip, context))
			.catch((error) => {
				reviewStrip.empty();
				const detail = error instanceof Error ? error.message : String(error);
				const needsInitialization = detail.includes("尚未初始化") || detail.includes("初始化清单");
				reviewStrip.createEl("p", {
					text: needsInitialization
					? "请先初始化 Echo Memory，再查看待审核候选。"
					: "暂时无法读取待审核候选，请检查记忆配置后重试。"
				});
			});
	}

	// 4. 提取规则面板
	const rulesPanel = containerEl.createDiv({ cls: "echo-notes-memory-rules-panel" });
	this.renderMemoryExtractionSettings(rulesPanel);

	// 5. 单一权威隐私与人工闸口块
	const privacyBlock = containerEl.createDiv({
		cls: "echo-notes-memory-privacy-block",
		attr: { role: "note" }
	});
	privacyBlock.createEl("strong", { text: "隐私与人工闸口" });
	const privacyList = privacyBlock.createEl("ul");
	for (const item of [
		"会发送：转写正文与成功的 AI 纪要",
		"不会自动发生：直接写入长期记忆",
		"必须经过：人工批准、拒绝或修正",
		"API Key：仅保存在 Obsidian SecretStorage"
	]) {
		privacyList.createEl("li", { text: item });
	}

	// 6. 已就绪态仍可展开原 banner 文案，回应"引导变少"的顾虑
	if (canAttempt) {
		const guideDetails = containerEl.createEl("details", { cls: "echo-notes-memory-guidance" });
		guideDetails.createEl("summary", { text: "显示引导" });
		const guideBody = guideDetails.createDiv({ cls: "echo-notes-memory-guidance-body" });
		guideBody.createEl("p", {
			text: "AI 只提出候选；你查看原文证据，再决定哪些内容值得进入长期记忆。"
		});
		guideBody.createEl("p", {
			text: "提取会把转写正文和本批成功纪要发送到独立记忆服务商；长文本可能产生多次调用和费用，API Key 不写入插件配置或记忆文件。"
		});
		const guideList = guideBody.createEl("ul");
		for (const item of [
			"会发送：转写正文与成功的 AI 纪要",
			"不会自动发生：直接写入长期记忆",
			"必须经过：人工批准、拒绝或修正",
			"API Key：仅保存在 Obsidian SecretStorage"
		]) {
			guideList.createEl("li", { text: item });
		}
	}
	}

	private renderMemorySetupCard(
	containerEl: HTMLElement,
	diagnostics: ReturnType<typeof diagnoseMemoryProviderSettings>,
	initialized: boolean
	): void {
	const card = containerEl.createDiv({ cls: "echo-notes-memory-setup-card" });
	const header = card.createDiv({ cls: "echo-notes-memory-setup-card-header" });
	const title = header.createDiv();
	title.createEl("p", { cls: "echo-notes-memory-settings-eyebrow", text: "开始前" });
	new Setting(title)
		.setName("确认 3 件事，就可以开始")
		.setClass("echo-notes-memory-settings-card-heading")
		.setHeading();
	title.createEl("p", { text: "只把影响下一步的配置放在这里。" });
	header.createSpan({
		cls: `echo-notes-memory-settings-progress${initialized && diagnostics.canAttempt ? " is-ready" : ""}`,
		text: initialized && diagnostics.canAttempt ? "3/3 已就绪" : "待配置"
	});

	const readiness = card.createDiv({ cls: "echo-notes-memory-settings-readiness" });
	this.renderMemoryReadinessRow(
		readiness,
		"记忆服务商",
		"独立于转写和 AI 分析阶段",
		initialized ? "已配置" : "待初始化",
		initialized ? "is-ready" : "is-pending"
	);
	this.renderMemoryReadinessRow(
		readiness,
		"记忆模型",
		"需要能够输出结构化 JSON",
		this.plugin.settings.memoryModel.trim() ? this.plugin.settings.memoryModel : "待配置",
		this.plugin.settings.memoryModel.trim() ? "is-ready" : "is-pending"
	);
	this.renderMemoryReadinessRow(
		readiness,
		"API Key",
		"按服务商隔离保存在 Obsidian SecretStorage",
		this.plugin.getMemoryApiKey() ? "已安全保存" : "待配置",
		this.plugin.getMemoryApiKey() ? "is-ready" : "is-pending"
	);

	const privacy = card.createDiv({
		cls: "echo-notes-memory-settings-privacy",
		attr: { role: "note" }
	});
	privacy.createEl("strong", { text: "隐私与费用" });
	privacy.createSpan({
		text: "提取会把转写正文和本批成功纪要发送到独立记忆服务商；长文本可能产生多次调用和费用，API Key 不写入插件配置或记忆文件。"
	});

	const actions = card.createDiv({ cls: "echo-notes-memory-settings-actions" });
	const checkBtn = actions.createEl("button", {
		cls: "mod-cta",
		text: "检查记忆配置",
		attr: { type: "button" }
	});
	checkBtn.addEventListener("click", () => this.runMemoryConfigurationCheck());
	const centerBtn = actions.createEl("button", {
		text: initialized ? "打开记忆中心" : "先看看记忆中心",
		attr: { type: "button" }
	});
	centerBtn.addEventListener("click", () => void this.plugin.openMemoryCenter("overview"));

	}

	private renderMemoryReviewSummaryStrip(containerEl: HTMLElement, context: MemoryInboxContext): void {
	containerEl.empty();
	const count = context.counts.total;
	containerEl.createSpan({ cls: "echo-notes-memory-review-strip-count", text: String(count) });
	const copy = containerEl.createDiv({ cls: "echo-notes-memory-review-strip-copy" });
	const primary = containerEl.createEl("button", {
		cls: "mod-cta",
		attr: { type: "button" }
	});
	if (count === 0) {
		copy.createEl("strong", { text: "暂无待审核候选" });
		copy.createSpan({ text: "完成一次转写与 AI 分析后，记忆提取会自动生成候选。" });
		primary.textContent = "打开记忆中心";
		primary.addEventListener("click", () => void this.plugin.openMemoryCenter("overview"));
	} else {
		const latest = context.pending[0]?.candidate.source.transcriptTitle ?? "最近转写";
		copy.createEl("strong", { text: `${count} 条候选待审核` });
		copy.createSpan({ text: ` · 最近来自《${latest}》` });
		primary.textContent = "去审核";
		primary.addEventListener("click", () => void this.plugin.openMemoryCenter("inbox"));
		const secondary = containerEl.createEl("button", {
			text: "打开记忆中心",
			attr: { type: "button" }
		});
		secondary.addEventListener("click", () => void this.plugin.openMemoryCenter("overview"));
	}
	}

	private renderMemoryReadinessRow(
		containerEl: HTMLElement,
		name: string,
		description: string,
		value: string,
		tone: "is-ready" | "is-pending"
	): void {
		const row = containerEl.createDiv({ cls: "echo-notes-memory-settings-readiness-row" });
		const copy = row.createDiv();
		copy.createEl("strong", { text: name });
		copy.createSpan({ text: description });
		row.createSpan({ cls: `echo-notes-memory-settings-readiness-value ${tone}`, text: value });
	}

	private runMemoryConfigurationCheck(): void {
		const result = diagnoseMemoryProviderSettings({
			provider: this.plugin.settings.memoryProvider,
			baseUrl: this.plugin.settings.memoryBaseUrl,
			model: this.plugin.settings.memoryModel,
			apiKey: this.plugin.getMemoryApiKey()
		});
		new Notice(result.canAttempt ? "记忆配置自检通过。" : result.errors.join("；"));
	}

	private renderMemoryWorkspaceSettings(containerEl: HTMLElement): void {
		new Setting(containerEl)
			.setName("Echo Memory 根目录")
			.setDesc(
				this.plugin.settings.memoryInitialized
					? "目录已由初始化清单锁定；如需迁移，请移动整个目录并同步修改插件数据。"
					: "初始化时将在 Vault 内创建会议、候选、实体、用户和系统目录。"
			)
			.addText((text) => {
				text
					.setPlaceholder("Echo Memory")
					.setValue(this.plugin.settings.memoryRootFolder)
					.setDisabled(this.plugin.settings.memoryInitialized);
				if (!this.plugin.settings.memoryInitialized) {
					text.onChange(async (value) => {
						this.plugin.settings.memoryRootFolder = value.trim();
						await this.plugin.saveSettings();
					});
				}
				return text;
			});
	}

	private renderMemoryExtractionSettings(containerEl: HTMLElement): void {
		this.renderBasicHeading(containerEl, "自动提取规则");
		new Setting(containerEl)
			.setName("启用自动记忆提取")
			.setDesc("触发条件：一批 AI 纪要至少有一个成功；读取转写正文和本批成功纪要；结果先进入审核中心。")
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.memoryEnabled)
				.setDisabled(!this.plugin.settings.memoryInitialized)
				.onChange(async (value) => {
					this.plugin.settings.memoryEnabled = value;
					await this.plugin.saveSettings();
				}));

		this.renderBasicHeading(containerEl, "审核后如何沉淀");
		new Setting(containerEl)
			.setName("沉淀方式")
			.setDesc("候选包和审核记录始终保留为事实源；开启自动编译后，批准的记忆会同步更新画像和聚合视图。")
			.addDropdown((dropdown) => dropdown
				.addOption("candidates-only", "保留候选，手动重建画像（默认）")
				.addOption("compile-profiles", "审核后自动更新画像")
				.setValue(this.plugin.settings.memoryMode)
				.onChange(async (value) => {
					this.plugin.settings.memoryMode = value as MemoryMode;
					await this.plugin.saveSettings();
				}));


		this.renderBasicHeading(containerEl, "长文本处理");
		new Setting(containerEl)
			.setName("长文本分块提取")
			.setDesc("按自然边界分块提取并合并结果。开启后会多次调用记忆服务商，可能产生多次费用。")
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.memoryLongTextEnabled)
				.onChange(async (value) => {
					this.plugin.settings.memoryLongTextEnabled = value;
					await this.plugin.saveSettings();
					this.refreshSettings();
				}));

		if (this.plugin.settings.memoryLongTextEnabled) {
			const advancedEl = this.renderAdvancedSection(containerEl, "高级：分块参数", () => undefined);
			const chunkSetting = new Setting(advancedEl)
				.setName("记忆分块字符数")
				.setDesc("范围 4,000～100,000，默认 24,000；相邻分块保留 400 字重叠。");
			chunkSetting.addText((text) => {
				text
					.setPlaceholder("24000")
					.setValue(String(this.plugin.settings.memoryChunkCharacters))
					.onChange(() => undefined);
				this.bindDeferredTextSave(chunkSetting, "memory-chunk-characters", text.inputEl, async (value) => {
					const parsed = Number(value);
					this.plugin.settings.memoryChunkCharacters = Math.min(100000, Math.max(4000, Math.round(parsed)));
					await this.plugin.saveSettings();
				}, (value) => {
					const parsed = Number(value);
					return Number.isInteger(parsed) && parsed >= 4000 && parsed <= 100000 ? undefined : "请输入 4,000～100,000 的整数。";
				});
				return text;
			});
		}
	}

	private renderMemoryModelSettings(containerEl: HTMLElement): void {
		this.renderBasicHeading(containerEl, "模型连接");
		const providerSetting = new Setting(containerEl)
			.setName("记忆服务商")
			.setDesc("独立用于结构化记忆提取，不复用 AI 分析阶段的服务商、API Key、Base URL 或模型。")
			.addDropdown((dropdown) => Object.entries(MEMORY_PROVIDER_LABELS)
				.reduce((control, [value, label]) => control.addOption(value, getProviderOptionLabel(value, label)), dropdown)
				.setValue(this.plugin.settings.memoryProvider)
				.onChange(async (value) => {
					if (!isMemoryProviderId(value)) {
						return;
					}
					this.plugin.settings.memoryProvider = value;
					this.applyMemoryProviderDefaults(value);
					await this.plugin.saveSettings();
					this.refreshSettings();
				}));
		providerSetting.settingEl.dataset.echoNotesGuideTarget = "memory-provider";

		const apiKeyDescription = createFragment();
		apiKeyDescription.appendText("按服务商隔离保存在 Obsidian SecretStorage，不会写入插件配置或记忆文件。");
		this.appendProviderSignupLink(apiKeyDescription, this.plugin.settings.memoryProvider);
		const apiKeySetting = new Setting(containerEl)
			.setName("记忆 API Key")
			.setDesc(apiKeyDescription);
		apiKeySetting.settingEl.dataset.echoNotesGuideTarget = "memory-api-key";
		const statusEl = this.createSecretSaveStatus(apiKeySetting, this.plugin.getMemoryApiKey());
		apiKeySetting.addText((text) => {
			text.inputEl.type = "password";
			text
				.setPlaceholder("sk-...")
				.setValue(this.plugin.getMemoryApiKey());
			this.bindDeferredTextSave(apiKeySetting, "memory-api-key", text.inputEl, async (value) => {
				await this.plugin.saveMemoryApiKey(value);
				this.setSecretSaveStatus(statusEl, value ? "saved" : "cleared");
			}, (value) => value && value.length < 8 ? "API Key 少于 8 个字符，请确认是否完整。" : undefined, statusEl);
			return text;
		});
		apiKeySetting.controlEl.append(statusEl);

		const isAgentPlan = this.plugin.settings.memoryProvider === "volcengine-agentplan";
		const modelSetting = new Setting(containerEl)
			.setName("记忆模型")
			.setDesc("模型需要可靠输出 JSON，并为每条断言保留原文证据。");
		if (isAgentPlan) {
			modelSetting.addDropdown((dropdown) => {
				for (const option of AGENTPLAN_ANALYSIS_MODELS) {
					dropdown.addOption(option.id, option.label);
				}
				return dropdown.setValue(this.plugin.settings.memoryModel).onChange(async (value) => {
					this.plugin.settings.memoryModel = value;
					await this.plugin.saveSettings();
				});
			});
		} else {
			modelSetting.addText((text) => {
				text
					.setPlaceholder(this.getMemoryProviderDefaults().analysisModel)
					.setValue(this.plugin.settings.memoryModel)
					.onChange(() => undefined);
				this.bindDeferredTextSave(modelSetting, "memory-model", text.inputEl, async (value) => {
					this.plugin.settings.memoryModel = value;
					await this.plugin.saveSettings();
				}, (value) => value ? undefined : "模型不能为空。");
				return text;
			});
		}

		const advancedEl = this.renderAdvancedSection(containerEl, "高级配置（Base URL 与自检）", () => undefined);
		const baseUrlSetting = new Setting(advancedEl)
			.setName("记忆 Base URL")
			.setDesc("OpenAI-compatible chat completions 基础地址。");
		baseUrlSetting.addText((text) => {
				text
					.setPlaceholder(this.getMemoryProviderDefaults().analysisBaseUrl)
					.setValue(this.plugin.settings.memoryBaseUrl)
					.setDisabled(isAgentPlan);
				if (!isAgentPlan) {
					this.bindDeferredTextSave(baseUrlSetting, "memory-base-url", text.inputEl, async (value) => {
						this.plugin.settings.memoryBaseUrl = value;
						await this.plugin.saveSettings();
					}, (value) => validateBaseUrl(value));
				}
				return text;
		});

		new Setting(advancedEl)
			.setName("记忆配置自检")
			.setDesc("本地检查独立 API Key、Base URL、HTTPS 和模型；不会发送会议内容。")
			.addButton((button) => button.setButtonText("检查记忆配置").onClick(() => this.runMemoryConfigurationCheck()));
	}

		private renderMemoryMaintenanceSettings(containerEl: HTMLElement): void {
	this.renderBasicHeading(containerEl, "工作区");
	this.renderMemoryWorkspaceSettings(containerEl);

	this.renderBasicHeading(containerEl, "重建");
	new Setting(containerEl)
		.setName("从候选包重建画像与聚合")
		.setDesc("只读取已批准断言和关系，重写画像与跨记录视图托管区块，不修改人工正文。")
		.addButton((button) => button
			.setButtonText("立即重建")
			.setDisabled(!this.plugin.settings.memoryInitialized)
			.onClick(() => void this.plugin.rebuildMemoryProfiles()));

	const note = containerEl.createDiv({
		cls: "echo-notes-memory-maintenance-note",
		attr: { role: "note" }
	});
	const noteIcon = note.createSpan({ attr: { "aria-hidden": "true" } });
	setIcon(noteIcon, "info");
	note.createSpan({
		text: "教学示例与转写增强示例已移至「录音转写 · 能力增强」，维护工具不再重复该入口。"
	});
	}

	private renderAnalysisTemplateSettings(containerEl: HTMLElement, renderId: number): void {
		new Setting(containerEl)
			.setName("默认分析模板")
			.setDesc("录音链接上下三行未命中任何识别关键字时，使用这个模板生成 AI 纪要。若默认模板被禁用，会自动改用第一个已启用模板。")
			.addDropdown((dropdown) => {
				dropdown.selectEl.replaceChildren();
				for (const group of groupAnalysisTemplatesByCategory(this.plugin.settings.analysisTemplates)) {
					if (group.templates.length === 0) {
						continue;
					}
					const optionGroup = dropdown.selectEl.createEl("optgroup");
					optionGroup.label = group.category.label;
					for (const template of group.templates) {
						const suffix = template.enabled ? "" : "（未启用）";
						optionGroup.append(
							new Option(`${template.name}${suffix}`, template.id)
						);
					}
				}
				dropdown
					.setValue(this.plugin.settings.defaultAnalysisTemplateId)
					.onChange(async (value) => {
						this.plugin.settings.defaultAnalysisTemplateId = value;
						await this.plugin.saveSettings();
						this.refreshSettings();
					});
			});

		const groups = groupAnalysisTemplatesByCategory(this.plugin.settings.analysisTemplates);
		const categoryTabsEl = containerEl.createDiv({ cls: "echo-notes-template-category-tabs" });
		categoryTabsEl.setAttribute("role", "tablist");
		categoryTabsEl.setAttribute("aria-label", "分析模板角色分类");
		categoryTabsEl.setAttribute("aria-orientation", "horizontal");

		const categoryButtonEls = new Map<AnalysisTemplateCategoryId, HTMLButtonElement>();
		const groupEls = new Map<AnalysisTemplateCategoryId, HTMLElement>();
		const activateCategory = (categoryId: AnalysisTemplateCategoryId, moveFocus = true): void => {
			this.activeAnalysisTemplateCategory = categoryId;
			for (const group of groups) {
				const isActive = group.category.id === categoryId;
				const buttonEl = categoryButtonEls.get(group.category.id);
				const groupEl = groupEls.get(group.category.id);
				buttonEl?.toggleClass("is-active", isActive);
				buttonEl?.setAttribute("aria-selected", String(isActive));
				if (buttonEl) {
					buttonEl.tabIndex = isActive ? 0 : -1;
				}
				if (groupEl) {
					groupEl.hidden = !isActive;
				}
			}
			if (moveFocus) {
				categoryButtonEls.get(categoryId)?.focus();
			}
		};

		for (const [index, group] of groups.entries()) {
			const enabledCount = group.templates.filter((template) => template.enabled).length;
			const tabId = `echo-notes-template-category-tab-${renderId}-${group.category.id}`;
			const panelId = `echo-notes-template-group-${renderId}-${group.category.id}`;
			const buttonEl = categoryTabsEl.createEl("button", {
				cls: "echo-notes-template-category-tab",
				attr: {
					type: "button",
					role: "tab",
					id: tabId,
					"aria-controls": panelId,
					"aria-label": `${group.category.label}，已启用 ${enabledCount}/${group.templates.length}`,
					"data-template-category-tab": group.category.id
				}
			});
			buttonEl.createSpan({ cls: "echo-notes-template-category-tab-label", text: group.category.label });
			buttonEl.createSpan({
				cls: "echo-notes-template-category-tab-count",
				text: `${enabledCount}/${group.templates.length}`,
				attr: { "aria-hidden": "true" }
			});
			categoryButtonEls.set(group.category.id, buttonEl);
			buttonEl.addEventListener("click", () => activateCategory(group.category.id));
			buttonEl.addEventListener("keydown", (event) => {
				let targetIndex: number;
				switch (event.key) {
					case "ArrowLeft":
						targetIndex = (index - 1 + groups.length) % groups.length;
						break;
					case "ArrowRight":
						targetIndex = (index + 1) % groups.length;
						break;
					case "Home":
						targetIndex = 0;
						break;
					case "End":
						targetIndex = groups.length - 1;
						break;
					default:
						return;
				}
				event.preventDefault();
				activateCategory(groups[targetIndex].category.id);
			});
		}

		const templateGroupsEl = containerEl.createDiv({ cls: "echo-notes-template-groups" });
		for (const group of groups) {
			const groupEl = templateGroupsEl.createEl("section", {
				cls: "echo-notes-template-group",
				attr: {
					role: "tabpanel",
					id: `echo-notes-template-group-${renderId}-${group.category.id}`,
					"aria-labelledby": `echo-notes-template-category-tab-${renderId}-${group.category.id}`,
					"data-template-category": group.category.id
				}
			});
			groupEls.set(group.category.id, groupEl);
			const groupHeaderEl = groupEl.createDiv({ cls: "echo-notes-template-group-header" });
			const groupHeading = new Setting(groupHeaderEl)
				.setName(group.category.label)
				.setClass("echo-notes-template-group-heading")
				.setHeading();
			groupHeading.nameEl.addClass("echo-notes-template-group-title");
			groupHeaderEl.createSpan({
				cls: "echo-notes-template-group-count",
				text: `${group.templates.filter((template) => template.enabled).length}/${group.templates.length} 已启用`
			});

			if (group.templates.length === 0) {
				groupEl.createDiv({ cls: "echo-notes-template-group-empty", text: "暂无模板" });
				continue;
			}

			const templateListEl = groupEl.createDiv({ cls: "echo-notes-template-list" });
			for (const template of group.templates) {
				this.renderAnalysisTemplateCard(templateListEl, template);
			}
		}
		activateCategory(this.activeAnalysisTemplateCategory, false);

		new Setting(containerEl)
			.setName("新增自定义模板")
			.setDesc("创建后可配置角色分类、模板名称、识别关键字、系统提示词和模板任务。启用后会参与录音链接上下文匹配。")
			.addButton((button) =>
				button
					.setButtonText("新增模板")
					.onClick(async () => {
						const template = createCustomAnalysisTemplate("自定义模板", this.plugin.settings.analysisTemplates);
						this.plugin.settings.analysisTemplates.push(template);
						await this.plugin.saveSettings();
						const savedTemplate = this.plugin.settings.analysisTemplates.find((candidate) => candidate.id === template.id) ?? template;
						this.refreshSettings();
						new AnalysisTemplateEditModal(this.app, this.plugin, savedTemplate, () => {
							this.activeAnalysisTemplateCategory = savedTemplate.category;
							this.refreshSettings();
						}).open();
					})
			);
	}

	private renderProviderCapability(containerEl: HTMLElement): void {
		const config = this.getSelectedTranscriptionConfig();
		const providerId = config.provider;
		const capability = getTranscriptionProviderCapability(
			providerId,
			this.getSelectedTranscriptionMode(),
			config.model
		);
		const capabilityEl = containerEl.createDiv({ cls: "echo-notes-provider-capability" });
		const headerEl = capabilityEl.createDiv({ cls: "echo-notes-provider-capability-header" });
		headerEl.createDiv({ cls: "echo-notes-provider-capability-title", text: "当前服务商能力" });
		headerEl.createDiv({
			cls: "echo-notes-provider-capability-meta",
			text: `上传方式：${getUploadModeLabel(capability.uploadMode)}；接口形态：${getEndpointShapeLabel(capability.endpointShape)}`
		});

		const summaryEl = capabilityEl.createDiv({ cls: "echo-notes-provider-capability-summary" });
		for (const item of getProviderCapabilitySummary(capability)) {
			const isUnsupported = item.includes("暂不支持");
			summaryEl.createSpan({
				cls: `echo-notes-provider-capability-chip${isUnsupported ? " is-muted" : ""}`,
				text: item
			});
		}

		const modelsEl = capabilityEl.createDiv({ cls: "echo-notes-provider-capability-note" });
		modelsEl.createSpan({ cls: "echo-notes-provider-capability-note-label", text: "推荐模型：" });
		modelsEl.createSpan({ text: capability.recommendedModels.join("、") });

		if (capability.notes.length > 0) {
			const detailsEl = capabilityEl.createEl("details", {
				cls: "echo-notes-provider-capability-details"
			});
			detailsEl.createEl("summary", { text: "查看限制与实现说明" });
			for (const note of capability.notes) {
				detailsEl.createDiv({ cls: "echo-notes-provider-capability-note", text: note });
			}
		}
	}

	private renderProviderDiagnostics(containerEl: HTMLElement): void {
		new Setting(containerEl)
			.setName("转写配置自检")
			.setDesc("本地检查 API Key、Base URL、模型和服务商能力限制；不会上传音频，也不会真实调用服务商接口。")
			.addButton((button) =>
				button
					.setButtonText("检查转写配置")
					.onClick(async () => {
						const currentProvider = this.getSelectedTranscriptionConfig().provider;
						if (currentProvider === "meetingsense" &&
							(!await this.flushDeferredTextSaves("transcription-") || containerEl.querySelector('[aria-invalid="true"]'))) {
							new Notice(this.plugin.settings.copyLanguage === "en" ? "Check the address and key before continuing." : "请先修正内网地址或密钥并保存。");
							return;
						}
						if (currentProvider === "google-transcribe" &&
							(!await this.flushDeferredTextSaves("transcription-") || containerEl.querySelector('[aria-invalid="true"]'))) {
							new Notice(this.plugin.settings.copyLanguage === "en" ? "Check the API Key before continuing." : "请先修正 API Key 并保存。");
							return;
						}
						if (!containerEl.isConnected) return;
						const config = this.getSelectedTranscriptionConfig();
						const result = diagnoseTranscriptionProviderSettings(config, this.plugin.getApiKey(config.provider, config.baseUrl), {
							isMobile: Platform.isMobile,
							isFileSystemVault: this.app.vault.adapter instanceof FileSystemAdapter,
							copyLanguage: this.plugin.settings.copyLanguage,
							usage: this.getSelectedTranscriptionMode()
						});
						new ProviderDiagnosticsModal(
							this.app,
							result.providerLabel,
							result.canAttemptTranscription,
							result.items
						).open();
					})
			);
	}

	private renderAnalysisTemplateCard(containerEl: HTMLElement, template: AnalysisTemplateConfig): void {
		const keywords = template.recognitionKeywords.length > 0 ? template.recognitionKeywords.join("、") : "未设置";
		const cardEl = containerEl.createDiv({ cls: "echo-notes-template-card" });
		if (!template.enabled) {
			cardEl.addClass("is-disabled");
		}

		const contentEl = cardEl.createDiv({ cls: "echo-notes-template-card-content" });
		const headerEl = contentEl.createDiv({ cls: "echo-notes-template-card-header" });
		headerEl.createDiv({ cls: "echo-notes-template-card-title", text: template.name || template.id });

		const badgesEl = headerEl.createDiv({ cls: "echo-notes-template-badges" });
		if (template.id === this.plugin.settings.defaultAnalysisTemplateId) {
			badgesEl.createSpan({ cls: "echo-notes-template-badge is-default", text: "默认" });
		}
		if (template.builtin) {
			badgesEl.createSpan({ cls: "echo-notes-template-badge", text: "预设" });
		}
		badgesEl.createSpan({ cls: "echo-notes-template-badge", text: `v${template.version ?? DEFAULT_ANALYSIS_TEMPLATE_VERSION}` });
		if (!template.enabled) {
			badgesEl.createSpan({ cls: "echo-notes-template-badge is-disabled", text: "未启用" });
		}

		contentEl.createDiv({
			cls: "echo-notes-template-description",
			text: template.description || "未设置用途说明。"
		});

		const keywordEl = contentEl.createDiv({ cls: "echo-notes-template-keywords" });
		keywordEl.createSpan({ cls: "echo-notes-template-keywords-label", text: "识别关键字：" });
		keywordEl.createSpan({ cls: "echo-notes-template-keywords-value", text: keywords });

		const actionEl = cardEl.createDiv({ cls: "echo-notes-template-card-actions" });
		const toggleEl = actionEl.createDiv({ cls: "echo-notes-template-enable" });
		toggleEl.createSpan({ text: "启用" });
		const enabledToggle = new ToggleComponent(toggleEl)
			.setValue(template.enabled)
			.setTooltip(`${template.enabled ? "停用" : "启用"}${template.name || template.id}`)
			.onChange(async (value) => {
				template.enabled = value;
				await this.plugin.saveSettings();
				this.refreshSettings();
			});
		enabledToggle.toggleEl.setAttribute("aria-label", `${template.enabled ? "停用" : "启用"}${template.name || template.id}`);
		const editButton = actionEl.createEl("button", {
			cls: "mod-cta",
			text: "编辑"
		});
		editButton.type = "button";
		editButton.addEventListener("click", () => {
			new AnalysisTemplateEditModal(this.app, this.plugin, template, () => {
				this.activeAnalysisTemplateCategory = template.category;
				this.refreshSettings();
			}).open();
		});

		const secondaryButton = actionEl.createEl("button", {
			text: template.builtin ? "恢复默认" : "删除"
		});
		secondaryButton.type = "button";
		secondaryButton.addEventListener("click", () => {
			if (template.builtin) {
				void this.restoreBuiltInAnalysisTemplate(template.id);
				return;
			}
			void this.deleteCustomAnalysisTemplate(template.id);
		});
	}

	private async restoreBuiltInAnalysisTemplate(templateId: string): Promise<void> {
		const restored = restoreDefaultAnalysisTemplate(templateId);
		if (!restored) {
			return;
		}
		const index = this.plugin.settings.analysisTemplates.findIndex((candidate) => candidate.id === templateId);
		if (index !== -1) {
			this.plugin.settings.analysisTemplates.splice(index, 1, restored);
		}
		await this.plugin.saveSettings();
		this.refreshSettings();
	}

	private async deleteCustomAnalysisTemplate(templateId: string): Promise<void> {
		this.plugin.settings.analysisTemplates = this.plugin.settings.analysisTemplates.filter(
			(candidate) => candidate.id !== templateId
		);
		await this.plugin.saveSettings();
		this.refreshSettings();
	}

	private scheduleSettingsGuideSync(): void {
		if (this.settingsGuideSyncTimer !== null) {
			window.clearTimeout(this.settingsGuideSyncTimer);
		}
		this.settingsGuideSyncTimer = window.setTimeout(() => {
			this.settingsGuideSyncTimer = null;
			this.syncSettingsGuide();
		}, 0);
	}

	private syncSettingsGuide(): void {
		const session = this.activeSettingsGuide;
		const rootEl = this.settingsContainerEl ?? this.containerEl;
		if (!session || !rootEl.isConnected) {
			this.settingsSpotlight.close();
			return;
		}

		if (
			session.destination === "analysis-model" &&
			session.step === "analysis-enable" &&
			this.plugin.settings.analysisEnabled
		) {
			session.step = "provider";
		}

		const step = this.createSettingsSpotlightStep(rootEl, session);
		if (!step) {
			this.settingsSpotlight.close();
			return;
		}
		this.settingsSpotlight.present(
			step,
			{
				onAction: () => this.advanceSettingsGuide(),
				onSecondaryAction: () => this.closeSettingsGuide(),
				onClose: () => this.closeSettingsGuide()
			}
		);
	}

	private createSettingsSpotlightStep(
		rootEl: HTMLElement,
		session: ActiveSettingsGuide
	): SettingsSpotlightStep | null {
		const isAnalysis = session.destination === "analysis-model";
		const isMemory = session.destination === "memory-model";
		let targetName: string;
		let focusSelector: string;
		let stepLabel: string;
		let title: string;
		let description: string;
		let actionLabel: string;
		let actionDisabled = false;
		let secondaryActionLabel: string | undefined;

		switch (session.step) {
			case "analysis-enable":
				targetName = "analysis-enabled";
				focusSelector = ".checkbox-container";
				stepLabel = "准备步骤";
				title = "先开启 AI 分析";
				description = "开启后将显示服务商和 API Key 配置，本指引会自动继续下一步。";
				actionLabel = "开启后继续";
				actionDisabled = true;
				break;
			case "provider":
				targetName = isAnalysis
					? "analysis-provider"
					: isMemory ? "memory-provider" : "transcription-provider";
				focusSelector = "select";
				stepLabel = "1/2";
				if (isAnalysis) {
					title = "选择 AI 分析服务商";
					description = "选择用于把转写稿生成 AI 笔记的服务商。不同服务商使用独立 API Key。";
				} else if (isMemory) {
					title = "选择记忆提取服务商";
					description = "选择用于提取候选记忆的服务商。记忆 API Key 与转写、分析配置相互隔离。";
				} else if (this.getSelectedTranscriptionMode() === "realtime") {
					title = "确认实时转写服务商";
					description = "实时转写目前固定使用火山引擎 AgentPlan，无需修改；下一步填写专属 API Key。";
				} else {
					title = "选择转写服务商";
					description = "选择用于处理音频文件的转写服务商。不同服务商使用独立 API Key。";
				}
				actionLabel = "下一步";
				break;
			case "api-key":
				targetName = isAnalysis
					? "analysis-api-key"
					: isMemory ? "memory-api-key" : "transcription-api-key";
				focusSelector = 'input[type="password"]';
				stepLabel = "2/2";
				title = isAnalysis
					? "填写分析 API Key"
					: isMemory ? "填写记忆 API Key" : "填写转写 API Key";
				description = "在所选服务商后台创建并粘贴密钥。密钥只保存在 Obsidian SecretStorage，不会写入插件设置文件。";
				actionLabel = "返回新人指引";
				secondaryActionLabel = "留在设置";
				break;
		}

		const targetEl = rootEl.querySelector<HTMLElement>(
			`[data-echo-notes-guide-target="${targetName}"]`
		);
		if (!targetEl || targetEl.closest<HTMLElement>("[hidden]")) {
			return null;
		}
		const detailsEl = targetEl.closest<HTMLDetailsElement>("details");
		if (detailsEl && !detailsEl.open) {
			detailsEl.open = true;
		}

		return {
			targetEl,
			focusEl: targetEl.querySelector<HTMLElement>(focusSelector),
			stepLabel,
			title,
			description,
			actionLabel,
			actionDisabled,
			secondaryActionLabel
		};
	}

	private advanceSettingsGuide(): void {
		const session = this.activeSettingsGuide;
		if (!session) {
			return;
		}
		if (session.step === "provider") {
			session.step = "api-key";
			this.syncSettingsGuide();
			return;
		}
		if (session.step === "api-key") {
			this.closeSettingsGuide(true);
		}
	}

	private async saveSiliconFlowModel(value: string): Promise<void> {
		const generation = ++this.siliconFlowModelWriteGeneration;
		const previous = this.plugin.settings.offlineTranscription.model;
		const baseUrl = this.plugin.settings.offlineTranscription.baseUrl;
		this.plugin.settings.offlineTranscription.model = value;
		try {
			await this.plugin.saveSettings();
		} catch (error) {
			const current = this.plugin.settings.offlineTranscription;
			if (generation === this.siliconFlowModelWriteGeneration && current.provider === "siliconflow" &&
				current.baseUrl === baseUrl && current.model === value) current.model = previous;
			throw error;
		}
	}

	private refreshSettings(): void {
		this.clearDeferredSaveTimers();
		this.renderSettings(this.settingsContainerEl ?? this.containerEl);
	}

	private createSecretSaveStatus(setting: Setting, apiKey: string): HTMLElement {
		setting.controlEl.addClass("echo-notes-settings-control-feedback");
		const statusEl = setting.controlEl.createDiv({
			cls: "echo-notes-inline-validation echo-notes-secret-save-status"
		});
		this.setSecretSaveStatus(statusEl, apiKey ? "saved" : "empty");
		return statusEl;
	}

	private bindDeferredTextSave(
		setting: Setting,
		key: string,
		inputEl: HTMLInputElement,
		save: (value: string) => Promise<void>,
		validate?: (value: string) => string | undefined,
		feedbackEl?: HTMLElement
	): void {
		setting.controlEl.addClass("echo-notes-settings-control-feedback");
		const validationEl = feedbackEl ?? setting.controlEl.createDiv({ cls: "echo-notes-inline-validation" });
		validationEl.addClass("echo-notes-inline-validation");
		validationEl.setAttribute("role", "status");
		validationEl.setAttribute("aria-live", "polite");
		const renderValidation = (value: string): boolean => {
			const message = validate?.(value);
			inputEl.setAttribute("aria-invalid", String(Boolean(message)));
			if (message) {
				renderStatusIndicator(validationEl, { tone: "failed", text: message, live: "polite" }, setIcon);
			} else if (value.trim()) {
				renderStatusIndicator(validationEl, {
					tone: "neutral",
					text: "修改将在失焦后保存",
					live: "polite"
				}, setIcon);
			} else {
				clearStatusIndicator(validationEl);
			}
			return !message;
		};
		const write = async (): Promise<boolean> => {
			if (this.deferredSaveCallbacks.get(key) !== commit) return true;
			const existing = this.deferredSaveTimers.get(key);
			if (existing !== undefined) {
				window.clearTimeout(existing);
			}
			this.deferredSaveTimers.delete(key);
			if (!inputEl.isConnected) return true;
			const value = inputEl.value.trim();
			if (!renderValidation(value)) return false;
			try {
				await save(value);
				if (!feedbackEl && inputEl.value.trim() === value) {
					renderStatusIndicator(validationEl, {
						tone: "success",
						text: value ? "已保存" : "已清除",
						live: "polite"
					}, setIcon);
				}
				return true;
			} catch (error) {
				if (inputEl.value.trim() !== value) return false;
				inputEl.setAttribute("aria-invalid", "true");
				renderStatusIndicator(validationEl, {
					tone: "failed",
					text: `保存失败：${getSanitizedErrorMessage(error)}`,
					live: "polite"
				}, setIcon);
				return false;
			}
		};
		const commit = async (): Promise<boolean> => {
			if (!key.startsWith("transcription-")) return write();
			const current = this.pendingTranscriptionSaves.get(key);
			const pending = current ? current.then(write) : write();
			this.pendingTranscriptionSaves.set(key, pending);
			try { return await pending; }
			finally {
				if (this.pendingTranscriptionSaves.get(key) === pending) this.pendingTranscriptionSaves.delete(key);
			}
		};
		this.deferredSaveCallbacks.set(key, commit);
		const schedule = (delay: number): void => {
			if (!inputEl.isConnected || this.deferredSaveCallbacks.get(key) !== commit) return;
			const existing = this.deferredSaveTimers.get(key);
			if (existing !== undefined) {
				window.clearTimeout(existing);
			}
			const timer = window.setTimeout(() => { void commit(); }, delay);
			this.deferredSaveTimers.set(key, timer);
		};
		inputEl.addEventListener("input", () => {
			renderValidation(inputEl.value);
			schedule(650);
		});
		inputEl.addEventListener("blur", () => {
			if (inputEl.isConnected) schedule(80);
		});
	}

	private async flushDeferredTextSaves(prefix: "transcription-" | "analysis-"): Promise<boolean> {
		if (prefix === "transcription-") {
			for (const pending of this.pendingTranscriptionSaves.values()) {
				if (!await pending) return false;
			}
		}
		const keys = [...this.deferredSaveTimers.keys()].filter((key) => key.startsWith(prefix));
		for (const key of keys) {
			if (await this.deferredSaveCallbacks.get(key)?.() === false) return false;
		}
		return true;
	}

	private clearDeferredSaveTimers(): void {
		for (const timer of this.deferredSaveTimers.values()) {
			window.clearTimeout(timer);
		}
		this.deferredSaveTimers.clear();
		this.deferredSaveCallbacks.clear();
	}

	private renderAdvancedSection(
		containerEl: HTMLElement,
		title: string,
		render: (contentEl: HTMLElement) => void
	): HTMLElement {
		const detailsEl = containerEl.createEl("details", { cls: "echo-notes-settings-advanced" });
		detailsEl.createEl("summary", { text: title });
		const contentEl = detailsEl.createDiv({ cls: "echo-notes-settings-advanced-content" });
		render(contentEl);
		return contentEl;
	}

	private renderBasicHeading(containerEl: HTMLElement, text = "基础配置"): void {
		containerEl.createDiv({ cls: "echo-notes-settings-basic-heading", text });
	}

	private setSecretSaveStatus(statusEl: HTMLElement, status: "empty" | "saved" | "cleared" | "failed"): void {
		let tone: StatusIndicatorTone;
		let text: string;
		switch (status) {
			case "saved":
				tone = "success";
				text = "已安全保存";
				break;
			case "cleared":
				tone = "success";
				text = "已清除";
				break;
			case "failed":
				tone = "failed";
				text = "保存失败";
				break;
			default:
				tone = "neutral";
				text = "未保存 API Key";
		}
		renderStatusIndicator(statusEl, { tone, text, live: "polite" }, setIcon);
	}


	private applyAnalysisProviderDefaults(provider: AnalysisProviderId): void {
		const defaults = ANALYSIS_PROVIDER_DEFAULTS[provider] ?? ANALYSIS_PROVIDER_DEFAULTS["aliyun-bailian"];
		this.plugin.settings.analysisBaseUrl = defaults.analysisBaseUrl;
		this.plugin.settings.analysisModel = defaults.analysisModel;
	}

	private applyMemoryProviderDefaults(provider: MemoryProviderId): void {
		const defaults = ANALYSIS_PROVIDER_DEFAULTS[provider] ?? ANALYSIS_PROVIDER_DEFAULTS["aliyun-bailian"];
		this.plugin.settings.memoryBaseUrl = defaults.analysisBaseUrl;
		this.plugin.settings.memoryModel = defaults.analysisModel;
	}

	private getProviderDefaults(): Omit<TranscriptionConfig, "provider"> {
		const provider = this.getSelectedTranscriptionConfig().provider;
		if (
			this.getSelectedTranscriptionMode() === "offline" &&
			isOfflineTranscriptionProviderId(provider)
		) {
			return getOfflineTranscriptionProviderDefaults(provider);
		}
		return PROVIDER_DEFAULTS[provider] ?? PROVIDER_DEFAULTS["aliyun-bailian"];
	}

	private getSelectedTranscriptionConfig(): TranscriptionConfig {
		return this.getSelectedTranscriptionMode() === "realtime"
			? this.plugin.settings.realtimeTranscription
			: this.plugin.settings.offlineTranscription;
	}

	private getSelectedTranscriptionMode(): "realtime" | "offline" {
		return this.isGettingStartedOfflineTranscriptionGuide()
			? "offline"
			: this.plugin.settings.transcriptionMode;
	}

	private isGettingStartedOfflineTranscriptionGuide(): boolean {
		return this.activeSettingsGuide?.destination === "transcription-service";
	}

	private getAnalysisProviderDefaults(): Pick<EchoNotesPlugin["settings"], "analysisBaseUrl" | "analysisModel"> {
		const provider = isAnalysisProviderId(this.plugin.settings.analysisProvider)
			? this.plugin.settings.analysisProvider
			: "aliyun-bailian";
		return ANALYSIS_PROVIDER_DEFAULTS[provider] ?? ANALYSIS_PROVIDER_DEFAULTS["aliyun-bailian"];
	}

	private getMemoryProviderDefaults(): Pick<EchoNotesPlugin["settings"], "analysisBaseUrl" | "analysisModel"> {
		const provider = isMemoryProviderId(this.plugin.settings.memoryProvider)
			? this.plugin.settings.memoryProvider
			: "aliyun-bailian";
		return ANALYSIS_PROVIDER_DEFAULTS[provider] ?? ANALYSIS_PROVIDER_DEFAULTS["aliyun-bailian"];
	}

	private getBaseUrlDescription(): string {
		switch (this.getSelectedTranscriptionConfig().provider) {
			case "volcengine-agentplan":
				return "AgentPlan ASR 优化双流 WebSocket 端点；实时写入确定分句并保留二遍高精度结果，仅支持 Obsidian 桌面端。";
			case "aliyun-bailian":
				return isAliyunFiletransModel(this.getSelectedTranscriptionConfig().model)
					? "阿里百炼服务域名。可填写北京共享域名，或从百炼控制台复制业务空间的 API Host。长录音版在此地址申请上传凭证、提交和查询任务。"
					: "旧 qwen3-asr-flash 的 OpenAI 兼容地址；也可只填写 https://dashscope.aliyuncs.com。";
			case "ollama":
				return "Ollama OpenAI 兼容基础地址，默认 http://localhost:11434/v1。需确认本地服务支持音频转写接口。";
			case "lm-studio":
				return "LM Studio OpenAI 兼容基础地址，默认 http://localhost:1234/v1。需确认本地服务支持音频转写接口。";
			case "local-openai-compatible":
				return "本机 OpenAI 兼容音频服务地址，默认 http://127.0.0.1:18080/v1。仅支持 localhost、127.0.0.1 或 [::1]；长录音会流式上传，无需手动切分。";
			case "meetingsense":
				return this.plugin.settings.copyLanguage === "en"
					? "Enter the HTTPS address from IT. The /v1 path is added automatically. Changing the address clears the old key."
					: "填写管理员提供的 HTTPS 地址，插件会自动补齐 /v1。更换地址会清除原密钥。";
			case "siliconflow":
				return "硅基流动（SiliconFlow）API 基础地址。";
			case "mosi":
				return "MOSI 官方转写 API 基础地址；普通转写与说话人分离共用该只读地址。";
			case "google-transcribe":
				return this.plugin.settings.copyLanguage === "en"
					? "Fixed official Google Gemini Developer API endpoint (read-only). Uses native generateContent inline audio requests."
					: "Google Gemini Developer API 官方固定地址（只读），仅使用原生 generateContent 内联音频接口，不可修改。";
			default:
				return "该服务商的基础地址。";
		}
	}

	private getTranscriptionLanguageDescription(): string {
		const config = this.getSelectedTranscriptionConfig();
		const capability = getTranscriptionProviderCapability(
			config.provider,
			this.getSelectedTranscriptionMode(),
			config.model
		);
		if (!capability.supportsLanguage) {
			return "默认 ASR 转写语言。当前服务商不支持语言参数，此设置不会传给服务商，仍由模型自动识别。";
		}

		return "默认 ASR 转写语言。支持语言参数的服务商会随请求发送该值；auto 表示由服务商自动识别。";
	}

	private appendProviderSignupLink(desc: DocumentFragment, provider: string): void {
		const linkConfig = provider === "openai-official"
			? {
				text: "获取 OpenAI API Key",
				href: "https://platform.openai.com/api-keys"
			}
			: provider === "opencode-go"
			? {
				text: this.plugin.settings.copyLanguage === "en" ? "Get OpenCode Go API Key" : "获取 OpenCode Go API Key",
				href: "https://opencode.ai/go?ref=YD4XM7Z5CY"
			}
			: provider === "volcengine-agentplan"
			? {
				text: "获取 AgentPlan API Key",
				href: "https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement?LLM=%7B%7D&OpenModelVisible=false&advancedActiveKey=agentPlan"
			}
			: provider === "mosi"
				? {
					text: "打开 MOSI API Key 管理",
					href: "https://platform.mosi.cn/app/api-keys"
				}
				: provider === "google-transcribe"
					? {
						text: this.plugin.settings.copyLanguage === "en" ? "Manage Google AI Studio API Keys" : "管理 Google AI Studio API Keys",
						href: GOOGLE_TRANSCRIBE_API_KEYS_URL
					}
					: provider === "siliconflow"
						? {
							text: "获取硅基流动 API Key",
							href: "https://cloud.siliconflow.cn/i/uTf2euFF"
						}
						: null;
		if (!linkConfig) {
			return;
		}
		const actionRowEl = desc.createSpan({ cls: "echo-notes-settings-api-key-link-row" });
		const linkEl = actionRowEl.createEl("a", {
			cls: "echo-notes-settings-api-key-link",
			attr: {
				href: linkConfig.href,
				target: "_blank",
				rel: "noopener noreferrer"
			}
		});
		linkEl.createSpan({ text: linkConfig.text });
		const iconEl = linkEl.createSpan({ cls: "echo-notes-settings-api-key-link-icon" });
		iconEl.setAttribute("aria-hidden", "true");
		setIcon(iconEl, "external-link");
	}
}

function getProviderOptionLabel(value: string, label: string): string {
	return value === "aliyun-bailian" ? `【推荐】${label}` : label;
}

function getUploadModeLabel(uploadMode: string): string {
	switch (uploadMode) {
		case "multipart":
			return "multipart";
		case "streaming-multipart":
			return "流式 multipart（已有音频文件）";
		case "base64-data-url":
			return "Base64 Data URL";
		case "inline-base64":
			return "内联 Base64 JSON";
		case "temporary-oss-url":
			return "百炼临时 OSS URL";
		case "websocket-stream":
			return "WebSocket 实时流";
		default:
			return uploadMode;
	}
}

function getEndpointShapeLabel(endpointShape: string): string {
	switch (endpointShape) {
		case "openai-audio":
			return "/audio/transcriptions";
		case "chat-audio":
			return "/chat/completions + input_audio";
		case "dashscope-async-filetrans":
			return "DashScope 异步 filetrans";
		case "agentplan-asr-websocket":
			return "AgentPlan ASR WebSocket";
		case "mosi-transcription":
			return "MOSI /v1/audio/transcriptions";
		case "gemini-generate-content":
			return "Gemini /v1beta/models/{model}:generateContent";
		case "meetingsense-transcription":
			return "MeetingSense /v1/audio/transcriptions";
		case "custom":
			return "专用接口";
		default:
			return endpointShape;
	}
}

class AnalysisTemplateEditModal extends Modal {
	private plugin: EchoNotesPlugin;
	private template: AnalysisTemplateConfig;
	private onSaved: () => void;
	private draft: AnalysisTemplateConfig;

	constructor(app: App, plugin: EchoNotesPlugin, template: AnalysisTemplateConfig, onSaved: () => void) {
		super(app);
		this.plugin = plugin;
		this.template = template;
		this.onSaved = onSaved;
		this.draft = {
			...template,
			recognitionKeywords: [...template.recognitionKeywords]
		};
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("echo-notes-template-modal");
		this.titleEl.setText("编辑分析模板");

		new Setting(contentEl)
			.setName("模板名称")
			.setDesc("用于设置页展示，以及转写稿内 AI 纪要分析区块的模板标题。")
			.addText((text) =>
				text
					.setValue(this.draft.name)
					.onChange((value) => {
						this.draft.name = value;
					})
			);

		new Setting(contentEl)
			.setName("模板版本")
			.setDesc("用于写入分析结果的 Dataview 元数据。修改提示词或输出结构后，建议同步更新版本。")
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_ANALYSIS_TEMPLATE_VERSION)
					.setValue(this.draft.version ?? DEFAULT_ANALYSIS_TEMPLATE_VERSION)
					.onChange((value) => {
						this.draft.version = value;
					})
			);

		if (this.draft.builtin) {
			new Setting(contentEl)
				.setName("角色分类")
				.setDesc(getAnalysisTemplateCategoryDefinition(this.draft.category).label);
		} else {
			new Setting(contentEl)
				.setName("角色分类")
				.setDesc("用于模板管理、默认模板和手动选择时的分组。")
				.addDropdown((dropdown) => {
					for (const category of ANALYSIS_TEMPLATE_CATEGORIES) {
						dropdown.addOption(category.id, category.label);
					}
					dropdown
						.setValue(this.draft.category)
						.onChange((value) => {
							this.draft.category = value as AnalysisTemplateCategoryId;
						});
				});
		}

		new Setting(contentEl)
			.setName("启用模板")
			.setDesc("开启后，此模板会参与录音链接上下三行的关键字识别；关闭后仍保留配置但不会自动使用。")
			.addToggle((toggle) =>
				toggle
					.setValue(this.draft.enabled)
					.onChange((value) => {
						this.draft.enabled = value;
					})
			);

		new Setting(contentEl)
			.setName("识别关键字")
			.setDesc("用于匹配录音链接上下三行文本。支持多个关键字，可用换行、逗号或顿号分隔。")
			.addTextArea((text) => {
				text.inputEl.rows = 4;
				text.inputEl.cols = 60;
				text
					.setPlaceholder("学习纪要\n课程笔记")
					.setValue(this.draft.recognitionKeywords.join("\n"))
					.onChange((value) => {
						this.draft.recognitionKeywords = parseRecognitionKeywordsInput(value);
					});
			});

		new Setting(contentEl)
			.setName("系统提示词")
			.setDesc("定义 AI 的角色、边界、输出原则和通用质量要求。留空保存时会恢复为默认系统提示词。")
			.addTextArea((text) => {
				text.inputEl.rows = 12;
				text.inputEl.cols = 72;
				text
					.setValue(this.draft.systemPrompt)
					.onChange((value) => {
						this.draft.systemPrompt = value;
					});
			});

		new Setting(contentEl)
			.setName("模板任务")
			.setDesc("定义该模板的分析重点、Markdown 结构和特殊输出要求。")
			.addTextArea((text) => {
				text.inputEl.rows = 10;
				text.inputEl.cols = 72;
				text
					.setValue(this.draft.customPrompt)
					.onChange((value) => {
						this.draft.customPrompt = value;
					});
			});

		new Setting(contentEl)
			.addButton((button) =>
				button
					.setButtonText("保存")
					.setCta()
					.onClick(() => {
						void this.save();
					})
			)
			.addButton((button) =>
				button
					.setButtonText("取消")
					.onClick(() => {
						this.close();
					})
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private async save(): Promise<void> {
		this.template.name = this.draft.name.trim() || this.template.id;
		this.template.version = this.draft.version?.trim() || DEFAULT_ANALYSIS_TEMPLATE_VERSION;
		if (!this.template.builtin) {
			this.template.category = this.draft.category;
		}
		this.template.enabled = this.draft.enabled;
		this.template.systemPrompt = this.draft.systemPrompt.trim() || DEFAULT_ANALYSIS_SYSTEM_PROMPT;
		this.template.customPrompt = this.draft.customPrompt.trim();
		this.template.recognitionKeywords =
			this.draft.recognitionKeywords.length > 0 ? this.draft.recognitionKeywords : [this.template.name];

		await this.plugin.saveSettings();
		this.onSaved();
		this.close();
	}
}

class ProviderDiagnosticsModal extends Modal {
	private providerLabel: string;
	private canAttemptTranscription: boolean;
	private items: ProviderDiagnosticItem[];

	constructor(app: App, providerLabel: string, canAttemptTranscription: boolean, items: ProviderDiagnosticItem[]) {
		super(app);
		this.providerLabel = providerLabel;
		this.canAttemptTranscription = canAttemptTranscription;
		this.items = items;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("echo-notes-provider-diagnostics-modal");
		this.titleEl.setText("转写配置自检");

		const summaryEl = contentEl.createDiv({ cls: "echo-notes-provider-diagnostics-summary" });
		renderStatusIndicator(summaryEl, {
			tone: this.canAttemptTranscription ? "success" : "failed",
			text: `${this.providerLabel}：${this.canAttemptTranscription ? "未发现阻塞性问题。" : "存在需要先处理的问题。"}`
		}, setIcon);

		const listEl = contentEl.createDiv({ cls: "echo-notes-provider-diagnostics-list" });
		for (const item of this.items) {
			const itemEl = listEl.createDiv({
				cls: `echo-notes-provider-diagnostics-item is-${item.severity}`
			});
			const headerEl = itemEl.createDiv({ cls: "echo-notes-provider-diagnostics-header" });
			const statusEl = headerEl.createSpan({ cls: "echo-notes-provider-diagnostics-badge" });
			renderStatusIndicator(statusEl, {
				tone: getDiagnosticStatusTone(item.severity),
				text: getDiagnosticSeverityLabel(item.severity)
			}, setIcon);
			headerEl.createSpan({ cls: "echo-notes-provider-diagnostics-title", text: item.title });
			itemEl.createDiv({ cls: "echo-notes-provider-diagnostics-detail", text: item.detail });
		}

		new Setting(contentEl).addButton((button) =>
			button
				.setButtonText("关闭")
				.setCta()
				.onClick(() => {
					this.close();
				})
		);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

function getDiagnosticSeverityLabel(severity: ProviderDiagnosticSeverity): string {
	switch (severity) {
		case "error":
			return "错误";
		case "warning":
			return "警告";
		case "info":
		default:
			return "提示";
	}
}

function getDiagnosticStatusTone(severity: ProviderDiagnosticSeverity): StatusIndicatorTone {
	return severity === "error" ? "failed" : severity === "warning" ? "warning" : "neutral";
}

const OPENCODE_GO_RESELECT_PLACEHOLDER_VALUE = "";

function formatOpenCodeGoModelDescription(
	option: OpenCodeGoAnalysisModelOption | undefined,
	en: boolean
): string {
	const parts: string[] = [
		en
			? "Lists 32 OpenCode Go text models marked in the official catalog as not using inputs for training. Model-specific retention rules apply."
			: "仅列出 32 款官方目录标明不将输入用于训练的 OpenCode Go 文本模型；留存策略以各模型官方说明为准。"
	];
	if (option?.requiresGlobalRegion) {
		parts.push(
			en
				? "Selected model may require a Global workspace region."
				: "当前模型可能需工作区启用 Global 区域。"
		);
	}
	if (option?.hasPeakMultiplier) {
		parts.push(
			en
				? "Peak weekday usage multipliers may apply."
				: "工作日峰时可能按倍率计入月度额度。"
		);
	}
	if (option?.limitedRegions) {
		parts.push(
			en
				? "Selected model has regional availability limits."
				: "当前模型存在地区可用性限制。"
		);
	}
	return parts.join(" ");
}

function validateBaseUrl(value: string): string | undefined {
	if (!value.trim()) {
		return "Base URL 不能为空。";
	}
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "::1"].includes(url.hostname)) {
			return "远程 Base URL 必须使用 HTTPS。";
		}
		return undefined;
	} catch {
		return "请输入完整的 URL，例如 https://api.example.com/v1。";
	}
}
