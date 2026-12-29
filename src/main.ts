import { RecordingCheckModal, TranscriptVersionsModal } from "./task-center/recording-check-modal";
import { currentMarkdown, scanRecordings, verifyReferences, type RecordingRow } from "./task-center/recording-scan";
import { formalBody, hasPendingEdits, qualityWarnings } from "./transcript/transcript-validation";
import { LOCAL_OPENAI_MOSS_MODEL } from "./settings/settings";
import { isEligibleLocalMlxEndpoint, normalizeLoopbackOrigin } from "./providers/local-mlx-jobs";
import { LocalRecordingQueue, readableFailure, savedProgress, planCompletion, type RunMode } from "./task-center/recording-completion";
import { readAudioDurationSeconds } from "./audio/bounded-duration";
import { createSiliconFlowBilling, describeSiliconFlowCost, SiliconFlowBillingError } from "./providers/siliconflow-billing-modal";
import {
	createLegacyGoogleConfigurationFingerprints,
	createTranscriptionConfigurationFingerprint
} from "./transcript/transcript-checkpoint";
import { readTranscriptFields, readTranscriptSourceReferences } from "./transcript/transcript-source-metadata";
import { MeetingWorkspaceService } from "./workspace/meeting-workspace-service";
import { ECHO_NOTES_MEETING_VIEW_TYPE, MeetingWorkspaceView } from "./workspace/meeting-workspace-view";
import {
	App,
	Editor,
	FileSystemAdapter,
	MarkdownView,
	Modal,
	Notice,
	Platform,
	Plugin,
	requestUrl,
	Setting,
	setIcon,
	TFile,
	type Hotkey,
	type MarkdownFileInfo
} from "obsidian";
import { createAnalysisProvider } from "./analysis/analysis-provider-registry";
import type { AnalysisInput, AnalysisProvider, AnalysisResult, ChunkedAnalysisProvider } from "./analysis/analysis-provider";
import { recoverRecordingSummary } from "./analysis/recording-summary-recovery";
import { getRecordingSummaryIssueMessage } from "./analysis/recording-summary";
import { analyzeChunkSequence } from "./analysis/analysis-chunked-service";
import { AnalysisService } from "./analysis/analysis-service";
import { readTranscriptRecordingSummary } from "./analysis/analysis-technical";
import { diagnoseAnalysisProviderSettings } from "./analysis/analysis-diagnostics";
import { splitAnalysisText, estimateAnalysisTextTokens } from "./analysis/analysis-chunking";
import {
	ANALYSIS_CHECKPOINT_MAX_CHUNKS,
	createAnalysisCheckpoint,
	createAnalysisCheckpointIdentity,
	prepareAnalysisCheckpointResult
} from "./analysis/analysis-checkpoint";
import {
	getAnalysisContextAroundAudioMatch,
	getDefaultAnalysisTemplate,
	getEnabledAnalysisTemplates,
	selectAnalysisTemplatesForSourceMarkdown
} from "./analysis/analysis-templates";
import { AudioFileService } from "./audio/audio-file-service";
import { CoreRecordingStorageAdapter } from "./audio/core-recording-storage-adapter";
import { RecordingStorageService } from "./audio/recording-storage-service";
import { formatRecordingSessionTiming } from "./audio/recording-session-timing";
import {
	DiagnosticStore
} from "./diagnostics/diagnostic-store";
import { createDiagnosticArchive, type DiagnosticExportContent } from "./diagnostics/diagnostic-export";
import {
	DiagnosticExportCompletedModal,
	DiagnosticExportModal,
	type DiagnosticExportCompletedActions,
	type DiagnosticExportOptions
} from "./diagnostics/diagnostic-export-modal";
import {
	getDiagnosticFolderRevealLabel,
	revealDiagnosticExportInFolder,
	type DiagnosticFolderRevealShell
} from "./diagnostics/diagnostic-folder-reveal";
import type { DiagnosticSession, DiagnosticTaskKind } from "./diagnostics/diagnostic-types";
import {
	ChunkedMediaRecorder,
	RealtimePcmCapture,
	REALTIME_RECORDING_EXTENSION,
	VaultRecordingSink,
	listAudioInputDevices,
	requestRealtimeMicrophone,
	type AudioInputDevice
} from "./audio/realtime-audio-capture";
import { isSupportedAudioFile } from "./audio/audio-detector";
import { formatSegmentTimeRange, formatSegmentTimestamp } from "./audio/audio-segmenter";
import { createAudioLinkFingerprints } from "./audio/audio-link-fingerprint";
import { parseAudioLinks, type AudioLinkMatch } from "./audio/audio-link-parser";
import { EditorService } from "./obsidian/editor-service";
import { LinkService } from "./obsidian/link-service";
import { TranscriptLinkService, getRecordingSummaryWriteResultMessage, type SourceAudioAnchor, type TranscriptLinkResult } from "./obsidian/transcript-link-service";
import { getMissingRealtimeLinkLines } from "./obsidian/realtime-link-insertion";
import {
	type GettingStartedGuideActions,
	type GettingStartedGuideSnapshot,
	type GettingStartedTaskSnapshot,
} from "./getting-started/getting-started-guide";
import {
	cloneGettingStartedHotkeys,
	findHotkeyAssignmentConflicts,
	saveHotkeyAssignments,
	validateGettingStartedHotkeys,
	type GettingStartedHotkeyId,
	type GettingStartedHotkeys,
	type HotkeyCommandAssignment
} from "./getting-started/getting-started-hotkeys";
import {
	getAvailableGettingStartedNotePath,
	selectNewGettingStartedAudio
} from "./getting-started/getting-started-files";
import { selectGettingStartedTranscript } from "./getting-started/getting-started-transcript-picker";
import { getTaskFailureNotice } from "./task-center/task-center-copy";
import { clearStatusIndicator, renderStatusIndicator } from "./ui/status-indicator";
import {
	acknowledgeFirstGettingStartedChapter,
	acknowledgeShortcutGettingStartedChapter,
	beginFirstGettingStartedPractice,
	beginFirstGettingStartedTranscription,
	beginShortcutGettingStartedPractice,
	cancelGettingStartedReview,
	cancelFirstGettingStartedRecording,
	cancelFirstGettingStartedTranscription,
	canSkipGettingStartedChapter,
	confirmGettingStartedHotkeys,
	confirmGettingStartedRecorder,
	dismissGettingStarted,
	getCurrentGettingStartedChapter,
	getGettingStartedActiveAudioPath,
	getGettingStartedActiveTranscriptPath,
	getGettingStartedExperienceNotePath,
	getGettingStartedFailureTaskId,
	getFirstIncompleteGettingStartedStep,
	getGettingStartedMemorySourcePath,
	getGettingStartedPracticeStage,
	getGettingStartedProgress,
	getGettingStartedTrackedPaths,
	markGettingStartedShown,
	markGettingStartedTaskRunning,
	recordFirstGettingStartedAudio,
	recordGettingStartedAnalysis,
	recordGettingStartedFailure,
	recordGettingStartedMemory,
	recordGettingStartedTranscription,
	recordShortcutGettingStartedAudio,
	removeGettingStartedPath,
	selectGettingStartedMemorySource,
	shouldAutoOpenGettingStarted,
	shouldStartGettingStartedOnOpen,
	skipGettingStartedChapter,
	startGettingStartedReview,
	startGettingStarted,
	updateGettingStartedPath,
	waitForShortcutGettingStartedTranscription,
	type GettingStartedFailureKind,
	type GettingStartedReadiness
} from "./getting-started/getting-started-state";
import { MemoryInitializationModal } from "./memory/memory-initialization-modal";
import { MemoryContextModal } from "./memory/memory-context-modal";
import { MemoryRelationModal } from "./memory/memory-relation-modal";
import { MemoryReviewModal } from "./memory/memory-review-modal";
import { TranscriptionEnhancementManagerModal } from "./memory/memory-transcription-enhancement-modal";
import { TranscriptionEnhancementPreviewModal } from "./memory/memory-transcription-enhancement-preview-modal";
import { TranscriptionEnhancementDocumentError } from "./memory/memory-transcription-enhancement";
import {
	MemoryCenterModal,
	MemoryCenterView,
	type MemoryCenterCallbacks,
	type MemoryCenterTab
} from "./memory/memory-center-modal";
import { MemoryRelationSuggestionModal } from "./memory/memory-relation-suggestion-modal";
import { MemoryService, type MemoryInboxContext } from "./memory/memory-service";
import type {
	MemoryControlCenterActionId,
	MemoryControlCenterSummary,
	MemoryReviewUpdate
} from "./memory/memory-types";
import { diagnoseMemoryProviderSettings } from "./memory/memory-provider";
import { parseMemoryCandidate } from "./memory/memory-output";
import { shouldSkipAutomationForPrivateNote } from "./privacy/note-privacy";
import { isMeetingSenseTranscript } from "./privacy/meetingsense";
import { createTranscriptionProvider } from "./providers/provider-registry";
import { isAliyunUpgradeModel } from "./providers/aliyun-model-upgrade";
import { ALIYUN_UPGRADE_CONFIG_CHANGED, AliyunModelUpgradeModal, type AliyunUpgradeDecision } from "./ui/aliyun-model-upgrade-modal";
import { createDualModelProofreadingSession, validateDualModelConfiguration } from "./proofreading/proofreading";
import { requestIndependentProofreading } from "./proofreading/proofreading-provider";
import { ProofreadingReviewModal } from "./proofreading/proofreading-review-modal";
import {
	SILICONFLOW_SENSEVOICE_MODEL_ID,
	isSiliconFlowUpgradeModel,
	SILICONFLOW_TRANSCRIPTION_MODEL_OPTIONS,
	SILICONFLOW_UPGRADE_RECOMMENDED_MODEL_ID
} from "./providers/siliconflow-model-catalog";
import { siliconFlowPriceLabel } from "./providers/siliconflow-pricing";
import {
	shouldPromptSiliconFlowUpgrade,
	type SiliconFlowUpgradeDecision
} from "./providers/siliconflow-model-upgrade-policy";
import {
	cancelAliyunFiletransTask,
	queryAliyunFiletransTask,
	type AliyunHttpRequester
} from "./providers/aliyun-filetrans-client";
import { formatLocalProgress, mergeLocalCheckpoint, LOCAL_TRANSCRIPT_SAVE_STAGE } from "./providers/local-task-lifecycle";
import { diagnoseTranscriptionProviderSettings } from "./providers/provider-diagnostics";
import {
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
	formatGoogleTranscribeControlledErrorMessage,
	formatGoogleTranscribeQualityWarnings,
	getGoogleTranscribeControlledErrorMessage,
	inferGoogleFailureKindFromCode,
	isControlledGoogleTranscribeErrorMessage,
	mergeGoogleTranscribeQualitySummaries,
	sanitizeGoogleTranscribeErrorDetails,
	sanitizeGoogleTranscribeQualitySummary,
	shouldStopBatchOnTranscriptionError,
	shouldWriteFailedTranscript,
	TranscriptionError,
	type GoogleTranscribeErrorDetails,
	type TranscriptionResult,
	type StreamingTranscriptionState,
	type TranscriptionEnhancementSnapshot,
	type TranscriptionProgress,
	type RemoteTranscriptionTaskResume,
	type LocalTranscriptionTaskResume,
	type TranscriptionSegment
} from "./providers/transcription-provider";
import {
	AgentPlanRealtimeSession,
	type AgentPlanRealtimeSessionResult
} from "./providers/volcengine-agentplan-realtime-session";
import { normalizeAgentPlanError } from "./providers/volcengine-agentplan-client";
import { loadAgentPlanSocketFactory } from "./providers/volcengine-agentplan-socket";
import {
	LocalAsrAcquireError,
	LocalAsrLifecycleManager,
	createAppLocalStorageStore,
	createDesktopCommandRunner,
	createLocalAsrProbe,
	defaultLocalAsrReadinessUrl,
	readLocalAsrProfile,
	validateLocalAsrLifecycleForEnable,
	type LocalAsrLeaseOutcome
} from "./local-asr";
import {
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	getGoogleTranscribeModelOption,
	getGoogleTranscribeModelPolicy
} from "./providers/gemini-model-catalog";
import {
	ALIYUN_FILETRANS_MODEL,
	ALIYUN_FILETRANS_V30_MODEL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	cloneHotkey,
	isAliyunFiletransModel,
	isGoogleTranscribeModelId,
	formatHotkey,
	getSelectedTranscriptionConfig,
	groupAnalysisTemplatesByCategory,
	isRemovedAnalysisProviderId,
	normalizeEchoNotesSettings,
	requiresOpenCodeGoModelReselection,
	type AnalysisTemplateConfig,
	type EchoNotesHotkeySetting,
	type EchoNotesSettings,
	type TranscriptionProviderId
} from "./settings/settings";
import {
	GOOGLE_TRANSCRIBE_GUARD_NOTICES,
	areGeminiAnalysisSnapshotsEqual,
	canRetryWithGoogleGuard,
	captureGeminiTranscribeRequest,
	getGoogleTranscribeAutoSkipMessage,
	isValidGoogleTranscribeConfig,
	requiresPerFileUploadConfirmation,
	type GeminiTranscribeRequest
} from "./security/gemini-transcribe-guard";
import {
	GoogleUploadReminderStore,
	type GoogleUploadReminderResetResult,
	type GoogleUploadReminderStatus
} from "./security/gemini-upload-reminder";
import { getSanitizedErrorMessage, sanitizeLogValue } from "./security/redaction";
import { redactAnalysisInputText } from "./security/content-redaction";
import {
	getAnalysisApiKeySecretId,
	getMemoryApiKeySecretId,
	getRemovedAnalysisApiKeySecretId,
	getTranscriptionApiKeySecretId,
	preserveUnboundTranscriptionKey,
	readMeetingSenseCredential,
	writeMeetingSenseCredential,
	migrateLegacySecret,
	migrateSecretIfTargetEmpty
} from "./security/provider-secrets";
import {
	buildTranscriptionUploadPreview,
	getTranscriptionUploadConfirmCopy,
	type UploadPreviewAudioFile
} from "./security/upload-preview";
import {
	EchoNotesSettingTab,
	type EchoNotesSettingsDestination,
	type EchoNotesSettingsNavigationOptions
} from "./settings/settings-tab";
import {
	createTaskCenterState,
	createTaskId,
	markInterruptedTasks,
	TaskCenterStore,
	type EchoNotesTask,
	type EchoNotesTaskRecovery,
	type EchoNotesTaskRetry
} from "./task-center/task-center-store";
import { ECHO_NOTES_TASK_CENTER_VIEW_TYPE, EchoNotesTaskCenterView } from "./task-center/task-center-view";
import {
	markTranscriptAnalysisDone,
	markTranscriptAnalysisFailed,
	markTranscriptAnalysisPending
} from "./transcript/transcript-analysis-metadata";
import { createTranscriptionCheckpointIdentity } from "./transcript/transcript-checkpoint";
import { TranscriptService } from "./transcript/transcript-service";
import {
	captureMeetingSenseRequest, finishArchivedMeetingSenseSave, publishMeetingSenseTranscript, type MeetingSenseRequest
} from "./transcript/meetingsense-workflow";
import { extractTranscriptAnalyses, extractTranscriptText } from "./analysis/analysis-output";
import { FileService } from "./obsidian/file-service";

const LEGACY_API_KEY_SECRET_ID = "echo-notes-api-key";
const LEGACY_ANALYSIS_API_KEY_SECRET_ID = "echo-notes-analysis-api-key";
const AUDIO_RECORDER_PLUGIN_ID = "audio-recorder";
const AUDIO_RECORDER_START_COMMAND_ID = "audio-recorder:start";
const AUDIO_RECORDER_STOP_COMMAND_ID = "audio-recorder:stop";
const LOCAL_CANCELLATION_CONFIRMATION_MS = 2 * 60 * 1000;

interface LocalCancellationConfirmation {
	task: LocalTranscriptionTaskResume;
	deadline: number;
	nextDelayMs: number;
	timer?: number;
	deadlineTimer?: number;
}

const ECHO_NOTES_COMMAND_IDS = [
	"open-meeting-center",
	"open-project-workspace",
	"start-official-audio-recorder",
	"stop-official-audio-recorder",
	"open-task-center",
	"open-getting-started",
	"check-recordings-in-current-note",
	"transcribe-selected-audio",
	"transcribe-all-audio-files-in-current-note",
	"start-realtime-transcription",
	"stop-realtime-transcription",
	"open-active-realtime-transcript",
	"analyze-current-transcript-with-template",
	"open-memory-control-center",
	"initialize-echo-memory",
	"extract-memory-from-current-transcript",
	"review-current-memory-candidate",
	"open-memory-inbox",
	"manage-current-memory-relations",
	"suggest-current-memory-relations",
	"manage-transcription-enhancement",
	"generate-transcription-term-candidates",
	"open-echo-memory-home",
	"open-echo-memory-timeline",
	"create-personal-agent-context-package",
	"rebuild-memory-profiles",
	"export-diagnostic-package"
];

interface ProcessAudioResult {
	transcriptFile: TFile;
	intranet?: boolean;
	analysisEligible: boolean;
	analysisBlockedByConfirmation?: boolean;
	diagnosticChainId: string;
	stopBatchReason?: string;
}

interface TranscriptionUpgradeContext {
	billing?: ReturnType<typeof createSiliconFlowBilling>;
	decided?: boolean;
	config?: EchoNotesSettings["offlineTranscription"];
	cancelled?: boolean;
	stopBatchReason?: string;
}

interface ProcessAudioOptions {
	meetingSense?: MeetingSenseRequest;
	geminiTranscribe?: GeminiTranscribeRequest;
	checkMeetingSources?: () => Promise<boolean>;
	auxiliaryOnly?: string;
	queuedToken?: EchoNotesTask["queuedLocal"];
	templateIds?: string[];
	checkBeforeStart?: () => Promise<boolean>;
	onTranscriptFileReady?: (transcriptFile: TFile, final: boolean) => Promise<TranscriptLinkResult | void> | TranscriptLinkResult | void;
	allowUploadConfirmation?: boolean;
	audioLinkPath?: string;
	forceTranscription?: boolean;
	diagnosticChainId?: string;
	diagnosticRetryOfSessionId?: string;
	resumeRemoteTask?: RemoteTranscriptionTaskResume;
	resumeLocalTask?: LocalTranscriptionTaskResume;
	modelUpgrade?: TranscriptionUpgradeContext;
}

interface InternalPlugin {
	enabled?: boolean;
	enable?: (save?: boolean) => Promise<void> | void;
	disable?: (save?: boolean) => Promise<void> | void;
}

interface InternalPlugins {
	plugins?: Record<string, InternalPlugin>;
	getPluginById?: (id: string) => InternalPlugin | null | undefined;
	getEnabledPluginById?: (id: string) => InternalPlugin | null | undefined;
	enablePlugin?: (id: string) => Promise<void> | void;
	disablePlugin?: (id: string) => Promise<void> | void;
	setEnable?: (id: string, enabled: boolean) => Promise<void> | void;
}

interface ObsidianHotkeyManager {
	getHotkeys?: (commandId: string) => Hotkey[] | undefined;
	getDefaultHotkeys?: (commandId: string) => Hotkey[] | undefined;
	setHotkeys?: (commandId: string, hotkeys: Hotkey[]) => void;
	save?: () => Promise<void> | void;
}

interface ObsidianCommandDefinition {
	id?: string;
	name?: string;
}

interface ObsidianCommands {
	commands?: Record<string, ObsidianCommandDefinition>;
	executeCommandById?: (commandId: string) => boolean;
}

interface ObsidianSettingsTabDefinition {
	id?: string;
	name?: string;
}

interface AppWithInternals {
	internalPlugins?: InternalPlugins;
	hotkeyManager?: ObsidianHotkeyManager;
	commands?: ObsidianCommands;
	setting?: {
		open?: () => void;
		close?: () => void;
		openTabById?: (id: string) => Promise<void> | void;
		tabs?: ObsidianSettingsTabDefinition[];
	};
}

interface ActiveRealtimeRecording {
	catalogRecordingId?: string;
	audioFile: TFile;
	sourceNote: TFile;
	transcriptFile: TFile;
	transcriptService: TranscriptService;
	provider: string;
	model: string;
	mediaStream: MediaStream;
	mediaRecorder: ChunkedMediaRecorder;
	pcmCapture: RealtimePcmCapture;
	agentPlanSession: AgentPlanRealtimeSession;
	startedAt: number;
	startedMonotonic: number;
	streamingState: StreamingTranscriptionState;
	asrError?: Error;
	stopping: boolean;
	writeTimer?: number;
	writeQueue: Promise<void>;
	taskId: string;
	diagnosticSessionId: string;
	diagnosticChainId: string;
}

interface ActiveMemoryTask {
	controller: AbortController;
	promise: Promise<void>;
	diagnosticSessionId: string;
}

type TranscriptionSuspensionKind = "paused" | "cancelled" | "unloading";

class TranscriptionSuspendedError extends Error {
	readonly kind: TranscriptionSuspensionKind;

	constructor(kind: TranscriptionSuspensionKind, message: string) {
		super(message);
		this.name = "TranscriptionSuspendedError";
		this.kind = kind;
	}
}

export default class EchoNotesPlugin extends Plugin {
	settings: EchoNotesSettings = normalizeEchoNotesSettings(undefined);
	meetingWorkspace!: MeetingWorkspaceService;

	private audioFileService: AudioFileService;
	private transcriptService: TranscriptService;
	private linkService: LinkService;
	private transcriptLinkService: TranscriptLinkService;
	private analysisService: AnalysisService;
	private memoryService: MemoryService;
	private diagnostics = new DiagnosticStore();
	private diagnosticFiles: FileService;
	private taskCenter = new TaskCenterStore();
	private readonly localQueue = new LocalRecordingQueue();
	private editorService = new EditorService();
	private processingAudio = new Map<string, Promise<ProcessAudioResult | null>>();
	private readonly meetingSenseRequests = new Map<string, MeetingSenseRequest>();
	private geminiRequests?: Map<string, GeminiTranscribeRequest>;
	private googleUploadReminderStore?: GoogleUploadReminderStore;
	private activeUploadConfirmModals?: Set<TranscriptionUploadConfirmModal>;
	private lastGoogleAutoSkipNoticeAt = 0;
	private siliconFlowUpgradePending: Promise<SiliconFlowUpgradeDecision | null> | null = null;
	private siliconFlowUpgradeModal: SiliconFlowModelUpgradeModal | null = null;
	private siliconFlowUpgradeRollback: (() => void) | null = null;
	private aliyunUpgradePending: { config: EchoNotesSettings["offlineTranscription"]; result: Promise<AliyunUpgradeDecision | null> } | null = null;
	private aliyunUpgradeModal: AliyunModelUpgradeModal | null = null;
	private aliyunUpgradeRollback: (() => void) | null = null;
	private activeTranscriptionControllers = new Map<string, AbortController>();
	private localCancellationRequests?: Map<string, Promise<boolean>>;
	private localCancellationConfirmations?: Map<string, LocalCancellationConfirmation>;
	private localCleanupRequests?: Map<string, Promise<void>>;
	private processingAnalyses = new Map<string, Promise<boolean>>();
	private analysisSummaryRounds = new Map<TFile, ReadonlySet<string>>();
	private activeMemoryTasks = new Map<string, ActiveMemoryTask>();
	private mutatingFiles = new Set<string>();
	private markdownDebounceTimers = new Map<string, number>();
	private processedMarkdownAudioLinks = new Set<string>();
	private realtimeAudioPaths = new Set<string>();
	private recordingStorage!: RecordingStorageService;
	private coreRecordingStorageAdapter: CoreRecordingStorageAdapter | null = null;
	private realtimeStarting = false;
	private realtimeUnloading = false;
	private realtimeStartingStream: MediaStream | null = null;
	private audioInputDevices: AudioInputDevice[] = [];
	private activeRealtimeRecording: ActiveRealtimeRecording | null = null;
	private realtimeRibbonEl: HTMLElement | null = null;
	private realtimeStatusEl: HTMLElement | null = null;
	private realtimeStatusTimer: number | null = null;
	private persistentStateTimer: number | null = null;
	private persistenceQueue: Promise<void> = Promise.resolve();
	private unsubscribeTaskCenterPersistence: (() => void) | null = null;
	private unsubscribeDiagnosticsPersistence: (() => void) | null = null;
	private settingTab: EchoNotesSettingTab | null = null;
	private settingsListeners = new Set<() => void>();
	private gettingStartedListeners = new Set<() => void>();
	private gettingStartedNativeSettingsTimer: number | null = null;
	private gettingStartedKnownAudioPaths = new Set<string>();
	private loadedAt = Date.now();
	private unloading = false;
	private localAsrLifecycle: LocalAsrLifecycleManager | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.meetingWorkspace = new MeetingWorkspaceService(this.app, () => this.settings, () => this.saveSettings());
		this.refreshServices();
		this.localAsrLifecycle = new LocalAsrLifecycleManager({
			probe: createLocalAsrProbe(),
			runCommand: createDesktopCommandRunner(),
			clock: { now: () => Date.now() },
			timers: {
				setTimeout: (handler, delayMs) => window.setTimeout(handler, delayMs),
				clearTimeout: (handle) => window.clearTimeout(handle as number)
			}
		});
		this.diagnosticFiles = new FileService(this.app);
		this.recordingStorage = new RecordingStorageService(this.app, (path) => this.diagnosticFiles.ensureFolder(path));
		this.coreRecordingStorageAdapter = new CoreRecordingStorageAdapter({
			app: this.app,
			storage: this.recordingStorage,
			getSettings: () => this.settings.recordingStorage,
			getRecorder: () => this.getInternalPlugins()?.getEnabledPluginById?.(AUDIO_RECORDER_PLUGIN_ID),
			getView: () => this.app.workspace.getActiveViewOfType(MarkdownView),
			notify: (message) => { new Notice(message); },
			onSessionStart: async (startedAt) => (await this.meetingWorkspace.recordingStarted(startedAt)).id,
			onSessionSaved: async (id, file, timing) => {
				if (id) await this.meetingWorkspace.recordingSaved(id, file.path, timing?.endedAt, timing?.durationMs);
				else await this.meetingWorkspace.ensureAudio(file.path, file.basename);
			},
			onSessionInterrupted: async (id) => { await this.meetingWorkspace.catalog.setRecordingState(id, "interrupted"); }
		});
		this.diagnostics.restore(this.settings.diagnosticState);
		this.unsubscribeTaskCenterPersistence = this.taskCenter.subscribe(() => {
			this.schedulePersistentState();
		});
		this.unsubscribeDiagnosticsPersistence = this.diagnostics.subscribe(() => this.schedulePersistentState());
		this.diagnostics.markInterruptedSessions();
		this.restoreTaskCenter();
		this.settingTab = new EchoNotesSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);
		this.registerView(ECHO_NOTES_TASK_CENTER_VIEW_TYPE, (leaf) => new EchoNotesTaskCenterView(leaf, this));
		this.registerView(ECHO_NOTES_MEETING_VIEW_TYPE, (leaf) => new MeetingWorkspaceView(leaf, this, this.meetingWorkspace));
		this.addRibbonIcon("calendar-days", "打开会议中心", () => { void this.activateMeetingWorkspace(); });
		this.realtimeRibbonEl = this.addRibbonIcon("audio-lines", "开始 Echo Notes 实时转写", () => {
			if (this.activeRealtimeRecording) {
				void this.stopRealtimeTranscription();
			} else {
				void this.startRealtimeTranscription();
			}
		});
		this.realtimeRibbonEl.addClass("echo-notes-realtime-ribbon");
		this.addRibbonIcon("list-checks", "Echo Notes 任务中心", () => {
			void this.activateTaskCenterView();
		});
		this.addRibbonIcon("brain", "打开记忆中心", () => {
			void this.openMemoryCenter();
		});
		this.realtimeStatusEl = this.addStatusBarItem();
		this.realtimeStatusEl.addClass("echo-notes-realtime-status");
		this.realtimeStatusEl.addEventListener("click", () => {
			if (this.activeRealtimeRecording) {
				void this.stopRealtimeTranscription();
			}
		});
		this.updateRealtimeUi();
		this.registerCommands();
		this.registerEditorContextMenu();
		this.registerTranscriptStatus();
		this.registerAutomation();
		this.app.workspace.onLayoutReady(() => {
			this.meetingWorkspace.start();
			this.coreRecordingStorageAdapter?.refresh();
			this.registerInterval(window.setInterval(() => this.coreRecordingStorageAdapter?.refresh(), 1000));
			this.registerGettingStartedFileEvents();
			void (async () => {
				await this.ensureOfficialAudioRecorderEnabled();
				await this.resumeRestoredRemoteTranscriptionTasks();
				try {
					await this.reconcileGettingStartedFiles();
				} catch (error) {
					this.log("恢复新人旅程文件状态失败", error);
				}
				await this.maybeOpenGettingStartedGuide();
			})();
		});
	}

	onunload(): void {
		this.unloading = true;
		this.meetingWorkspace?.dispose();
		this.analysisSummaryRounds.clear();
		for (const taskId of this.localCancellationConfirmations?.keys() ?? []) {
			this.stopLocalCancellationConfirmation(taskId);
		}
		this.realtimeUnloading = true;
		this.siliconFlowUpgradeRollback?.();
		this.siliconFlowUpgradeRollback = null;
		this.siliconFlowUpgradeModal?.abort();
		this.siliconFlowUpgradeModal = null;
		this.aliyunUpgradeRollback?.();
		this.aliyunUpgradeRollback = null;
		this.aliyunUpgradeModal?.abort();
		this.aliyunUpgradeModal = null;
		for (const modal of this.activeUploadConfirmModals ?? []) {
			modal.close();
		}
		this.activeUploadConfirmModals?.clear();
		this.geminiRequests?.clear();
		this.realtimeStartingStream?.getTracks().forEach((track) => track.stop());
		this.coreRecordingStorageAdapter?.dispose();
		if (this.persistentStateTimer !== null) {
			window.clearTimeout(this.persistentStateTimer);
			this.persistentStateTimer = null;
		}
		void this.persistPersistentState().catch((error) => {
			this.log("持久化 Task Center 状态失败", error);
		});
		this.unsubscribeTaskCenterPersistence?.();
		this.unsubscribeTaskCenterPersistence = null;
		this.unsubscribeDiagnosticsPersistence?.();
		this.unsubscribeDiagnosticsPersistence = null;
		this.settingTab?.closeSettingsGuide();
		if (this.gettingStartedNativeSettingsTimer !== null) {
			window.clearInterval(this.gettingStartedNativeSettingsTimer);
			this.gettingStartedNativeSettingsTimer = null;
		}
		this.settingsListeners.clear();
		this.gettingStartedListeners.clear();
		for (const timer of this.markdownDebounceTimers.values()) {
			window.clearTimeout(timer);
		}
		this.markdownDebounceTimers.clear();
		if (this.realtimeStatusTimer !== null) {
			window.clearInterval(this.realtimeStatusTimer);
		}
		if (this.activeRealtimeRecording) {
			this.activeRealtimeRecording.agentPlanSession.abort("Echo Notes 插件已停用。");
			void this.stopRealtimeTranscription();
		}
		for (const controller of this.activeTranscriptionControllers.values()) {
			controller.abort(new TranscriptionSuspendedError("unloading", "Echo Notes 插件已停用，本地轮询已停止。"));
		}
		this.activeTranscriptionControllers.clear();
		for (const task of this.activeMemoryTasks.values()) {
			task.controller.abort(new Error("Echo Notes 插件已停用。"));
		}
		this.activeMemoryTasks.clear();
		const localAsrLifecycle = this.localAsrLifecycle;
		if (localAsrLifecycle) {
			this.localAsrLifecycle = null;
			void localAsrLifecycle.dispose().catch((error) => {
				this.log("本地 ASR 服务生命周期卸载清理失败", error);
			});
		}
	}

	async loadSettings(): Promise<void> {
		const loadedSettings = await this.loadData() as Record<string, unknown> | null;
		this.settings = normalizeEchoNotesSettings(loadedSettings);
		const shouldPersistSettingsMigration =
			Boolean(loadedSettings) &&
			(this.settings.apiKey !== undefined || JSON.stringify(loadedSettings) !== JSON.stringify(this.settings));
		await this.migrateApiKeyToSecretStorage();
		this.migrateRemovedAnalysisProviderApiKey(loadedSettings);
		await this.migrateAnalysisApiKeyToSecretStorage();
		if (shouldPersistSettingsMigration) {
			await this.saveData(this.settings);
		}
	}

	async saveSettings(): Promise<void> {
		this.capturePersistentRuntimeState();
		this.settings = normalizeEchoNotesSettings(this.settings);
		delete this.settings.apiKey;
		delete this.settings.analysisApiKey;
		delete this.settings.memoryApiKey;
		await this.meetingWorkspace?.reconfigure();
		await this.enqueueSettingsWrite();
		this.refreshServices();
		this.coreRecordingStorageAdapter?.refresh();
		this.updateRealtimeUi();
		this.notifySettingsChanged();
		this.notifyGettingStartedChanged();
	}

	refreshRegisteredCommands(): void {
		this.registerCommands();
	}

	async activateTaskCenterView(options: { revealGettingStarted?: boolean } = {}): Promise<void> {
		const existingLeaf = this.app.workspace.getLeavesOfType(ECHO_NOTES_TASK_CENTER_VIEW_TYPE)[0];
		const leaf = existingLeaf ?? this.app.workspace.getRightLeaf(false);
		if (!leaf) {
			new Notice("无法打开 Echo Notes Task Center。");
			return;
		}

		if (!existingLeaf) {
			await leaf.setViewState({ type: ECHO_NOTES_TASK_CENTER_VIEW_TYPE, active: true });
		}
		await this.app.workspace.revealLeaf(leaf);
		if (options.revealGettingStarted && leaf.view instanceof EchoNotesTaskCenterView) {
			leaf.view.revealGettingStarted();
		}
	}

	async activateMeetingWorkspace(mode?: "reader" | "projects"): Promise<void> {
		if (mode) {
			this.settings.meetingWorkspaceMode = mode;
			await this.saveSettings();
		}
		const existing = this.app.workspace.getLeavesOfType(ECHO_NOTES_MEETING_VIEW_TYPE)[0];
		const leaf = existing ?? this.app.workspace.getLeaf(true);
		if (!existing) await leaf.setViewState({ type: ECHO_NOTES_MEETING_VIEW_TYPE, active: true });
		await this.app.workspace.revealLeaf(leaf);
		if (mode && leaf.view instanceof MeetingWorkspaceView) leaf.view.setMode(mode);
	}

	getTaskCenterTasks(): EchoNotesTask[] {
		return this.taskCenter.getTasks();
	}

	/**
	 * Strictly look up a uniquely bound diagnostic session by exact ID without cloning the full store.
	 * Returns undefined if 0 or >1 sessions share the ID, preventing ambiguous or cross-task attribution.
	 */
	getDiagnosticSessionById(sessionId: string | undefined): DiagnosticSession | undefined {
		if (!sessionId) {
			return undefined;
		}
		let matched: DiagnosticSession | undefined;
		for (const session of this.diagnostics.state.sessions) {
			if (session.id !== sessionId) {
				continue;
			}
			if (matched) {
				return undefined;
			}
			matched = session;
		}
		return matched;
	}

	subscribeTaskCenter(listener: () => void): () => void {
		return this.taskCenter.subscribe(listener);
	}

	openDiagnosticExport(task?: EchoNotesTask): void {
		new DiagnosticExportModal(this.app, (options) => this.exportDiagnosticPackage(options, task)).open();
	}

	async clearDiagnosticRecords(): Promise<void> {
		this.diagnostics.clear();
		await this.persistPersistentState();
		new Notice("已清空插件内保存的诊断记录；此前生成的 zip 不会被删除。");
	}

	setDiagnosticRetentionEnabled(enabled: boolean): void {
		this.diagnostics.setEnabled(enabled);
	}

	isDiagnosticRetentionEnabled(): boolean {
		return this.diagnostics.isEnabled();
	}

	private async exportDiagnosticPackage(options: DiagnosticExportOptions, task?: EchoNotesTask): Promise<void> {
		try {
			const allTasks = this.taskCenter.getTasks();
			const chainId = task?.diagnosticChainId;
			const selectedTasks = chainId
				? allTasks.filter((item) => item.diagnosticChainId === chainId)
				: task ? [task] : allTasks;
			const sessions = this.diagnostics.getState().sessions.filter((session) =>
				chainId ? session.chainId === chainId : task?.diagnosticSessionId ? session.id === task.diagnosticSessionId : true
			);
			const content = await this.collectDiagnosticExportContent(options, selectedTasks);
			const appVersion = (this.app as unknown as { version?: unknown }).version;
			const archive = createDiagnosticArchive({
				pluginVersion: this.manifest.version,
				obsidianVersion: typeof appVersion === "string" ? appVersion : undefined,
				platform: Platform.isMobile ? "mobile" : "desktop",
				applicationLanguage: navigator.language || "unknown",
				sessions,
				tasks: selectedTasks.map((item) => ({
					id: item.provider === "meetingsense" || item.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID
						? item.diagnosticSessionId ?? item.provider
						: item.id,
					kind: item.kind,
					status: item.status,
					provider: item.provider,
					model: item.model,
					traceId: item.traceId,
					diagnosticSessionId: item.diagnosticSessionId,
					diagnosticChainId: item.diagnosticChainId,
					error: item.error
				})),
				content
			});
			const directory = "Echo Notes/诊断包";
			await this.diagnosticFiles.ensureFolder(directory);
			const path = `${directory}/${archive.fileName}`;
			await this.app.vault.createBinary(path, Uint8Array.from(archive.bytes).buffer);
			new DiagnosticExportCompletedModal(this.app, path, this.getDiagnosticFolderRevealActions(path)).open();
		} catch (error) {
			const message = getSanitizedErrorMessage(error);
			new Notice(`导出诊断包失败：${message}`);
			throw error;
		}
	}

	private getDiagnosticFolderRevealActions(vaultPath: string): DiagnosticExportCompletedActions {
		if (!Platform.isDesktopApp || !(this.app.vault.adapter instanceof FileSystemAdapter)) {
			return {};
		}
		const shell = getDesktopElectronShell();
		if (!shell) {
			return {};
		}
		const adapter = this.app.vault.adapter;
		return {
			revealLabel: getDiagnosticFolderRevealLabel(getDesktopRuntimePlatform()),
			onRevealInFolder: () => revealDiagnosticExportInFolder({ shell, adapter, vaultPath })
		};
	}

	private async collectDiagnosticExportContent(
		options: DiagnosticExportOptions,
		tasks: readonly EchoNotesTask[]
	): Promise<DiagnosticExportContent | undefined> {
		const result: DiagnosticExportContent = {};
		const transcriptPaths = uniquePaths(tasks.filter((task) => task.kind === "transcription").map((task) => task.outputPath));
		const analysisPaths = uniquePaths(tasks.filter((task) => task.kind === "analysis").map((task) => task.outputPath));
		const memoryPaths = uniquePaths(tasks.filter((task) => task.kind === "memory").map((task) => task.outputPath));
		if (options.includeTranscript) {
			const blocks = await this.readDiagnosticTextFiles(transcriptPaths, (content) => extractTranscriptText(content));
			if (blocks.length > 0) {
				result.transcript = blocks.map((block, index) => `## 转写正文 ${index + 1}\n\n${block}`).join("\n\n");
			}
		}
		if (options.includeAnalyses) {
			const blocks = await this.readDiagnosticTextFiles(uniquePaths([...transcriptPaths, ...analysisPaths]), (content) =>
				extractTranscriptAnalyses(content).map((analysis) => analysis.markdown).join("\n\n")
			);
			if (blocks.length > 0) {
				result.analyses = blocks.map((block, index) => `## AI 分析 ${index + 1}\n\n${block}`).join("\n\n");
			}
		}
		if (options.includeMemoryCandidate) {
			const candidates: unknown[] = [];
			for (const path of memoryPaths) {
				const file = this.app.vault.getAbstractFileByPath(path);
				if (!(file instanceof TFile)) {
					continue;
				}
				const candidate = parseMemoryCandidate(await this.app.vault.cachedRead(file));
				candidates.push({
					provider: candidate.provider,
					model: candidate.model,
					createdAt: candidate.createdAt,
					rejectedAssertionCount: candidate.rejectedAssertionCount,
					assertions: candidate.assertions.map(({ sourcePath: _sourcePath, ...assertion }) => assertion)
				});
			}
			if (candidates.length > 0) {
				result.memoryCandidate = JSON.stringify(candidates, null, 2);
			}
		}
		const selectedBytes = new TextEncoder().encode(Object.values(result).join("\n")).byteLength;
		if (selectedBytes > 10 * 1024 * 1024) {
			throw new Error("所选可选内容超过 10 MB，请减少勾选内容后重试。");
		}
		return Object.keys(result).length > 0 ? result : undefined;
	}

	private async readDiagnosticTextFiles(paths: readonly string[], extract: (content: string) => string): Promise<string[]> {
		const blocks: string[] = [];
		for (const path of paths) {
			const file = this.app.vault.getAbstractFileByPath(path);
			if (!(file instanceof TFile)) {
				continue;
			}
			const content = await this.app.vault.read(file);
			if (isMeetingSenseTranscript(content)) continue;
			const value = extract(content).trim();
			if (value) {
				blocks.push(value);
			}
		}
		return blocks;
	}

	private startDiagnosticSession(
		kind: DiagnosticTaskKind,
		chainId?: string,
		retryOfSessionId?: string
	): DiagnosticSession {
		const session = this.diagnostics.startSession({ kind, chainId, retryOfSessionId });
		if (this.diagnostics.isEnabled()) {
			this.diagnostics.record(session.id, "environment", "host-environment", {
				pluginVersion: this.manifest.version,
				platform: Platform.isMobile ? "mobile" : "desktop",
				applicationLanguage: navigator.language || "unknown"
			});
		}
		return session;
	}

	private recordTranscriptionDiagnosticProgress(sessionId: string, progress: TranscriptionProgress): void {
		if (progress.type === "local-asr-progress") {
			this.diagnostics.record(sessionId, "progress", "local-asr-progress", { ...progress });
			return;
		}
		if (progress.type === "whole-audio-request-started") {
			this.diagnostics.record(sessionId, "request", "whole-audio-request", {
				attempt: progress.attempt,
				totalAttempts: progress.totalAttempts,
				audioBytes: progress.audioBytes
			});
			return;
		}
		if (progress.type === "streaming-result") {
			this.diagnostics.record(sessionId, "progress", "streaming-result", {
				processedSeconds: Math.round(progress.processedSeconds),
				totalSeconds: Math.round(progress.totalSeconds),
				utteranceCount: progress.utterances?.length ?? 0,
				traceId: progress.traceId
			});
			return;
		}
		if (progress.type === "filetrans-upload-started" || progress.type === "filetrans-upload-completed") {
			this.diagnostics.record(sessionId, "lifecycle", progress.type, {
				audioBytes: progress.audioBytes,
				convertedToMono: progress.type === "filetrans-upload-started" ? progress.convertedToMono : undefined
			});
			return;
		}
		if (progress.type === "filetrans-task-submitted" || progress.type === "filetrans-task-status") {
			this.diagnostics.record(sessionId, "progress", progress.type, {
				remoteStatus: progress.task.status,
				traceId: progress.traceId,
				pollDelayMs: progress.type === "filetrans-task-status" ? progress.pollDelayMs : undefined
			});
			return;
		}
		if (progress.type === "filetrans-result-downloading") {
			this.diagnostics.record(sessionId, "lifecycle", progress.type, {
				remoteStatus: progress.task.status
			});
			return;
		}
		if (progress.type === "long-audio-preparing") {
			this.diagnostics.record(sessionId, "lifecycle", "long-audio-preparing", {
				completedSegments: progress.segments.length
			});
			return;
		}
		if (progress.type === "long-audio-started") {
			this.diagnostics.record(sessionId, "lifecycle", "long-audio-segmented", {
				totalSegments: progress.totalSegments,
				resumedSegments: progress.segments.length
			});
			return;
		}
		if (progress.type === "segment-split") {
			this.diagnostics.record(sessionId, "lifecycle", "segment-shortened", {
				segmentIndex: progress.segment.index,
				segmentTotal: progress.segment.total,
				replacementCount: progress.replacementSegments.length,
				totalSegments: progress.totalSegments
			});
			return;
		}
		if (progress.type === "segment-retrying") {
			this.diagnostics.record(sessionId, "lifecycle", "segment-retry", {
				attempt: progress.attempt,
				maxAttempts: progress.maxAttempts,
				delayMs: progress.delayMs,
				httpStatus: progress.httpStatus,
				retryAfterSeconds: progress.retryAfterSeconds,
				segmentIndex: progress.segment?.index,
				segmentTotal: progress.segment?.total
			});
			return;
		}
		this.diagnostics.record(sessionId, "progress", progress.type === "segment-started" ? "segment-started" : "segment-completed", {
			segmentIndex: progress.segment.index,
			segmentTotal: progress.segment.total,
			startSeconds: Math.round(progress.segment.startSeconds),
			endSeconds: Math.round(progress.segment.endSeconds)
		});
	}

	subscribeSettings(listener: () => void): () => void {
		this.settingsListeners.add(listener);
		return () => {
			this.settingsListeners.delete(listener);
		};
	}

	subscribeGettingStarted(listener: () => void): () => void {
		this.gettingStartedListeners.add(listener);
		return () => {
			this.gettingStartedListeners.delete(listener);
		};
	}

	getGettingStartedGuideSnapshot(): GettingStartedGuideSnapshot {
		const state = this.settings.gettingStartedState;
		const transcriptionConfig = this.settings.offlineTranscription;
		const transcriptionDiagnostics = diagnoseTranscriptionProviderSettings(
			transcriptionConfig,
			this.getApiKey(transcriptionConfig.provider),
			{
				isMobile: Platform.isMobile,
				isFileSystemVault: this.app.vault.adapter instanceof FileSystemAdapter,
				usage: "offline"
			}
		);
		const analysisDiagnostics = diagnoseAnalysisProviderSettings(
			this.settings,
			this.getAnalysisApiKey()
		);
		const analysisReady =
			this.settings.analysisEnabled &&
			getEnabledAnalysisTemplates(this.settings).length > 0 &&
			analysisDiagnostics.canAttemptAnalysis;
		const recorderEnabled = this.isOfficialAudioRecorderEnabled();
		const hotkeys = this.getGettingStartedHotkeys();
		const hotkeyValidation = validateGettingStartedHotkeys(hotkeys);
		const memoryDiagnostics = diagnoseMemoryProviderSettings({
			provider: this.settings.memoryProvider,
			baseUrl: this.settings.memoryBaseUrl,
			model: this.settings.memoryModel,
			apiKey: this.getMemoryApiKey()
		});
		const readiness: GettingStartedReadiness = {
			transcriptionReady: transcriptionDiagnostics.canAttemptTranscription,
			analysisReady,
			recorderReady: recorderEnabled === true || Boolean(state.recorderManuallyConfirmedAt),
			hotkeysReady: hotkeyValidation.valid || Boolean(state.hotkeysManuallyConfirmedAt),
			memoryReady: this.settings.memoryInitialized && memoryDiagnostics.canAttempt
		};
		const memorySourcePath = getGettingStartedMemorySourcePath(state);
		const memorySourceFile = this.getGettingStartedFile(memorySourcePath);
		return {
			state,
			step: getFirstIncompleteGettingStartedStep(state, readiness),
			progress: getGettingStartedProgress(state),
			readiness,
			memoryInitialized: this.settings.memoryInitialized,
			recorderEnabled,
			hotkeys,
			hotkeyManagerReadable:
				typeof this.getHotkeyManager()?.getHotkeys === "function" ||
				typeof this.getHotkeyManager()?.getDefaultHotkeys === "function",
			hotkeyManagerWritable:
				typeof this.getHotkeyManager()?.setHotkeys === "function" &&
				typeof this.getHotkeyManager()?.save === "function",
			memorySourcePath,
			memorySourceAvailable: Boolean(memorySourceFile && this.isTranscriptMarkdownFile(memorySourceFile)),
			task: this.getGettingStartedTaskSnapshot()
		};
	}

	async openGettingStarted(): Promise<void> {
		if (shouldStartGettingStartedOnOpen(
			this.settings.gettingStartedState.status,
			Platform.isMobile
		)) {
			this.settings.gettingStartedState = startGettingStarted(this.settings.gettingStartedState);
			await this.saveSettings();
		}
		if (document.querySelector(".modal.mod-settings")) {
			(this.app as App & AppWithInternals).setting?.close?.();
		}

		const settingsManager = (this.app as App & AppWithInternals).setting;
		if ((settingsManager as { popout?: { win?: { closed?: boolean } } | null })?.popout) {
			settingsManager?.close?.();
		}
		await this.activateTaskCenterView({ revealGettingStarted: true });
	}

	async openSettingsDestination(
		destination: EchoNotesSettingsDestination,
		options: EchoNotesSettingsNavigationOptions = {}
	): Promise<boolean> {
		const settingsManager = (this.app as App & AppWithInternals).setting;
		const label = getSettingsDestinationLabel(destination);
		if (!settingsManager?.open || !settingsManager.openTabById || !this.settingTab) {
			new Notice(`无法自动定位设置，请手动打开「设置 → Echo Notes → ${label}」。`);
			return false;
		}

		settingsManager.open();
		await settingsManager.openTabById(this.manifest.id);
		this.settingTab.showDestination(destination, options);
		return true;
	}

	stopMeetingSenseWait(taskId: string): void {
		const task = this.taskCenter.getTask(taskId);
		if (task?.provider !== "meetingsense" || task.status !== "running" || task.meetingSensePhase === "saving") return;
		this.activeTranscriptionControllers.get(taskId)?.abort(new TranscriptionError("cancelled", "已停止本地等待。"));
	}

	cancelGoogleTranscribeTask(taskId: string): void {
		const task = this.taskCenter.getTask(taskId);
		if (task?.provider !== GOOGLE_TRANSCRIBE_PROVIDER_ID || task.status !== "running") return;
		this.activeTranscriptionControllers.get(taskId)?.abort(
			new TranscriptionError("cancelled", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.cancelled)
		);
	}

	async retryTaskCenterTask(taskId: string): Promise<boolean> {
		return this.taskCenter.retryTask(taskId);
	}

	private createLocalTaskProvider(task: LocalTranscriptionTaskResume) {
		const config = this.settings.offlineTranscription;
		if (config.provider !== "local-openai-compatible" || !isEligibleLocalMlxEndpoint(config.baseUrl)
			|| normalizeLoopbackOrigin(config.baseUrl) !== task.origin) {
			throw new Error("请恢复原本地服务地址后再操作，未向旧地址发送当前凭据。");
		}
		return createTranscriptionProvider(this.app, {
			provider: "local-openai-compatible", baseUrl: `${task.origin}/v1`, model: task.model, language: task.language
		}, this.getApiKey("local-openai-compatible"));
	}

	private isCurrentLocalTask(taskId: string, task: LocalTranscriptionTaskResume): boolean {
		const current = this.taskCenter.getTask(taskId)?.localTask;
		return current?.clientRequestId === task.clientRequestId && current.instanceId === task.instanceId;
	}

	async pauseTaskCenterLocalTask(taskId: string): Promise<void> {
		const current = this.taskCenter.getTask(taskId);
		const task = current?.localTask;
		if (!task?.recoveryId || task.cancelRequested || current?.status !== "running" || task.phase === "saving") return;
		try {
			const provider = this.createLocalTaskProvider(task);
			if (!provider.pauseLocalTask) return;
			const result = await provider.pauseLocalTask(task);
			const active = this.taskCenter.getTask(taskId);
			if (this.isCurrentLocalTask(taskId, task) && active?.status === "running" && !active.localTask?.cancelRequested && active.localTask?.phase !== "saving") {
				this.taskCenter.updateTask(taskId, { localTask: result.task, stage: "本段完成后暂停" });
				await this.persistPersistentState();
			}
		} catch { new Notice("暂停请求未确认，请查看任务进度后重试。"); }
	}

	async cancelTaskCenterLocalTask(taskId: string): Promise<boolean> {
		return this.requestLocalTaskCancellation(taskId, false);
	}

	private async requestLocalTaskCancellation(taskId: string, automatic: boolean): Promise<boolean> {
		if (this.unloading) return false;
		const task = this.taskCenter.getTask(taskId)?.localTask;
		const requestId = task?.clientRequestId ?? "standard";
		const key = `${taskId}:${requestId}`;
		const pending = this.localCancellationRequests ??= new Map<string, Promise<boolean>>();
		const existing = pending.get(key);
		if (existing) return existing;
		if (!automatic) this.stopLocalCancellationConfirmation(taskId);
		const request = this.performLocalTaskCancellation(taskId, automatic);
		pending.set(key, request);
		try { return await request; } finally {
			if (pending.get(key) === request) pending.delete(key);
			const current = this.taskCenter.getTask(taskId);
			if (task && this.isCurrentLocalTask(taskId, task) && current?.localTask?.cancelRequested
				&& current.localTask.phase === "canceling" && current.status === "paused" && !this.unloading) {
				this.scheduleLocalCancellationConfirmation(taskId, current.localTask);
			} else if (task && this.localCancellationConfirmations?.get(taskId)?.task.clientRequestId === task.clientRequestId
				&& this.localCancellationConfirmations.get(taskId)?.task.instanceId === task.instanceId) {
				this.stopLocalCancellationConfirmation(taskId);
			}
		}
	}

	private stopLocalCancellationConfirmation(taskId: string): void {
		const confirmation = this.localCancellationConfirmations?.get(taskId);
		if (!confirmation) return;
		if (confirmation.timer !== undefined) window.clearTimeout(confirmation.timer);
		if (confirmation.deadlineTimer !== undefined) window.clearTimeout(confirmation.deadlineTimer);
		this.localCancellationConfirmations?.delete(taskId);
	}

	private expireLocalCancellationConfirmation(taskId: string, confirmation: LocalCancellationConfirmation): void {
		if (this.unloading || this.localCancellationConfirmations?.get(taskId) !== confirmation) return;
		const current = this.taskCenter.getTask(taskId);
		if (!this.isCurrentLocalTask(taskId, confirmation.task) || !current?.localTask?.cancelRequested
			|| current.localTask.phase !== "canceling" || current.status !== "paused") {
			this.stopLocalCancellationConfirmation(taskId);
			return;
		}
		if (confirmation.timer !== undefined) window.clearTimeout(confirmation.timer);
		if (confirmation.deadlineTimer !== undefined) window.clearTimeout(confirmation.deadlineTimer);
		confirmation.timer = undefined;
		confirmation.deadlineTimer = undefined;
		// Keep this deadline until a deliberate retry; a late response must not open another window.
		this.taskCenter.updateTask(taskId, { stage: "取消尚未确认，请重试取消" });
		void this.persistPersistentState().catch(error => this.log("保存本地取消确认状态失败", error));
	}

	private scheduleLocalCancellationConfirmation(taskId: string, task: LocalTranscriptionTaskResume): void {
		if (this.unloading) return;
		const confirmations = this.localCancellationConfirmations ??= new Map<string, LocalCancellationConfirmation>();
		let confirmation = confirmations.get(taskId);
		if (confirmation && (confirmation.task.clientRequestId !== task.clientRequestId || confirmation.task.instanceId !== task.instanceId)) {
			this.stopLocalCancellationConfirmation(taskId);
			confirmation = undefined;
		}
		if (!confirmation) {
			confirmation = { task, deadline: Date.now() + LOCAL_CANCELLATION_CONFIRMATION_MS, nextDelayMs: 1000 };
			confirmations.set(taskId, confirmation);
			const created = confirmation;
			created.deadlineTimer = window.setTimeout(() => this.expireLocalCancellationConfirmation(taskId, created), LOCAL_CANCELLATION_CONFIRMATION_MS);
		}
		if (Date.now() >= confirmation.deadline) {
			this.expireLocalCancellationConfirmation(taskId, confirmation);
			return;
		}
		if (confirmation.timer !== undefined) return;
		const active = confirmation;
		active.timer = window.setTimeout(() => {
			active.timer = undefined;
			if (this.unloading || confirmations.get(taskId) !== active) return;
			const current = this.taskCenter.getTask(taskId);
			if (!this.isCurrentLocalTask(taskId, active.task) || !current?.localTask?.cancelRequested
				|| current.localTask.phase !== "canceling" || current.status !== "paused") {
				this.stopLocalCancellationConfirmation(taskId);
				return;
			}
			if (Date.now() >= active.deadline) { this.expireLocalCancellationConfirmation(taskId, active); return; }
			void this.requestLocalTaskCancellation(taskId, true).catch(error => this.log("自动确认本地取消失败", error));
		}, Math.min(active.nextDelayMs, active.deadline - Date.now()));
		active.nextDelayMs = Math.min(active.nextDelayMs * 2, 15_000);
	}

	private async performLocalTaskCancellation(taskId: string, automatic: boolean): Promise<boolean> {
		const current = this.taskCenter.getTask(taskId);
		if (!current || current.provider !== "local-openai-compatible" || current.status === "success" || current.status === "cancelled" || (current.status === "running" && (current.localTask?.phase === "saving" || current.stage === LOCAL_TRANSCRIPT_SAVE_STAGE))) return false;
		if (current.queuedLocal) {
			this.taskCenter.updateTask(taskId, { status: "cancelled", stage: "已从队列取消", queuedLocal: undefined, completedAt: Date.now() });
			await this.persistPersistentState();
			return true;
		}
		if (!current.localTask) {
			this.taskCenter.updateTask(taskId, { status: "failed", resultUnknown: true, stage: "连接已停止，服务端结果未知", error: "标准接口不能确认服务端取消；核对服务端后可手动重新上传。", completedAt: Date.now() });
			this.activeTranscriptionControllers.get(taskId)?.abort(new TranscriptionSuspendedError("paused", "已停止本地连接，服务端结果未知。"));
			await this.persistPersistentState();
			return true;
		}
		const task: LocalTranscriptionTaskResume = { ...current.localTask, cancelRequested: true, phase: "canceling" };
		this.taskCenter.updateTask(taskId, { localTask: task, status: "paused", stage: "正在取消，等待服务确认" });
		try {
			await this.persistPersistentState();
		} catch (error) {
			this.log("无法保存本地取消意图", error);
			if (!automatic) new Notice("取消意图尚未保存，未请求服务端取消。请修复存储后在任务中心重试。");
			return false;
		}
		if (this.unloading || !this.isCurrentLocalTask(taskId, task)) return false;
		this.activeTranscriptionControllers.get(taskId)?.abort(new TranscriptionSuspendedError("paused", "正在取消本地任务。"));
		try {
			const result = await this.createLocalTaskProvider(task).cancelLocalTask!(task);
			if (this.unloading || !this.isCurrentLocalTask(taskId, task)) return false;
			if (result.confirmed) this.localAsrLifecycle?.resolveTask(task.origin, taskId);
			const updated = this.taskCenter.updateTask(taskId, {
				localTask: result.task, status: result.confirmed ? "cancelled" : "paused",
				stage: result.expired ? "原本地任务已失效（服务重启）" : result.confirmed ? "本地任务已取消" : "正在取消，等待服务确认",
				completedAt: result.confirmed ? Date.now() : undefined, error: undefined
			});
			if (updated) this.taskCenter.updateTask(taskId, { retry: this.createTaskRecoveryRetry(updated) });
			await this.persistPersistentState();
			return result.confirmed;
		} catch (error) {
			if (this.unloading || !this.isCurrentLocalTask(taskId, task)) return false;
			const updated = this.taskCenter.updateTask(taskId, { status: "paused", stage: "正在取消，服务暂不可达", error: getErrorMessage(error) });
			if (updated) this.taskCenter.updateTask(taskId, { retry: this.createTaskRecoveryRetry(updated) });
			await this.persistPersistentState();
			return false;
		}
	}

	private async cleanupLocalTranscriptionResult(taskId: string): Promise<void> {
		const requestId = this.taskCenter.getTask(taskId)?.localTask?.clientRequestId;
		if (!requestId) return;
		const key = `${taskId}:${requestId}`;
		const pending = this.localCleanupRequests ??= new Map<string, Promise<void>>();
		const existing = pending.get(key);
		if (existing) return existing;
		const request = this.performLocalResultCleanup(taskId);
		pending.set(key, request);
		try { await request; } finally { if (pending.get(key) === request) pending.delete(key); }
	}

	private async performLocalResultCleanup(taskId: string): Promise<void> {
		const current = this.taskCenter.getTask(taskId);
		if (!current?.localTask || current.localTask.cancelRequested || !current.outputPath || current.status !== "success") return;
		let localTask: LocalTranscriptionTaskResume | undefined = { ...current.localTask, phase: "cleanup-pending" };
		try {
			const result = await this.createLocalTaskProvider(current.localTask).acknowledgeLocalResult!(current.localTask);
			if (result.confirmed) {
				this.localAsrLifecycle?.resolveTask(current.localTask.origin, taskId);
				localTask = undefined;
			}
		} catch (error) {
			this.log("转写稿已保存，服务端结果清理失败", error);
		}
		if (!this.isCurrentLocalTask(taskId, current.localTask)) return;
		const updated = this.taskCenter.updateTask(taskId, {
			localTask, stage: localTask ? "转写完成；服务端清理待重试" : "转写完成"
		})!;
		this.taskCenter.updateTask(taskId, { retry: localTask ? this.createTaskRecoveryRetry(updated) : undefined });
		await this.persistPersistentState();
	}

	private async resumeLocalTranscriptionTask(taskId: string): Promise<void> {
		const current = this.taskCenter.getTask(taskId);
		if (!current?.localTask || current.recovery?.kind !== "transcription") return;
		if (current.localTask.phase === "canceled") return;
		if (current.localTask.cancelRequested) { await this.cancelTaskCenterLocalTask(taskId); return; }
		if (current.localTask.phase === "cleanup-pending") { await this.cleanupLocalTranscriptionResult(taskId); return; }
		if (this.settings.offlineTranscription.provider !== "local-openai-compatible") {
			this.taskCenter.updateTask(taskId, { status: "paused", stage: "请切回本地模型服务商后继续任务" });
			return;
		}
		await this.processingAudio.get(current.recovery.audioPath)?.catch(() => null);
		if (!this.isCurrentLocalTask(taskId, current.localTask) || this.taskCenter.getTask(taskId)?.localTask?.cancelRequested) return;
		await this.retryTranscriptionTask(current.recovery.audioPath, current.recovery.sourcePath, current.recovery.audioLinkPath,
			current.diagnosticChainId, current.diagnosticSessionId, undefined, current.localTask);
	}

	async cancelTaskCenterRemoteTask(taskId: string): Promise<boolean> {
		const task = this.taskCenter.getTask(taskId);
		if (task?.kind !== "transcription" || task.status !== "running" || task.remoteTask?.status !== "PENDING") {
			new Notice("只有仍处于待处理状态的百炼云端任务可以取消。");
			return false;
		}
		const config = this.settings.offlineTranscription;
		if (config.provider !== "aliyun-bailian" ||
			!this.matchesAliyunTaskOrigin(config.baseUrl, task.remoteTask) ||
			(!task.remoteTask.origin && config.model !== (task.model || ALIYUN_FILETRANS_V30_MODEL))) {
			new Notice("请恢复此任务原先的阿里百炼转写设置后再取消。");
			return false;
		}
		const apiKey = this.getApiKey("aliyun-bailian").trim();
		if (!apiKey) {
			new Notice("无法取消云端任务：阿里百炼 API Key 当前不可用。");
			return false;
		}
		const requester = requestUrl as unknown as AliyunHttpRequester;
		try {
			await cancelAliyunFiletransTask(
				requester,
				config.baseUrl,
				apiKey,
				task.remoteTask
			);
			this.taskCenter.updateTask(taskId, {
				status: "cancelled",
				stage: "云端任务已取消",
				error: undefined,
				completedAt: Date.now()
			});
			this.activeTranscriptionControllers.get(taskId)?.abort(
				new TranscriptionSuspendedError("cancelled", "百炼云端任务已取消。")
			);
			new Notice("百炼云端任务已确认取消。");
			return true;
		} catch (error) {
			try {
				const refreshed = await queryAliyunFiletransTask(
					requester,
					config.baseUrl,
					apiKey,
					task.remoteTask
				);
				this.taskCenter.updateTask(taskId, {
					remoteTask: refreshed.task,
					stage: refreshed.task.status === "RUNNING"
						? "任务已进入识别阶段，不能取消；可停止本地等待"
						: `云端状态已刷新：${refreshed.task.status}`
				});
				if (refreshed.task.status === "RUNNING") {
					new Notice("任务已进入运行状态，百炼不再允许取消；云端仍会执行并可能计费。可改为停止本地等待。");
					return false;
				}
			} catch (refreshError) {
				this.log("取消失败后的百炼任务状态刷新失败", refreshError);
			}
			new Notice(`取消云端任务失败：${getErrorMessage(error)}`);
			return false;
		}
	}

	pauseTaskCenterRemoteTask(taskId: string): boolean {
		const task = this.taskCenter.getTask(taskId);
		if (task?.kind !== "transcription" || task.status !== "running" || task.remoteTask?.status !== "RUNNING") {
			new Notice("当前任务不处于可停止本地等待的运行状态。");
			return false;
		}
		this.taskCenter.updateTask(taskId, {
			status: "paused",
			stage: "已停止本地等待；云端仍在执行并可能计费",
			completedAt: undefined,
			retry: this.createTaskRecoveryRetry(task)
		});
		this.activeTranscriptionControllers.get(taskId)?.abort(
			new TranscriptionSuspendedError("paused", "用户已停止本地等待；云端任务仍会执行。")
		);
		new Notice("已停止本地等待。百炼云端任务仍会执行并可能计费，可稍后继续跟踪。");
		return true;
	}

	async confirmAndPauseTaskCenterRemoteTask(taskId: string): Promise<boolean> {
		const confirmed = await this.confirmAction(
			"停止本地等待",
			"停止后，百炼云端仍会继续执行并可能计费。你可以稍后使用原 task_id 继续跟踪。",
			"停止本地等待"
		);
		return confirmed ? this.pauseTaskCenterRemoteTask(taskId) : false;
	}

	clearFinishedTaskCenterTasks(): void {
		this.taskCenter.clearFinishedTasks();
	}

	private async resumeRestoredRemoteTranscriptionTasks(): Promise<void> {
		for (const task of this.taskCenter.getTasks().reverse()) {
			if (task.queuedLocal && task.status === "running" && task.recovery?.kind === "transcription") {
				const audio = this.app.vault.getAbstractFileByPath(task.targetPath);
				const config = this.settings.offlineTranscription;
				const queued = task.queuedLocal;
				if (!(audio instanceof TFile) || audio.stat.size !== queued.size || audio.stat.mtime !== queued.mtime
					|| config.provider !== "local-openai-compatible" || queued.fingerprint !== createTranscriptionConfigurationFingerprint(config)
					|| this.settings.confirmBeforeTranscription) {
					this.taskCenter.updateTask(task.id, { status: "paused", stage: "录音、配置或确认条件已变化，请核对后继续" });
					continue;
				}
				void this.retryTranscriptionTask(task.targetPath, task.sourcePath, task.recovery.audioLinkPath)
					.catch(error => this.log("恢复排队任务失败", error));
				continue;
			}
			if (task.localTask && task.localTask.phase !== "canceled" && ((task.status === "running" && !["paused", "failed", "canceled"].includes(task.localTask.phase)) || task.localTask.cancelRequested || task.localTask.phase === "cleanup-pending")) {
				void this.resumeLocalTranscriptionTask(task.id).catch(error => this.log("恢复本地任务失败", error));
				continue;
			}
			if (
				task.status === "running" &&
				task.remoteTask &&
				task.recovery?.kind === "transcription"
			) {
				void this.resumeRemoteTranscriptionTask(task.recovery, task.remoteTask);
			}
		}
	}

	private matchesAliyunTaskOrigin(baseUrl: string, remoteTask: RemoteTranscriptionTaskResume): boolean {
		if (!remoteTask.origin) return true;
		try {
			return new URL(baseUrl).origin === remoteTask.origin;
		} catch {
			return false;
		}
	}

	private async resumeRemoteTranscriptionTask(
		recovery: Extract<EchoNotesTaskRecovery, { kind: "transcription" }>,
		remoteTask: RemoteTranscriptionTaskResume
	): Promise<void> {
		const taskId = createTaskId("transcription", recovery.audioPath);
		const taskModel = this.taskCenter.getTask(taskId)?.model || ALIYUN_FILETRANS_V30_MODEL;
		const config = this.getTranscriptionUpgradeConfig();
		if (config.provider !== "aliyun-bailian" || !isAliyunFiletransModel(taskModel) ||
			config.model !== taskModel || !this.matchesAliyunTaskOrigin(config.baseUrl, remoteTask)) {
			this.taskCenter.updateTask(taskId, {
				status: "paused",
				stage: "请恢复此百炼任务的转写设置",
				error: `请切回阿里百炼的 ${taskModel} 和原服务地址后，再点击“继续跟踪”。`,
				retry: {
					label: "继续跟踪",
					run: () => this.resumeRemoteTranscriptionTask(recovery, remoteTask)
				}
			});
			return;
		}
		const inFlight = this.processingAudio.get(recovery.audioPath);
		if (inFlight) {
			await inFlight.catch(() => null);
			return;
		}
		const current = this.taskCenter.getTask(taskId);
		if (current?.status === "cancelled") {
			return;
		}
		await this.retryTranscriptionTask(
			recovery.audioPath,
			recovery.sourcePath,
			recovery.audioLinkPath,
			current?.diagnosticChainId,
			current?.diagnosticSessionId,
			remoteTask
		);
	}

	private getGettingStartedHotkeys(): GettingStartedHotkeys {
		return {
			start: this.getOfficialAudioRecorderStartHotkey(),
			stop: this.getOfficialAudioRecorderStopHotkey(),
			transcribe: this.getObsidianCommandHotkey(
				`${this.manifest.id}:transcribe-all-audio-files-in-current-note`,
				this.settings.transcribeAllAudioHotkey
			)
		};
	}

	private getGettingStartedHotkeyConflicts(
		hotkeys: GettingStartedHotkeys
	): Partial<Record<GettingStartedHotkeyId, string[]>> {
		const hotkeyManager = this.getHotkeyManager();
		const commands = (this.app as unknown as AppWithInternals).commands?.commands;
		if (
			!commands ||
			(typeof hotkeyManager?.getHotkeys !== "function" &&
				typeof hotkeyManager?.getDefaultHotkeys !== "function")
		) {
			return {};
		}
		return findHotkeyAssignmentConflicts(
			this.getGettingStartedHotkeyAssignments(hotkeys),
			commands,
			hotkeyManager
		);
	}

	getHotkeyConflicts(commandId: string, hotkey: EchoNotesHotkeySetting): string[] {
		const hotkeyManager = this.getHotkeyManager();
		const commands = (this.app as unknown as AppWithInternals).commands?.commands;
		if (
			!commands ||
			(typeof hotkeyManager?.getHotkeys !== "function" &&
				typeof hotkeyManager?.getDefaultHotkeys !== "function")
		) {
			return [];
		}
		return findHotkeyAssignmentConflicts(
			[{ id: "hotkey", commandId, hotkey }],
			commands,
			hotkeyManager
		).hotkey ?? [];
	}

	canWriteObsidianShortcutBindings(): boolean {
		const hotkeyManager = this.getHotkeyManager();
		return Boolean(
			(this.app as unknown as AppWithInternals).commands?.commands &&
			typeof hotkeyManager?.setHotkeys === "function" &&
			typeof hotkeyManager?.save === "function"
		);
	}

	private getGettingStartedHotkeyAssignments(
		hotkeys: GettingStartedHotkeys
	): HotkeyCommandAssignment<GettingStartedHotkeyId>[] {
		return [
			{ id: "start", commandId: AUDIO_RECORDER_START_COMMAND_ID, hotkey: hotkeys.start },
			{ id: "stop", commandId: AUDIO_RECORDER_STOP_COMMAND_ID, hotkey: hotkeys.stop },
			{
				id: "transcribe",
				commandId: `${this.manifest.id}:transcribe-all-audio-files-in-current-note`,
				hotkey: hotkeys.transcribe
			}
		];
	}

	private getGettingStartedTaskSnapshot(): GettingStartedTaskSnapshot | undefined {
		const state = this.settings.gettingStartedState;
		const failureTaskId = getGettingStartedFailureTaskId(state);
		const activeAudioPath = getGettingStartedActiveAudioPath(state);
		const activeTranscriptPath = getGettingStartedActiveTranscriptPath(state);
		const memorySourcePath = getGettingStartedMemorySourcePath(state);
		const practiceStage = getGettingStartedPracticeStage(state);
		const task = failureTaskId
			? this.taskCenter.getTasks().find((candidate) => candidate.id === failureTaskId)
			: this.taskCenter.getTasks().find((candidate) => {
				if (
					candidate.kind === "transcription" &&
					(practiceStage === "first-transcribing" || practiceStage === "shortcut-transcribing")
				) {
					return candidate.targetPath === activeAudioPath;
				}
				if (candidate.kind === "analysis" && practiceStage === "analyzing") {
					return candidate.targetPath === activeTranscriptPath;
				}
				if (candidate.kind === "memory" && practiceStage === "memory-running") {
					return candidate.targetPath === memorySourcePath;
				}
				return false;
			});
		if (!task) {
			return undefined;
		}
		return {
			id: task.id,
			kind: task.kind,
			status:
				task.status === "skipped" || task.status === "cancelled"
					? "success"
					: task.status === "paused"
						? "failed"
						: task.status,
			stage: task.stage,
			error: task.error,
			canRetry: Boolean(task.retry)
		};
	}

	getGettingStartedGuideActions(): GettingStartedGuideActions {
		return {
			dismiss: async () => {
				this.settings.gettingStartedState = dismissGettingStarted(this.settings.gettingStartedState);
				await this.saveSettings();
			},
			skipChapter: async (chapter) => {
				const state = this.settings.gettingStartedState;
				if (!canSkipGettingStartedChapter(state, chapter)) {
					new Notice("当前阶段正在处理，暂时无法跳过。");
					return;
				}
				this.settings.gettingStartedState = skipGettingStartedChapter(state, chapter);
				await this.saveSettings();
			},
			relearnChapter: async (chapter) => {
				const state = this.settings.gettingStartedState;
				const nextState = startGettingStartedReview(state, chapter);
				if (!nextState.activeReview || nextState.activeReview === state.activeReview) {
					new Notice("当前有正在进行的新人任务，请结束后再学一次。");
					return;
				}
				this.settings.gettingStartedState = nextState;
				await this.saveSettings();
			},
			cancelRelearn: async () => {
				const state = this.settings.gettingStartedState;
				const nextState = cancelGettingStartedReview(state);
				if (nextState.activeReview) {
					new Notice("当前阶段正在处理，请结束后再退出复习。");
					return;
				}
				this.settings.gettingStartedState = nextState;
				await this.saveSettings();
			},
			openTranscriptionSettings: () => this.openGettingStartedSettings("transcription-service"),
			openAnalysisSettings: () => this.openGettingStartedSettings("analysis-model"),
			enableRecorder: async () => {
				await this.ensureOfficialAudioRecorderEnabled(true);
				this.notifyGettingStartedChanged();
			},
			confirmRecorder: async () => {
				this.settings.gettingStartedState = confirmGettingStartedRecorder(this.settings.gettingStartedState);
				await this.saveSettings();
			},
			openCorePluginSettings: () => this.openNativeSettingsForGettingStarted("core"),
			getHotkeyConflicts: (hotkeys) => this.getGettingStartedHotkeyConflicts(hotkeys),
			saveHotkeys: (hotkeys) => this.saveGettingStartedHotkeys(hotkeys),
			confirmHotkeys: async () => {
				this.settings.gettingStartedState = confirmGettingStartedHotkeys(this.settings.gettingStartedState);
				await this.saveSettings();
			},
			openHotkeySettings: () => this.openNativeSettingsForGettingStarted("hotkeys"),
			createExperienceNote: () => this.createGettingStartedExperienceNote(),
			stopFirstRecording: () => this.stopGettingStartedFirstRecording(),
			transcribeFirstRecording: () => this.transcribeGettingStartedFirstRecording(),
			acknowledgeFirstChapter: async () => {
				this.settings.gettingStartedState = acknowledgeFirstGettingStartedChapter(this.settings.gettingStartedState);
				await this.saveSettings();
			},
			startShortcutPractice: () => this.startGettingStartedShortcutPractice(),
			resumeShortcutPractice: () => this.openGettingStartedExperienceNote(),
			startShortcutTranscription: () => this.waitForGettingStartedShortcutTranscription(),
			acknowledgeShortcutChapter: async () => {
				this.settings.gettingStartedState = acknowledgeShortcutGettingStartedChapter(this.settings.gettingStartedState);
				await this.saveSettings();
			},
			initializeMemory: () => this.initializeGettingStartedMemory(),
			openMemorySettings: () => this.openGettingStartedSettings("memory-model"),
			selectMemoryTranscript: () => this.selectGettingStartedMemoryTranscript(),
			startMemory: () => this.startGettingStartedMemory(),
			retryTask: async (taskId) => {
				if (!await this.retryTaskCenterTask(taskId)) {
					new Notice("当前任务无法重试。");
				}
			},
			openExperienceNote: () => this.openGettingStartedExperienceNote(),
			openFirstTranscript: () => this.openGettingStartedTranscript("first"),
			openShortcutTranscript: () => this.openGettingStartedTranscript("shortcut"),
			openMemoryCandidate: () => this.openGettingStartedMemoryCandidate(),
			openMemoryInbox: () => this.openMemoryInbox()
		};
	}

	private async openGettingStartedSettings(destination: EchoNotesSettingsDestination): Promise<void> {
		const opened = await this.openSettingsDestination(destination, {
			guide: "provider-api-key",
			onGuideFinished: () => {
				(this.app as unknown as AppWithInternals).setting?.close?.();
				window.setTimeout(() => {
					void this.activateTaskCenterView({ revealGettingStarted: true });
				}, 0);
			}
		});
		if (!opened) {
			await this.activateTaskCenterView({ revealGettingStarted: true });
		}
	}

	private async openNativeSettingsForGettingStarted(kind: "core" | "hotkeys"): Promise<void> {
		const opened = await this.openObsidianSettings(kind);
		if (!opened) {
			await this.activateTaskCenterView({ revealGettingStarted: true });
			return;
		}
		this.watchNativeSettingsClose();
	}

	async openObsidianSettings(kind: "core" | "hotkeys"): Promise<boolean> {
		const settingsManager = (this.app as unknown as AppWithInternals).setting;
		if (!settingsManager?.open || !settingsManager.openTabById) {
			new Notice("无法自动打开 Obsidian 设置，请手动打开对应设置页。");
			return false;
		}
		settingsManager.open();
		const tabs = settingsManager.tabs ?? [];
		const tab = tabs.find((candidate) => {
			const haystack = `${candidate.id ?? ""} ${candidate.name ?? ""}`.toLowerCase();
			return kind === "hotkeys"
				? haystack.includes("hotkey") || haystack.includes("快捷键")
				: haystack.includes("core") || haystack.includes("核心插件");
		});
		await settingsManager.openTabById(tab?.id ?? (kind === "hotkeys" ? "hotkeys" : "core"));
		return true;
	}

	private watchNativeSettingsClose(): void {
		if (this.gettingStartedNativeSettingsTimer !== null) {
			window.clearInterval(this.gettingStartedNativeSettingsTimer);
		}
		this.gettingStartedNativeSettingsTimer = window.setInterval(() => {
			if (document.querySelector(".modal.mod-settings")) {
				return;
			}
			if (this.gettingStartedNativeSettingsTimer !== null) {
				window.clearInterval(this.gettingStartedNativeSettingsTimer);
				this.gettingStartedNativeSettingsTimer = null;
			}
			void this.activateTaskCenterView({ revealGettingStarted: true });
		}, 300);
	}

	private async saveGettingStartedHotkeys(hotkeys: GettingStartedHotkeys): Promise<boolean> {
		const validation = validateGettingStartedHotkeys(hotkeys);
		const manager = this.getHotkeyManager();
		const commands = (this.app as unknown as AppWithInternals).commands?.commands;
		if (!validation.valid || !commands || !manager?.setHotkeys || !manager.save) {
			new Notice("三组快捷键尚未完整配置，或当前 Obsidian 版本无法写入快捷键。");
			return false;
		}
		const originalSettings = this.getGettingStartedHotkeys();
		const result = await saveHotkeyAssignments(
			this.getGettingStartedHotkeyAssignments(hotkeys),
			commands,
			{
				getHotkeys: (commandId) => manager.getHotkeys?.(commandId),
				getDefaultHotkeys: (commandId) => manager.getDefaultHotkeys?.(commandId),
				setHotkeys: (commandId, commandHotkeys) => manager.setHotkeys?.(commandId, commandHotkeys),
				save: () => manager.save?.()
			}
		);
		if (Object.keys(result.conflicts).length > 0) {
			new Notice(`快捷键与其他命令冲突，整批未保存：${Object.values(result.conflicts).flat().join("、")}`);
			return false;
		}
		if (!result.saved) {
			if (result.rollbackError) {
				this.log("回滚新人向导快捷键失败", result.rollbackError);
			}
			new Notice(`保存快捷键失败：${getErrorMessage(result.error)}`);
			return false;
		}
		try {
			const cloned = cloneGettingStartedHotkeys(hotkeys);
			this.settings.officialRecorderStartHotkey = cloned.start;
			this.settings.officialRecorderStopHotkey = cloned.stop;
			this.settings.transcribeAllAudioHotkey = cloned.transcribe;
			delete this.settings.gettingStartedState.hotkeysManuallyConfirmedAt;
			await this.saveSettings();
			new Notice("三组快捷键已保存。");
			return true;
		} catch (error) {
			try {
				await result.rollback?.();
			} catch (rollbackError) {
				this.log("回滚新人向导快捷键失败", rollbackError);
			}
			this.settings.officialRecorderStartHotkey = cloneHotkey(originalSettings.start);
			this.settings.officialRecorderStopHotkey = cloneHotkey(originalSettings.stop);
			this.settings.transcribeAllAudioHotkey = cloneHotkey(originalSettings.transcribe);
			try {
				await this.saveSettings();
			} catch (rollbackSettingsError) {
				this.log("回滚新人向导快捷键设置失败", rollbackSettingsError);
			}
			new Notice(`保存快捷键失败：${getErrorMessage(error)}`);
			return false;
		}
	}


	private restoreTaskCenter(): void {
		const restoredTasks = markInterruptedTasks(this.settings.taskCenterState.tasks).map((task): EchoNotesTask => ({
			...task,
			retry: this.createTaskRecoveryRetry(task)
		}));
		this.taskCenter.restoreTasks(restoredTasks);
	}

	private createTaskRecoveryRetry(task: Pick<EchoNotesTask, "id" | "status" | "provider" | "localTask" | "remoteTask" | "recovery">): EchoNotesTaskRetry | undefined {
		const recovery = task.recovery;
		if (!recovery) {
			return undefined;
		}
		switch (recovery.kind) {
			case "transcription":
				if (task.localTask) {
					return {
						label: task.localTask.cancelRequested ? "重试取消" : task.localTask.phase === "cleanup-pending" ? "重试清理" : "继续本地任务",
						run: () => this.resumeLocalTranscriptionTask(task.id)
					};
				}
				if (task.remoteTask && task.remoteTask.status !== "FAILED" && task.remoteTask.status !== "CANCELED") {
					return {
						label: "继续跟踪",
						run: () => this.resumeRemoteTranscriptionTask(recovery, task.remoteTask!),
						allowWhileRunning: false
					};
				}
				return {
					label: task.provider === "local-openai-compatible" || task.provider === "meetingsense" ? "重新上传" : "重试转写",
					run: () => this.retryTranscriptionTask(
						recovery.audioPath,
						recovery.sourcePath,
						recovery.audioLinkPath
					)
				};
			case "analysis":
				return {
					label: "重试分析",
					run: () => this.retryAnalysisTask(recovery.transcriptPath, recovery.templateId)
				};
			case "memory-extraction":
				return {
					label: "重试记忆提取",
					run: () => this.retryMemoryTask(recovery.transcriptPath, recovery.analysisTemplateIds)
				};
			case "memory-rebuild":
				return { label: "重试重建", run: () => this.rebuildMemoryProfiles() };
		}
	}

	private schedulePersistentState(): void {
		if (this.persistentStateTimer !== null) {
			return;
		}
		this.persistentStateTimer = window.setTimeout(() => {
			this.persistentStateTimer = null;
			void this.persistPersistentState().catch((error) => {
				this.log("持久化 Echo Notes 运行状态失败", error);
			});
		}, 1000);
	}

	private capturePersistentRuntimeState(): void {
		this.settings.taskCenterState = createTaskCenterState(this.taskCenter.getTasks());
		this.settings.diagnosticState = this.diagnostics.getState();
	}

	private async persistPersistentState(): Promise<void> {
		this.capturePersistentRuntimeState();
		await this.enqueueSettingsWrite();
	}

	private enqueueSettingsWrite(): Promise<void> {
		const snapshot = JSON.parse(JSON.stringify(this.settings)) as EchoNotesSettings;
		this.persistenceQueue = this.persistenceQueue
			.catch(() => undefined)
			.then(() => this.saveData(snapshot));
		return this.persistenceQueue;
	}

	private async maybeOpenGettingStartedGuide(): Promise<void> {
		const state = this.settings.gettingStartedState;
		const status = state.status;
		if (!shouldAutoOpenGettingStarted(status, Platform.isMobile, Boolean(state.activeReview))) {
			return;
		}
		if (state.activeReview) {
			await this.activateTaskCenterView({ revealGettingStarted: true });
			return;
		}
		if (status === "not-started") {
			this.settings.gettingStartedState = markGettingStartedShown(this.settings.gettingStartedState);
			await this.saveSettings();
			await this.activateTaskCenterView({ revealGettingStarted: true });
			return;
		}
		if (status === "in-progress") {
			await this.activateTaskCenterView({ revealGettingStarted: true });
		}
	}

	private registerGettingStartedFileEvents(): void {
		this.registerEvent(this.app.vault.on("modify", (file) => {
			if (
				file instanceof TFile &&
				file.path === getGettingStartedExperienceNotePath(this.settings.gettingStartedState)
			) {
				void this.detectGettingStartedAudio(file);
			}
		}));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
			const nextState = updateGettingStartedPath(this.settings.gettingStartedState, oldPath, file.path);
			if (JSON.stringify(nextState) !== JSON.stringify(this.settings.gettingStartedState)) {
				this.settings.gettingStartedState = nextState;
				void this.saveSettings();
			}
		}));
		this.registerEvent(this.app.vault.on("delete", (file) => {
			const nextState = removeGettingStartedPath(this.settings.gettingStartedState, file.path);
			if (JSON.stringify(nextState) !== JSON.stringify(this.settings.gettingStartedState)) {
				this.settings.gettingStartedState = nextState;
				void this.saveSettings();
			}
		}));
	}

	private async reconcileGettingStartedFiles(): Promise<void> {
		let nextState = this.settings.gettingStartedState;
		for (const path of getGettingStartedTrackedPaths(nextState)) {
			if (path && !this.app.vault.getAbstractFileByPath(path)) {
				nextState = removeGettingStartedPath(nextState, path);
			}
		}
		if (JSON.stringify(nextState) !== JSON.stringify(this.settings.gettingStartedState)) {
			this.settings.gettingStartedState = nextState;
			await this.saveSettings();
		}
		const sourceNote = this.getGettingStartedFile(getGettingStartedExperienceNotePath(nextState));
		if (sourceNote) {
			await this.detectGettingStartedAudio(sourceNote);
		}
	}

	private async detectGettingStartedAudio(sourceNote: TFile): Promise<void> {
		const state = this.settings.gettingStartedState;
		if (sourceNote.path !== getGettingStartedExperienceNotePath(state)) {
			return;
		}
		const practiceStage = getGettingStartedPracticeStage(state);
		const waitingForFirst = practiceStage === "waiting-for-first-audio";
		const waitingForShortcut = practiceStage === "waiting-for-shortcut-audio";
		if (!waitingForFirst && !waitingForShortcut) {
			return;
		}
		const startedAt = state.activeReview?.practiceStartedAt ??
			(waitingForFirst ? state.firstPracticeStartedAt : state.shortcutPracticeStartedAt);
		if (!startedAt) {
			return;
		}
		const content = await this.app.vault.cachedRead(sourceNote);
		const candidates = parseAudioLinks(content)
			.map((match) => this.audioFileService.resolveAudioFile(match.linkPath, sourceNote))
			.filter((file): file is TFile => Boolean(file))
			.filter((file) => isSupportedAudioFile(file))
			.map((file) => ({ path: file.path, createdAt: file.stat.ctime, value: file }));
		const audioFile = selectNewGettingStartedAudio(
			candidates,
			startedAt,
			this.gettingStartedKnownAudioPaths,
			waitingForFirst ? undefined : state.firstAudioPath
		);
		if (!audioFile) {
			return;
		}
		const recordedState = waitingForFirst
			? recordFirstGettingStartedAudio(state, audioFile.path)
			: recordShortcutGettingStartedAudio(state, audioFile.path);
		this.settings.gettingStartedState = waitingForShortcut
			? waitForShortcutGettingStartedTranscription(recordedState)
			: recordedState;
		await this.saveSettings();
		this.gettingStartedKnownAudioPaths.add(audioFile.path);
		await this.activateTaskCenterView({ revealGettingStarted: true });
		if (waitingForShortcut) {
			await this.openFileInMainWorkspace(sourceNote);
			const hotkey = formatHotkey(this.getGettingStartedHotkeys().transcribe);
			new Notice(
				hotkey
					? `录音已保存，请按 ${hotkey} 转写当前笔记全部音频。转写成功后会自动生成 AI 分析。`
					: "录音已保存，请执行“转写当前笔记全部音频”命令。",
				0
			);
		}
	}

	private async createGettingStartedExperienceNote(): Promise<void> {
		let note = this.getGettingStartedFile(
			getGettingStartedExperienceNotePath(this.settings.gettingStartedState)
		) ?? this.getGettingStartedFile(this.settings.gettingStartedState.experienceNotePath);
		if (!note) {
			note = await this.createNewGettingStartedExperienceNote();
		}
		await this.captureGettingStartedKnownAudioPaths(note);
		this.settings.gettingStartedState = beginFirstGettingStartedPractice(
			this.settings.gettingStartedState,
			note.path
		);
		await this.saveSettings();
		await this.openFileInMainWorkspace(note);
		await new Promise<void>((resolve) => window.setTimeout(resolve, 100));
		const started = this.executeObsidianCommand(AUDIO_RECORDER_START_COMMAND_ID);
		if (!started) {
			new Notice("无法启动核心录音机，请确认 Audio recorder 已开启后重试。");
			this.settings.gettingStartedState = cancelFirstGettingStartedRecording(
				this.settings.gettingStartedState
			);
			await this.saveSettings();
		} else {
			new Notice("录音已开始，说几句话后在右侧新人指引中点击停止录音。");
		}
		await this.activateTaskCenterView({ revealGettingStarted: true });
	}

	private async stopGettingStartedFirstRecording(): Promise<void> {
		if (!this.executeObsidianCommand(AUDIO_RECORDER_STOP_COMMAND_ID)) {
			new Notice("无法停止核心录音机，请确认录音正在进行。");
			this.settings.gettingStartedState = cancelFirstGettingStartedRecording(
				this.settings.gettingStartedState
			);
			await this.saveSettings();
			await this.activateTaskCenterView({ revealGettingStarted: true });
			return;
		}
		new Notice("正在等待 Obsidian 保存录音并插入体验笔记。");
		const note = this.getGettingStartedFile(
			getGettingStartedExperienceNotePath(this.settings.gettingStartedState)
		);
		if (note) {
			window.setTimeout(() => void this.detectGettingStartedAudio(note), 300);
		}
	}

	private async transcribeGettingStartedFirstRecording(): Promise<void> {
		const state = this.settings.gettingStartedState;
		const audioFile = this.getGettingStartedFile(getGettingStartedActiveAudioPath(state));
		const sourceNote = this.getGettingStartedFile(getGettingStartedExperienceNotePath(state));
		if (!audioFile || !sourceNote) {
			new Notice("体验录音或笔记不存在，请重新开始新人旅程。");
			return;
		}
		this.settings.gettingStartedState = beginFirstGettingStartedTranscription(state);
		await this.saveSettings();
		await this.openFileInMainWorkspace(sourceNote);
		const content = await this.app.vault.cachedRead(sourceNote);
		const audioMatch = parseAudioLinks(content).find((match) =>
			this.audioFileService.resolveAudioFile(match.linkPath, sourceNote)?.path === audioFile.path
		);
		const anchor = audioMatch
			? this.transcriptLinkService.captureAnchor(sourceNote, audioFile, audioMatch.linkPath, content)
			: undefined;
		const result = await this.processAudioToTranscript(audioFile, sourceNote, {
			audioLinkPath: audioMatch?.linkPath,
		onTranscriptFileReady: audioMatch
				? (transcriptFile, final) => this.insertTranscriptLink(anchor!, transcriptFile, final)
				: undefined
		});
		if (!result && getGettingStartedPracticeStage(this.settings.gettingStartedState) === "first-transcribing") {
			this.settings.gettingStartedState = cancelFirstGettingStartedTranscription(
				this.settings.gettingStartedState
			);
			await this.saveSettings();
			await this.activateTaskCenterView({ revealGettingStarted: true });
		}
	}

	private async startGettingStartedShortcutPractice(): Promise<void> {
		let state = this.settings.gettingStartedState;
		let note = this.getGettingStartedFile(getGettingStartedExperienceNotePath(state)) ??
			this.getGettingStartedFile(state.experienceNotePath);
		if (!note) {
			note = await this.createNewGettingStartedExperienceNote();
		}
		if (state.activeReview?.chapter === "shortcut") {
			state = {
				...state,
				activeReview: { ...state.activeReview, experienceNotePath: note.path }
			};
		} else if (!state.experienceNotePath) {
			state = { ...state, experienceNotePath: note.path };
		}
		this.settings.gettingStartedState = beginShortcutGettingStartedPractice(state);
		await this.captureGettingStartedKnownAudioPaths(note);
		await this.saveSettings();
		await this.openFileInMainWorkspace(note);
		const hotkeys = this.getGettingStartedHotkeys();
		new Notice(`请按 ${formatHotkey(hotkeys.start)} 开始录音，说几句话后按 ${formatHotkey(hotkeys.stop)} 停止。`, 0);
	}

	private async openGettingStartedExperienceNote(): Promise<void> {
		const state = this.settings.gettingStartedState;
		const note = this.getGettingStartedFile(getGettingStartedExperienceNotePath(state)) ??
			this.getGettingStartedFile(state.chapters.shortcut.latestReviewExperienceNotePath) ??
			this.getGettingStartedFile(state.chapters.first.latestReviewExperienceNotePath) ??
			this.getGettingStartedFile(state.experienceNotePath);
		if (!note) {
			new Notice("体验笔记不存在。");
			return;
		}
		await this.openFileInMainWorkspace(note);
	}

	private async waitForGettingStartedShortcutTranscription(): Promise<void> {
		this.settings.gettingStartedState = waitForShortcutGettingStartedTranscription(
			this.settings.gettingStartedState
		);
		await this.saveSettings();
		await this.openGettingStartedExperienceNote();
		new Notice(`请按 ${formatHotkey(this.getGettingStartedHotkeys().transcribe)} 开始转写，AI 分析会在转写成功后自动执行。`, 0);
	}

	private async initializeGettingStartedMemory(): Promise<void> {
		this.openMemoryInitialization(
			undefined,
			() => window.setTimeout(() => {
				void this.activateTaskCenterView({ revealGettingStarted: true });
			}, 0)
		);
	}

	private async startGettingStartedMemory(): Promise<void> {
		const transcript = this.getGettingStartedFile(
			getGettingStartedMemorySourcePath(this.settings.gettingStartedState)
		);
		if (!transcript || !this.isTranscriptMarkdownFile(transcript)) {
			new Notice("请先选择一份有效的 Echo Notes 转写稿。");
			return;
		}
		await this.startMemoryTask(transcript, undefined, true);
	}

	private async selectGettingStartedMemoryTranscript(): Promise<void> {
		const transcripts = this.getTranscriptMarkdownFiles();
		if (transcripts.length === 0) {
			new Notice("Vault 中还没有可用的 Echo Notes 转写稿。");
			return;
		}
		const transcript = await selectGettingStartedTranscript(this.app, transcripts);
		if (!transcript) {
			return;
		}
		let state = this.settings.gettingStartedState;
		if (!state.activeReview && state.chapters.memory.outcome === "skipped") {
			state = startGettingStartedReview(state, "memory");
		}
		const nextState = selectGettingStartedMemorySource(
			state,
			transcript.path
		);
		if (getGettingStartedMemorySourcePath(nextState) !== transcript.path) {
			new Notice("当前不在记忆准入阶段，请先点击“再学一次”后选择转写稿。");
			return;
		}
		this.settings.gettingStartedState = nextState;
		await this.saveSettings();
		new Notice(`已选择转写稿：${transcript.name}`);
		await this.activateTaskCenterView({ revealGettingStarted: true });
	}

	private async openGettingStartedTranscript(kind: "first" | "shortcut"): Promise<void> {
		const state = this.settings.gettingStartedState;
		const transcript = this.getGettingStartedFile(
			kind === "shortcut"
				? state.chapters.shortcut.latestReviewTranscriptPath ?? state.shortcutTranscriptPath
				: state.chapters.first.latestReviewTranscriptPath ?? state.firstTranscriptPath
		);
		if (!transcript) {
			new Notice("新人旅程转写稿不存在。");
			return;
		}
		await this.openFileInMainWorkspace(transcript);
	}

	private async openGettingStartedMemoryCandidate(): Promise<void> {
		const state = this.settings.gettingStartedState;
		const candidate = this.getGettingStartedFile(
			state.chapters.memory.latestReviewCandidatePath ?? state.memoryCandidatePath
		);
		if (!candidate) {
			new Notice("候选记忆文件不存在或旧版新人指引未记录该路径。");
			return;
		}
		await this.openFileInMainWorkspace(candidate);
	}

	private getGettingStartedFile(path: string | undefined): TFile | null {
		if (!path) {
			return null;
		}
		const file = this.app.vault.getAbstractFileByPath(path);
		return file instanceof TFile ? file : null;
	}

	private async createNewGettingStartedExperienceNote(): Promise<TFile> {
		const path = getAvailableGettingStartedNotePath((candidatePath) =>
			Boolean(this.app.vault.getAbstractFileByPath(candidatePath))
		);
		return this.app.vault.create(
			path,
			"---\necho_notes_getting_started: true\n---\n\n# Echo Notes 首次体验\n\n"
		);
	}

	private async openFileInMainWorkspace(file: TFile): Promise<void> {
		const activeMarkdownView = this.app.workspace.getActiveViewOfType(MarkdownView);
		const leaf = activeMarkdownView?.leaf ?? this.app.workspace.getLeaf("tab");
		await leaf.openFile(file);
		this.app.workspace.setActiveLeaf(leaf, { focus: true });
	}

	private executeObsidianCommand(commandId: string): boolean {
		return (this.app as unknown as AppWithInternals).commands?.executeCommandById?.(commandId) ?? false;
	}

	private async captureGettingStartedKnownAudioPaths(sourceNote: TFile): Promise<void> {
		const content = await this.app.vault.cachedRead(sourceNote);
		this.gettingStartedKnownAudioPaths = new Set(
			parseAudioLinks(content)
				.map((match) => this.audioFileService.resolveAudioFile(match.linkPath, sourceNote)?.path)
				.filter((path): path is string => Boolean(path))
		);
	}

	private async markGettingStartedRunning(
		kind: GettingStartedFailureKind,
		targetPath: string
	): Promise<void> {
		if (!this.matchesGettingStartedTarget(kind, targetPath)) {
			return;
		}
		this.settings.gettingStartedState = markGettingStartedTaskRunning(
			this.settings.gettingStartedState,
			kind
		);
		await this.saveSettings();
		await this.activateTaskCenterView({ revealGettingStarted: true });
	}

	private async markGettingStartedTranscriptionSuccess(audioPath: string, transcriptPath: string): Promise<void> {
		const nextState = recordGettingStartedTranscription(
			this.settings.gettingStartedState,
			audioPath,
			transcriptPath
		);
		if (JSON.stringify(nextState) === JSON.stringify(this.settings.gettingStartedState)) {
			return;
		}
		this.settings.gettingStartedState = nextState;
		await this.saveSettings();
		await this.activateTaskCenterView({ revealGettingStarted: true });
	}

	private async markGettingStartedAnalysisSuccess(transcriptPath: string): Promise<void> {
		const nextState = recordGettingStartedAnalysis(this.settings.gettingStartedState, transcriptPath);
		if (JSON.stringify(nextState) === JSON.stringify(this.settings.gettingStartedState)) {
			return;
		}
		this.settings.gettingStartedState = nextState;
		await this.saveSettings();
		const transcript = this.getGettingStartedFile(transcriptPath);
		if (transcript) {
			await this.openFileInMainWorkspace(transcript);
		}
		await this.activateTaskCenterView({ revealGettingStarted: true });
	}

	private async markGettingStartedMemorySuccess(transcriptPath: string, candidatePath: string): Promise<void> {
		const nextState = recordGettingStartedMemory(
			this.settings.gettingStartedState,
			transcriptPath,
			candidatePath
		);
		if (JSON.stringify(nextState) === JSON.stringify(this.settings.gettingStartedState)) {
			return;
		}
		this.settings.gettingStartedState = nextState;
		await this.saveSettings();
		await this.activateTaskCenterView();
	}

	private async markGettingStartedFailure(
		kind: GettingStartedFailureKind,
		targetPath: string,
		taskId: string
	): Promise<void> {
		if (!this.matchesGettingStartedTarget(kind, targetPath)) {
			return;
		}
		this.settings.gettingStartedState = recordGettingStartedFailure(
			this.settings.gettingStartedState,
			kind,
			taskId
		);
		await this.saveSettings();
		await this.activateTaskCenterView({ revealGettingStarted: true });
	}

	private matchesGettingStartedTarget(kind: GettingStartedFailureKind, targetPath: string): boolean {
		const state = this.settings.gettingStartedState;
		const review = state.activeReview;
		if (review) {
			if (kind === "transcription") {
				return (review.chapter === "first" || review.chapter === "shortcut") &&
					targetPath === review.audioPath;
			}
			if (kind === "analysis") {
				return review.chapter === "shortcut" && targetPath === review.transcriptPath;
			}
			return review.chapter === "memory" && targetPath === review.memorySourceTranscriptPath;
		}
		if (state.status !== "in-progress") {
			return false;
		}
		if (kind === "transcription") {
			return state.step === "first-practice" && targetPath === state.firstAudioPath ||
				state.step === "shortcut-practice" && targetPath === state.shortcutAudioPath;
		}
		if (kind === "analysis") {
			return state.step === "shortcut-practice" &&
				state.chapters.shortcut.outcome === "pending" &&
				targetPath === state.shortcutTranscriptPath;
		}
		return getCurrentGettingStartedChapter(state) === "memory" &&
			targetPath === getGettingStartedMemorySourcePath(state);
	}

	private notifySettingsChanged(): void {
		for (const listener of this.settingsListeners) {
			listener();
		}
	}

	private notifyGettingStartedChanged(): void {
		for (const listener of this.gettingStartedListeners) {
			listener();
		}
	}

	async openTaskCenterTask(task: EchoNotesTask): Promise<void> {
		const path = task.outputPath ?? task.targetPath;
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			new Notice(`任务文件不存在：${path}`);
			return;
		}

		await this.openFileInMainWorkspace(file);
	}

	isOfficialAudioRecorderEnabled(): boolean | null {
		const internalPlugins = this.getInternalPlugins();
		const internalPlugin = this.getInternalPlugin(AUDIO_RECORDER_PLUGIN_ID);
		if (!internalPlugins || !internalPlugin) {
			return null;
		}

		if (typeof internalPlugin.enabled === "boolean") {
			return internalPlugin.enabled;
		}

		if (typeof internalPlugins.getEnabledPluginById === "function") {
			return Boolean(internalPlugins.getEnabledPluginById(AUDIO_RECORDER_PLUGIN_ID));
		}

		return null;
	}

	async ensureOfficialAudioRecorderEnabled(notify = false): Promise<"enabled" | "unavailable" | "failed"> {
		if (this.isOfficialAudioRecorderEnabled() === true) {
			this.coreRecordingStorageAdapter?.refresh();
			return "enabled";
		}
		const internalPlugins = this.getInternalPlugins();
		const internalPlugin = this.getInternalPlugin(AUDIO_RECORDER_PLUGIN_ID);
		if (!internalPlugins || !internalPlugin) {
			if (notify) {
				new Notice("当前 Obsidian 版本无法自动开启核心录音机，请到核心插件设置中手动开启“录音机”。");
			}
			return "unavailable";
		}

		try {
			if (typeof internalPlugins.setEnable === "function") {
				await internalPlugins.setEnable(AUDIO_RECORDER_PLUGIN_ID, true);
			} else if (typeof internalPlugin.enable === "function") {
				await internalPlugin.enable(true);
			} else if (typeof internalPlugins.enablePlugin === "function") {
				await internalPlugins.enablePlugin(AUDIO_RECORDER_PLUGIN_ID);
			} else {
				if (notify) {
					new Notice("无法自动开启 Obsidian 核心录音机，请到核心插件设置中手动开启“录音机”。");
				}
				return "unavailable";
			}
		} catch (error) {
			if (notify) {
				new Notice(`自动开启 Obsidian 核心录音机失败：${getErrorMessage(error)}`);
			}
			this.log("自动开启 Obsidian 核心录音机失败", error);
			return "failed";
		}
		this.coreRecordingStorageAdapter?.refresh();
		const enabledState = this.isOfficialAudioRecorderEnabled();
		if (enabledState !== true) {
			if (notify) {
				new Notice(enabledState === null
					? "无法确认 Obsidian 核心录音机是否已开启，请到核心插件设置中检查。"
					: "Obsidian 核心录音机未能自动开启，请到核心插件设置中手动开启。");
			}
			return enabledState === null ? "unavailable" : "failed";
		}

		if (notify) {
			new Notice("已开启 Obsidian 核心插件录音机。");
		}
		return "enabled";
	}

	getOfficialAudioRecorderStartHotkey(): EchoNotesHotkeySetting {
		return this.getObsidianCommandHotkey(AUDIO_RECORDER_START_COMMAND_ID, this.settings.officialRecorderStartHotkey);
	}

	getOfficialAudioRecorderStopHotkey(): EchoNotesHotkeySetting {
		return this.getObsidianCommandHotkey(AUDIO_RECORDER_STOP_COMMAND_ID, this.settings.officialRecorderStopHotkey);
	}

	async setOfficialAudioRecorderStartHotkey(hotkey: EchoNotesHotkeySetting): Promise<boolean> {
		return this.setObsidianCommandHotkey(
			AUDIO_RECORDER_START_COMMAND_ID,
			hotkey,
			"开始录音",
			"Obsidian 核心插件录音机",
			"officialRecorderStartHotkey"
		);
	}

	async setOfficialAudioRecorderStopHotkey(hotkey: EchoNotesHotkeySetting): Promise<boolean> {
		return this.setObsidianCommandHotkey(
			AUDIO_RECORDER_STOP_COMMAND_ID,
			hotkey,
			"停止录音",
			"Obsidian 核心插件录音机",
			"officialRecorderStopHotkey"
		);
	}

	async setTranscribeAllAudioHotkey(hotkey: EchoNotesHotkeySetting): Promise<boolean> {
		const commandId = `${this.manifest.id}:transcribe-all-audio-files-in-current-note`;
		return this.setObsidianCommandHotkey(
			commandId,
			hotkey,
			"转写当前笔记全部音频",
			"Echo Notes",
			"transcribeAllAudioHotkey"
		);
	}

	getApiKey(provider: TranscriptionProviderId = getSelectedTranscriptionConfig(this.settings).provider, baseUrl?: string): string {
		if (provider === "meetingsense") {
			const active = this.settings.offlineTranscription;
			if (active.provider !== provider || baseUrl !== undefined && active.baseUrl !== baseUrl) return "";
			return readMeetingSenseCredential(this.app.secretStorage, active.baseUrl)?.apiKey ?? "";
		}
		if (provider === GOOGLE_TRANSCRIBE_PROVIDER_ID) {
			return this.app.secretStorage.getSecret(getTranscriptionApiKeySecretId(provider)) ?? "";
		}
		const key = this.app.secretStorage.getSecret(getTranscriptionApiKeySecretId(provider));
		return key ?? (provider === "local-openai-compatible" ? "" : this.settings.apiKey ?? "");
	}

	async saveApiKey(provider: TranscriptionProviderId, apiKey: string, baseUrl?: string): Promise<void> {
		if (provider === "meetingsense") {
			const current = this.settings.offlineTranscription;
			if (apiKey.trim() && (current.provider !== provider || !baseUrl || current.baseUrl !== baseUrl)) {
				throw new Error("转写地址已变化，请为当前地址重新输入个人密钥。");
			}
			writeMeetingSenseCredential(this.app.secretStorage, baseUrl ?? current.baseUrl, apiKey);
			this.notifySettingsChanged();
			return;
		}
		const previousGoogleKey = provider === GOOGLE_TRANSCRIBE_PROVIDER_ID
			? this.getApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID).trim()
			: "";
		try {
			this.app.secretStorage.setSecret(getTranscriptionApiKeySecretId(provider), apiKey);
		} catch (error) {
			this.log("API Key 保存失败", error);
			throw new Error(`无法写入 Obsidian SecretStorage：${getSanitizedErrorMessage(error)}`, { cause: error });
		}
		if (provider === GOOGLE_TRANSCRIBE_PROVIDER_ID && previousGoogleKey !== apiKey.trim()) {
			const invalidated = this.getGoogleUploadReminderStore().invalidateOnKeyChange();
			if (!invalidated.ok) {
				new Notice(
					this.settings.copyLanguage === "en"
						? invalidated.persisted
							? "Google API Key saved and upload confirmation has been invalidated across restarts, though the stale local storage entry could not be cleared."
							: "Google API Key saved, but the upload reminder invalidation could not be persisted to storage; upload confirmation has been restored for this session."
						: invalidated.persisted
							? "Google API Key 已保存，已使旧上传免提醒在重启后失效，但未能清理本机存储中的旧记录。"
							: "Google API Key 已保存，但未能将上传提醒失效状态持久化到存储；本次会话已自动恢复上传提醒。"
				);
			}
		}
		if (this.settings.apiKey !== undefined) {
			if (provider === GOOGLE_TRANSCRIBE_PROVIDER_ID) {
				const legacy = typeof this.settings.apiKey === "string" ? this.settings.apiKey.trim() : "";
				if (legacy && this.app.secretStorage.getSecret(LEGACY_API_KEY_SECRET_ID)?.trim() !== legacy) {
					preserveUnboundTranscriptionKey(this.app.secretStorage, legacy);
				}
			}
			delete this.settings.apiKey;
			await this.saveSettings();
		} else {
			this.notifySettingsChanged();
		}
	}

	async getGoogleUploadReminderStatus(settings: EchoNotesSettings = this.settings): Promise<GoogleUploadReminderStatus> {
		return this.getGoogleUploadReminderStore().getStatus(settings);
	}

	resetGoogleUploadReminder(): GoogleUploadReminderResetResult {
		const result = this.getGoogleUploadReminderStore().reset(this.settings.copyLanguage);
		this.notifySettingsChanged();
		return result;
	}

	private getGoogleUploadReminderStore(): GoogleUploadReminderStore {
		return (this.googleUploadReminderStore ??= new GoogleUploadReminderStore(this.app));
	}

	private getGoogleUploadReminderWriteFailedNotice(): string {
		return this.settings.copyLanguage === "en"
			? "Could not save your \"don't remind me again\" preference locally. This transcription will continue, and you will be prompted again next time."
			: "未能在本机保存“我已知晓，不再提醒”选择。本次转写将继续，下次手动转写仍会提醒。";
	}

	getCachedAudioInputDevices(): AudioInputDevice[] {
		return this.audioInputDevices.slice();
	}

	async refreshAudioInputDevices(): Promise<AudioInputDevice[]> {
		this.audioInputDevices = await listAudioInputDevices(true);
		const selectedDeviceId = this.settings.realtimeTranscription.inputDeviceId;
		if (selectedDeviceId && !this.audioInputDevices.some((device) => device.deviceId === selectedDeviceId)) {
			this.settings.realtimeTranscription.inputDeviceId = "";
			await this.saveSettings();
			new Notice("原麦克风设备已不可用，已回退到系统默认麦克风。");
		}
		return this.getCachedAudioInputDevices();
	}

	getAnalysisApiKey(): string {
		return this.app.secretStorage.getSecret(getAnalysisApiKeySecretId(this.settings.analysisProvider)) ?? this.settings.analysisApiKey ?? "";
	}

	async saveAnalysisApiKey(apiKey: string): Promise<void> {
		try {
			this.app.secretStorage.setSecret(getAnalysisApiKeySecretId(this.settings.analysisProvider), apiKey);
		} catch (error) {
			this.log("分析 API Key 保存失败", error);
			throw new Error(`无法写入 Obsidian SecretStorage：${getSanitizedErrorMessage(error)}`, { cause: error });
		}
		if (this.settings.analysisApiKey !== undefined) {
			delete this.settings.analysisApiKey;
			await this.saveSettings();
		} else {
			this.notifySettingsChanged();
		}
	}

	getMemoryApiKey(): string {
		return this.app.secretStorage.getSecret(getMemoryApiKeySecretId(this.settings.memoryProvider)) ?? "";
	}

	async saveMemoryApiKey(apiKey: string): Promise<void> {
		try {
			this.app.secretStorage.setSecret(getMemoryApiKeySecretId(this.settings.memoryProvider), apiKey);
		} catch (error) {
			this.log("记忆 API Key 保存失败", error);
			throw new Error(`无法写入 Obsidian SecretStorage：${getSanitizedErrorMessage(error)}`, { cause: error });
		}
	}

	openMemoryInitialization(onInitialized?: () => void, onClosed?: () => void): void {
		if (this.settings.memoryInitialized) {
			new Notice("Echo Memory 已初始化。");
			void this.openMemoryHome().finally(() => onClosed?.());
			return;
		}
		new MemoryInitializationModal(this.app, async (profile) => {
			const homeFile = await this.memoryService.initialize(this.settings, profile);
			this.settings.memoryInitialized = true;
			this.settings.memoryEnabled = true;
			this.settings.memoryPathLanguage = this.settings.copyLanguage;
			await this.saveSettings();
			onInitialized?.();
			await this.app.workspace.getLeaf(false).openFile(homeFile);
			new Notice("Echo Memory 已初始化并启用。");
		}, onClosed).open();
	}

	async openMemoryHome(): Promise<void> {
		try {
			const homeFile = await this.memoryService.getHomeFile(this.settings);
			await this.app.workspace.getLeaf(false).openFile(homeFile);
		} catch (error) {
			new Notice(getErrorMessage(error));
		}
	}

	async getMemoryControlCenterSummary(): Promise<MemoryControlCenterSummary> {
		const initialized = this.settings.memoryInitialized;
		const diagnostics = diagnoseMemoryProviderSettings({
			provider: this.settings.memoryProvider,
			baseUrl: this.settings.memoryBaseUrl,
			model: this.settings.memoryModel,
			apiKey: this.getMemoryApiKey()
		});
		const modelReady = initialized && diagnostics.canAttempt;
		let pending: MemoryControlCenterSummary["pending"] = initialized
			? { total: 0, coreCandidate: 0, longTermCandidate: 0, workingCandidate: 0, lowPriority: 0 }
			: null;
		if (initialized) {
			try {
				pending = (await this.memoryService.getMemoryInboxContext(this.settings)).counts;
			} catch (error) {
				this.log("读取记忆控制中心状态失败", error);
				pending = null;
			}
		}

		let nextAction: MemoryControlCenterSummary["nextAction"];
		if (!initialized) {
				nextAction = {
					id: "initialize",
					title: "先初始化记忆工作区",
				description: "初始化只会在 Vault 内创建记忆目录，并收集称呼、当前角色和近期目标。",
				label: "初始化记忆库",
				hint: "完成后才能保存候选记忆和审核记录。"
			};
		} else if (!modelReady) {
			nextAction = {
				id: "configure-model",
				title: "连接一个记忆模型",
				description: "记忆提取使用独立的服务商、模型和 API Key，不会复用 AI 分析配置。",
				label: "配置模型连接",
				hint: diagnostics.errors[0] ?? "填写 API Key 后可开始提取。"
			};
		} else if (pending !== null && pending.total > 0) {
				nextAction = {
					id: "review",
					title: "有记忆候选等待你的判断",
					description: "先审核候选，再决定哪些内容进入长期记忆；AI 只提出建议，不会自动批准。",
					label: "立即开始审核",
				hint: `当前有 ${pending.total} 条待审核候选。`
			};
		} else {
			const activeFile = this.app.workspace.getActiveFile();
			if (activeFile instanceof TFile && this.isTranscriptMarkdownFile(activeFile)) {
			nextAction = {
				id: "extract-current",
				title: "从当前转写稿提取候选",
				description: "插件会读取当前转写正文和成功的 AI 纪要，生成可逐条审核的候选记忆。",
				label: "提取当前转写稿",
				hint: "提取前会显示发送内容与隐私提示。"
			};
			} else {
				nextAction = {
					id: "select-source",
					title: "选择一份转写稿开始",
					description: "从 Vault 中选择 Echo Notes 转写稿，作为第一次记忆提取的来源。",
					label: "选择转写稿并提取",
					hint: "只会列出 Echo Notes 识别的转写稿。"
				};
			}
		}
		return {
			initialized,
			modelReady,
			autoEnabled: initialized && this.settings.memoryEnabled,
			pending,
			nextAction
		};
	}

	async runMemoryControlCenterAction(action: MemoryControlCenterActionId): Promise<void> {
		switch (action) {
			case "initialize":
				this.openMemoryInitialization();
				break;
			case "configure-model":
				await this.openSettingsDestination("memory-model", { guide: "provider-api-key" });
				break;
			case "review":
				await this.openMemoryInbox();
				break;
			case "extract-current":
				await this.handleExtractMemoryFromCurrentTranscript();
				break;
			case "select-source":
				await this.selectMemoryTranscriptAndExtract();
				break;
		}
	}

	private async selectMemoryTranscriptAndExtract(): Promise<void> {
		const transcripts = this.getTranscriptMarkdownFiles();
		if (transcripts.length === 0) {
			new Notice("Vault 中还没有可用的 Echo Notes 转写稿。");
			return;
		}
		const transcript = await selectGettingStartedTranscript(this.app, transcripts);
		if (transcript) {
			if (await this.confirmMemoryExtraction(transcript)) {
				await this.startMemoryTask(transcript, undefined, true);
			}
		}
	}

	private async confirmMemoryExtraction(transcriptFile: TFile): Promise<boolean> {
		return this.confirmAction(
			"提取候选记忆",
			`来源：${transcriptFile.name}\n\n将把转写正文和本批成功的 AI 纪要发送到独立的记忆服务商（${this.settings.memoryProvider} / ${this.settings.memoryModel}）。长文本可能分块多次调用并产生费用；API Key 仅保存在 Obsidian SecretStorage。\n\n提取结果会先进入审核中心，不会自动成为长期记忆。`,
			"确认并提取"
		);
	}

	async openMemoryTimeline(): Promise<void> {
		try {
			const timelineFile = await this.memoryService.getTimelineFile(this.settings);
			await this.app.workspace.getLeaf(false).openFile(timelineFile);
		} catch (error) {
			new Notice(getErrorMessage(error));
		}
	}

	async openTranscriptionEnhancementManager(): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		try {
			const documents = await this.memoryService.getTranscriptionEnhancementDocuments(this.settings);
			new TranscriptionEnhancementManagerModal(this.app, {
				store: documents.candidates,
				onSave: async (updated) => {
					await this.memoryService.saveTranscriptionEnhancementStore(this.settings, updated);
				},
				onOpenManualFile: () => this.openTranscriptionEnhancementManualFile(),
				onOpenCandidateFile: () => this.openTranscriptionEnhancementCandidateFile(),
				onOpenSource: async (path) => {
					await this.app.workspace.openLinkText(path, "", false);
				}
			}).open();
		} catch (error) {
			new Notice(`无法打开 AI 术语候选审核：${getErrorMessage(error)}`);
		}
	}

	async openTranscriptionEnhancementManualFile(): Promise<void> {
		try {
			const file = await this.memoryService.getTranscriptionEnhancementFile(this.settings);
			await this.app.workspace.getLeaf(false).openFile(file);
		} catch (error) {
			new Notice(`无法打开人工配置：${getErrorMessage(error)}`);
		}
	}

	async openTranscriptionEnhancementCandidateFile(): Promise<void> {
		try {
			const file = await this.memoryService.getTranscriptionEnhancementCandidateFile(this.settings);
			await this.app.workspace.getLeaf(false).openFile(file);
		} catch (error) {
			new Notice(`无法打开术语候选文件：${getErrorMessage(error)}`);
		}
	}

	async getTranscriptionEnhancementSummary(): Promise<{
		manualTermCount: number;
		manualPromptCount: number;
		pendingCandidateCount: number;
	}> {
		const { stats } = await this.memoryService.getTranscriptionEnhancementDocuments(this.settings, getSelectedTranscriptionConfig(this.settings).provider === "local-openai-compatible");
		return stats;
	}

	async openTranscriptionEnhancementPreview(): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		try {
			const activeFile = this.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? undefined;
			const config = getSelectedTranscriptionConfig(this.settings);
			const localOnly = config.provider === "local-openai-compatible";
			const flags = localOnly ? config.localEnhancement : config.aliyunFiletrans;
			const snapshot = await this.memoryService.buildTranscriptionEnhancement(this.settings, activeFile, {
				localOnly,
				enableHotwords: flags?.hotwordEnhancementEnabled ?? false,
				enableContext: flags?.contextEnhancementEnabled ?? false
			});
			new TranscriptionEnhancementPreviewModal(this.app, {
				snapshot, localOnly,
				sourceLabel: activeFile ? `当前笔记：${activeFile.basename}` : "无活动 Markdown 笔记 · 仅全局"
			}).open();
		} catch (error) {
			new Notice(`无法预览转写增强：${getErrorMessage(error)}`);
		}
	}

	async resetTranscriptionEnhancementExamples(): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		const confirmed = await this.confirmAction(
			"重置转写增强示例",
			"将清空当前人工术语、固定 Prompt 和所有 AI 候选审核数据，然后重新生成一套不会生效的教学示例。重置前会在 Echo Memory 的 99 系统目录中保存完整备份。",
			"确认重置",
			true
		);
		if (!confirmed) return;
		try {
			const result = await this.memoryService.resetTranscriptionEnhancementExamples(this.settings);
			await this.app.workspace.getLeaf(false).openFile(result.manualFile);
			new Notice(`已重置示例配置。原内容已备份至：${result.backupPath}`);
		} catch (error) {
			new Notice(`重置示例配置失败：${getErrorMessage(error)}`);
		}
	}

	async generateTranscriptionTermCandidates(): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		const confirmed = await this.confirmAction(
			"生成术语候选",
			"此操作会把已批准、关系解析后仍生效的记忆发送给当前记忆模型，用于生成待审核术语候选。候选确认前不会进入转写请求。",
			"确认生成"
		);
		if (!confirmed) {
			return;
		}
		try {
			const result = await this.memoryService.generateTranscriptionTermCandidates(
				this.settings,
				this.getMemoryApiKey()
			);
			new Notice(`已生成 ${result.addedCount} 个待审核术语候选。`);
			await this.openTranscriptionEnhancementManager();
		} catch (error) {
			new Notice(`生成术语候选失败：${getErrorMessage(error)}`);
		}
	}

	private confirmAction(title: string, message: string, confirmLabel: string, warning = false): Promise<boolean> {
		return new Promise((resolve) => {
			new EchoNotesConfirmModal(this.app, title, message, confirmLabel, resolve, warning).open();
		});
	}

	async openPersonalAgentContextPackage(): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		try {
			const context = await this.memoryService.getMemoryContextPackageContext(this.settings);
			new MemoryContextModal(this.app, context.entries, context.choices, context.language, {
				onGenerate: async (options) => {
					const result = await this.memoryService.createMemoryContextPackage(this.settings, options);
					const file = this.app.vault.getAbstractFileByPath(result.path);
					if (!(file instanceof TFile)) {
						throw new Error(`上下文包已生成，但文件不存在：${result.path}`);
					}
					await this.app.workspace.getLeaf(false).openFile(file);
					new Notice(`Personal Agent 上下文包已生成：${result.preview.includedCount}/${result.preview.matchingCount} 条记忆。`);
				}
			}).open();
		} catch (error) {
			new Notice(`无法打开 Personal Agent 上下文包：${getErrorMessage(error)}`);
		}
	}

	async rebuildMemoryProfiles(): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		const taskId = createTaskId("memory", this.settings.memoryRootFolder, "rebuild");
		this.taskCenter.upsertTask({
			id: taskId,
			kind: "memory",
			title: "重建 Echo Memory 画像与聚合视图",
			status: "running",
			stage: "正在读取记忆候选包",
			targetPath: this.settings.memoryRootFolder,
			provider: "本地编译器",
			model: "候选包 Schema v1",
			recovery: { kind: "memory-rebuild" },
			completedAt: undefined,
			error: undefined,
			retry: { label: "重试重建", run: () => this.rebuildMemoryProfiles() }
		});
		try {
			const count = await this.memoryService.compileProfiles(this.settings);
			const homeFile = await this.memoryService.getHomeFile(this.settings);
			this.taskCenter.updateTask(taskId, {
				status: "success",
				stage: `已重建 ${count} 份画像和 3 份聚合视图`,
				outputPath: homeFile.path,
				completedAt: Date.now()
			});
			new Notice(`Echo Memory 已从候选包重建 ${count} 份画像和 3 份聚合视图。`);
		} catch (error) {
			const message = getErrorMessage(error);
			this.taskCenter.updateTask(taskId, {
				status: "failed",
				stage: "画像与聚合视图重建失败",
				error: message,
				completedAt: Date.now()
			});
			new Notice(`Echo Memory 画像与聚合视图重建失败：${message}`);
		}
	}

	async reviewCurrentMemoryCandidate(): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		const currentFile = this.app.workspace.getActiveFile();
		if (!currentFile) {
			new Notice("请先打开一个 Echo Memory 候选包或审核文件。");
			return;
		}
		await this.openMemoryCandidateReview(currentFile);
	}

	async openMemoryCenter(initialTab: "overview" | "inbox" = "overview"): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		const modal = new MemoryCenterModal(this.app, initialTab, this.createMemoryCenterCallbacks());
		modal.open();
	}

	async getMemoryInboxContext(): Promise<MemoryInboxContext> {
		return this.memoryService.getMemoryInboxContext(this.settings);
	}

	async saveMemoryReview(candidatePath: string, updates: readonly MemoryReviewUpdate[]): Promise<void> {
		await this.memoryService.saveMemoryReview(this.settings, candidatePath, updates);
	}

	private createMemoryCenterCallbacks(): MemoryCenterCallbacks {
		return {
			getSummary: () => this.getMemoryControlCenterSummary(),
			runAction: (action) => this.runMemoryControlCenterAction(action),
			openSettings: async () => {
				await this.openSettingsDestination("memory-model");
			},
			openHome: () => this.openMemoryHome(),
			openTimeline: () => this.openMemoryTimeline(),
			manageRelations: () => this.manageCurrentMemoryRelations(),
			manageEnhancement: () => this.openTranscriptionEnhancementManager(),
			openContextPackage: () => this.openPersonalAgentContextPackage(),
			inbox: {
				onSave: async (candidatePath, updates) => {
					await this.memoryService.saveMemoryReview(this.settings, candidatePath, updates);
				},
				onReload: () => this.memoryService.getMemoryInboxContext(this.settings),
				onCreateCandidates: () => {
					void this.runMemoryControlCenterAction("select-source");
				},
				onOpenCandidate: (candidatePath) => {
					const file = this.app.vault.getAbstractFileByPath(candidatePath);
					if (file instanceof TFile) {
						void this.app.workspace.getLeaf(false).openFile(file);
					}
				}
			}
		};
	}

	renderMemoryCenter(containerEl: HTMLElement, initialTab: MemoryCenterTab = "overview"): MemoryCenterView {
		const view = new MemoryCenterView(this.app, containerEl, initialTab, this.createMemoryCenterCallbacks());
		view.render();
		return view;
	}

	async openMemoryInbox(): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		await this.openMemoryCenter("inbox");
	}

	private async openCurrentProofreadingReview(): Promise<void> {
		const transcriptFile = this.app.workspace.getActiveFile();
		if (!(transcriptFile instanceof TFile)) {
			new Notice("请先打开包含双模型校对记录的转写稿。");
			return;
		}
		const content = await this.app.vault.cachedRead(transcriptFile);
		const document = await this.transcriptService.getProofreadingDocument(transcriptFile, content);
		if (!document) {
			new Notice("当前文件没有完整的双模型校对记录，或记录已被手动修改。不会覆盖现有内容。");
			return;
		}
		const audioPath = /^source_audio_path:\s*"?([^"\n]+)"?\s*$/m.exec(content)?.[1];
		const audioFile = audioPath ? this.app.vault.getAbstractFileByPath(audioPath) : null;
		const audioUrl = audioFile instanceof TFile ? this.app.vault.adapter.getResourcePath(audioFile.path) : undefined;
		new ProofreadingReviewModal(this.app, document.session, {
			audioUrl,
			save: async (session) => this.transcriptService.saveProofreadingSession(transcriptFile, session)
		}).open();
	}

	async reviewMemoryCandidatePath(path: string): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			new Notice(`候选记忆文件不存在：${path}`);
			return;
		}
		await this.openMemoryCandidateReview(file);
	}

	private async openMemoryCandidateReview(file: TFile): Promise<void> {
		try {
			const context = await this.memoryService.getReviewContext(this.settings, file);
			new MemoryReviewModal(this.app, context.candidate, context.review, async (updates) => {
				const result = await this.memoryService.saveMemoryReview(this.settings, context.candidatePath, updates);
				const reviewFile = this.app.vault.getAbstractFileByPath(result.reviewPath);
				if (reviewFile instanceof TFile) {
					await this.app.workspace.getLeaf(false).openFile(reviewFile);
				}
				const compilation = result.compiledProfiles === undefined
					? "画像与聚合视图未自动重建"
					: `已重建 ${result.compiledProfiles} 份画像和 3 份聚合视图`;
				new Notice(
					`审核已保存：批准 ${result.counts.approved} 条，拒绝 ${result.counts.rejected} 条，待审核 ${result.counts.pending} 条；${compilation}。`
				);
			}).open();
		} catch (error) {
			new Notice(`无法打开候选审核：${getErrorMessage(error)}`);
		}
	}

	private showMemoryReviewNotice(message: string, candidatePath: string): void {
		const fragment = createFragment();
		fragment.createSpan({ text: message });
		fragment.appendText(" ");
		const buttonEl = fragment.createEl("button", {
			cls: "echo-notes-notice-action",
			text: "立即审核",
			attr: { type: "button" }
		});
		const notice = new Notice(fragment, 12000);
		buttonEl.addEventListener("click", () => {
			notice.hide();
			void this.reviewMemoryCandidatePath(candidatePath);
		});
	}

	async manageCurrentMemoryRelations(): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		const currentFile = this.app.workspace.getActiveFile();
		if (!currentFile) {
			new Notice("请先打开一个 Echo Memory 候选包或审核文件。");
			return;
		}
		try {
			const context = await this.memoryService.getMemoryRelationContext(this.settings, currentFile);
			const reloadContext = async () => {
				const candidateFile = this.app.vault.getAbstractFileByPath(context.candidatePath);
				if (!(candidateFile instanceof TFile)) {
					throw new Error(`记忆候选包不存在：${context.candidatePath}`);
				}
				return this.memoryService.getMemoryRelationContext(this.settings, candidateFile);
			};
			new MemoryRelationModal(this.app, context, {
				onConfirm: async (input) => {
					const result = await this.memoryService.confirmMemoryRelation(
						this.settings,
						context.candidatePath,
						input.type,
						input.source,
						input.target,
						input.note
					);
					const compilation = result.compiledProfiles === undefined
						? "画像与聚合视图未自动重建"
						: `已重建 ${result.compiledProfiles} 份画像和 3 份聚合视图`;
					new Notice(`记忆关系已确认：${compilation}。`);
					return reloadContext();
				},
				onRevoke: async (relationId, note) => {
					const result = await this.memoryService.revokeMemoryRelation(
						this.settings,
						context.candidatePath,
						relationId,
						note
					);
					const compilation = result.compiledProfiles === undefined
						? "画像与聚合视图未自动重建"
						: `已重建 ${result.compiledProfiles} 份画像和 3 份聚合视图`;
					new Notice(`记忆关系已撤销：${compilation}。`);
					return reloadContext();
				}
			}).open();
		} catch (error) {
			new Notice(`无法管理记忆关系：${getErrorMessage(error)}`);
		}
	}

	async suggestCurrentMemoryRelations(): Promise<void> {
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		const currentFile = this.app.workspace.getActiveFile();
		if (!currentFile) {
			new Notice("请先打开一个 Echo Memory 候选包或审核文件。");
			return;
		}
		try {
			const { suggestions } = await this.memoryService.getMemoryRelationSuggestions(
				this.settings,
				currentFile
			);
			new MemoryRelationSuggestionModal(this.app, suggestions, {
				onConfirm: async (input) => {
					const result = await this.memoryService.confirmMemoryRelation(
						this.settings,
						input.source.candidatePath,
						input.type,
						input.source,
						input.target,
						input.note
					);
					const compilation = result.compiledProfiles === undefined
						? "画像与聚合视图未自动重建"
						: `已重建 ${result.compiledProfiles} 份画像和 3 份聚合视图`;
					new Notice(`记忆关系已确认：${compilation}。`);
				}
			}).open();
		} catch (error) {
			new Notice(`无法发现相关记忆：${getErrorMessage(error)}`);
		}
	}

	refreshServices(): void {
		this.audioFileService = new AudioFileService(this.app);
		this.transcriptService = new TranscriptService(this.app, this.settings);
		this.linkService = new LinkService(this.app, this.settings);
		this.transcriptLinkService = new TranscriptLinkService(this.app, this.audioFileService, this.linkService, {
			withMutatingFile: (file, operation) => this.withMutatingFile(file, operation),
			isDisposed: () => this.unloading
		});
		this.analysisService = new AnalysisService(this.app);
		this.memoryService = new MemoryService(this.app, async (input) => this.meetingWorkspace.registerTranscript(input.transcriptPath, undefined, input.legacyMeetingPath, input.title));
	}

	/**
	 * 本机 OpenAI 兼容 ASR 自动启停入口。仅桌面端、当前设备配置已启用且校验通过时返回租约；
	 * 其余情况返回 null，转写按原流程直接执行（不因生命周期配置问题阻塞转写本身）。
	 * 命令与原始输出不进入诊断或日志（I08）。
	 */
	private async acquireLocalAsrLifecycleLease(
		transcriptionConfig: EchoNotesSettings["offlineTranscription"],
		signal: AbortSignal,
		onStage?: (stage: string) => void
	): Promise<{ release: (outcome: LocalAsrLeaseOutcome, taskId?: string) => Promise<void> } | null> {
		const manager = this.localAsrLifecycle;
		if (!manager || Platform.isMobile || this.unloading) return null;
		if (transcriptionConfig.provider !== "local-openai-compatible") return null;
		if (!transcriptionConfig.baseUrl.trim()) return null;
		let profile;
		try {
			profile = readLocalAsrProfile(createAppLocalStorageStore(this.app), transcriptionConfig.provider, transcriptionConfig.baseUrl);
		} catch {
			new Notice("无法读取本机服务配置，本次转写按手动启停方式执行。请重开设置检查。");
			return null;
		}
		if (!profile.enabled) return null;
		if (validateLocalAsrLifecycleForEnable(profile, transcriptionConfig.baseUrl)) return null;
		const spec = {
			provider: transcriptionConfig.provider,
			baseUrl: transcriptionConfig.baseUrl,
			readinessUrl: profile.readinessUrl.trim() || defaultLocalAsrReadinessUrl(transcriptionConfig.baseUrl),
			startCommand: profile.startCommand,
			stopCommand: profile.stopCommand,
			workingDirectory: profile.workingDirectory,
			startupTimeoutSeconds: profile.startupTimeoutSeconds,
			idleTimeoutSeconds: profile.idleTimeoutSeconds,
			shutdownTimeoutSeconds: profile.shutdownTimeoutSeconds
		};
		try {
			const lease = await manager.acquire(spec, signal, onStage);
			return { release: (outcome, taskId) => lease.release(outcome, taskId) };
		} catch (error) {
			if (error instanceof LocalAsrAcquireError && error.kind === "aborted") throw error;
			// 启动失败/超时/配置冲突：不吞掉转写流程，按无服务继续（provider 会给出网络错误）。
			new Notice(`本地 ASR 服务自动启动未完成：${error instanceof Error ? error.message : "未知错误"}`);
			return null;
		}
	}

	private registerCommands(): void {
		this.removeRegisteredCommands();

		this.addCommand({ id: "open-meeting-center", name: "打开会议中心", callback: () => { void this.activateMeetingWorkspace(); } });
		this.addCommand({ id: "open-project-workspace", name: "打开项目工作台", callback: () => { void this.activateMeetingWorkspace("projects"); } });

		this.addCommand({
			id: "open-task-center",
			name: "打开任务中心",
			callback: () => {
				void this.activateTaskCenterView();
			}
		});

		this.addCommand({
			id: "open-getting-started",
			name: "打开新人指引",
			callback: () => {
				void this.openGettingStarted();
			}
		});

		this.addCommand({
			id: "check-recordings-in-current-note",
			name: "检查并补全本篇录音",
			editorCallback: (_editor, view) => this.openRecordingCheck(view.file)
		});
		this.addCommand({
			id: "transcribe-selected-audio",
			name: "转写选中音频",
			editorCallback: (editor, view) => {
				void this.handleTranscribeSelectedAudio(editor, view);
			}
		});

		this.addCommand({
			id: "review-current-dual-model-transcript",
			name: "打开当前转写稿的双模型校对",
			callback: () => { void this.openCurrentProofreadingReview(); }
		});

		this.addCommand({
			id: "transcribe-all-audio-files-in-current-note",
			name: "转写当前笔记全部音频",
			editorCallback: (editor, view) => {
				void this.handleTranscribeAllAudioInCurrentNote(editor, view);
			}
		});

		this.addCommand({
			id: "start-realtime-transcription",
			name: "开始实时转写",
			checkCallback: (checking) => {
				const available = !this.activeRealtimeRecording;
				if (available && !checking) {
					void this.startRealtimeTranscription();
				}
				return available;
			}
		});

		this.addCommand({
			id: "stop-realtime-transcription",
			name: "停止实时转写",
			checkCallback: (checking) => {
				const available = Boolean(this.activeRealtimeRecording);
				if (available && !checking) {
					void this.stopRealtimeTranscription();
				}
				return available;
			}
		});

		this.addCommand({
			id: "open-active-realtime-transcript",
			name: "打开当前实时转写稿",
			checkCallback: (checking) => {
				const recording = this.activeRealtimeRecording;
				if (recording && !checking) {
					void this.app.workspace.getLeaf(false).openFile(recording.transcriptFile);
				}
				return Boolean(recording);
			}
		});

		this.addCommand({
			id: "analyze-current-transcript-with-template",
			name: "使用选定模板分析当前转写稿",
			callback: () => {
				void this.handleAnalyzeCurrentTranscriptWithTemplate();
			}
		});

		this.addCommand({
			id: "open-memory-control-center",
			name: "打开记忆中心",
			callback: () => {
				void this.openMemoryCenter();
			}
		});

		this.addCommand({
			id: "initialize-echo-memory",
			name: "初始化 Echo Memory",
			callback: () => this.openMemoryInitialization()
		});

		this.addCommand({
			id: "extract-memory-from-current-transcript",
			name: "从当前转写稿提取记忆",
			callback: () => {
				void this.handleExtractMemoryFromCurrentTranscript();
			}
		});

		this.addCommand({
			id: "review-current-memory-candidate",
			name: "打开当前记忆候选详情",
			callback: () => {
				void this.reviewCurrentMemoryCandidate();
			}
		});

		this.addCommand({
			id: "open-memory-inbox",
			name: "打开记忆审核中心",
			callback: () => {
				void this.openMemoryInbox();
			}
		});

		this.addCommand({
			id: "manage-current-memory-relations",
			name: "管理当前记忆关系",
			callback: () => {
				void this.manageCurrentMemoryRelations();
			}
		});

		this.addCommand({
			id: "suggest-current-memory-relations",
			name: "发现可能相关的历史记忆",
			callback: () => {
				void this.suggestCurrentMemoryRelations();
			}
		});

		this.addCommand({
			id: "manage-transcription-enhancement",
			name: "管理术语与转写增强",
			callback: () => {
				void this.openTranscriptionEnhancementManager();
			}
		});

		this.addCommand({
			id: "generate-transcription-term-candidates",
			name: "从已批准记忆生成待审核术语候选",
			callback: () => {
				void this.generateTranscriptionTermCandidates();
			}
		});

		this.addCommand({
			id: "open-echo-memory-home",
			name: "打开 Echo Memory 首页",
			callback: () => {
				void this.openMemoryHome();
			}
		});

		this.addCommand({
			id: "open-echo-memory-timeline",
			name: "打开 Echo Memory 时间线",
			callback: () => {
				void this.openMemoryTimeline();
			}
		});

		this.addCommand({
			id: "create-personal-agent-context-package",
			name: ["生成", "Personal Agent", "上下文包"].join(" "),
			callback: () => {
				void this.openPersonalAgentContextPackage();
			}
		});

		this.addCommand({
			id: "rebuild-memory-profiles",
			name: "从候选包重建记忆画像与聚合视图",
			callback: () => {
				void this.rebuildMemoryProfiles();
			}
		});

		this.addCommand({
			id: "export-diagnostic-package",
			name: "导出诊断日志包",
			callback: () => this.openDiagnosticExport()
		});

	}

	private currentNoteText(file: TFile): Promise<string> {
		return currentMarkdown(this.app, file);
	}

	private scanServices() {
		return { app: this.app, settings: this.settings, audio: this.audioFileService, links: this.transcriptLinkService,
			transcripts: this.transcriptService, tasks: this.taskCenter.getTasks() };
	}

	private completionConfig(): string {
		return JSON.stringify([createTranscriptionConfigurationFingerprint(this.settings.offlineTranscription),
			this.settings.dualModelProofreading, this.settings.analysisEnabled, this.settings.analysisProvider,
			this.settings.analysisModel, this.settings.analysisBaseUrl, this.settings.analysisTemplates]);
	}

	private formatGoogleCompletionCapability(modelId: string): string {
		const en = this.settings.copyLanguage === "en";
		const policy = getGoogleTranscribeModelPolicy(modelId);
		const option = policy ? getGoogleTranscribeModelOption(policy.modelId) : undefined;
		if (!policy || !option) {
			return en
				? `Invalid ${GOOGLE_TRANSCRIBE_DISPLAY_NAME} model (${modelId || "not configured"}); local preflight will block upload until a valid model is selected in settings.`
				: `当前 ${GOOGLE_TRANSCRIBE_DISPLAY_NAME} 转写模型无效（${modelId || "未配置"}），本地预检将阻止上传，请先在设置中重新选择有效模型。`;
		}
		if (en) {
			return `Audio will be uploaded to ${GOOGLE_TRANSCRIBE_DISPLAY_NAME} (${option.label}, ${policy.modelId}): confirmation is shown by default before upload, or skipped for later manual uploads to the same destination in this Vault on this device after checking "I understand, don't remind me again". Available in the US; not available in mainland China. Free submissions may be used for product improvement and human review; paid projects may incur charges. Direct upload up to ${policy.directMaxDurationMinutes} minutes; longer or unknown-duration audio is split locally into ~${policy.targetSegmentMinutes}-minute segments (max ${policy.maxSegmentMinutes} minutes each).`;
		}
		return `音频将上传至 ${GOOGLE_TRANSCRIBE_DISPLAY_NAME}（${option.label}，${policy.modelId}）：默认在上传前确认，勾选“我已知晓，不再提醒”后对本机此库相同目标的后续手动转写免弹确认窗；美国可用，中国大陆地区暂未开放；免费服务内容可能用于产品改进与人工审阅，付费项目可能产生费用；不超过 ${policy.directMaxDurationMinutes} 分钟可直传，超限或时长未知时按约 ${policy.targetSegmentMinutes} 分钟本地分段上传（每段最长 ${policy.maxSegmentMinutes} 分钟）。`;
	}

	private completionCost(rows: RecordingRow[]): string {
		const config = this.settings.offlineTranscription;
		const dual = this.settings.dualModelProofreading;
		const seconds = rows.length && rows.every(row => row.seconds) ?
			rows.reduce((sum, row) => sum + Math.max(0, (row.seconds ?? 0) - (row.task?.localTask?.processedSeconds ?? 0)), 0) : undefined;
		const local = config.provider === "local-openai-compatible";
		const capability = local ? (config.model === LOCAL_OPENAI_MOSS_MODEL && /:18082\/v1\/?$/.test(config.baseUrl)
			? "本地 MOSS · 单次 30 分钟、256 MiB，长会议请切换到支持分段的服务。"
			: isEligibleLocalMlxEndpoint(config.baseUrl) ? "在本机处理，执行前核验服务的分段和断点能力。" : "在本机处理，标准接口未声明分段和断点能力。")
			: config.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID
				? this.formatGoogleCompletionCapability(config.model)
				: "音频将上传到 " + config.provider + "。";
		return [config.model, seconds ? Math.ceil(seconds / 60) + " 分钟待转写" : "", capability,
			describeSiliconFlowCost(config, dual.enabled && !validateDualModelConfiguration(config.model, dual.auxiliaryModel) ? dual.auxiliaryModel : undefined, seconds)
		].filter(Boolean).join("\n");
	}

	private openRecordingCheck(note: TFile | null): void {
		if (!note || !this.isScannableMarkdown(note)) { new Notice("请在包含录音链接的原笔记中检查。"); return; }
		new RecordingCheckModal(this.app, note, {
			scan: scope => scanRecordings(this.scanServices(), note, scope),
			run: (rows, mode, config) => this.runCompletion(rows, mode, config),
			config: () => this.completionConfig(),
			cost: rows => this.completionCost(rows),
			model: () => this.settings.offlineTranscription.model,
			changeModel: () => { void this.openSettingsDestination("transcription-service"); },
			history: (file, done) => { void this.showVersions(file, done); },
			tasks: () => { void this.activateTaskCenterView(); }
		}).open();
	}

	private async showVersions(audio: TFile, done?: () => void): Promise<void> {
		const service = this.transcriptService;
		const inspection = await service.inspect(audio);
		if (this.unloading) return;
		new TranscriptVersionsModal(this.app, inspection, async (id, keep) => {
			if (this.unloading || this.processingAudio.has(audio.path) || this.app.vault.getAbstractFileByPath(audio.path) !== audio)
				throw new Error("录音已变化或仍在处理，请稍后重新核对。");
			if (keep) {
				await service.keepCurrentVersion(audio, id);
				finishArchivedMeetingSenseSave(this.taskCenter, createTaskId("transcription", audio.path), id);
				new Notice("已保留当前稿，可在历史中查看新稿。");
			} else {
				const file = await service.restoreVersion(audio, id);
				const taskId = createTaskId("transcription", audio.path);
				const task = this.taskCenter.getTask(taskId);
				const version = inspection.history.find(item => item.id === id);
				if (task?.localTask?.phase === "saving" && version?.kind === "candidate" && version.restorable
					&& version.localRequestId === task.localTask.clientRequestId && !task.localTask.cancelRequested) {
					this.taskCenter.updateTask(taskId, {
						status: "success", outputPath: file.path, completedAt: Date.now(), error: undefined,
						stage: "已补存转写稿", localTask: { ...task.localTask, phase: "cleanup-pending" }
					});
					try {
						await this.persistPersistentState();
						await this.cleanupLocalTranscriptionResult(taskId);
					} catch { new Notice("已补存转写稿，请在任务中心重试清理。"); }
				} else if (!task?.localTask && !this.hasUnfinishedAliyunTask(audio.path)) {
					this.taskCenter.restartTask({ id: taskId, title: audio.name, kind: "transcription", status: "success",
						targetPath: audio.path, stage: "已恢复转写版本", outputPath: file.path, completedAt: Date.now() });
				}
				try { await this.meetingWorkspace.registerTranscript(file.path, audio.path); }
				catch { new Notice("版本已恢复，来源登记请稍后重试。"); }
				new Notice("已恢复转写版本，当前稿已留存。");
			}
			this.scheduleTranscriptStatus();
			done?.();
		}).open();
	}

	private async runCompletion(rows: RecordingRow[], mode: RunMode, snapshot: string): Promise<string> {
		const config = { ...this.settings.offlineTranscription };
		const current = () => !this.unloading && this.completionConfig() === snapshot;
		if (!current()) return "配置已变化，已取消本次处理，请重新核对。";
		const files = rows.filter(row => planCompletion(row, mode).transcribe)
			.map(row => ({ file: row.file, durationSeconds: row.seconds }));
		const upgrade: TranscriptionUpgradeContext = { decided: true, config, billing: this.billingFor(config, files, true) };
		let skipped = 0;
		const process = async (row: RecordingRow) => {
			const plan = planCompletion(row, mode);
			const verify = async () => current() && await verifyReferences(this.scanServices(), row) && current();
			// The list may stay open while another attempt finishes, fails, or is cancelled.
			if (!plan.actionable || !await verify() ||
				this.taskCenter.getTask(createTaskId("transcription", row.path)) !== row.task) { skipped++; return; }
			const { file, anchors } = row;
			const check = async () => {
				if (!await verify()) return false;
				const inspection = await this.transcriptService.inspect(file, row.templates);
				return planCompletion({ ...row, inspection }, mode).transcribe && current();
			};
			let transcript = row.inspection.file;
			let chain: string | undefined;
			if (plan.transcribe) {
				const first = anchors[0];
				const result = await this.processAudioToTranscript(file, first.sourceNote, {
					modelUpgrade: upgrade, audioLinkPath: first.audioLinkPath, templateIds: plan.minutes,
					checkBeforeStart: check, checkMeetingSources: verify, forceTranscription: true,
					resumeRemoteTask: this.hasUnfinishedAliyunTask(file.path) ? row.task?.remoteTask : undefined,
					onTranscriptFileReady: async saved => {
						for (const anchor of anchors) await this.insertTranscriptLink(anchor, saved, false);
					}
				});
				if (result?.intranet) return;
				if (result?.analysisBlockedByConfirmation) return;
				if (!result?.analysisEligible) { skipped++; return; }
				transcript = result.transcriptFile;
				chain = result.diagnosticChainId;
			}
			if (!transcript || !plan.minutes.length) return;
			if (!await verify()) { skipped++; return; }
			const inspected = await this.transcriptService.inspect(file, row.templates);
			if (inspected.file !== transcript || inspected.status !== "done" || !current()) { skipped++; return; }
			const templates = row.templates.filter(t => plan.minutes.includes(t.id)
				&& ["failed", "missing"].includes(inspected.analyses[t.id]));
			if (templates.length) await this.runAnalysisBatch(transcript, templates, chain, undefined, false);
		};
		const safeRun = async (row: RecordingRow) => {
			if (upgrade.stopBatchReason) { skipped++; return; }
			try { await process(row); } catch (error) { skipped++; new Notice(row.file.name + " · " + readableFailure(getErrorMessage(error))); }
		};
		if (config.provider === "local-openai-compatible") await Promise.all(rows.map(safeRun));
		else {
			for (let index = 0; index < rows.length; index++) {
				if (upgrade.stopBatchReason) {
					skipped += rows.length - index;
					break;
				}
				await safeRun(rows[index]);
			}
		}
		if (upgrade.stopBatchReason) {
			new Notice(`已停止本批后续录音上传，已完成结果已保留：${upgrade.stopBatchReason}`);
			return `已触发限额或验证保护并停止后续上传（${skipped} 场未执行或需核对）：${upgrade.stopBatchReason}`;
		}
		return "已重新检查 " + rows.length + " 场" + (skipped ? " · " + skipped + " 场未执行或需核对" : "") + "，请以清单中的实际保存状态为准。";
	}

	private statusTimer?: number;
	private statusGeneration = 0;
	private readonly transcriptCards = new Map<MarkdownView, HTMLElement>();

	private registerTranscriptStatus(): void {
		const refresh = () => this.scheduleTranscriptStatus();
		this.registerEvent(this.app.workspace.on("file-open", refresh));
		this.registerEvent(this.app.workspace.on("layout-change", refresh));
		this.registerEvent(this.app.vault.on("modify", file => {
			if (file instanceof TFile && this.isTranscriptMarkdownFile(file)) refresh();
		}));
		this.register(this.taskCenter.subscribe(refresh));
		this.register(() => {
			window.clearTimeout(this.statusTimer);
			for (const card of this.transcriptCards.values()) card.remove();
			this.transcriptCards.clear();
		});
		this.app.workspace.onLayoutReady(refresh);
	}

	private scheduleTranscriptStatus(): void {
		if (this.unloading || this.statusTimer !== undefined) return;
		this.statusTimer = window.setTimeout(() => {
			this.statusTimer = undefined;
			const generation = ++this.statusGeneration;
			const active = new Set<MarkdownView>();
			for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
				if (!(view instanceof MarkdownView) || !view.file || !this.isTranscriptMarkdownFile(view.file)) continue;
				active.add(view);
				void this.renderTranscriptStatus(view, view.file, generation).catch(error => {
					this.log("读取转写进度失败", error);
				});
			}
			for (const [view, card] of this.transcriptCards) {
				if (active.has(view)) continue;
				card.remove();
				this.transcriptCards.delete(view);
			}
		}, 180);
	}

	private async renderTranscriptStatus(view: MarkdownView, file: TFile, generation: number): Promise<void> {
		const content = await this.app.vault.cachedRead(file);
		const path = readTranscriptSourceReferences(content).sourceAudioPath;
		const audio = path ? this.app.vault.getAbstractFileByPath(path) : null;
		const tasks = this.taskCenter.getTasks();
		const asr = tasks.find(t => t.kind === "transcription" && (t.targetPath === path || t.outputPath === file.path));
		const analyses = tasks.filter(t => t.kind === "analysis" && t.targetPath === file.path);
		const analysis = analyses.find(t => t.status === "running") ?? analyses.find(t => t.status === "failed");
		const templates = getEnabledAnalysisTemplates(this.settings);
		const stale = [];
		for (const template of templates) {
			const state = await this.analysisService.getAnalysisState(content, template);
			if (state === "stale" || state === "unverified" || state === "failed") stale.push(template);
		}
		if (this.unloading || generation !== this.statusGeneration || view.file !== file) return;
		const old = this.transcriptCards.get(view);
		const done = !!formalBody(content);
		const running = asr?.status === "running";
		const problem = asr?.status === "failed" || asr?.status === "paused";
		const warnings = qualityWarnings(content);
		const primary = running || problem ? asr : analysis;
		const failed = primary?.status === "failed";
		const label = running ? "正在转写 · " + asr.stage : problem ?
			(done && failed ? "重新转写失败 · 已保留原稿" : asr.stage) :
			asr?.status === "cancelled" ? "已取消转写" :
			analysis ? analysis.status === "failed" ? "转写已完成，会议纪要生成失败" : analysis.stage :
			!done ? "尚未生成完整转写稿 · 请核对后继续" : stale.length ? "转写已完成 · 纪要待核对或更新" :
			warnings.length ? "转写已保存 · 请核对录音" : "转写已完成";
		const signature = JSON.stringify([file.path, label, asr?.updatedAt, analysis?.updatedAt, primary?.error, warnings, stale.map(t => t.id)]);
		if (old?.isConnected && old.dataset.signature === signature) return;
		const card = view.contentEl.createDiv({ cls: "echo-notes-transcript-status" });
		card.dataset.signature = signature;
		const focused = old?.contains(document.activeElement) ? document.activeElement?.textContent : null;
		old?.remove();
		view.contentEl.prepend(card);
		this.transcriptCards.set(view, card);
		const bar = card.createDiv({ cls: "echo-notes-check-bar" });
		renderStatusIndicator(bar.createSpan(), { tone: failed ? "failed" : primary?.status === "running" ? "running" :
			!done || problem || warnings.length || stale.length ? "warning" : "success", text: label, live: "polite" }, setIcon);
		const progress = asr ? [asr.model, savedProgress(asr)].filter(Boolean).join(" · ") : "";
		if (progress) bar.createEl("small", { text: progress });
		if (primary?.error) card.createDiv({ text: readableFailure(primary.error, primary.kind === "analysis") });
		for (const warning of warnings.slice(0, 3)) card.createDiv({ text: warning });
		const actions = card.createDiv({ cls: "echo-notes-check-bar" });
		const add = (name: string, run: () => unknown) => {
			const btn = actions.createEl("button", { text: name });
			btn.onclick = () => {
				btn.disabled = true;
				void Promise.resolve().then(run).catch(() => new Notice("操作未完成，请查看任务详情。"))
					.finally(() => btn.disabled = false);
			};
			if (focused === name) btn.focus({ preventScroll: true });
		};
		add("查看任务", () => this.activateTaskCenterView());
		if (audio instanceof TFile) add("历史版本", () => this.showVersions(audio));
		if (asr && running && asr.provider === "local-openai-compatible" && asr.localTask?.phase !== "saving" && asr.stage !== LOCAL_TRANSCRIPT_SAVE_STAGE) {
			if (asr.localTask?.recoveryId && asr.localTask.phase === "transcribing") add("暂停", () => this.pauseTaskCenterLocalTask(asr.id));
			add("取消", () => this.cancelTaskCenterLocalTask(asr.id));
		}
		if (asr && running && asr.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID) {
			add("停止后续上传", () => this.cancelGoogleTranscribeTask(asr.id));
		}
		if (running && asr.remoteTask?.status === "PENDING") add("取消", () => this.cancelTaskCenterRemoteTask(asr.id));
		if (problem && asr.retry) add(asr.retry.label, () => this.retryTaskCenterTask(asr.id));
		if (problem || !done && !running) add("切换模型", () => this.openSettingsDestination("transcription-service"));
		if (!done && !running && !problem && audio instanceof TFile) add("重试转写", () => this.retryTranscriptionTask(audio.path, asr?.sourcePath, asr?.recovery?.kind === "transcription" ? asr.recovery.audioLinkPath : undefined));
		if (asr?.localTask?.phase === "saving" && asr.status === "paused") add("取消待保存任务", () => this.cancelTaskCenterLocalTask(asr.id));
		if (done && !running && (analysis?.status === "failed" || stale.length)) {
			add("修改配置", () => this.openSettingsDestination("analysis-model"));
			if (analysis?.status === "failed") add("重新生成纪要", () => this.retryTaskCenterTask(analysis.id));
			for (const t of stale) if (!analyses.some(a => a.id === createTaskId("analysis", file.path, t.id) && ["running","failed"].includes(a.status))) {
				add("更新 " + t.name, () => this.retryAnalysisTask(file.path, t.id));
			}
		}
	}

	private registerEditorContextMenu(): void {
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor, info) => {
				menu.addItem(item => item.setTitle("Echo Notes · 检查并补全本篇录音")
					.setIcon("list-checks").onClick(() => this.openRecordingCheck(info.file)));
				menu.addItem((item) => {
					item
						.setTitle("转写当前笔记音频")
						.setIcon("audio-lines")
						.onClick(() => this.handleTranscribeAllAudioInCurrentNote(editor, info));
				});
			})
		);
	}

	private removeRegisteredCommands(): void {
		for (const commandId of ECHO_NOTES_COMMAND_IDS) {
			this.removeCommandIfRegistered(commandId);
			this.removeCommandIfRegistered(`${this.manifest.id}:${commandId}`);
		}
	}

	private removeCommandIfRegistered(commandId: string): void {
		try {
			this.removeCommand(commandId);
		} catch {
			// 命令尚未注册时，部分 Obsidian 版本会抛错。
		}
	}

	private getInternalPlugins(): InternalPlugins | undefined {
		return (this.app as unknown as AppWithInternals).internalPlugins;
	}

	private getHotkeyManager(): ObsidianHotkeyManager | undefined {
		return (this.app as unknown as AppWithInternals).hotkeyManager;
	}

	private getObsidianCommandHotkey(commandId: string, fallback: EchoNotesHotkeySetting): EchoNotesHotkeySetting {
		const hotkeyManager = this.getHotkeyManager();
		const customHotkeys = hotkeyManager?.getHotkeys?.(commandId);
		if (Array.isArray(customHotkeys)) {
			return this.firstHotkeyOrNull(customHotkeys);
		}

		const defaultHotkeys = hotkeyManager?.getDefaultHotkeys?.(commandId);
		if (Array.isArray(defaultHotkeys)) {
			return this.firstHotkeyOrNull(defaultHotkeys);
		}

		return cloneHotkey(fallback);
	}

	private firstHotkeyOrNull(hotkeys: Hotkey[]): EchoNotesHotkeySetting {
		const hotkey = hotkeys[0];
		return hotkey ? cloneHotkey(hotkey) : null;
	}

	private async setObsidianCommandHotkey(
		commandId: string,
		hotkey: EchoNotesHotkeySetting,
		actionLabel: string,
		commandOwner: string,
		settingKey: "officialRecorderStartHotkey" | "officialRecorderStopHotkey" | "transcribeAllAudioHotkey"
	): Promise<boolean> {
		const hotkeyManager = this.getHotkeyManager();
		const commands = (this.app as unknown as AppWithInternals).commands?.commands;
		if (!commands || typeof hotkeyManager?.setHotkeys !== "function" || typeof hotkeyManager?.save !== "function") {
			new Notice("当前 Obsidian 版本未暴露快捷键内部 API，请到 Obsidian 快捷键设置中手动修改“录音机”。");
			return false;
		}
		const result = await saveHotkeyAssignments(
			[{ id: "hotkey", commandId, hotkey }],
			commands,
			{
				getHotkeys: (id) => hotkeyManager.getHotkeys?.(id),
				getDefaultHotkeys: (id) => hotkeyManager.getDefaultHotkeys?.(id),
				setHotkeys: (id, commandHotkeys) => hotkeyManager.setHotkeys?.(id, commandHotkeys),
				save: () => hotkeyManager.save?.()
			}
		);
		if (result.conflicts.hotkey?.length) {
			new Notice(`快捷键与其他命令冲突，未保存：${result.conflicts.hotkey.join("、")}`);
			return false;
		}
		if (!result.saved) {
			if (result.rollbackError) {
				this.log("回滚快捷键失败", { commandId, error: result.rollbackError });
			}
			new Notice(`保存${commandOwner}“${actionLabel}”快捷键失败：${getErrorMessage(result.error)}`);
			this.log(`保存${commandOwner}快捷键失败`, { commandId, error: result.error });
			return false;
		}

		const originalSetting = cloneHotkey(this.settings[settingKey]);
		this.settings[settingKey] = cloneHotkey(hotkey);
		try {
			await this.saveSettings();
			new Notice(hotkey
				? `已保存${commandOwner}“${actionLabel}”快捷键。`
				: `已清除${commandOwner}“${actionLabel}”快捷键。`);
			return true;
		} catch (error) {
			this.settings[settingKey] = originalSetting;
			try {
				await result.rollback?.();
			} catch (rollbackError) {
				this.log("回滚快捷键失败", { commandId, error: rollbackError });
			}
			try {
				await this.saveSettings();
			} catch (rollbackSettingsError) {
				this.log("回滚快捷键设置失败", rollbackSettingsError);
			}
			new Notice(`保存${commandOwner}“${actionLabel}”快捷键失败：${getErrorMessage(error)}`);
			return false;
		}
	}

	private getInternalPlugin(pluginId: string): InternalPlugin | null {
		const internalPlugins = this.getInternalPlugins();
		if (!internalPlugins) {
			return null;
		}

		return (
			internalPlugins.getPluginById?.(pluginId) ??
			internalPlugins.plugins?.[pluginId] ??
			internalPlugins.getEnabledPluginById?.(pluginId) ??
			null
		);
	}

	private async migrateApiKeyToSecretStorage(): Promise<void> {
		const provider = getSelectedTranscriptionConfig(this.settings).provider;
		// A newly added isolated provider must never inherit an unidentified legacy cloud credential.
		if (provider === "local-openai-compatible" || provider === "meetingsense" || provider === GOOGLE_TRANSCRIBE_PROVIDER_ID) {
			if (this.settings.apiKey !== undefined) {
				const legacy = typeof this.settings.apiKey === "string" ? this.settings.apiKey.trim() : "";
				if (legacy && this.app.secretStorage.getSecret(LEGACY_API_KEY_SECRET_ID)?.trim() !== legacy) {
					preserveUnboundTranscriptionKey(this.app.secretStorage, legacy);
				}
				delete this.settings.apiKey;
			}
			return;
		}
		const targetSecretId = getTranscriptionApiKeySecretId(provider);
		migrateLegacySecret(this.app.secretStorage, LEGACY_API_KEY_SECRET_ID, targetSecretId, this.settings.apiKey);
		if (this.settings.apiKey !== undefined) {
			delete this.settings.apiKey;
			await this.saveData(this.settings);
		}
	}

	private async migrateAnalysisApiKeyToSecretStorage(): Promise<void> {
		const targetSecretId = getAnalysisApiKeySecretId(this.settings.analysisProvider);
		migrateLegacySecret(
			this.app.secretStorage,
			LEGACY_ANALYSIS_API_KEY_SECRET_ID,
			targetSecretId,
			this.settings.analysisApiKey
		);
		if (this.settings.analysisApiKey !== undefined) {
			delete this.settings.analysisApiKey;
			await this.saveData(this.settings);
		}
	}

	private migrateRemovedAnalysisProviderApiKey(loadedSettings: Record<string, unknown> | null): void {
		const provider = typeof loadedSettings?.analysisProvider === "string" ? loadedSettings.analysisProvider : "";
		if (!isRemovedAnalysisProviderId(provider)) {
			return;
		}

		migrateSecretIfTargetEmpty(
			this.app.secretStorage,
			getRemovedAnalysisApiKeySecretId(provider),
			getAnalysisApiKeySecretId("custom-openai-compatible")
		);
	}

	private registerAutomation(): void {
		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (!this.settings.autoTranscribeOnAudioLink || !(file instanceof TFile) || !this.isScannableMarkdown(file)) {
					return;
				}
				if (this.mutatingFiles.has(file.path)) {
					this.log("跳过 Echo Notes 自己触发的 Markdown 修改", file.path);
					return;
				}
				this.scheduleMarkdownScan(file);
			})
		);

		this.app.workspace.onLayoutReady(() => {
			this.registerEvent(
				this.app.vault.on("create", (file) => {
					if (!this.settings.autoTranscribeOnAudioCreated || !(file instanceof TFile) || !isSupportedAudioFile(file)) {
						return;
					}
					if (this.realtimeAudioPaths.has(file.path)) {
						this.log("跳过正在实时录制的音频文件", file.path);
						return;
					}
					if (file.stat.ctime < this.loadedAt) {
						return;
					}
					if (this.settings.offlineTranscription.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID) {
						this.notifyGoogleAutoTranscribeSkipped();
						return;
					}
					const pendingSource = this.coreRecordingStorageAdapter?.getPendingSource(file.path);
					void (async () => {
						const sourceNote = await pendingSource;
						if (this.unloading) return;
						const result = await this.processAudioToTranscript(file, sourceNote ?? undefined, {
							allowUploadConfirmation: false,
							onTranscriptFileReady: sourceNote ? async (transcriptFile) => {
								const anchor = await this.transcriptLinkService.captureTranscriptSourceAnchor(transcriptFile);
								return anchor ? this.insertTranscriptLink(anchor, transcriptFile, false) : undefined;
							} : undefined
						});
						if (result?.analysisEligible) {
							this.startAnalysisTasks(result.transcriptFile, this.getDefaultAnalysisTemplatesForAnalysis(), result.diagnosticChainId);
						}
					})()
						.catch((error) => {
							new Notice(`自动转写失败：${getErrorMessage(error)}`);
							this.log("自动转写失败", error);
						});
				})
			);
		});
	}

	private async handleTranscribeSelectedAudio(editor: Editor, view: MarkdownFileInfo): Promise<void> {
		const sourceNote = view.file;
		if (!sourceNote) {
			new Notice("当前没有可用的 Markdown 文件。");
			return;
		}

		const range = this.editorService.getSelectionOrCurrentLine(editor);
		const matches = parseAudioLinks(range.text);
		if (matches.length === 0) {
			new Notice("没有在选区或当前行中找到音频链接。");
			return;
		}

		const audioMatch = matches[0];
		const audioFile = this.audioFileService.resolveAudioFile(audioMatch.linkPath, sourceNote);
		if (!audioFile) {
			new Notice(`文件不存在或格式不支持，请确认链接包含正确的 Vault 路径：${audioMatch.linkPath}`);
			return;
		}

		const absoluteMatch = toAbsoluteMatch(audioMatch, range.lineStart);
		const editorContent = editor.getValue();
		const anchor = this.transcriptLinkService.captureAnchor(sourceNote, audioFile, audioMatch.linkPath, editorContent);
		const analysisTemplates = this.resolveAnalysisTemplatesForAudioMatch(editorContent, absoluteMatch);
		const result = await this.processAudioToTranscript(audioFile, sourceNote, {
			audioLinkPath: audioMatch.linkPath,
			onTranscriptFileReady: async (transcriptFile, final) => {
				return this.insertTranscriptLink(anchor, transcriptFile, final);
			}
		});
		if (!result) {
			return;
		}
		const transcriptFile = result.transcriptFile;

		if (result.analysisEligible) {
			this.startAnalysisTasks(transcriptFile, analysisTemplates, result.diagnosticChainId);
		}
	}

	private async handleTranscribeAllAudioInCurrentNote(editor: Editor, view: MarkdownFileInfo): Promise<"no-source" | "no-audio" | "processed"> {
		const sourceNote = view.file;
		if (!sourceNote) {
			new Notice("当前没有可用的 Markdown 文件。");
			return "no-source";
		}

		const matches = parseAudioLinks(editor.getValue());
		if (matches.length === 0) {
			new Notice("没有在当前笔记中找到音频文件。");
			return "no-audio";
		}

		const audioTasks = matches.map((audioMatch) => {
			const audioFile = this.audioFileService.resolveAudioFile(audioMatch.linkPath, sourceNote);
			if (!audioFile) {
				new Notice(`文件不存在或格式不支持，请确认链接包含正确的 Vault 路径：${audioMatch.linkPath}`);
				return null;
			}
			const content = editor.getValue();
			return {
				audioMatch,
				audioFile,
				anchor: this.transcriptLinkService.captureAnchor(sourceNote, audioFile, audioMatch.linkPath, content),
				analysisTemplates: this.resolveAnalysisTemplatesForAudioMatch(content, audioMatch)
			};
		}).filter((task): task is NonNullable<typeof task> => task !== null);
		let completed = 0;
		const linkResults = new Map<SourceAudioAnchor, TranscriptLinkResult>();

		const batchSourceConfig = this.getTranscriptionUpgradeConfig();
		const batchUpgradeDecision: TranscriptionUpgradeContext = {
			config: {
				...batchSourceConfig,
				aliyunFiletrans: batchSourceConfig.aliyunFiletrans
					? { ...batchSourceConfig.aliyunFiletrans }
					: undefined
			}
		};
		const batchConfig = batchUpgradeDecision.config!;
		const promptAliyun = this.shouldPromptAliyunUpgrade(batchConfig);
		if (promptAliyun || shouldPromptSiliconFlowUpgrade({
			usage: "offline",
			provider: batchConfig.provider,
			model: batchConfig.model,
			needsUpload: true,
			uploadPolicyAllowsAttempt: diagnoseTranscriptionProviderSettings(batchConfig, this.getApiKey(batchConfig.provider), { usage: "offline" }).canAttemptTranscription,
			reminderDismissed: this.settings.siliconflowSenseVoiceUpgradeNoticeDismissed,
			isRemoteResume: false
		})) {
			let needsUpload = false;
			for (const task of audioTasks) {
				if (this.processingAudio.has(task.audioFile.path) || this.hasUnfinishedAliyunTask(task.audioFile.path)) continue;
				const filetrans = promptAliyun && isAliyunFiletransModel(batchConfig.model);
				const enhanced = filetrans && (batchConfig.aliyunFiletrans?.hotwordEnhancementEnabled || batchConfig.aliyunFiletrans?.contextEnhancementEnabled);
				if (enhanced || !this.settings.skipExistingTranscript || !this.transcriptService.getTranscriptFile(task.audioFile)) {
					needsUpload = true;
					break;
				}
				const reused = await this.transcriptService.getReusableTranscriptFile(
					task.audioFile,
					batchConfig.provider,
					batchConfig.model,
					filetrans ? createTranscriptionCheckpointIdentity(task.audioFile, batchConfig).configurationFingerprint : undefined
				);
				if (!reused) {
					needsUpload = true;
					break;
				}
			}
			if (needsUpload) {
				const decision = promptAliyun ? await this.resolveAliyunUpgrade(batchConfig) : await this.resolveSiliconFlowUpgrade();
				const model = decision === "switch" ? ALIYUN_FILETRANS_MODEL
					: typeof decision === "object" && decision?.kind === "switch" ? decision.modelId : batchConfig.model;
				if (!decision || !this.matchesOfflineConfiguration({ ...batchConfig, model })) {
					if (decision) new Notice("转写配置已变化，请重新发起批量转写。");
					return "processed";
				}
				batchUpgradeDecision.decided = true;
				batchConfig.model = model;
			}
		}

		const unique = [...new Map([...audioTasks].reverse().map(task => [task.audioFile.path, task])).values()];
		if (batchConfig.provider === "siliconflow") {
			const files = [];
			for (const task of unique) {
				const file = task.audioFile;
				if (this.processingAudio.has(file.path) || this.hasUnfinishedAliyunTask(file.path)) continue;
				if (this.settings.skipExistingTranscript && await this.transcriptService.getReusableTranscriptFile(file, batchConfig.provider, batchConfig.model)) continue;
				files.push({ file, durationSeconds: await readAudioDurationSeconds(this.app, file) });
			}
			batchUpgradeDecision.billing = this.billingFor(batchConfig, files, true);
		}
		const process = async (task: typeof unique[number]) => {
			if (batchUpgradeDecision.cancelled || batchUpgradeDecision.stopBatchReason) return;
			try {
				const templates = [...new Map(audioTasks.filter(t => t.audioFile === task.audioFile)
					.flatMap(t => t.analysisTemplates).map(t => [t.id,t])).values()];
				const result = await this.processAudioToTranscript(task.audioFile, sourceNote, {
					audioLinkPath: task.audioMatch.linkPath,
					modelUpgrade: batchUpgradeDecision, templateIds: templates.map(t => t.id),
					onTranscriptFileReady: async (transcriptFile) => {
						const linkResult = await this.insertTranscriptLink(task.anchor, transcriptFile, false);
						linkResults.set(task.anchor, linkResult);
						return linkResult;
					}
				});
				if (result?.stopBatchReason && !batchUpgradeDecision.stopBatchReason) {
					batchUpgradeDecision.stopBatchReason = result.stopBatchReason;
				}
				if (result?.analysisEligible) this.startAnalysisTasks(result.transcriptFile, templates, result.diagnosticChainId);
				if (result?.analysisEligible || result?.intranet || result?.analysisBlockedByConfirmation) completed++;
			} catch (error) {
				if (shouldStopBatchOnTranscriptionError(batchConfig.provider, error) && !batchUpgradeDecision.stopBatchReason) {
					batchUpgradeDecision.stopBatchReason =
						error instanceof TranscriptionError && isControlledGoogleTranscribeErrorMessage(error.message)
							? error.message
							: error instanceof TranscriptionError
								? getGoogleTranscribeControlledErrorMessage(error.code)
								: getGoogleTranscribeControlledErrorMessage("api_error");
				}
				new Notice(task.audioFile.name + " · " + readableFailure(getErrorMessage(error)));
			}
		};
		let stoppedRemaining = 0;
		if (batchConfig.provider === "local-openai-compatible") await Promise.all(unique.map(process));
		else {
			for (let index = 0; index < unique.length; index++) {
				if (batchUpgradeDecision.stopBatchReason) {
					stoppedRemaining = unique.length - index;
					break;
				}
				await process(unique[index]);
			}
		}

		const linked = Array.from(linkResults.values());
		const inserted = linked.filter((result) => result.status === "inserted").length;
		const alreadyPresent = linked.filter((result) => result.status === "already-present").length;
		const unlinked = linked.filter((result) => result.status === "skipped" || result.status === "failed").length;
		if (batchUpgradeDecision.stopBatchReason) {
			new Notice(
				`已停止本批后续上传（已完成 ${completed} 个，跳过剩余 ${stoppedRemaining} 个）：${batchUpgradeDecision.stopBatchReason}`
			);
			return "processed";
		}
		new Notice(`Echo Notes 处理完成：${completed} 个音频，已插入 ${inserted} 个，已有 ${alreadyPresent} 个，未回链 ${unlinked} 个。`);
		return "processed";
	}

	private async handleAnalyzeCurrentTranscriptWithTemplate(): Promise<void> {
		const transcriptFile = this.app.workspace.getActiveFile();
		if (!transcriptFile || !this.isTranscriptMarkdownFile(transcriptFile)) {
			new Notice("请先打开一个 Echo Notes 转写稿。");
			return;
		}

		if (!this.settings.analysisEnabled) {
			new Notice("AI 纪要分析未启用，请先在 Echo Notes 设置中开启。");
			return;
		}

		const templates = getEnabledAnalysisTemplates(this.settings);
		if (templates.length === 0) {
			new Notice("没有启用的 AI 纪要分析模板。");
			return;
		}

		new AnalysisTemplatePickerModal(this.app, templates, (template) => {
			void this.runAnalysisBatch(transcriptFile, [template]).catch(() => new Notice("纪要未更新，请查看任务详情。"));
		}).open();
	}

	private async handleExtractMemoryFromCurrentTranscript(): Promise<void> {
		const transcriptFile = this.app.workspace.getActiveFile();
		if (!transcriptFile || !this.isTranscriptMarkdownFile(transcriptFile)) {
			new Notice("请先打开一个 Echo Notes 转写稿。");
			return;
		}
		if (!this.settings.memoryInitialized) {
			new Notice("请先初始化 Echo Memory。");
			return;
		}
		if (!await this.confirmMemoryExtraction(transcriptFile)) {
			return;
		}
		void this.startMemoryTask(transcriptFile, undefined, true);
	}

	private async resolveSiliconFlowUpgrade(): Promise<SiliconFlowUpgradeDecision | null> {
		if (this.unloading) return null;
		if (this.siliconFlowUpgradePending) return this.siliconFlowUpgradePending;
		const pending = (async (): Promise<SiliconFlowUpgradeDecision | null> => {
			const originalProvider = this.settings.offlineTranscription.provider;
			const originalModel = this.settings.offlineTranscription.model;
			const originalBaseUrl = this.settings.offlineTranscription.baseUrl;
			const decision = await new Promise<SiliconFlowUpgradeDecision | null>((resolve) => {
				const modal = new SiliconFlowModelUpgradeModal(this.app, resolve, async (selection) => {
					if (this.unloading) throw new Error("插件已停用");
					if (this.settings.offlineTranscription.provider !== originalProvider ||
						this.settings.offlineTranscription.model !== originalModel ||
						this.settings.offlineTranscription.baseUrl !== originalBaseUrl) {
						throw new Error("转写配置已变化，请本次关闭并重新发起转写");
					}
					if (selection.kind === "switch") {
						if (!isSiliconFlowUpgradeModel(selection.modelId)) {
							throw new Error("未知的转写模型");
						}
						const previous = this.settings.offlineTranscription.model;
						const rollback = (): void => {
							if (this.settings.offlineTranscription.model === selection.modelId) {
								this.settings.offlineTranscription.model = previous;
							}
						};
						this.settings.offlineTranscription.model = selection.modelId;
						this.siliconFlowUpgradeRollback = rollback;
						try {
							await this.saveSettingsOrThrow("模型升级设置保存失败");
						} catch (error) {
							rollback();
							throw error;
						} finally {
							if (this.siliconFlowUpgradeRollback === rollback) this.siliconFlowUpgradeRollback = null;
						}
					} else if (selection.kind === "dont-remind") {
						const previous = this.settings.siliconflowSenseVoiceUpgradeNoticeDismissed;
						const rollback = (): void => {
							if (this.settings.siliconflowSenseVoiceUpgradeNoticeDismissed === true) {
								this.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = previous;
							}
						};
						this.settings.siliconflowSenseVoiceUpgradeNoticeDismissed = true;
						this.siliconFlowUpgradeRollback = rollback;
						try {
							await this.saveSettingsOrThrow("提醒设置保存失败");
						} catch (error) {
							rollback();
							throw error;
						} finally {
							if (this.siliconFlowUpgradeRollback === rollback) this.siliconFlowUpgradeRollback = null;
						}
					}
				}, this.settings.offlineTranscription.baseUrl);
				this.siliconFlowUpgradeModal = modal;
				this.app.workspace.onLayoutReady(() => {
					if (!this.unloading) modal.open();
				});
			});
			this.siliconFlowUpgradeModal = null;
			return this.unloading ? null : decision;
		})();
		this.siliconFlowUpgradePending = pending;
		try {
			return await pending;
		} finally {
			if (this.siliconFlowUpgradePending === pending) this.siliconFlowUpgradePending = null;
		}
	}

	private matchesOfflineConfiguration(config: EchoNotesSettings["offlineTranscription"]): boolean {
		const current = this.settings.offlineTranscription;
		return current.provider === config.provider && current.baseUrl === config.baseUrl && current.model === config.model;
	}

	private getTranscriptionUpgradeConfig(): EchoNotesSettings["offlineTranscription"] {
		// Concurrent callers must not snapshot a model whose settings write is still pending.
		const pending = this.aliyunUpgradePending;
		const current = this.settings.offlineTranscription;
		return this.aliyunUpgradeRollback && pending && current.provider === pending.config.provider &&
			current.baseUrl === pending.config.baseUrl && current.model === ALIYUN_FILETRANS_MODEL
			? { ...current, model: pending.config.model }
			: current;
	}

	private shouldPromptAliyunUpgrade(config: EchoNotesSettings["offlineTranscription"]): boolean {
		return config.provider === "aliyun-bailian" && isAliyunUpgradeModel(config.model) &&
			(!this.settings.aliyunFiletrans31UpgradeNoticeDismissed || this.aliyunUpgradeRollback !== null) &&
			diagnoseTranscriptionProviderSettings(config, this.getApiKey(config.provider), { usage: "offline" }).canAttemptTranscription;
	}

	private async resolveAliyunUpgrade(config: EchoNotesSettings["offlineTranscription"]): Promise<AliyunUpgradeDecision | null> {
		const currentModel = config.model;
		if (this.unloading || !isAliyunUpgradeModel(currentModel)) return null;
		const pending = this.aliyunUpgradePending;
		if (pending) {
			return pending.config.model === config.model && pending.config.baseUrl === config.baseUrl ? pending.result : null;
		}
		if (!this.matchesOfflineConfiguration(config)) return null;
		const result = new Promise<AliyunUpgradeDecision | null>(resolve => {
			const modal = new AliyunModelUpgradeModal(this.app, currentModel, resolve, async decision => {
				if (this.unloading || !this.matchesOfflineConfiguration(config)) {
					throw new Error(ALIYUN_UPGRADE_CONFIG_CHANGED);
				}
				if (decision === "keep") return;
				const switching = decision === "switch";
				const previousDismissed = this.settings.aliyunFiletrans31UpgradeNoticeDismissed;
				const expected = switching ? { ...config, model: ALIYUN_FILETRANS_MODEL } : config;
				const rollback = () => {
					if (switching) {
						if (this.matchesOfflineConfiguration(expected)) this.settings.offlineTranscription.model = config.model;
						const profile = this.settings.offlineTranscriptionByProvider["aliyun-bailian"];
						if (profile?.baseUrl === config.baseUrl && profile.model === ALIYUN_FILETRANS_MODEL) profile.model = config.model;
					} else {
						this.settings.aliyunFiletrans31UpgradeNoticeDismissed = previousDismissed;
					}
				};
				this.aliyunUpgradeRollback = rollback;
				if (switching) {
					this.settings.offlineTranscription.model = ALIYUN_FILETRANS_MODEL;
				} else {
					this.settings.aliyunFiletrans31UpgradeNoticeDismissed = true;
				}
				try {
					await this.saveSettings();
				} catch (error) {
					rollback();
					throw error;
				} finally {
					if (this.aliyunUpgradeRollback === rollback) this.aliyunUpgradeRollback = null;
				}
			});
			this.aliyunUpgradeModal = modal;
			this.app.workspace.onLayoutReady(() => {
				if (!this.unloading) modal.open();
			});
		});
		const active = { config, result };
		this.aliyunUpgradePending = active;
		try {
			const decision = await result;
			return this.unloading ? null : decision;
		} finally {
			if (this.aliyunUpgradePending === active) {
				this.aliyunUpgradePending = null;
				this.aliyunUpgradeModal = null;
			}
		}
	}

	private async saveSettingsOrThrow(context: string): Promise<void> {
		try {
			await this.saveSettings();
		} catch (error) {
			new Notice(`${context}：${getErrorMessage(error)}`);
			throw error;
		}
	}
	private hasUnfinishedAliyunTask(audioPath: string): boolean {
		const task = this.taskCenter.getTask(createTaskId("transcription", audioPath));
		const status = task?.remoteTask?.status;
		return task?.status !== "cancelled" && task?.status !== "success" &&
			(status === "PENDING" || status === "RUNNING" || status === "UNKNOWN");
	}

	private billingFor(
		config: EchoNotesSettings["offlineTranscription"],
		files: { file: TFile; durationSeconds?: number; auxiliaryOnly?: boolean }[],
		interactive: boolean
	) {
		const key = this.getApiKey(config.provider);
		const settings = { ...this.settings.dualModelProofreading };
		const auxiliaryModel = settings.enabled && !validateDualModelConfiguration(config.model, settings.auxiliaryModel)
			? settings.auxiliaryModel : undefined;
		return createSiliconFlowBilling({
			app: this.app, config, files, auxiliaryModel, interactive,
			isCurrent: () => !this.unloading && this.matchesOfflineConfiguration(config)
				&& this.getApiKey(config.provider) === key && this.settings.dualModelProofreading.enabled === settings.enabled
				&& this.settings.dualModelProofreading.auxiliaryModel === settings.auxiliaryModel,
			changeModel: () => { void this.openSettingsDestination("transcription-service"); }
		});
	}

	private async processAudioToTranscript(
		audioFile: TFile,
		sourceNote: TFile | undefined,
		options: ProcessAudioOptions = {}
	): Promise<ProcessAudioResult | null> {
		const config = options.modelUpgrade?.config ?? this.getTranscriptionUpgradeConfig();
		const intranet = config.provider === "meetingsense";
		const google = config.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID;
		const activeMeeting = this.meetingSenseRequests?.get(audioFile.path);
		const activeGemini = this.geminiRequests?.get(audioFile.path);
		// Never let background automation join, initiate or redirect an intranet or Google upload.
		if (intranet && (options.allowUploadConfirmation === false || options.resumeRemoteTask || options.resumeLocalTask || options.auxiliaryOnly)) return null;
		if (google) {
			if (options.allowUploadConfirmation === false) {
				this.notifyGoogleAutoTranscribeSkipped();
				return null;
			}
			if (options.resumeRemoteTask || options.resumeLocalTask || options.auxiliaryOnly) {
				new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.unsupportedCrossProviderMode);
				return null;
			}
		}
		const previousBeforeInFlight = this.taskCenter.getTask(createTaskId("transcription", audioFile.path));
		if (previousBeforeInFlight?.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID && options.allowUploadConfirmation === false) {
			this.notifyGoogleAutoTranscribeSkipped();
			return null;
		}
		const inFlightTranscription = this.processingAudio.get(audioFile.path);
		if (inFlightTranscription) {
			if (intranet !== Boolean(activeMeeting) || activeMeeting && !activeMeeting.isCurrent()) {
				new Notice("此录音正在使用其他配置处理，请等待当前任务结束。");
				return null;
			}
			if (google !== Boolean(activeGemini)) {
				new Notice("此录音正在使用其他服务配置处理，请等待当前任务结束。");
				return null;
			}
			if (google && activeGemini) {
				if (!activeGemini.isConfirmed() || !activeGemini.isCurrentSync()) {
					new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.pendingOrChangedInFlight);
					return null;
				}
				if (!await this.canUploadGeminiSource(audioFile, sourceNote, options)) return null;
			}
			if (intranet && !await this.canUploadMeetingSource(audioFile, sourceNote, options)) return null;
			new Notice(`音频正在转写中：${audioFile.name}`);
			const result = await inFlightTranscription;
			if (activeMeeting && !activeMeeting.isCurrent()) return null;
			if (activeGemini && !activeGemini.isCurrentSync()) return null;
			if (result?.analysisEligible || result?.intranet || result?.analysisBlockedByConfirmation) {
				try { await options.onTranscriptFileReady?.(result.transcriptFile, true); }
				catch { new Notice("转写稿已保存，请核对来源链接。"); }
			}
			return result;
		}

		const previous = previousBeforeInFlight;
		if (previous?.meetingSensePhase === "saving") {
			new Notice("公司会议已完成识别，请先在任务中心重试保存或从历史版本核对。");
			return null;
		}
		if (previous?.provider === "meetingsense" && options.allowUploadConfirmation === false) return null;
		if (previous?.resultUnknown && (!options.forceTranscription || options.checkBeforeStart)) {
			if (options.allowUploadConfirmation !== false) new Notice("上次服务端结果未知，请先核对，再从任务中心手动重新上传。");
			return null;
		}
		if (previous && options.allowUploadConfirmation === false && (previous.status === "paused" || previous.status === "cancelled" || previous.status === "failed")) return null;
		if (previous?.auxiliaryPending && !options.auxiliaryOnly) {
			new Notice("主稿已保存。请先在任务中心继续辅助稿，避免重复转写。");
			return null;
		}
		if (previous?.provider === "local-openai-compatible" && previous.status !== "success"
			&& this.settings.offlineTranscription.provider !== previous.provider && options.allowUploadConfirmation === false) return null;
		if (!options.resumeRemoteTask && this.hasUnfinishedAliyunTask(audioFile.path)) {
			new Notice("此音频已有百炼云端任务，请在任务中心继续跟踪。");
			return null;
		}
		if (previous?.localTask && previous.localTask.phase !== "canceled" && !options.resumeLocalTask) {
			if (previous.localTask.cancelRequested || previous.localTask.phase === "cleanup-pending") {
				await this.resumeLocalTranscriptionTask(previous.id);
				return null;
			}
			if (this.settings.offlineTranscription.provider !== "local-openai-compatible") {
				new Notice("此音频仍有本地任务，请先在任务中心继续或取消。");
				return null;
			}
			options = { ...options, resumeLocalTask: previous.localTask };
		}
		const local = config.provider === "local-openai-compatible";
		const taskId = createTaskId("transcription", audioFile.path);
		const identity = createTranscriptionConfigurationFingerprint(config);
		const { mtime, size } = audioFile.stat;
		const path = audioFile.path;
		if (options.resumeLocalTask && !local) return null;
		if (local || intranet) options = { ...options, modelUpgrade: { ...options.modelUpgrade, config: { ...config } } };
		if (intranet) {
			options.meetingSense = captureMeetingSenseRequest(this.app, audioFile, config, () => this.settings.offlineTranscription, () => this.unloading);
			this.meetingSenseRequests.set(path, options.meetingSense);
		}
		if (google) {
			const googleConfig = { ...config };
			const expectedSourceNotePath = sourceNote?.path;
			if (options.modelUpgrade) {
				options.modelUpgrade.config ??= googleConfig;
			} else {
				options = { ...options, modelUpgrade: { config: googleConfig } };
			}
			options.geminiTranscribe = captureGeminiTranscribeRequest({
				app: this.app,
				audio: audioFile,
				config: googleConfig,
				getCurrentConfig: () => this.settings.offlineTranscription,
				getCurrentApiKey: () => this.getApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID),
				getCurrentAnalysisConfig: () => ({
					enabled: this.settings.analysisEnabled,
					provider: this.settings.analysisProvider,
					baseUrl: this.settings.analysisBaseUrl,
					model: this.settings.analysisModel
				}),
				isUnloading: () => this.unloading,
				checkSource: () => this.canUploadGeminiSource(audioFile, sourceNote, options, true, expectedSourceNotePath)
			});
			(this.geminiRequests ??= new Map()).set(path, options.geminiTranscribe);
		}
		const queued = local && !options.resumeLocalTask && !options.resumeRemoteTask;
		if (queued) {
			options.queuedToken = { fingerprint: identity, size, mtime, force: !!options.forceTranscription, missingOnly: !!options.checkBeforeStart };
			this.taskCenter.restartTask({
				id: taskId, kind: "transcription", title: audioFile.name, status: "running", stage: "排队等待本地转写",
				provider: config.provider, model: config.model, targetPath: path, sourcePath: sourceNote?.path, bytes: size,
				outputPath: this.transcriptService.getTranscriptFile(audioFile)?.path,
				queuedLocal: options.queuedToken,
				templateIds: options.templateIds, recovery: { kind: "transcription", audioPath: path, sourcePath: sourceNote?.path, audioLinkPath: options.audioLinkPath }
			});
		}
		const run = async () => {
			if (this.unloading || (queued && this.taskCenter.getTask(taskId)?.queuedLocal !== options.queuedToken)) return null;
			try {
				if (queued) await this.persistPersistentState();
				if (options.checkBeforeStart && !await options.checkBeforeStart()) return null;
				if (options.meetingSense && (!options.meetingSense.isCurrent() || !await this.canUploadMeetingSource(audioFile, sourceNote, options))) return null;
				if (intranet !== (this.settings.offlineTranscription.provider === "meetingsense")) return null;
				if (google !== (this.settings.offlineTranscription.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID)) return null;
				if (local && (identity !== createTranscriptionConfigurationFingerprint(this.settings.offlineTranscription)
					|| audioFile.path !== path || audioFile.stat.mtime !== mtime || audioFile.stat.size !== size
					|| this.app.vault.getAbstractFileByPath(path) !== audioFile)) throw new Error("音频或本地配置已变化，请核对后继续。");
				if (queued && sourceNote && shouldSkipAutomationForPrivateNote(await this.currentNoteText(sourceNote))) return null;
				if (this.unloading || (queued && this.taskCenter.getTask(taskId)?.queuedLocal !== options.queuedToken)) return null;
				return await this.performAudioToTranscript(audioFile, sourceNote, options);
			} finally {
				if (!this.unloading && queued && this.taskCenter.getTask(taskId)?.queuedLocal === options.queuedToken) {
					const updated = this.taskCenter.updateTask(taskId, { status: "paused", stage: "未提交录音，请核对后继续", queuedLocal: undefined });
					if (updated) this.taskCenter.updateTask(taskId, { retry: this.createTaskRecoveryRetry(updated) });
				}
			}
		};
		const releaseQueue = local ? this.localAsrLifecycle?.reserveQueue(config.baseUrl) : undefined;
		const processingPromise = local ? this.localQueue.enqueue(run) : Promise.resolve().then(run);
		this.processingAudio.set(audioFile.path, processingPromise);
		try {
			return await processingPromise;
		} finally {
			releaseQueue?.();
			if (this.processingAudio.get(path) === processingPromise) {
				this.processingAudio.delete(path);
				if (intranet) this.meetingSenseRequests.delete(path);
				if (google) this.geminiRequests?.delete(path);
			}
		}
	}

	private notifyGoogleAutoTranscribeSkipped(): void {
		const now = Date.now();
		if (now - this.lastGoogleAutoSkipNoticeAt < 3000) {
			return;
		}
		this.lastGoogleAutoSkipNoticeAt = now;
		new Notice(getGoogleTranscribeAutoSkipMessage(this.settings.copyLanguage));
	}

	private async canUploadGeminiSource(
		audio: TFile,
		note: TFile | undefined,
		options: ProcessAudioOptions,
		silent = false,
		expectedNotePath?: string
	): Promise<boolean> {
		try {
			if (note) {
				const targetPath = expectedNotePath ?? note.path;
				if (note.path !== targetPath || this.app.vault.getAbstractFileByPath(targetPath) !== note) {
					if (!silent) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.sourceNoteMissingOrMoved);
					return false;
				}
				const content = await this.currentNoteText(note);
				if (shouldSkipAutomationForPrivateNote(content)) {
					if (!silent) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.sourceNotePrivate);
					return false;
				}
				if (!parseAudioLinks(content).some((match) => this.audioFileService.resolveAudioFile(match.linkPath, note) === audio)) {
					if (!silent) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.sourceLinkRemoved);
					return false;
				}
			} else if (options.audioLinkPath) {
				if (!silent) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.sourceNoteUnverifiable);
				return false;
			} else {
				const existing = this.transcriptService.getTranscriptFile(audio);
				if (existing) {
					const existingContent = await this.app.vault.read(existing);
					const fields = readTranscriptFields(existingContent);
					if (/^---\r?\n/.test(existingContent) && !fields) {
						if (!silent) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.transcriptMetadataCorrupt);
						return false;
					}
					const refs = readTranscriptSourceReferences(existingContent);
					const declaredSourceNote = refs.sourceNoteLinkPath || fields?.source_note?.trim();
					if (declaredSourceNote) {
						const linkedSource = this.resolveDeclaredSourceNote(refs.sourceNoteLinkPath ?? declaredSourceNote, existing.path);
						if (!linkedSource) {
							if (!silent) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.declaredSourceMissing);
							return false;
						}
						const linkedContent = await this.currentNoteText(linkedSource);
						if (shouldSkipAutomationForPrivateNote(linkedContent)) {
							if (!silent) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.declaredSourcePrivate);
							return false;
						}
						if (!parseAudioLinks(linkedContent).some((match) => this.audioFileService.resolveAudioFile(match.linkPath, linkedSource) === audio)) {
							if (!silent) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.declaredSourceLinkRemoved);
							return false;
						}
					}
				}
				// Even when no note was passed directly, block upload if any resolved referencing note is marked private.
				const resolvedLinks = this.app.metadataCache?.resolvedLinks;
				if (resolvedLinks) {
					for (const [notePath, targets] of Object.entries(resolvedLinks)) {
						if (!targets || !(audio.path in targets)) continue;
						const refFile = this.app.vault.getAbstractFileByPath(notePath);
						if (refFile instanceof TFile && this.isScannableMarkdown(refFile)) {
							const refContent = await this.currentNoteText(refFile);
							if (shouldSkipAutomationForPrivateNote(refContent)) {
								if (!silent) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.vaultReferencingNotePrivate);
								return false;
							}
						}
					}
				}
			}
			if (options.checkMeetingSources && !(await options.checkMeetingSources())) {
				if (!silent) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.sourceVerificationFailed);
				return false;
			}
			return true;
		} catch {
			if (!silent) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.sourceGenericBlocked);
			return false;
		}
	}

	private resolveDeclaredSourceNote(linkPath: string, fromPath: string): TFile | null {
		const trimmed = linkPath.trim();
		if (!trimmed) return null;
		const resolved = this.app.metadataCache?.getFirstLinkpathDest?.(trimmed, fromPath);
		if (resolved instanceof TFile) return resolved;
		const direct = this.app.vault.getAbstractFileByPath(trimmed);
		if (direct instanceof TFile) return direct;
		if (!trimmed.endsWith(".md")) {
			const withMd = this.app.vault.getAbstractFileByPath(`${trimmed}.md`);
			if (withMd instanceof TFile) return withMd;
		}
		return null;
	}

	private async canUploadMeetingSource(audio: TFile, note: TFile | undefined, options: ProcessAudioOptions): Promise<boolean> {
		try {
			const content = note ? await this.currentNoteText(note) : "";
			// Re-resolve the attachment after confirmation. Moving its paragraph is fine, replacing it is not.
			const linked = note ? this.app.vault.getAbstractFileByPath(note.path) === note &&
				!shouldSkipAutomationForPrivateNote(content) &&
				parseAudioLinks(content).some(match => this.audioFileService.resolveAudioFile(match.linkPath, note) === audio)
				: !options.audioLinkPath;
			if (linked && (!options.checkMeetingSources || await options.checkMeetingSources())) return true;
		} catch { /* A missing or conflicting source cannot establish permission. */ }
		new Notice("来源笔记为私密、已变化或无法核对，未向公司服务上传音频。");
		return false;
	}

	private async performAudioToTranscript(
		audioFile: TFile,
		sourceNote: TFile | undefined,
		options: ProcessAudioOptions
	): Promise<ProcessAudioResult | null> {
		const transcriptService = this.transcriptService;
		const dual = { ...this.settings.dualModelProofreading };
		const sourceConfig = options.modelUpgrade?.config ?? this.getTranscriptionUpgradeConfig();
		const transcriptionConfig = Object.freeze({
			...sourceConfig,
			aliyunFiletrans: sourceConfig.aliyunFiletrans
				? Object.freeze({ ...sourceConfig.aliyunFiletrans })
				: undefined
		});
		const meeting = options.meetingSense;
		const gemini = options.geminiTranscribe;
		if ((transcriptionConfig.provider === "meetingsense") !== Boolean(meeting) || meeting && !meeting.isCurrent()) return null;
		if ((transcriptionConfig.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID) !== Boolean(gemini)) return null;
		if (options.resumeRemoteTask) {
			const taskId = createTaskId("transcription", audioFile.path);
			const model = this.taskCenter.getTask(taskId)?.model || ALIYUN_FILETRANS_V30_MODEL;
			if (transcriptionConfig.provider !== "aliyun-bailian" || !isAliyunFiletransModel(model) ||
				transcriptionConfig.model !== model || !this.matchesAliyunTaskOrigin(transcriptionConfig.baseUrl, options.resumeRemoteTask)) {
				this.taskCenter.updateTask(taskId, { status: "paused", stage: "转写配置已变化，请恢复原模型和地址后继续跟踪" });
				return null;
			}
		}
		const diagnostic = this.startDiagnosticSession(
			"transcription",
			options.diagnosticChainId,
			options.diagnosticRetryOfSessionId
		);
		const diagnosticSink = this.diagnostics.getSink(diagnostic.id);
		this.diagnostics.record(diagnostic.id, "configuration", "transcription-configuration", {
			provider: transcriptionConfig.provider,
			baseUrl: meeting ? undefined : transcriptionConfig.baseUrl,
			model: transcriptionConfig.model,
			language: transcriptionConfig.language || "auto",
			keyPresent: Boolean(this.getApiKey(transcriptionConfig.provider).trim()),
			audioExtension: audioFile.extension,
			audioBytes: audioFile.stat.size
		});
		let checkpointIdentity = createTranscriptionCheckpointIdentity(audioFile, transcriptionConfig, meeting?.revision);
		const isAliyunFiletrans =
			transcriptionConfig.provider === "aliyun-bailian" && isAliyunFiletransModel(transcriptionConfig.model);
		const isLocalEnhancement = transcriptionConfig.provider === "local-openai-compatible";
		const enhancementFlags = isLocalEnhancement ? transcriptionConfig.localEnhancement : transcriptionConfig.aliyunFiletrans;
		const hotwordEnhancementEnabled = (isAliyunFiletrans || isLocalEnhancement) &&
			Boolean(enhancementFlags?.hotwordEnhancementEnabled);
		const contextEnhancementEnabled = (isAliyunFiletrans || isLocalEnhancement) &&
			Boolean(enhancementFlags?.contextEnhancementEnabled);
		const usesMemoryEnhancement = (isAliyunFiletrans || isLocalEnhancement) && !options.resumeRemoteTask &&
			(hotwordEnhancementEnabled || contextEnhancementEnabled);
		if (options.resumeRemoteTask) {
			checkpointIdentity = {
				...checkpointIdentity,
				configurationFingerprint: options.resumeRemoteTask.configurationFingerprint
			};
		}
		let notifiedTranscriptPath: string | null = null;
		let backlinkNeedsFinalRetry = false;
		const notifyTranscriptFileReady = async (transcriptFile: TFile, final = false): Promise<void> => {
			if (!final || meeting && !meeting.isCurrent()) return;
			try {
				await this.meetingWorkspace.ensureAudio(audioFile.path, audioFile.basename);
				await this.meetingWorkspace.registerTranscript(transcriptFile.path, audioFile.path);
			}
			catch (error) {
				new Notice(meeting ? "公司会议稿已保留，请核对会议来源登记。" : `转写稿已保留，会议来源登记需要检查：${getErrorMessage(error)}`);
			}
			if (meeting && !meeting.isCurrent()) return;
			if (notifiedTranscriptPath === transcriptFile.path && (!final || !backlinkNeedsFinalRetry)) {
				return;
			}

			notifiedTranscriptPath = transcriptFile.path;
			try {
				const backlinkResult = await options.onTranscriptFileReady?.(transcriptFile, final);
				backlinkNeedsFinalRetry = backlinkResult?.status === "skipped" || backlinkResult?.status === "failed";
			} catch (error) {
				if (meeting) {
					new Notice("公司会议稿已保存，请在任务中心核对来源回链。");
					return;
				}
				const message = getErrorMessage(error);
				new Notice(`转写稿已生成，但来源笔记链接回写失败：${message}`);
				this.log("来源笔记链接回写失败，不影响转写结果", {
					transcriptPath: transcriptFile.path,
					sourcePath: sourceNote?.path,
					error
				});
			}
		};

		const transcriptionTaskId = createTaskId("transcription", audioFile.path);
		const existingTranscript = transcriptService.getTranscriptFile(audioFile);
		// A task can be cleared or evicted while its company transcript still exists in the Vault.
		if (!meeting && options.allowUploadConfirmation === false && existingTranscript &&
			isMeetingSenseTranscript(await this.app.vault.read(existingTranscript))) {
			if (options.queuedToken && this.taskCenter.getTask(transcriptionTaskId)?.queuedLocal === options.queuedToken) {
				this.taskCenter.updateTask(transcriptionTaskId, {
					status: "cancelled", queuedLocal: undefined, recovery: undefined,
					stage: "已有公司会议稿，已跳过自动转写", completedAt: Date.now()
				});
			}
			this.diagnostics.complete(diagnostic.id, "skipped", { reason: "company-transcript" });
			return null;
		}
		const partial = options.auxiliaryOnly && existingTranscript
			? (await transcriptService.getProofreadingDocument(existingTranscript, await this.currentNoteText(existingTranscript)))?.session
			: undefined;
		if (options.auxiliaryOnly && (!partial || !dual.enabled || options.auxiliaryOnly !== dual.auxiliaryModel
			|| partial.configurationFingerprint !== checkpointIdentity.configurationFingerprint || partial.status !== "partial"
			|| transcriptionConfig.provider !== "siliconflow" || partial.primary.model !== transcriptionConfig.model
			|| partial.readingText !== partial.primary.text || (await transcriptService.inspect(audioFile)).status !== "done")) {
			new Notice("原主稿、来源或辅助模型已变化，请恢复原配置并核对主稿。未上传音频。");
			return null;
		}
		const reusableTranscript =
			existingTranscript && this.settings.skipExistingTranscript && !options.forceTranscription && !options.resumeLocalTask && !options.resumeRemoteTask && !usesMemoryEnhancement
				? await transcriptService.getReusableTranscriptFile(
						audioFile,
						transcriptionConfig.provider,
						transcriptionConfig.model,
						isAliyunFiletrans || meeting || gemini ? checkpointIdentity.configurationFingerprint : undefined
					)
				: null;
		const isCurrentAttempt = () => !this.unloading && (!meeting || meeting.isCurrent()) && (!options.queuedToken ||
			this.taskCenter.getTask(transcriptionTaskId)?.queuedLocal === options.queuedToken
			&& options.queuedToken.fingerprint === createTranscriptionConfigurationFingerprint(this.settings.offlineTranscription)
			&& audioFile.stat.size === options.queuedToken.size && audioFile.stat.mtime === options.queuedToken.mtime);
		if (!isCurrentAttempt()) return null;
		if (reusableTranscript) {
			this.taskCenter.upsertTask({
				id: transcriptionTaskId,
				kind: "transcription",
				title: audioFile.name,
				status: "success",
				stage: "已复用现有转写稿", queuedLocal: undefined,
				...(meeting ? { retry: undefined, meetingSensePhase: undefined, remoteTask: undefined, localTask: undefined, resultUnknown: undefined } : {}),
				provider: transcriptionConfig.provider,
				model: transcriptionConfig.model,
				targetPath: audioFile.path,
				sourcePath: sourceNote?.path,
				outputPath: reusableTranscript.path,
				bytes: audioFile.stat.size,
				currentSegment: undefined,
				totalSegments: undefined,
				error: undefined,
				googleFailure: undefined,
				googleQuality: undefined,
				traceId: undefined,
				diagnosticSessionId: diagnostic.id,
				diagnosticChainId: diagnostic.chainId,
				completedAt: Date.now()
			});
			this.diagnostics.complete(diagnostic.id, "skipped", { reason: "existing-transcript-reused" });
			new Notice("Transcript 已存在，已跳过转写。");
			await notifyTranscriptFileReady(reusableTranscript, true);
			await this.markGettingStartedTranscriptionSuccess(audioFile.path, reusableTranscript.path);
			return { transcriptFile: reusableTranscript, analysisEligible: !meeting, intranet: !!meeting, diagnosticChainId: diagnostic.chainId };
		}

		if (!meeting && existingTranscript && this.settings.skipExistingTranscript && !options.forceTranscription) {
			this.log("已存在 transcript 但源音频或转写配置不匹配，将重新转写", {
				audioPath: audioFile.path,
				transcriptPath: existingTranscript.path,
				provider: transcriptionConfig.provider,
				model: transcriptionConfig.model
			});
		}

		if (!options.modelUpgrade?.decided && options.allowUploadConfirmation !== false &&
			!options.resumeRemoteTask && this.shouldPromptAliyunUpgrade(transcriptionConfig)) {
			const decision = await this.resolveAliyunUpgrade(transcriptionConfig);
			const model = decision === "switch" ? ALIYUN_FILETRANS_MODEL : transcriptionConfig.model;
			if (!decision || !this.matchesOfflineConfiguration({ ...transcriptionConfig, model })) {
				if (options.modelUpgrade) options.modelUpgrade.cancelled = true;
				if (decision) new Notice("转写配置已变化，请重新发起转写。");
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "aliyun-upgrade-cancelled" });
				return null;
			}
			const upgrade = options.modelUpgrade ?? {};
			upgrade.decided = true;
			upgrade.config = { ...transcriptionConfig, model };
			this.diagnostics.complete(diagnostic.id, "skipped", { reason: "aliyun-upgrade-decided" });
			return this.performAudioToTranscript(audioFile, sourceNote, { ...options, modelUpgrade: upgrade });
		}

		if (shouldPromptSiliconFlowUpgrade({
			usage: "offline",
			provider: transcriptionConfig.provider,
			model: transcriptionConfig.model,
			needsUpload: true,
			uploadPolicyAllowsAttempt: (options.allowUploadConfirmation !== false || !this.settings.confirmBeforeTranscription) &&
				diagnoseTranscriptionProviderSettings(transcriptionConfig, this.getApiKey(transcriptionConfig.provider), { usage: "offline" }).canAttemptTranscription,
			reminderDismissed: this.settings.siliconflowSenseVoiceUpgradeNoticeDismissed,
			isRemoteResume: Boolean(options.resumeRemoteTask)
		}) && options.modelUpgrade?.decided === undefined) {
			const decision = await this.resolveSiliconFlowUpgrade();
			if (!decision || this.settings.offlineTranscription.provider !== transcriptionConfig.provider ||
				this.settings.offlineTranscription.baseUrl !== transcriptionConfig.baseUrl ||
				this.settings.offlineTranscription.model !== (decision.kind === "switch" ? decision.modelId : transcriptionConfig.model)) {
				if (decision) new Notice("转写配置已变化，请重新发起转写。");
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "siliconflow-upgrade-cancelled-or-save-failed" });
				return null;
			}
			const upgradeContext = options.modelUpgrade ?? {};
			upgradeContext.decided = true;
			if (options.modelUpgrade?.config && decision.kind === "switch") {
				options.modelUpgrade.config.model = decision.modelId;
			}
			this.diagnostics.complete(diagnostic.id, "skipped", { reason: "siliconflow-upgrade-restarted" });
			return this.performAudioToTranscript(audioFile, sourceNote, {
				...options,
				modelUpgrade: upgradeContext
			});
		}

		const apiKeySnapshot = this.getApiKey(transcriptionConfig.provider, transcriptionConfig.baseUrl);
		if (meeting) {
			const check = diagnoseTranscriptionProviderSettings(transcriptionConfig, apiKeySnapshot, {
				usage: "offline", isMobile: Platform.isMobile, isFileSystemVault: this.app.vault.adapter instanceof FileSystemAdapter
			});
			if (!check.canAttemptTranscription || !await this.canUploadMeetingSource(audioFile, sourceNote, options)) {
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "meetingsense-preflight" });
				if (!check.canAttemptTranscription) new Notice(check.items.filter(item => item.severity === "error").map(item => item.detail).join("\n"));
				return null;
			}
		}
		if (gemini) {
			if (!isValidGoogleTranscribeConfig(transcriptionConfig)) {
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "google-invalid-config" });
				new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.invalidConfig);
				return null;
			}
			const check = diagnoseTranscriptionProviderSettings(transcriptionConfig, apiKeySnapshot, {
				usage: "offline", isMobile: Platform.isMobile, isFileSystemVault: this.app.vault.adapter instanceof FileSystemAdapter
			});
			if (!check.canAttemptTranscription || !await this.canUploadGeminiSource(audioFile, sourceNote, options)) {
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "google-preflight" });
				if (!check.canAttemptTranscription) new Notice(check.items.filter(item => item.severity === "error").map(item => item.detail).join("\n"));
				return null;
			}
		}
		let pendingRememberGoogleChoice: {
			confirmSettings: EchoNotesSettings;
			confirmedAnalysisSnapshot: {
				enabled: boolean;
				provider: string;
				baseUrl: string;
				model: string;
			};
		} | null = null;
		if (requiresPerFileUploadConfirmation(transcriptionConfig.provider, this.settings.confirmBeforeTranscription) && !options.resumeRemoteTask && !options.resumeLocalTask) {
			if (options.allowUploadConfirmation === false) {
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "upload-confirmation-required" });
				if (gemini) {
					this.notifyGoogleAutoTranscribeSkipped();
				} else {
					new Notice("已跳过自动转写：当前开启了手动转写前确认上传。");
				}
				return null;
			}

			const confirmSettings: EchoNotesSettings = {
				...this.settings,
				offlineTranscription: transcriptionConfig
			};
			const confirmedAnalysisSnapshot = {
				enabled: confirmSettings.analysisEnabled,
				provider: confirmSettings.analysisProvider,
				baseUrl: confirmSettings.analysisBaseUrl,
				model: confirmSettings.analysisModel
			};
			const skipGoogleConfirm = Boolean(gemini) && (await this.getGoogleUploadReminderStatus(confirmSettings)).suppressed;
			if (
				!isCurrentAttempt() ||
				!this.matchesOfflineConfiguration(transcriptionConfig) ||
				this.getApiKey(transcriptionConfig.provider) !== apiKeySnapshot
			) {
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "queue-cancelled-or-changed" });
				if (gemini && !this.unloading) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.configChangedAfterConfirm);
				return null;
			}
			if (gemini && !gemini.isCurrentSync()) {
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "google-guard-changed" });
				if (!this.unloading) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.guardChangedAfterConfirm);
				return null;
			}
			if (skipGoogleConfirm) {
				// Skipping the dialog still binds this file's snapshot and never carries over 503 retry consent.
				gemini?.markConfirmed(confirmedAnalysisSnapshot, false);
			} else {
				const rawDecision = await this.confirmTranscriptionUpload(audioFile, confirmSettings);
				const confirmed = typeof rawDecision === "boolean" ? rawDecision : rawDecision.confirmed;
				if (!confirmed) {
					this.diagnostics.complete(diagnostic.id, "skipped", { reason: "user-cancelled-upload" });
					new Notice(`已取消转写：${audioFile.name}`);
					return null;
				}
				const allowGoogle503Retry =
					Boolean(gemini) &&
					typeof rawDecision === "object" &&
					rawDecision !== null &&
					rawDecision.allowGoogle503Retry === true;
				const rememberChoice =
					Boolean(gemini) &&
					typeof rawDecision === "object" &&
					rawDecision !== null &&
					rawDecision.rememberChoice === true;
				if (rememberChoice) {
					pendingRememberGoogleChoice = { confirmSettings, confirmedAnalysisSnapshot };
				}
				gemini?.markConfirmed(confirmedAnalysisSnapshot, allowGoogle503Retry);
			}
		}

		if (!isCurrentAttempt() || !this.matchesOfflineConfiguration(transcriptionConfig)
			|| this.getApiKey(transcriptionConfig.provider) !== apiKeySnapshot) {
			this.diagnostics.complete(diagnostic.id, "skipped", { reason: "queue-cancelled-or-changed" });
			if (gemini && !this.unloading) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.configChangedAfterConfirm);
			return null;
		}
		if (gemini && (!gemini.isCurrentSync() || !await this.canUploadGeminiSource(audioFile, sourceNote, options))) {
			this.diagnostics.complete(diagnostic.id, "skipped", { reason: "google-guard-changed" });
			if (!this.unloading) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.guardChangedAfterConfirm);
			return null;
		}
		if (gemini && pendingRememberGoogleChoice && !this.unloading) {
			const { confirmSettings, confirmedAnalysisSnapshot } = pendingRememberGoogleChoice;
			const isSaveStillValidSync = (): boolean =>
				!this.unloading &&
				isCurrentAttempt() &&
				this.matchesOfflineConfiguration(transcriptionConfig) &&
				this.getApiKey(transcriptionConfig.provider) === apiKeySnapshot &&
				gemini.isCurrentSync() &&
				areGeminiAnalysisSnapshotsEqual(confirmedAnalysisSnapshot, {
					enabled: this.settings.analysisEnabled,
					provider: this.settings.analysisProvider,
					baseUrl: this.settings.analysisBaseUrl,
					model: this.settings.analysisModel
				});
			const isSaveStillValid = async (): Promise<boolean> => {
				if (!isSaveStillValidSync()) {
					return false;
				}
				if (!(await this.canUploadGeminiSource(audioFile, sourceNote, options, true))) {
					return false;
				}
				return isSaveStillValidSync();
			};
			if (isSaveStillValidSync()) {
				const saved = await this.getGoogleUploadReminderStore().remember(
					confirmSettings,
					isSaveStillValid
				);
				if (saved.ok) {
					this.notifySettingsChanged();
				} else if (saved.error !== "invalidated-during-save") {
					new Notice(this.getGoogleUploadReminderWriteFailedNotice());
				}
			}
			// Re-verify after async remember() before creating a running task in Task Center so no ghost running task is written.
			if (!isCurrentAttempt() || !this.matchesOfflineConfiguration(transcriptionConfig)
				|| this.getApiKey(transcriptionConfig.provider) !== apiKeySnapshot) {
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "queue-cancelled-or-changed" });
				if (!this.unloading) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.configChangedAfterConfirm);
				return null;
			}
			if (!gemini.isCurrentSync() || !await this.canUploadGeminiSource(audioFile, sourceNote, options)) {
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "google-guard-changed" });
				if (!this.unloading) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.guardChangedAfterConfirm);
				return null;
			}
			if (!isCurrentAttempt() || !gemini.isCurrentSync()) {
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "google-guard-changed" });
				if (!this.unloading) new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.guardChangedAfterConfirm);
				return null;
			}
		}
		if (meeting && !await this.canUploadMeetingSource(audioFile, sourceNote, options)) {
			this.diagnostics.complete(diagnostic.id, "skipped", { reason: "private-source" });
			return null;
		}
		if (meeting && !meeting.isCurrent()) return null;
		this.taskCenter.upsertTask({
			id: transcriptionTaskId,
			...(meeting ? { backlink: undefined, createdAt: Date.now() } : {}),
			kind: "transcription",
			title: audioFile.name,
			status: "running", resultUnknown: undefined,
			meetingSensePhase: meeting ? "checking" : undefined,
			stage: meeting ? "正在检查公司转写服务" : "准备转写", queuedLocal: undefined, processedSeconds: undefined, totalSeconds: undefined,
			auxiliaryPending: options.auxiliaryOnly, templateIds: options.templateIds,
			localTask: options.resumeLocalTask,
			remoteTask: options.resumeRemoteTask,
			provider: transcriptionConfig.provider,
			model: transcriptionConfig.model,
			targetPath: audioFile.path,
			sourcePath: sourceNote?.path,
			outputPath: undefined,
			bytes: audioFile.stat.size,
			currentSegment: undefined,
			completedSegments: undefined,
			totalSegments: undefined,
			error: undefined,
			googleFailure: undefined,
			googleQuality: undefined,
			traceId: undefined,
			diagnosticSessionId: diagnostic.id,
			diagnosticChainId: diagnostic.chainId,
			recovery: {
				kind: "transcription",
				audioPath: audioFile.path,
				sourcePath: sourceNote?.path,
				audioLinkPath: options.audioLinkPath
			},
			completedAt: undefined,
			retry: options.resumeRemoteTask
				? {
					label: "继续跟踪",
					run: () => this.resumeRemoteTranscriptionTask({
						kind: "transcription",
						audioPath: audioFile.path,
						sourcePath: sourceNote?.path,
						audioLinkPath: options.audioLinkPath
					}, options.resumeRemoteTask!)
				}
				: {
					label: meeting ? "重新上传" : "重试转写",
					run: () => this.retryTranscriptionTask(audioFile.path, sourceNote?.path, options.audioLinkPath)
				}
		});
		const transcriptionController = new AbortController();
		this.activeTranscriptionControllers.set(transcriptionTaskId, transcriptionController);
		gemini?.bindSignal(transcriptionController.signal);

		let completedSegments: TranscriptionSegment[] = [];
		let streamingState: StreamingTranscriptionState | undefined;
		let enhancement: TranscriptionEnhancementSnapshot | undefined;
		let enhancementWarning: string | undefined;
		let diagnosticsPassed = false;
		let localAsrLease: Awaited<ReturnType<EchoNotesPlugin["acquireLocalAsrLifecycleLease"]>> = null;
		let longAudioNotice: Notice | null = null;
		const updateLongAudioNotice = (message: string): void => {
			if (!longAudioNotice) {
				longAudioNotice = new Notice(message, 0);
				return;
			}
			longAudioNotice.setMessage(message);
		};
		const hideLongAudioNotice = (): void => {
			longAudioNotice?.hide();
			longAudioNotice = null;
		};
		try {
			await this.markGettingStartedRunning("transcription", audioFile.path);
			await transcriptService.beginAttempt(
				audioFile,
				transcriptionController.signal,
				gemini
					? {
						assertActive: gemini.assertCurrentSync,
						assertBeforeCommit: gemini.assertCurrent
					}
					: undefined
			);
			if (usesMemoryEnhancement) {
				if (!this.settings.memoryInitialized) {
					throw new Error("当前已开启 Echo Memory 转写增强，但 Echo Memory 尚未初始化。请先初始化或关闭该开关。");
				}
				try {
					enhancement = await this.memoryService.buildTranscriptionEnhancement(this.settings, sourceNote, {
						enableHotwords: hotwordEnhancementEnabled,
						enableContext: contextEnhancementEnabled,
						localOnly: isLocalEnhancement
					});
					checkpointIdentity = createTranscriptionCheckpointIdentity(
						audioFile,
						transcriptionConfig,
						enhancement.fingerprint
					);
					this.diagnostics.record(diagnostic.id, "configuration", "transcription-enhancement-snapshot", {
						hotwordIds: isLocalEnhancement ? undefined : enhancement.hotwords.map((item) => item.id),
						memoryAssertionIds: enhancement.memoryAssertionIds,
						hotwordCount: enhancement.hotwords.length,
						memoryAssertionCount: enhancement.memoryAssertionIds.length,
						omittedHotwordCount: enhancement.omittedHotwordCount,
						omittedContextCount: enhancement.omittedContextCount,
						scopeCount: enhancement.scopeIds.length,
						fingerprint: enhancement.fingerprint
					});
				} catch (error) {
					if (isLocalEnhancement && error instanceof TranscriptionEnhancementDocumentError) throw new Error(`本地人工配置第 ${error.line} 行无效，请打开配置文件修正后重试。`, { cause: error });
					if (!(error instanceof TranscriptionEnhancementDocumentError)) throw error;
					enhancement = undefined;
					enhancementWarning = `${error.filePath}:${error.line} ${error.message.replace(`${error.filePath}:${error.line} `, "")}`;
					this.diagnostics.record(diagnostic.id, "configuration", "transcription-enhancement-skipped", {
						filePath: error.filePath,
						line: error.line,
						reason: error.message
					});
					this.taskCenter.updateTask(transcriptionTaskId, { stage: `转写增强已跳过：${enhancementWarning}` });
					new Notice(`转写增强已跳过：${enhancementWarning}。将继续普通转写。`);
				}
			}
			const diagnostics = diagnoseTranscriptionProviderSettings(
				transcriptionConfig,
				apiKeySnapshot,
				{ isMobile: Platform.isMobile, isFileSystemVault: this.app.vault.adapter instanceof FileSystemAdapter, usage: "offline" }
			);
			this.diagnostics.record(diagnostic.id, "configuration", "transcription-local-diagnostics", {
				canAttempt: diagnostics.canAttemptTranscription,
				items: diagnostics.items.map((item) => ({ severity: item.severity, title: item.title }))
			});
			if (!diagnostics.canAttemptTranscription) {
				throw new Error(diagnostics.items.filter((item) => item.severity === "error").map((item) => item.detail).join("；"));
			}
			diagnosticsPassed = true;
			const provider = createTranscriptionProvider(
				this.app,
				transcriptionConfig,
				apiKeySnapshot
			);
			// 规则1：真实转写前 acquire；失败不阻塞转写（按无服务继续）。
			localAsrLease = await this.acquireLocalAsrLifecycleLease(transcriptionConfig, transcriptionController.signal, (stage) => {
				this.taskCenter.updateTask(transcriptionTaskId, { stage });
			});
			const legacyGoogleFingerprints = gemini
				? createLegacyGoogleConfigurationFingerprints(transcriptionConfig)
				: [];
			completedSegments = meeting ? [] : await transcriptService.getResumableTranscriptionSegments(
				audioFile,
				checkpointIdentity,
				legacyGoogleFingerprints.length > 0 ? legacyGoogleFingerprints : undefined
			);
			const initialTranscriptFile = meeting ? existingTranscript : (options.resumeLocalTask || partial) && existingTranscript
				? existingTranscript
				: await transcriptService.writeTranscribingTranscript(
				audioFile,
				sourceNote,
				provider.id,
				transcriptionConfig.model,
				completedSegments,
				undefined,
				checkpointIdentity
			);

			this.taskCenter.updateTask(transcriptionTaskId, {
				stage: meeting ? "正在核对录音和公司转写模型" : "正在准备音频",
				outputPath: initialTranscriptFile?.path
			});
			new Notice(`开始准备转写音频：${audioFile.name}`);
			const handleProgress = async (progress: TranscriptionProgress): Promise<void> => {
				transcriptionController.signal.throwIfAborted();
				if (gemini) await gemini.assertCurrent();
				this.recordTranscriptionDiagnosticProgress(diagnostic.id, progress);
				if (progress.type === "local-asr-progress") {
					if (!transcriptionController.signal.aborted && !this.taskCenter.getTask(transcriptionTaskId)?.localTask?.cancelRequested) {
						this.taskCenter.updateTask(transcriptionTaskId, {
							stage: formatLocalProgress(progress), processedSeconds: progress.processedSeconds,
							totalSeconds: progress.totalSeconds ?? (meeting ? durationSeconds : undefined), currentSegment: progress.completedSegments, totalSegments: progress.totalSegments
						});
					}
					return;
				}
				if (progress.type === "whole-audio-request-started") {
					const attemptText = progress.totalAttempts > 1
						? `尝试 ${progress.attempt}/${progress.totalAttempts} · `
						: "";
					this.taskCenter.updateTask(transcriptionTaskId, {
						stage: `${attemptText}正在高速上传 ${formatMegabytes(progress.audioBytes)} MB 并等待识别`,
						outputPath: initialTranscriptFile?.path
					});
					return;
				}

				if (progress.type === "streaming-result") {
					streamingState = {
						text: progress.text,
						utterances: progress.utterances,
						processedSeconds: progress.processedSeconds,
						totalSeconds: progress.totalSeconds,
						traceId: progress.traceId
					};
					const transcriptFile = await transcriptService.writeTranscribingTranscript(
						audioFile,
						sourceNote,
						provider.id,
						transcriptionConfig.model,
						completedSegments,
						streamingState,
						checkpointIdentity
					);
					await notifyTranscriptFileReady(transcriptFile);
					const stableUtteranceCount = progress.utterances?.length ?? 0;
					this.taskCenter.updateTask(transcriptionTaskId, {
						stage: `正在转写 ${formatSegmentTimestamp(progress.processedSeconds)} / ${formatSegmentTimestamp(progress.totalSeconds)}${stableUtteranceCount > 0 ? `，已写入 ${stableUtteranceCount} 个确定分句` : ""}`,
						outputPath: transcriptFile.path,
						traceId: progress.traceId
					});
					return;
				}

				if (progress.type === "filetrans-upload-started") {
					this.taskCenter.updateTask(transcriptionTaskId, {
						stage: progress.convertedToMono
							? `正在上传 ${formatMegabytes(progress.audioBytes)} MB 单声道音频到百炼临时存储`
							: `正在上传 ${formatMegabytes(progress.audioBytes)} MB 音频到百炼临时存储`,
						outputPath: initialTranscriptFile?.path
					});
					return;
				}
				if (progress.type === "filetrans-upload-completed") {
					this.taskCenter.updateTask(transcriptionTaskId, {
						stage: "临时上传完成，正在提交百炼异步任务"
					});
					return;
				}
				if (progress.type === "filetrans-task-submitted" || progress.type === "filetrans-task-status") {
					const updated = this.taskCenter.updateTask(transcriptionTaskId, {
						stage: progress.task.status === "PENDING" ? "百炼异步任务排队中" : "百炼异步任务处理中",
						remoteTask: progress.task,
						traceId: progress.traceId
					});
					if (updated) this.taskCenter.updateTask(transcriptionTaskId, { retry: this.createTaskRecoveryRetry(updated) });
					return;
				}
				if (progress.type === "filetrans-result-downloading") {
					this.taskCenter.updateTask(transcriptionTaskId, {
						stage: "识别完成，正在下载转写结果",
						remoteTask: progress.task
					});
					return;
				}

				if (progress.type === "long-audio-preparing") {
					completedSegments = progress.segments;
					const transcriptFile = await transcriptService.writeTranscribingTranscript(
						audioFile,
						sourceNote,
						provider.id,
						transcriptionConfig.model,
						completedSegments,
						undefined,
						checkpointIdentity
					);
					await notifyTranscriptFileReady(transcriptFile);
					this.taskCenter.updateTask(transcriptionTaskId, {
						stage: "正在准备长音频分段",
						outputPath: transcriptFile.path,
						currentSegment: completedSegments.length,
						totalSegments: undefined
					});
					updateLongAudioNotice(`长音频处理中：正在准备分段 · ${audioFile.name}`);
					return;
				}

				if (progress.type === "long-audio-started") {
					completedSegments = progress.segments;
					const transcriptFile = await transcriptService.writeTranscribingTranscript(
						audioFile,
						sourceNote,
						provider.id,
						transcriptionConfig.model,
						completedSegments,
						undefined,
						checkpointIdentity
					);
					await notifyTranscriptFileReady(transcriptFile);
					this.taskCenter.updateTask(transcriptionTaskId, {
						stage: completedSegments.length > 0
							? `已恢复 ${completedSegments.length}/${progress.totalSegments} 个成功分段`
							: `长音频分段已开始，共 ${progress.totalSegments} 段`,
						outputPath: transcriptFile.path,
						currentSegment: completedSegments.length,
						completedSegments: completedSegments.length,
						totalSegments: progress.totalSegments
					});
					updateLongAudioNotice(
						completedSegments.length > 0
							? `长音频处理中：已恢复 ${completedSegments.length}/${progress.totalSegments} 段，继续转写剩余内容 · ${audioFile.name}`
							: `长音频处理中：共 ${progress.totalSegments} 段，正在逐段转写 · ${audioFile.name}`
					);
					return;
				}

				if (progress.type === "segment-started") {
					this.taskCenter.updateTask(transcriptionTaskId, {
						stage: `正在转写分段 ${progress.segment.index}/${progress.segment.total}`,
						currentSegment: progress.segment.index,
						completedSegments: completedSegments.length,
						totalSegments: progress.segment.total
					});
					updateLongAudioNotice(
						`长音频处理中：正在转写分段 ${progress.segment.index}/${progress.segment.total} · ${audioFile.name}`
					);
					return;
				}

				if (progress.type === "segment-retrying") {
					const rangeText = progress.segment
						? `（${formatSegmentTimeRange(progress.segment)}）`
						: "";
					const targetText = progress.segment
						? `分段 ${progress.segment.index}/${progress.segment.total}`
						: "整段音频";
					const waitSeconds = Math.max(0, Math.round(progress.delayMs / 1000));
					const stageText = gemini
						? `${targetText}${rangeText} 收到 ${progress.httpStatus ? `HTTP ${progress.httpStatus} ` : ""}服务暂不可用${progress.retryAfterSeconds !== undefined ? `（Retry-After ${progress.retryAfterSeconds}s）` : ""}，${waitSeconds} 秒后额外重试 ${progress.attempt}/${progress.maxAttempts}`
						: `${targetText}${rangeText} 服务端失败，${waitSeconds} 秒后重试 ${progress.attempt}/${progress.maxAttempts}`;
					this.taskCenter.updateTask(transcriptionTaskId, {
						stage: stageText,
						currentSegment: progress.segment?.index,
						completedSegments: completedSegments.length,
						totalSegments: progress.segment?.total
					});
					updateLongAudioNotice(
						`长音频处理中：${stageText} · ${audioFile.name}`
					);
					return;
				}

				if (progress.type === "segment-split") {
					completedSegments = progress.segments;
					await transcriptService.writeTranscribingTranscript(
						audioFile,
						sourceNote,
						provider.id,
						transcriptionConfig.model,
						completedSegments,
						undefined,
						checkpointIdentity
					);
					const rangeText = formatSegmentTimeRange(progress.segment);
					this.taskCenter.updateTask(transcriptionTaskId, {
						stage: `分段 ${rangeText} 已缩小为 ${progress.replacementSegments.length} 段`,
						currentSegment: completedSegments.length,
						totalSegments: progress.totalSegments
					});
					updateLongAudioNotice(
						`长音频处理中：分段 ${rangeText} 已缩小为 ${progress.replacementSegments.length} 段，已完成内容不会重传 · ${audioFile.name}`
					);
					return;
				}

				completedSegments = progress.segments;
				await transcriptService.writeTranscribingTranscript(
					audioFile,
					sourceNote,
					provider.id,
					transcriptionConfig.model,
					completedSegments,
					undefined,
					checkpointIdentity
				);
				this.taskCenter.updateTask(transcriptionTaskId, {
					processedSeconds: progress.segment.endSeconds,
					stage: `已保存分段 ${progress.segment.index}/${progress.segment.total}`,
					currentSegment: progress.segment.index,
					completedSegments: completedSegments.length,
					totalSegments: progress.segment.total
				});
				updateLongAudioNotice(
					`长音频处理中：已完成分段 ${progress.segment.index}/${progress.segment.total} · ${audioFile.name}`
				);
			};
			const dualModelError = transcriptionConfig.provider === "siliconflow"
				? validateDualModelConfiguration(transcriptionConfig.model, dual.auxiliaryModel)
				: "双模型转写只支持硅基流动离线转写。";
			const dualModelEnabled = dual.enabled && !options.resumeRemoteTask && !dualModelError;
			const preparedAudio = dualModelEnabled ? await this.app.vault.readBinary(audioFile) : undefined;
			// MeetingSense inspects the open file handle directly. Never decode the entire recording here.
			const durationSeconds = meeting ? undefined : await readAudioDurationSeconds(this.app, audioFile);
			if (durationSeconds) {
				transcriptService.expectDuration(audioFile, durationSeconds);
				this.taskCenter.updateTask(transcriptionTaskId, { totalSeconds: durationSeconds });
			}
			const billing = options.modelUpgrade?.billing ?? this.billingFor(transcriptionConfig,
				[{ file: audioFile, durationSeconds, auxiliaryOnly: !!partial }], options.allowUploadConfirmation !== false);
			transcriptionController.signal.throwIfAborted();
			const result: TranscriptionResult = partial ? { ...partial.primary } : await provider.transcribe({
				...billing.input("primary"),
				assertMeetingSenseCurrent: meeting?.assertCurrent,
				assertGeminiCurrent: gemini?.assertCurrent,
				allowGoogle503Retry: gemini ? gemini.isRetryOn503Allowed() : undefined,
				beforeMeetingSenseUpload: meeting ? async () => {
					meeting.assertCurrent();
					transcriptionController.signal.throwIfAborted();
					this.taskCenter.updateTask(transcriptionTaskId, { meetingSensePhase: "submitting", stage: "正在上传会议录音" });
					try { await this.persistPersistentState(); }
					catch { throw new TranscriptionError("api_error", "任务状态未能保存，未上传音频。请检查可用空间。"); }
					if (!await this.canUploadMeetingSource(audioFile, sourceNote, options)) {
						throw new TranscriptionError("source_changed", "来源私密或已变化，未上传音频。");
					}
				} : undefined,
				audioFile,
				preparedAudio,
				sourceNote,
				language: transcriptionConfig.language,
				resumeSegments: completedSegments,
				enhancement,
				configurationFingerprint: checkpointIdentity.configurationFingerprint,
				resumeRemoteTask: options.resumeRemoteTask,
				resumeLocalTask: options.resumeLocalTask,
				onLocalCheckpoint: async (next) => {
					const previous = this.taskCenter.getTask(transcriptionTaskId)?.localTask;
					const localTask = mergeLocalCheckpoint(previous, next);
					if (this.unloading || !previous?.cancelRequested && transcriptionController.signal.aborted) return;
					const updated = this.taskCenter.updateTask(transcriptionTaskId, { localTask });
					if (updated) this.taskCenter.updateTask(transcriptionTaskId, { retry: this.createTaskRecoveryRetry(updated) });
					await this.persistPersistentState();
				},
				signal: transcriptionController.signal,
				onProgress: handleProgress,
				diagnostics: diagnosticSink
			});
			transcriptionController.signal.throwIfAborted();
			if (this.taskCenter.getTask(transcriptionTaskId)?.localTask?.cancelRequested) throw new TranscriptionSuspendedError("paused", "正在取消本地任务。");
			result.configurationFingerprint = checkpointIdentity.configurationFingerprint;
			if (meeting) {
				const file = await publishMeetingSenseTranscript({
					taskId: transcriptionTaskId, sessionId: diagnostic.id, request: meeting,
					tasks: this.taskCenter, diagnostics: this.diagnostics, transcripts: transcriptService,
					audio: audioFile, source: sourceNote, result, unloading: () => this.unloading,
					persist: () => this.persistPersistentState(), notify: message => { if (!this.unloading) new Notice(message); },
					onSaved: async saved => {
						await notifyTranscriptFileReady(saved, true);
						if (!this.unloading) await this.markGettingStartedTranscriptionSuccess(audioFile.path, saved.path);
					}
				});
				return file ? { transcriptFile: file, analysisEligible: false, intranet: true, diagnosticChainId: diagnostic.chainId } : null;
			}
			const googleQuality = gemini ? sanitizeGoogleTranscribeQualitySummary(result.googleQuality) : undefined;
			if (gemini) {
				result.googleQuality = googleQuality;
				result.qualityWarnings = googleQuality
					? formatGoogleTranscribeQualityWarnings(googleQuality, this.settings.copyLanguage)
					: undefined;
			}
			let transcriptFile: TFile;
			let auxiliaryComplete = !dualModelEnabled;
			let auxiliaryFailure: string | undefined;
			if (dualModelEnabled) {
				let session = partial ?? createDualModelProofreadingSession({
					sessionId: `${audioFile.path}:${Date.now()}`,
					primary: result,
					configurationFingerprint: checkpointIdentity.configurationFingerprint,
					status: "partial"
				});
				// 主稿成功即持久化。辅稿较慢或失败时，用户仍可立即阅读、播放和分析主稿。
				transcriptFile = partial && existingTranscript ? existingTranscript
					: await transcriptService.writeDualModelProofreadingTranscript(audioFile, sourceNote, result, session);
				if (!partial) await notifyTranscriptFileReady(transcriptFile, true);
				this.taskCenter.updateTask(transcriptionTaskId, {
					stage: "主稿已就绪，正在生成辅助稿", auxiliaryPending: dual.auxiliaryModel,
					outputPath: transcriptFile.path
				});
				await this.persistPersistentState();
				let auxiliaryResult: TranscriptionResult | undefined;
				try {
					const auxiliaryConfig = { ...transcriptionConfig, model: dual.auxiliaryModel };
					const auxiliaryProvider = createTranscriptionProvider(this.app, auxiliaryConfig, apiKeySnapshot);
					const identity = createTranscriptionCheckpointIdentity(audioFile, auxiliaryConfig);
					auxiliaryResult = await auxiliaryProvider.transcribe({
						...billing.input("auxiliary"),
						resumeSegments: await transcriptService.getAuxiliarySegments(audioFile, session.sessionId, identity),
						audioFile,
						sourceNote,
						language: auxiliaryConfig.language,
						preparedAudio,
						signal: transcriptionController.signal,
						diagnostics: diagnosticSink,
						onProgress: async (progress) => {
							this.recordTranscriptionDiagnosticProgress(diagnostic.id, progress);
							if (progress.type === "segment-completed" || progress.type === "segment-split") {
								await transcriptService.saveAuxiliaryCheckpoint(audioFile, session.sessionId, identity, progress.segments);
							}
							if (progress.type === "long-audio-started") {
								this.taskCenter.updateTask(transcriptionTaskId, {
									stage: `主稿已就绪，辅助稿分段处理中（共 ${progress.totalSegments} 段）`,
									currentSegment: progress.segments.length,
									totalSegments: progress.totalSegments
								});
								return;
							}
							if (progress.type === "segment-started") {
								this.taskCenter.updateTask(transcriptionTaskId, {
									stage: `主稿已就绪，正在生成辅助稿分段 ${progress.segment.index}/${progress.segment.total}`,
									currentSegment: progress.segment.index,
									totalSegments: progress.segment.total
								});
								return;
							}
							if (progress.type === "segment-split") {
								this.taskCenter.updateTask(transcriptionTaskId, {
									stage: `主稿已就绪，辅助稿失败片段已缩小为 ${progress.replacementSegments.length} 段`,
									currentSegment: progress.segments.length,
									totalSegments: progress.totalSegments
								});
							}
						}
					});
				} catch (error) {
					auxiliaryFailure = error instanceof SiliconFlowBillingError ? "费用待确认" : readableFailure(getErrorMessage(error));
					this.log("辅助转写失败，保留主稿", error);
					this.diagnostics.record(diagnostic.id, "lifecycle", "dual-model-auxiliary-failed", { error: getErrorMessage(error) });
				}
				if (auxiliaryResult) {
					auxiliaryComplete = true;
					session = createDualModelProofreadingSession({
						sessionId: session.sessionId,
						primary: result,
						auxiliary: auxiliaryResult,
						configurationFingerprint: checkpointIdentity.configurationFingerprint,
						status: "ready"
					});
					await transcriptService.saveProofreadingSession(transcriptFile, session);
				}
				if (auxiliaryResult && options.templateIds?.length !== 0 && this.getAnalysisApiKey().trim()) {
					const proofreadingSettings = { ...this.settings };
					const proofreadingApiKey = this.getAnalysisApiKey();
					if (proofreadingSettings.analysisProvider === "opencode-go") {
						if (!requiresOpenCodeGoModelReselection(proofreadingSettings)) {
							const proofreadingDiagnostics = diagnoseAnalysisProviderSettings(
								proofreadingSettings,
								proofreadingApiKey
							);
							if (proofreadingDiagnostics.canAttemptAnalysis) {
								try {
									const textProvider = createAnalysisProvider(proofreadingSettings, proofreadingApiKey);
									const primaryDraft = proofreadingSettings.redactTranscriptBeforeAnalysis
										? redactAnalysisInputText(result.text)
										: result.text;
									const auxiliaryDraft = proofreadingSettings.redactTranscriptBeforeAnalysis
										? redactAnalysisInputText(auxiliaryResult.text)
										: auxiliaryResult.text;
									session = {
										...session,
										issues: await requestIndependentProofreading({
											provider: textProvider,
											primary: primaryDraft,
											auxiliary: auxiliaryDraft,
											copyLanguage: proofreadingSettings.copyLanguage
										})
									};
									await transcriptService.saveProofreadingSession(transcriptFile, session);
								} catch (error) {
									this.diagnostics.record(diagnostic.id, "lifecycle", "dual-model-proofreading-skipped", {
										error: readableFailure(getSanitizedErrorMessage(error), true)
									});
								}
							}
						}
					} else {
						try {
							const textProvider = createAnalysisProvider(proofreadingSettings, proofreadingApiKey);
							session = { ...session, issues: await requestIndependentProofreading({ provider: textProvider, primary: result.text, auxiliary: auxiliaryResult.text, copyLanguage: proofreadingSettings.copyLanguage }) };
							await transcriptService.saveProofreadingSession(transcriptFile, session);
						} catch (error) {
							this.diagnostics.record(diagnostic.id, "lifecycle", "dual-model-proofreading-skipped", { error: getErrorMessage(error) });
						}
					}
				}
			} else {
				if (transcriptionConfig.provider === "local-openai-compatible") this.taskCenter.updateTask(transcriptionTaskId, { stage: LOCAL_TRANSCRIPT_SAVE_STAGE });
				if (result.localTask) {
					this.taskCenter.updateTask(transcriptionTaskId, { localTask: { ...result.localTask, phase: "saving" }, stage: "保存转写稿" });
					await this.persistPersistentState();
					transcriptionController.signal.throwIfAborted();
				}
				transcriptionController.signal.throwIfAborted();
				if (gemini) await gemini.assertCurrent();
				transcriptFile = await transcriptService.writeSuccessTranscript(audioFile, sourceNote, result);
				await notifyTranscriptFileReady(transcriptFile, true);
			}
			hideLongAudioNotice();
			this.taskCenter.updateTask(transcriptionTaskId, {
				status: auxiliaryComplete ? "success" : "paused",
				auxiliaryPending: auxiliaryComplete ? undefined : dual.auxiliaryModel,
				stage: dualModelEnabled && !auxiliaryComplete
					? "主稿已完成，辅助稿未完成 · " + auxiliaryFailure
					: enhancementWarning ? `转写完成 · 增强已跳过：${enhancementWarning}` : "转写完成",
				provider: result.provider,
				model: result.model,
				outputPath: transcriptFile.path,
				traceId: result.traceId,
				currentSegment: result.localTask?.completedSegments ?? result.segments?.length,
				completedSegments: result.localTask?.completedSegments ?? result.segments?.length,
				totalSegments: result.localTask?.totalSegments ?? result.segments?.length,
				error: gemini ? auxiliaryFailure : (auxiliaryFailure ?? result.qualityWarnings?.join("；")),
				googleFailure: undefined,
				googleQuality: gemini ? googleQuality : undefined,
				completedAt: Date.now()
			});
			if (!auxiliaryComplete) this.taskCenter.updateTask(transcriptionTaskId, {
				retry: { label: "继续辅助稿", run: () => this.retryTranscriptionTask(audioFile.path, sourceNote?.path, options.audioLinkPath) }
			});
			if (result.localTask) {
				this.taskCenter.updateTask(transcriptionTaskId, { localTask: { ...result.localTask, phase: "cleanup-pending" } });
				await this.persistPersistentState();
				await this.cleanupLocalTranscriptionResult(transcriptionTaskId);
			}
			await localAsrLease?.release(this.taskCenter.getTask(transcriptionTaskId)?.localTask ? "server-work-pending" : "safe-terminal", transcriptionTaskId);
			this.activeTranscriptionControllers.delete(transcriptionTaskId);
			if (transcriptionController.signal.aborted && !gemini) return null;
			this.diagnostics.complete(diagnostic.id, "success", {
				traceId: result.traceId,
				segmentCount: result.segments?.length ?? 0,
				...(gemini && googleQuality ? { googleQualityWarnings: googleQuality.warnings } : {})
			});
			await this.markGettingStartedTranscriptionSuccess(audioFile.path, transcriptFile.path);
			if (gemini) {
				if (this.unloading || transcriptionController.signal.aborted) {
					return { transcriptFile, analysisEligible: false, analysisBlockedByConfirmation: true, diagnosticChainId: diagnostic.chainId };
				}
				const analysisApproval = gemini.isApprovedAnalysisTargetCurrent();
				if (analysisApproval.reason === "analysis-enabled-after-confirm") {
					new Notice(`转写完成并已保留转写稿：${audioFile.name}。由于确认上传后开启了 AI 分析，本次未自动外发分析，请核对后手动触发。`);
					return { transcriptFile, analysisEligible: false, analysisBlockedByConfirmation: true, diagnosticChainId: diagnostic.chainId };
				}
				if (analysisApproval.reason === "analysis-target-changed") {
					new Notice(`转写完成并已保留转写稿：${audioFile.name}。由于 AI 分析服务或模型与上传确认时不一致，本次未自动外发给新目标，请核对后手动触发。`);
					return { transcriptFile, analysisEligible: false, analysisBlockedByConfirmation: true, diagnosticChainId: diagnostic.chainId };
				}
				new Notice(
					googleQuality && googleQuality.warnings.length > 0
						? this.settings.copyLanguage === "en"
							? `Transcription completed with metadata notice: ${audioFile.name}. Full transcript preserved; check Tasks for details.`
							: `转写完成（含标注提醒）：${audioFile.name}。已完整保留正文，可在任务中心查看提示。`
						: `转写完成：${audioFile.name}`
				);
				return {
					transcriptFile,
					analysisEligible: !partial && analysisApproval.allowed,
					analysisBlockedByConfirmation: !analysisApproval.allowed,
					diagnosticChainId: diagnostic.chainId
				};
			}
			new Notice(`转写完成：${audioFile.name}`);
			return { transcriptFile, analysisEligible: !partial, diagnosticChainId: diagnostic.chainId };
		} catch (error) {
			hideLongAudioNotice();
			this.activeTranscriptionControllers.delete(transcriptionTaskId);
			if (meeting) {
				if (this.unloading) return null;
				const current = this.taskCenter.getTask(transcriptionTaskId);
				if (current?.diagnosticSessionId !== diagnostic.id) return null;
				const stopped = transcriptionController.signal.aborted;
				const unknown = error instanceof TranscriptionError && error.code === "result_unknown";
				const saving = current.meetingSensePhase === "saving";
				const message = unknown ? "本地连接已结束，无法确认服务端是否仍在处理。请先核对后再决定是否重新上传。"
					: stopped ? "已停止等待。未收到服务端取消确认。"
					: error instanceof TranscriptionError ? error.message
					: saving ? "会议稿未能通过保存校验，请核对录音和历史版本。"
					: "未能完成公司内网转写，请检查配置、录音及本地保存权限。";
				const traceId = error instanceof TranscriptionError ? error.traceId : undefined;
				this.taskCenter.updateTask(transcriptionTaskId, {
					status: "failed", resultUnknown: unknown, meetingSensePhase: undefined,
					stage: unknown ? "连接已中断，服务端结果未知" : stopped ? "已停止本地等待" : saving ? "转写稿保存失败" : "公司内网转写失败",
					error: message, traceId, completedAt: Date.now(), retry: this.createTaskRecoveryRetry(current)
				});
				this.diagnostics.complete(diagnostic.id, "failed", {
					errorCategory: error instanceof TranscriptionError ? error.code : "internal", traceId
				});
				new Notice(message);
				await this.persistPersistentState().catch(() => new Notice("未能保存任务状态，请先核对服务端结果。"));
				return null;
			}
			// 租约释放映射（design.md）：本地任务保留/取消待确认/保存失败 → 服务保持阻塞；
			// 标准接口断线等服务端确认 → 结果未知；用户主动暂停且无本地任务 → 安全终态。
			const releaseLocalAsrLease = async (outcome: LocalAsrLeaseOutcome): Promise<void> => {
				try {
					await localAsrLease?.release(outcome, transcriptionTaskId);
				} catch (releaseError) {
					this.log("本地 ASR 服务租约释放失败", releaseError);
				}
			};
			if (transcriptionConfig.provider === "local-openai-compatible") {
				const current = this.taskCenter.getTask(transcriptionTaskId)!;
				if (error instanceof TranscriptionError && error.code === "source_changed" && current.localTask) {
					this.taskCenter.updateTask(transcriptionTaskId, { status: "paused", stage: "音频已变化，正在取消原任务" });
					const canceled = await this.cancelTaskCenterLocalTask(transcriptionTaskId);
					this.taskCenter.updateTask(transcriptionTaskId, {
						stage: canceled ? "音频已变化，原任务已取消；请重新上传" : "音频已变化，等待取消原任务",
						error: getErrorMessage(error)
					});
					await this.persistPersistentState();
					this.diagnostics.complete(diagnostic.id, "skipped", { reason: "local-source-changed" });
					await releaseLocalAsrLease(canceled ? "safe-terminal" : "result-unknown");
					return null;
				}
				const expired = error instanceof TranscriptionError && error.code === "local_task_expired";
				const localTask = expired ? undefined : current.localTask;
				const failed = localTask?.phase === "failed";
				const unknown = !localTask && (current.resultUnknown || error instanceof TranscriptionError && error.code === "result_unknown");
				const message = readableFailure(getErrorMessage(error));
				if (!this.unloading && diagnosticsPassed && current.status === "running" && !transcriptionController.signal.aborted && localTask?.phase !== "paused") {
					try {
						const file = await transcriptService.writeFailedTranscript(audioFile, sourceNote,
							transcriptionConfig.provider, transcriptionConfig.model, message, undefined, completedSegments, streamingState, checkpointIdentity);
						this.taskCenter.updateTask(transcriptionTaskId, { outputPath: file.path });
					} catch { new Notice("状态写入失败，已保留任务记录和原稿。"); }
				}
				if (current.status !== "cancelled" && current.status !== "success") {
					const updated = this.taskCenter.updateTask(transcriptionTaskId, {
						localTask, resultUnknown: !!unknown, status: localTask && !failed ? "paused" : "failed",
						stage: localTask?.cancelRequested ? "正在取消，等待服务确认" : failed ? "本地转写失败，已保留进度"
							: localTask ? "本地任务已保留，可继续" : unknown ? "连接已中断，服务端结果未知" : "转写失败",
						error: message, completedAt: localTask && !failed ? undefined : Date.now()
					});
					if (updated) this.taskCenter.updateTask(transcriptionTaskId, { retry: this.createTaskRecoveryRetry(updated) });
				}
				await this.persistPersistentState();
				this.diagnostics.complete(diagnostic.id, "skipped", { reason: "local-task-interrupted", error: getErrorMessage(error) });
				if (!this.unloading) new Notice(localTask ? "本地任务已保留，可在任务中心继续或取消。" : getErrorMessage(error));
				await releaseLocalAsrLease(unknown || transcriptionController.signal.aborted && !localTask ? "result-unknown"
					: localTask && !failed && localTask.phase !== "canceled" && localTask.phase !== "paused" ? "server-work-pending" : "safe-terminal");
				return null;
			}
			if (error instanceof TranscriptionSuspendedError) {
				this.diagnostics.complete(diagnostic.id, "skipped", {
					reason: error.kind,
					remoteTaskPresent: Boolean(this.taskCenter.getTask(transcriptionTaskId)?.remoteTask)
				});
				await releaseLocalAsrLease("safe-terminal");
				return null;
			}
			const stopBatch = shouldStopBatchOnTranscriptionError(transcriptionConfig.provider, error);
			const currentTaskBeforeFail = this.taskCenter.getTask(transcriptionTaskId);
			let boundGoogleFailure: GoogleTranscribeErrorDetails | undefined;
			if (gemini) {
				const rawDetails = error instanceof TranscriptionError ? error.googleDetails : undefined;
				const inferredCode = error instanceof TranscriptionError ? error.code : "api_error";
				const inferredStatus = error instanceof TranscriptionError ? error.httpStatus : undefined;
				const modelFromConfig = isGoogleTranscribeModelId(transcriptionConfig.model)
					? transcriptionConfig.model
					: undefined;
				boundGoogleFailure = sanitizeGoogleTranscribeErrorDetails({
					...(rawDetails ?? {
						failureKind: inferGoogleFailureKindFromCode(inferredCode, inferredStatus),
						httpStatus: inferredStatus,
						retryAttempts: 0,
						maxRetryAttempts: GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
						retryConsentGranted: gemini.isRetryOn503Allowed()
					}),
					model: rawDetails?.model ?? modelFromConfig,
					audioDurationSeconds: rawDetails?.audioDurationSeconds ?? currentTaskBeforeFail?.totalSeconds,
					segmentIndex: rawDetails?.segmentIndex ?? currentTaskBeforeFail?.currentSegment,
					totalSegments: rawDetails?.totalSegments ?? currentTaskBeforeFail?.totalSegments,
					completedSegments: completedSegments.length,
					diagnosticSessionId: diagnostic.id
				});
			}
			const message = gemini
				? boundGoogleFailure
					? formatGoogleTranscribeControlledErrorMessage(
						error instanceof TranscriptionError ? error.code : "api_error",
						boundGoogleFailure,
						"zh"
					)
					: error instanceof TranscriptionError && isControlledGoogleTranscribeErrorMessage(error.message)
						? error.message
						: error instanceof TranscriptionError
							? getGoogleTranscribeControlledErrorMessage(error.code)
							: getGoogleTranscribeControlledErrorMessage("api_error")
				: readableFailure(getErrorMessage(error));
			if (gemini && stopBatch && options.modelUpgrade && !options.modelUpgrade.stopBatchReason) {
				options.modelUpgrade.stopBatchReason = message;
			}
			const traceId = error instanceof TranscriptionError ? error.traceId ?? streamingState?.traceId : streamingState?.traceId;
			const preservedGoogleQuality =
				gemini && completedSegments.length > 0
					? mergeGoogleTranscribeQualitySummaries(
						completedSegments.map((segment) => segment.googleQuality),
						boundGoogleFailure?.totalSegments ?? currentTaskBeforeFail?.totalSegments ?? completedSegments.length
					)
					: undefined;
			if (
				gemini &&
				(this.unloading ||
					transcriptionController.signal.aborted ||
					(error instanceof TranscriptionError &&
						(error.code === "cancelled" ||
							error.code === "source_changed" ||
							error.code === "local_configuration_changed")))
			) {
				const cancelled =
					this.unloading ||
					transcriptionController.signal.aborted ||
					(error instanceof TranscriptionError && error.code === "cancelled");
				const terminalFailure = boundGoogleFailure
					? sanitizeGoogleTranscribeErrorDetails({
						...boundGoogleFailure,
						failureKind: cancelled
							? "cancelled"
							: error instanceof TranscriptionError && error.code === "source_changed"
								? "source_changed"
								: "local_configuration_changed",
						httpStatus: undefined,
						finishReason: undefined,
						blockReason: undefined,
						candidateCount: undefined,
						retryAfterSeconds: undefined,
						retryWaitExceeded: undefined,
						suggestedWaitSeconds: undefined,
						completedSegments: completedSegments.length,
						diagnosticSessionId: diagnostic.id
					})
					: undefined;
				const terminalMessage = terminalFailure
					? formatGoogleTranscribeControlledErrorMessage(
						cancelled ? "cancelled" : error instanceof TranscriptionError ? error.code : "local_configuration_changed",
						terminalFailure,
						"zh"
					)
					: message;
				this.taskCenter.updateTask(transcriptionTaskId, {
					status: cancelled ? "cancelled" : "failed",
					stage: cancelled ? "已取消 Google 转写" : "配置或来源已变化，已中止 Google 转写",
					error: terminalMessage,
					googleFailure: terminalFailure,
					googleQuality: preservedGoogleQuality,
					completedSegments: completedSegments.length,
					traceId,
					completedAt: Date.now()
				});
				this.diagnostics.complete(diagnostic.id, cancelled ? "skipped" : "failed", {
					reason: error instanceof TranscriptionError ? error.code : "cancelled",
					traceId
				});
				if (!this.unloading) {
					new Notice(terminalMessage);
				}
				await releaseLocalAsrLease("safe-terminal");
				return null;
			}
			const failedTask = this.taskCenter.updateTask(transcriptionTaskId, {
				status: error instanceof SiliconFlowBillingError ? "paused" : "failed",
				stage: error instanceof SiliconFlowBillingError ? "费用待确认" : "转写失败",
				error: message,
				...(gemini ? { googleFailure: boundGoogleFailure, googleQuality: preservedGoogleQuality, completedSegments: completedSegments.length } : {}),
				traceId,
				completedAt: Date.now()
			});
			this.diagnostics.complete(diagnostic.id, "failed", {
				error: message,
				traceId,
				errorCategory: error instanceof TranscriptionError ? error.code : classifyDiagnosticError(error),
				...(gemini && boundGoogleFailure
					? {
						failureKind: boundGoogleFailure.failureKind,
						...(boundGoogleFailure.httpStatus !== undefined ? { httpStatus: boundGoogleFailure.httpStatus } : {}),
						...(boundGoogleFailure.finishReason ? { finishReason: boundGoogleFailure.finishReason } : {}),
						...(boundGoogleFailure.blockReason ? { blockReason: boundGoogleFailure.blockReason } : {})
					}
					: {})
			});
			await this.markGettingStartedFailure("transcription", audioFile.path, transcriptionTaskId);
			new Notice(getTaskFailureNotice("transcription", message, gemini
				? { task: failedTask ?? undefined, copyLanguage: this.settings.copyLanguage }
				: undefined
			));
			this.log("转写失败", error);
			await releaseLocalAsrLease("safe-terminal");

			if (
				diagnosticsPassed &&
				(!gemini || !existingTranscript || completedSegments.length > 0 || !stopBatch) &&
				(completedSegments.length > 0 || streamingState?.text.trim() || shouldWriteFailedTranscript(error))
			) {
				try {
					const transcriptFile = await transcriptService.writeFailedTranscript(
						audioFile,
						sourceNote,
						transcriptionConfig.provider,
						transcriptionConfig.model,
						message,
						traceId,
						completedSegments,
						streamingState,
						checkpointIdentity
					);
					this.taskCenter.updateTask(transcriptionTaskId, {
						outputPath: transcriptFile.path
					});
					return {
						transcriptFile,
						analysisEligible: false,
						diagnosticChainId: diagnostic.chainId,
						...(gemini && stopBatch ? { stopBatchReason: message } : {})
					};
				} catch (writeError) {
					new Notice(`写入失败 transcript 时出错：${getErrorMessage(writeError)}`);
				}
			}

			return null;
		} finally {
			transcriptService.endAttempt(audioFile, transcriptionController.signal);
			this.activeTranscriptionControllers.delete(transcriptionTaskId);
			await localAsrLease?.release("result-unknown", transcriptionTaskId).catch(() => undefined);
		}
	}

	private async retryTranscriptionTask(
		audioPath: string,
		sourcePath: string | undefined,
		audioLinkPath: string | undefined,
		diagnosticChainId?: string,
		diagnosticRetryOfSessionId?: string,
		resumeRemoteTask?: RemoteTranscriptionTaskResume,
		resumeLocalTask?: LocalTranscriptionTaskResume
	): Promise<void> {
		const audioFile = this.app.vault.getAbstractFileByPath(audioPath);
		if (!(audioFile instanceof TFile) || !isSupportedAudioFile(audioFile)) {
			const taskId = createTaskId("transcription", audioPath);
			this.taskCenter.upsertTask({
				id: taskId,
				kind: "transcription",
				title: getPathBasename(audioPath),
				status: "failed",
				stage: "无法重试",
				targetPath: audioPath,
				sourcePath,
				error: "音频文件不存在或格式不支持。",
				completedAt: Date.now()
			});
			new Notice(`无法重试转写，音频文件不存在或格式不支持：${audioPath}`);
			return;
		}

		const previousTask = this.taskCenter.getTask(createTaskId("transcription", audioPath));
		const config = { ...this.settings.offlineTranscription };
		const sourceFile = sourcePath ? this.app.vault.getAbstractFileByPath(sourcePath) : null;
		const sourceNote = sourceFile instanceof TFile ? sourceFile : undefined;
		const sourceContent = sourceNote ? await this.currentNoteText(sourceNote) : undefined;
		if (previousTask?.provider === "meetingsense" || config.provider === "meetingsense") {
			if (previousTask?.provider !== "meetingsense" || this.taskCenter.getTask(previousTask.id) !== previousTask ||
				config.provider !== "meetingsense" || !this.matchesOfflineConfiguration(config)
				|| (sourcePath && (!sourceNote || !sourceContent || shouldSkipAutomationForPrivateNote(sourceContent)
					|| audioLinkPath && !parseAudioLinks(sourceContent).some(match => this.audioFileService.resolveAudioFile(match.linkPath, sourceNote) === audioFile)))) {
				new Notice("服务商或来源笔记已变化。请从原笔记核对后发起转写。");
				return;
			}
		}
		if (previousTask?.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID || config.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID) {
			const existingTranscriptFile = this.transcriptService.getTranscriptFile(audioFile);
			const existingTranscriptFields = existingTranscriptFile
				? readTranscriptFields(await this.app.vault.read(existingTranscriptFile))
				: undefined;
			const allowed = canRetryWithGoogleGuard({
				previousTaskProvider: previousTask?.provider,
				previousTaskModel: previousTask?.model,
				existingTranscriptProvider: existingTranscriptFields?.provider,
				existingTranscriptModel: existingTranscriptFields?.model,
				hasPreviousTask: Boolean(previousTask),
				previousTaskCurrent: Boolean(previousTask && this.taskCenter.getTask(previousTask.id) === previousTask),
				currentConfig: config,
				hasResumeRemoteTask: Boolean(resumeRemoteTask),
				hasResumeLocalTask: Boolean(resumeLocalTask)
			});
			if (!allowed || !this.matchesOfflineConfiguration(config)) {
				new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.crossProviderRetryBlocked);
				return;
			}
			if (
				sourcePath &&
				(!sourceNote ||
					sourceContent === undefined ||
					shouldSkipAutomationForPrivateNote(sourceContent) ||
					!parseAudioLinks(sourceContent).some(
						(match) => this.audioFileService.resolveAudioFile(match.linkPath, sourceNote) === audioFile
					))
			) {
				new Notice(GOOGLE_TRANSCRIBE_GUARD_NOTICES.sourceGenericBlocked);
				return;
			}
		}
		const anchor = sourceNote && sourceContent && audioLinkPath
			? this.transcriptLinkService.captureAnchor(sourceNote, audioFile, audioLinkPath, sourceContent)
			: undefined;
		const queued = previousTask?.queuedLocal;
		const fromLocal = !!queued || !!resumeLocalTask;
		if (fromLocal) {
			if (!previousTask || this.taskCenter.getTask(previousTask.id) !== previousTask || previousTask.status === "cancelled") return;
			if (config.provider !== "local-openai-compatible" || !this.matchesOfflineConfiguration(config)
				|| (queued && (queued.fingerprint !== createTranscriptionConfigurationFingerprint(config)
					|| audioFile.stat.size !== queued.size || audioFile.stat.mtime !== queued.mtime
					|| sourcePath && (!sourceNote || !sourceContent || shouldSkipAutomationForPrivateNote(sourceContent)
						|| audioLinkPath && !parseAudioLinks(sourceContent).some(match => this.audioFileService.resolveAudioFile(match.linkPath, sourceNote) === audioFile))))) {
				this.taskCenter.updateTask(previousTask.id, { status: "paused", stage: "录音、来源或配置已变化，请核对后继续" });
				return;
			}
		}
		const result = await this.processAudioToTranscript(audioFile, sourceNote, {
			allowUploadConfirmation: true,
			modelUpgrade: fromLocal ? { config } : undefined,
			checkBeforeStart: queued?.missingOnly ? async () => {
				const inspection = await this.transcriptService.inspect(audioFile);
				return inspection.status !== "done" && inspection.status !== "conflict" && !inspection.history.some(v => v.restorable);
			} : undefined,
			audioLinkPath,
			forceTranscription: previousTask?.queuedLocal?.force ?? true,
			templateIds: previousTask?.templateIds,
			auxiliaryOnly: previousTask?.auxiliaryPending,
			resumeRemoteTask,
			resumeLocalTask,
			diagnosticChainId: diagnosticChainId ?? previousTask?.diagnosticChainId,
			diagnosticRetryOfSessionId: diagnosticRetryOfSessionId ?? previousTask?.diagnosticSessionId,
			onTranscriptFileReady: async (transcriptFile, final) => {
				if (anchor) {
					return this.insertTranscriptLink(anchor, transcriptFile, final);
				}
				return undefined;
			}
		});

		if (result?.analysisEligible) {
			this.startAnalysisTasks(result.transcriptFile, previousTask?.templateIds
				? this.settings.analysisTemplates.filter(template => previousTask.templateIds?.includes(template.id))
				: this.getDefaultAnalysisTemplatesForAnalysis(), result.diagnosticChainId);
		}
	}

	private async insertTranscriptLink(anchor: SourceAudioAnchor, transcriptFile: TFile, showNotice: boolean): Promise<TranscriptLinkResult> {
		const result = await this.transcriptLinkService.insertTranscriptLink(anchor, transcriptFile);
		this.taskCenter.updateTask(createTaskId("transcription", anchor.audioFile.path), {
			backlink: { status: result.status, sourcePath: result.sourcePath, reason: result.reason ? getTranscriptLinkResultMessage(result) : undefined }
		});
		if (result.status === "inserted") {
			if (showNotice) new Notice("已插入 transcript 链接。");
			return result;
		}
		if (result.status === "already-present") {
			if (showNotice) new Notice("Transcript 链接已存在，已跳过插入。");
			return result;
		}

		const detail = getTranscriptLinkResultMessage(result);
		this.log("来源笔记链接未回写", { ...result, transcriptPath: transcriptFile.path });
		if (showNotice) new Notice(`转写稿已生成，但未自动回链：${detail}。可从任务中心打开转写稿。`);
		return result;
	}

	private resolveAnalysisTemplatesForAudioMatch(content: string, audioMatch: AudioLinkMatch): AnalysisTemplateConfig[] {
		if (!this.settings.analysisEnabled) {
			return [];
		}

		const contextText = getAnalysisContextAroundAudioMatch(content, audioMatch);
		const templates = selectAnalysisTemplatesForSourceMarkdown(this.settings, content, contextText);
		if (templates.length === 0) {
			new Notice("没有启用的 AI 纪要分析模板，已跳过分析。");
			return [];
		}

		this.log(`AI 纪要分析模板：${templates.map((template) => template.name).join("、")}`, {
			audioLink: audioMatch.linkPath,
			templates: templates.map((template) => ({
				id: template.id,
				keywords: template.recognitionKeywords
			}))
		});
		return templates;
	}

	private getDefaultAnalysisTemplatesForAnalysis(): AnalysisTemplateConfig[] {
		if (!this.settings.analysisEnabled) {
			return [];
		}

		const template = getDefaultAnalysisTemplate(this.settings);
		if (!template) {
			new Notice("没有启用的 AI 纪要分析模板，已跳过分析。");
		}
		return template ? [template] : [];
	}

	private startAnalysisTasks(
		transcriptFile: TFile,
		templates: AnalysisTemplateConfig[],
		diagnosticChainId?: string
	): void {
		if (templates.length === 0) {
			return;
		}
		void this.runMissingAnalysis(transcriptFile, templates, diagnosticChainId).catch((error) => {
			this.log("AI 分析批次未完成", error);
			new Notice(`AI 分析批次未完成：${getErrorMessage(error)}`);
		});
	}

	private async runMissingAnalysis(file: TFile, templates: AnalysisTemplateConfig[], chain?: string): Promise<void> {
		const content = await this.currentNoteText(file);
		const missing: AnalysisTemplateConfig[] = [];
		for (const template of templates) {
			const state = await this.analysisService.getAnalysisState(content, template);
			if (state === "missing" || state === "failed") missing.push(template);
			else if (state !== "done") new Notice("已保留现有纪要，请在转写稿中核对后更新。");
		}
		if (missing.length) await this.runAnalysisBatch(file, missing, chain);
	}

	private getOpenCodeGoInvalidModelNotice(): string {
		return this.settings.copyLanguage === "en"
			? "The selected OpenCode Go analysis model is unavailable or invalid. Please re-select a valid model in Echo Notes settings."
			: "OpenCode Go 当前分析模型已下线或无效，请先在 Echo Notes 设置中重新选择有效模型。";
	}

	private async runAnalysisBatch(
		transcriptFile: TFile,
		templates: AnalysisTemplateConfig[],
		diagnosticChainId?: string,
		retryOfSessionId?: string,
		extractMemory = true
	): Promise<void> {
		if (this.unloading) return;
		if (templates.length > 0 && this.settings.analysisEnabled && requiresOpenCodeGoModelReselection(this.settings)) {
			new Notice(this.getOpenCodeGoInvalidModelNotice());
			return;
		}
		const round = new Set(templates.map((template) => template.id));
		this.analysisSummaryRounds.set(transcriptFile, round);
		const isCurrent = () => !this.unloading && this.analysisSummaryRounds.get(transcriptFile) === round;
		try {
			if (this.unloading) return;
			// Register all tasks before source IO so simultaneous entry points share the real in-flight work.
			const resultsPromise = Promise.all(
				templates.map(async (template) => ({
					template,
					success: await this.startAnalysisTask(transcriptFile, template, diagnosticChainId, retryOfSessionId)
				}))
			);
			const anchorPromise = this.transcriptLinkService.captureTranscriptSourceAnchor(transcriptFile).catch((error) => {
				this.log("读取录音摘要来源失败", error);
				return undefined;
			});
			const [results, anchor] = await Promise.all([resultsPromise, anchorPromise]);
			const successfulTemplateIds = results.filter((item) => item.success).map((item) => item.template.id);
			if (successfulTemplateIds.length > 0 && extractMemory) {
				void this.startMemoryTask(transcriptFile, successfulTemplateIds, false, false, diagnosticChainId);
			}
			if (!isCurrent() || successfulTemplateIds.length === 0) return;
			try {
				const content = await this.app.vault.read(transcriptFile);
				if (!isCurrent()) return;
				const selected = successfulTemplateIds
					.map((templateId) => ({ templateId, summary: readTranscriptRecordingSummary(content, templateId) }))
					.find((value) => value.summary !== undefined);
				if (!selected?.summary) {
					const task = this.taskCenter.getTask(createTaskId("analysis", transcriptFile.path, successfulTemplateIds[0]));
					new Notice(task?.stage ?? "AI 分析已保存，本次未返回有效的录音摘要。可重新分析重试。");
					return;
				}
				const taskId = createTaskId("analysis", transcriptFile.path, selected.templateId);
				const task = this.taskCenter.getTask(taskId);
				if (!anchor) {
					this.taskCenter.updateTask(taskId, { stage: "AI 分析已保存，来源笔记未定位，录音摘要未回写" });
					new Notice("AI 分析已保存，未能定位录音的来源笔记，摘要未回写。");
					return;
				}
				const write = await this.transcriptLinkService.insertRecordingSummary(anchor, selected.summary, isCurrent, transcriptFile);
				if (!isCurrent()) return;
				if (task?.diagnosticSessionId) {
					this.diagnostics.record(task.diagnosticSessionId, "result", "recording-summary-writeback", {
						status: write.status, reason: write.reason
					});
				}
				if ((write.status === "skipped" || write.status === "failed") && isCurrent()) {
					const message = `AI 分析已保存，录音摘要未回写。${getRecordingSummaryWriteResultMessage(write)}。`;
					this.taskCenter.updateTask(taskId, { stage: message });
					new Notice(message);
				} else {
					this.taskCenter.updateTask(taskId, { stage: "AI 分析与录音摘要已写入" });
				}
			} catch (error) {
				this.log("录音摘要回写失败", error);
				if (isCurrent()) new Notice("AI 分析已保存，录音摘要写入失败。可重新分析重试。");
			}
		} finally {
			if (this.analysisSummaryRounds.get(transcriptFile) === round) this.analysisSummaryRounds.delete(transcriptFile);
		}
	}

	private startAnalysisTask(
		transcriptFile: TFile,
		template: AnalysisTemplateConfig | null | undefined,
		diagnosticChainId?: string,
		diagnosticRetryOfSessionId?: string
	): Promise<boolean> {
		if (!template || !this.settings.analysisEnabled) {
			return Promise.resolve(false);
		}
		if (requiresOpenCodeGoModelReselection(this.settings)) {
			new Notice(this.getOpenCodeGoInvalidModelNotice());
			return Promise.resolve(false);
		}

		const templateTitle = template.name;
		const processingKey = `${transcriptFile.path}:${template.id}`;
		const analysisTaskId = createTaskId("analysis", transcriptFile.path, template.id);
		const pending = this.processingAnalyses.get(processingKey);
		if (pending) return pending;
		const diagnostic = this.startDiagnosticSession("analysis", diagnosticChainId, diagnosticRetryOfSessionId);

		this.taskCenter.upsertTask({
			id: analysisTaskId,
			kind: "analysis",
			title: `${templateTitle}：${transcriptFile.name}`,
			status: "running",
			stage: "等待 AI 分析返回",
			provider: this.settings.analysisProvider,
			model: this.settings.analysisModel,
			targetPath: transcriptFile.path,
			outputPath: transcriptFile.path,
			error: undefined,
			traceId: undefined,
			diagnosticSessionId: diagnostic.id,
			diagnosticChainId: diagnostic.chainId,
			recovery: {
				kind: "analysis",
				transcriptPath: transcriptFile.path,
				templateId: template.id
			},
			completedAt: undefined,
			retry: {
				label: "重试分析",
				run: () => this.retryAnalysisTask(transcriptFile.path, template.id)
			}
		});
		new Notice(`后台生成 ${templateTitle}：${transcriptFile.name}`);
		const operation = this.runAnalysisTask(transcriptFile, template, processingKey, analysisTaskId, diagnostic.id);
		this.processingAnalyses.set(processingKey, operation);
		return operation;
	}

	private async retryAnalysisTask(transcriptPath: string, templateId: string): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(transcriptPath);
		if (!(file instanceof TFile) || !this.isTranscriptMarkdownFile(file)) {
			new Notice(`无法重试分析，转写稿不存在：${transcriptPath}`);
			return;
		}
		const template = this.settings.analysisTemplates.find((item) => item.id === templateId);
		if (!template) {
			new Notice(`无法重试分析，模板不存在：${templateId}`);
			return;
		}
		const previousTask = this.taskCenter.getTask(createTaskId("analysis", transcriptPath, templateId));
		await this.runAnalysisBatch(file, [template], previousTask?.diagnosticChainId, previousTask?.diagnosticSessionId, false);
	}

	private async runAnalysisTask(
		transcriptFile: TFile,
		template: AnalysisTemplateConfig,
		processingKey: string,
		analysisTaskId: string,
		diagnosticSessionId: string
	): Promise<boolean> {
		if (!this.settings.analysisEnabled) {
			this.taskCenter.updateTask(analysisTaskId, {
				status: "skipped",
				stage: "AI 纪要分析未启用",
				completedAt: Date.now()
			});
			new Notice("AI 纪要分析未启用，请先在 Echo Notes 设置中开启。");
			await this.markGettingStartedFailure("analysis", transcriptFile.path, analysisTaskId);
			this.diagnostics.complete(diagnosticSessionId, "skipped", { reason: "analysis-disabled" });
			this.processingAnalyses.delete(processingKey);
			return false;
		}

		const analysisSettings = { ...this.settings };
		if (requiresOpenCodeGoModelReselection(analysisSettings)) {
			new Notice(this.getOpenCodeGoInvalidModelNotice());
			this.processingAnalyses.delete(processingKey);
			return false;
		}
		const templateTitle = template.name;
		const analysisService = this.analysisService;
		let transcriptText = "";
		try {
			const analysisApiKey = this.getAnalysisApiKey();
			await this.markGettingStartedRunning("analysis", transcriptFile.path);
			transcriptText = await analysisService.readTranscriptText(transcriptFile, template.id);
			if (!transcriptText.trim()) {
				this.taskCenter.updateTask(analysisTaskId, {
					status: "skipped",
					stage: "转写稿内容为空",
					completedAt: Date.now()
				});
				new Notice("转写稿内容为空，已跳过 AI 纪要分析。");
				await this.markGettingStartedFailure("analysis", transcriptFile.path, analysisTaskId);
				this.diagnostics.complete(diagnosticSessionId, "skipped", { reason: "empty-transcript" });
				return false;
			}

			await this.updateTranscriptAnalysisMetadata(transcriptFile, transcriptText, (content) =>
				markTranscriptAnalysisPending(content, {
					templateId: template.id,
					provider: analysisSettings.analysisProvider,
					model: analysisSettings.analysisModel,
					timestamp: new Date().toISOString()
				})
			);
			const diagnostics = diagnoseAnalysisProviderSettings(
				analysisSettings,
				analysisApiKey,
				transcriptText.length
			);
			if (!diagnostics.canAttemptAnalysis) {
				throw new Error(diagnostics.items.filter((item) => item.severity === "error").map((item) => item.detail).join("；"));
			}
			this.diagnostics.record(diagnosticSessionId, "configuration", "analysis-configuration", {
				provider: analysisSettings.analysisProvider,
				baseUrl: analysisSettings.analysisBaseUrl,
				model: analysisSettings.analysisModel,
				keyPresent: Boolean(analysisApiKey.trim()),
				templateType: template.builtin ? "builtin" : "custom",
				inputCharacters: transcriptText.length,
				redactTranscriptBeforeAnalysis: analysisSettings.redactTranscriptBeforeAnalysis,
				localChecks: diagnostics.items.map((item) => ({ severity: item.severity, title: item.title }))
			});
			const provider = createAnalysisProvider(analysisSettings, analysisApiKey);
			const analysisTranscriptText = analysisSettings.redactTranscriptBeforeAnalysis
				? redactAnalysisInputText(transcriptText)
				: transcriptText;
			const analysisInput = {
				template,
				transcriptTitle: transcriptFile.basename,
				transcriptText: analysisTranscriptText,
				copyLanguage: analysisSettings.copyLanguage,
				includeRecordingSummary: true,
				diagnostics: this.diagnostics.getSink(diagnosticSessionId)
			};
			const chunks = analysisSettings.analysisLongTextEnabled
				? splitAnalysisText(analysisTranscriptText, {
						maxCharacters: analysisSettings.analysisChunkCharacters,
						overlapCharacters: 400
					})
				: [];
			if (chunks.length > ANALYSIS_CHECKPOINT_MAX_CHUNKS) {
				throw new Error(
					`转写稿将产生 ${chunks.length} 个分析分块，超过安全上限 ${ANALYSIS_CHECKPOINT_MAX_CHUNKS}。请提高分块字符数、缩短转写稿或拆分文件后重试。`
				);
			}
			this.diagnostics.record(diagnosticSessionId, "lifecycle", "analysis-chunks-prepared", {
				chunkCount: chunks.length || 1,
				chunked: chunks.length > 1,
				inputCharacters: analysisTranscriptText.length
			});
			if (!analysisSettings.analysisLongTextEnabled && analysisTranscriptText.length > analysisSettings.analysisChunkCharacters) {
				throw new Error("转写稿超过单次分析安全长度，且长文本分块已关闭。请开启长文本分块分析或拆分转写稿。");
			}
			let result: AnalysisResult;
			if (chunks.length > 1 && isChunkedAnalysisProvider(provider)) {
				const checkpointIdentity = createAnalysisCheckpointIdentity({
					transcriptPath: transcriptFile.path,
					analysisText: analysisTranscriptText,
					template,
					settings: analysisSettings,
					overlapCharacters: 400
				});
				const resumeResults = await analysisService.readResumableChunkResults(
					transcriptFile,
					checkpointIdentity,
					chunks
				);
				if (resumeResults.length > 0) {
					this.diagnostics.record(diagnosticSessionId, "lifecycle", "analysis-chunks-recovered", {
						recoveredChunks: resumeResults.length,
						totalChunks: chunks.length
					});
					this.taskCenter.updateTask(analysisTaskId, {
						stage: `已恢复 ${resumeResults.length}/${chunks.length} 个分析分块`,
						currentSegment: resumeResults.length,
						totalSegments: chunks.length
					});
				}
				result = await analyzeChunkSequence({
					analysisInput,
					chunks,
					resumeResults,
					analyzeChunk: (input, chunk) => provider.analyzeChunk(input, chunk.index, chunk.total),
					prepareResult: prepareAnalysisCheckpointResult,
					synthesize: (input, chunkResults) => provider.synthesizeChunks(input, chunkResults),
					onChunkStart: (chunk) => {
						this.diagnostics.record(diagnosticSessionId, "progress", "analysis-chunk-started", {
							chunkIndex: chunk.index,
							totalChunks: chunk.total,
							characters: chunk.text.length
						});
						this.taskCenter.updateTask(analysisTaskId, {
							stage: `正在分析长文本分块 ${chunk.index}/${chunk.total}（约 ${estimateAnalysisTextTokens(chunk.text)} tokens）`,
							currentSegment: chunk.index - 1,
							totalSegments: chunk.total
						});
					},
					onChunkComplete: async (chunk, chunkResults) => {
						await analysisService.writeAnalysisCheckpoint(
							transcriptFile,
							createAnalysisCheckpoint(checkpointIdentity, chunks, chunkResults)
						);
						this.taskCenter.updateTask(analysisTaskId, {
							stage: `已保存分析分块 ${chunk.index}/${chunk.total}`,
							currentSegment: chunk.index,
							totalSegments: chunk.total
						});
						this.diagnostics.record(diagnosticSessionId, "progress", "analysis-chunk-completed", {
							chunkIndex: chunk.index,
							totalChunks: chunk.total
						});
					},
					onSynthesisStart: () => {
						this.diagnostics.record(diagnosticSessionId, "lifecycle", "analysis-synthesis-started", {
							totalChunks: chunks.length
						});
						this.taskCenter.updateTask(analysisTaskId, {
							stage: `正在汇总 ${chunks.length} 个分析分块`,
							currentSegment: chunks.length,
							totalSegments: chunks.length
						});
					}
				});
			} else {
				result = await provider.analyze(analysisInput);
			}
			const technicalItem = await analysisService.writeAnalysisToTranscript(
				transcriptFile,
				template,
				result,
				analysisSettings.copyLanguage
			);
			await this.updateTranscriptAnalysisMetadata(transcriptFile, transcriptText, (content) =>
				markTranscriptAnalysisDone(content, {
					templateId: template.id,
					provider: result.provider,
					model: result.model,
					timestamp: new Date().toISOString()
				})
			);
			const summaryDetail = result.recordingSummary ? undefined : await this.recoverAnalysisRecordingSummary(
				transcriptFile, template, provider, analysisInput, result, technicalItem, diagnosticSessionId, analysisSettings
			);
			try {
				await analysisService.clearAnalysisCheckpoint(transcriptFile, template.id);
			} catch (error) {
				this.log("清理 AI 分析检查点失败", error);
			}
			this.taskCenter.updateTask(analysisTaskId, {
				status: "success",
				stage: `${templateTitle} 已写入转写稿${summaryDetail ? `，${summaryDetail}` : ""}`,
				provider: result.provider,
				model: result.model,
				traceId: result.traceId,
				error: undefined,
				completedAt: Date.now()
			});
			this.diagnostics.complete(diagnosticSessionId, "success", { traceId: result.traceId });
			await this.markGettingStartedAnalysisSuccess(transcriptFile.path);
			new Notice(`${templateTitle} 已写入转写稿：${transcriptFile.name}`);
			return true;
		} catch (error) {
			const message = readableFailure(getErrorMessage(error), true);
			if (!requiresOpenCodeGoModelReselection(analysisSettings)) {
				await this.updateTranscriptAnalysisMetadata(transcriptFile, transcriptText, (content) =>
					markTranscriptAnalysisFailed(content, {
						templateId: template.id,
						provider: analysisSettings.analysisProvider,
						model: analysisSettings.analysisModel,
						timestamp: new Date().toISOString(),
						error: message
					})
				);
			}
			this.taskCenter.updateTask(analysisTaskId, {
				status: "failed",
				stage: "AI 分析失败",
				error: message,
				completedAt: Date.now()
			});
			this.diagnostics.complete(diagnosticSessionId, "failed", {
				error: message,
				errorCategory: classifyDiagnosticError(error)
			});
			await this.markGettingStartedFailure("analysis", transcriptFile.path, analysisTaskId);
			new Notice(getTaskFailureNotice("analysis", message));
			this.log("AI 纪要分析失败", error);
			return false;
		} finally {
			this.processingAnalyses.delete(processingKey);
		}
	}

	private async recoverAnalysisRecordingSummary(
		transcriptFile: TFile,
		template: AnalysisTemplateConfig,
		provider: AnalysisProvider,
		input: AnalysisInput,
		result: AnalysisResult,
		technicalItem: string | undefined,
		diagnosticSessionId: string,
		analysisSettings: EchoNotesSettings
	): Promise<string> {
		const isCurrent = () => !this.unloading
			&& this.app.vault.getAbstractFileByPath(transcriptFile.path) === transcriptFile
			&& Boolean(this.analysisSummaryRounds.get(transcriptFile)?.has(template.id));
		this.diagnostics.record(diagnosticSessionId, "result", "recording-summary-parsed", {
			reason: result.recordingSummaryIssue ?? "missing", characters: result.recordingSummaryCharacters
		});
		try {
			if (!isCurrent()) return "已有新任务，本次短摘要补生成已跳过";
			if (technicalItem === undefined) return "摘要技术记录无法定位，请重新分析";
			const anchor = await this.transcriptLinkService.captureTranscriptSourceAnchor(transcriptFile);
			const sourceIsCurrent = () => isCurrent() && anchor?.initialReferenceCount === 1
				&& this.app.vault.getAbstractFileByPath(anchor.sourceNote.path) === anchor.sourceNote
				&& this.app.vault.getAbstractFileByPath(anchor.audioFile.path) === anchor.audioFile;
			if (!sourceIsCurrent()) return "录音来源已变化，短摘要补生成已跳过，请核对来源链接";
			this.taskCenter.updateTask(createTaskId("analysis", transcriptFile.path, template.id), {
				stage: "完整纪要已保存，正在补生成录音短摘要（1/1）"
			});
			this.diagnostics.record(diagnosticSessionId, "progress", "recording-summary-recovery-started", { requestCount: 1 });
			const source = analysisSettings.redactTranscriptBeforeAnalysis ? redactAnalysisInputText(result.text) : result.text;
			const recovery = await recoverRecordingSummary(provider, input, source, analysisSettings.analysisChunkCharacters, sourceIsCurrent);
			this.diagnostics.record(diagnosticSessionId, "result", "recording-summary-recovery-finished", {
				reason: recovery.reason, characters: recovery.characters,
				traceId: recovery.traceId, errorCode: recovery.errorCode, recovered: Boolean(recovery.summary)
			});
			if (!sourceIsCurrent()) return "已有新任务或来源变化，短摘要补写已跳过";
			if (!recovery.summary) {
				if (recovery.reason === "request-failed") return "短摘要补生成请求失败，可重新分析重试";
				if (recovery.reason === "stale-analysis") return "已有新任务，短摘要补写已跳过";
				return `${getRecordingSummaryIssueMessage(recovery.reason ?? "missing")}，一次补生成已结束，可重新分析重试`;
			}
			const currentAnchor = await this.transcriptLinkService.captureTranscriptSourceAnchor(transcriptFile);
			if (!sourceIsCurrent() || currentAnchor?.initialReferenceCount !== 1
				|| currentAnchor.sourceNote !== anchor?.sourceNote || currentAnchor.audioFile !== anchor.audioFile) {
				return "录音来源已变化，短摘要补写已跳过，请核对来源链接";
			}
			const saved = await this.analysisService.writeRecordingSummaryToTranscript(
				transcriptFile, template.id, recovery.summary, technicalItem, sourceIsCurrent
			);
			return saved ? "短摘要已通过一次补生成保存" : "摘要技术记录已变化，短摘要补写已跳过";
		} catch {
			this.diagnostics.record(diagnosticSessionId, "result", "recording-summary-recovery-save-failed", { reason: "write-failed" });
			return "短摘要补生成或保存失败，可重新分析重试";
		}
	}

	private async startMemoryTask(
		transcriptFile: TFile,
		analysisTemplateIds: readonly string[] | undefined,
		manual: boolean,
		retryRequested = false,
		diagnosticChainId?: string,
		diagnosticRetryOfSessionId?: string
	): Promise<void> {
		if (!this.settings.memoryInitialized || (!manual && !this.settings.memoryEnabled)) {
			return;
		}
		const processingKey = transcriptFile.path;
		const taskId = createTaskId("memory", transcriptFile.path);
		const activeTask = this.activeMemoryTasks.get(processingKey);
		if (activeTask) {
			if (!retryRequested) {
				new Notice(`正在后台提取记忆：${transcriptFile.name}`);
				return;
			}
			this.diagnostics.record(activeTask.diagnosticSessionId, "lifecycle", "memory-retry-requested");
			this.diagnostics.complete(activeTask.diagnosticSessionId, "failed", { error: "用户发起重试，当前提取已取消" });
			activeTask.controller.abort(new Error("当前记忆提取已由用户重试。"));
			await activeTask.promise;
		}

		if (retryRequested) {
			try {
				await this.memoryService.appendExtractionRetryLog(this.settings, transcriptFile.path);
			} catch (error) {
				this.log("写入 Echo Memory 重试日志失败", error);
			}
		}

		const diagnostic = this.startDiagnosticSession("memory", diagnosticChainId, diagnosticRetryOfSessionId);
		const controller = new AbortController();
		const task = {
			id: taskId,
			kind: "memory",
			title: `记忆提取：${transcriptFile.name}`,
			status: "running",
			stage: "正在准备转写正文与成功纪要",
			provider: this.settings.memoryProvider,
			model: this.settings.memoryModel,
			targetPath: transcriptFile.path,
			sourcePath: transcriptFile.path,
			error: undefined,
			traceId: undefined,
			diagnosticSessionId: diagnostic.id,
			diagnosticChainId: diagnostic.chainId,
			recovery: {
				kind: "memory-extraction",
				transcriptPath: transcriptFile.path,
				analysisTemplateIds: analysisTemplateIds ? [...analysisTemplateIds] : undefined
			},
			completedAt: undefined,
			retry: {
				label: "重试记忆提取",
				allowWhileRunning: true,
				run: () => this.retryMemoryTask(transcriptFile.path, analysisTemplateIds)
			}
		} as const;
		this.taskCenter.restartTask(task);
		await this.markGettingStartedRunning("memory", transcriptFile.path);
		new Notice(`${retryRequested ? "重新开始" : "后台提取"}记忆：${transcriptFile.name}`);
		const activeMemoryTask: ActiveMemoryTask = {
			controller,
			promise: Promise.resolve(),
			diagnosticSessionId: diagnostic.id
		};
		this.activeMemoryTasks.set(processingKey, activeMemoryTask);
		activeMemoryTask.promise = this.runMemoryTask(
			transcriptFile,
			analysisTemplateIds,
			processingKey,
			taskId,
			controller,
			diagnostic.id
		);
	}

	private async retryMemoryTask(
		transcriptPath: string,
		analysisTemplateIds: readonly string[] | undefined
	): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(transcriptPath);
		if (!(file instanceof TFile) || !this.isTranscriptMarkdownFile(file)) {
			new Notice(`无法重试记忆提取，转写稿不存在：${transcriptPath}`);
			return;
		}
		const previousTask = this.taskCenter.getTask(createTaskId("memory", transcriptPath));
		await this.startMemoryTask(
			file,
			analysisTemplateIds,
			true,
			true,
			previousTask?.diagnosticChainId,
			previousTask?.diagnosticSessionId
		);
	}

	private async runMemoryTask(
		transcriptFile: TFile,
		analysisTemplateIds: readonly string[] | undefined,
		processingKey: string,
		taskId: string,
		controller: AbortController,
		diagnosticSessionId: string
	): Promise<void> {
		try {
			this.diagnostics.record(diagnosticSessionId, "configuration", "memory-configuration", {
				provider: this.settings.memoryProvider,
				baseUrl: this.settings.memoryBaseUrl,
				model: this.settings.memoryModel,
				keyPresent: Boolean(this.getMemoryApiKey().trim()),
				analysisTemplateCount: analysisTemplateIds?.length ?? 0
			});
			const memoryDiagnostics = diagnoseMemoryProviderSettings({
				provider: this.settings.memoryProvider,
				baseUrl: this.settings.memoryBaseUrl,
				model: this.settings.memoryModel,
				apiKey: this.getMemoryApiKey()
			});
			if (!memoryDiagnostics.canAttempt) {
				throw new Error(memoryDiagnostics.errors.join("；"));
			}
			const result = await this.memoryService.extractFromTranscript(this.settings, transcriptFile, {
				apiKey: this.getMemoryApiKey(),
				analysisTemplateIds,
				signal: controller.signal,
				diagnostics: this.diagnostics.getSink(diagnosticSessionId),
				onProgress: (stage, progress) => {
					this.diagnostics.record(diagnosticSessionId, "progress", "memory-progress", {
						stage,
						currentChunk: progress?.currentChunk,
						totalChunks: progress?.totalChunks
					});
					if (this.activeMemoryTasks.get(processingKey)?.controller === controller) {
						this.taskCenter.updateTask(taskId, {
							stage,
							currentSegment: progress?.currentChunk,
							totalSegments: progress?.totalChunks
						});
					}
				}
			});
			if (this.activeMemoryTasks.get(processingKey)?.controller !== controller) {
				return;
			}
			this.taskCenter.updateTask(taskId, {
				status: result.skipped ? "skipped" : "success",
				stage: result.skipped
					? "输入与已有候选包一致，已跳过模型调用"
					: `${result.assertionCount} 条候选记忆已写入${result.compiled ? "并编译画像" : ""}${formatRejectedMemoryAssertionSummary(result.rejectedAssertionCount)}`,
				provider: result.provider,
				model: result.model,
				outputPath: result.candidateFilePath,
				traceId: result.traceIds.join(", ") || undefined,
				completedAt: Date.now()
			});
			this.diagnostics.complete(diagnosticSessionId, result.skipped ? "skipped" : "success", {
				assertionCount: result.assertionCount,
				rejectedAssertionCount: result.rejectedAssertionCount,
				compiled: result.compiled,
				traceIdCount: result.traceIds.length
			});
			await this.markGettingStartedMemorySuccess(
				transcriptFile.path,
				result.candidateFilePath
			);
			this.showMemoryReviewNotice(
				result.skipped
					? `记忆候选已存在：${transcriptFile.name}`
					: `已提取 ${result.assertionCount} 条候选记忆${formatRejectedMemoryAssertionSummary(result.rejectedAssertionCount)}：${transcriptFile.name}`,
				result.candidateFilePath
			);
		} catch (error) {
			if (controller.signal.aborted || this.activeMemoryTasks.get(processingKey)?.controller !== controller) {
				return;
			}
			const message = getErrorMessage(error);
			this.taskCenter.updateTask(taskId, {
				status: "failed",
				stage: "记忆提取失败",
				error: message,
				completedAt: Date.now()
			});
			this.diagnostics.complete(diagnosticSessionId, "failed", {
				error: message,
				errorCategory: classifyDiagnosticError(error)
			});
			await this.markGettingStartedFailure("memory", transcriptFile.path, taskId);
			try {
				await this.memoryService.appendExtractionFailureLog(this.settings, transcriptFile.path, message);
			} catch (logError) {
				this.log("写入 Echo Memory 失败日志失败", logError);
			}
			new Notice(getTaskFailureNotice("memory", message));
			this.log("Echo Memory 记忆提取失败", error);
		} finally {
			if (this.activeMemoryTasks.get(processingKey)?.controller === controller) {
				this.activeMemoryTasks.delete(processingKey);
			}
		}
	}

	private async updateTranscriptAnalysisMetadata(transcriptFile: TFile, expectedBody: string, update: (content: string) => string): Promise<void> {
		if (!expectedBody) return;
		try {
			await this.app.vault.process(transcriptFile, (content) => {
				if (formalBody(content) !== expectedBody || hasPendingEdits(this.app, transcriptFile, content)) return content;
				return update(content);
			});
		} catch (error) {
			this.log("更新 AI 纪要分析 frontmatter 失败", error);
		}
	}

	private async startRealtimeTranscription(): Promise<void> {
		if (this.realtimeUnloading) return;
		if (this.realtimeStarting) {
			new Notice("实时录音正在准备，请稍候。");
			return;
		}
		if (this.activeRealtimeRecording) {
			new Notice("实时转写已经在运行。");
			await this.app.workspace.getLeaf(false).openFile(this.activeRealtimeRecording.transcriptFile);
			return;
		}
		if (Platform.isMobile) {
			new Notice("实时转写仅支持 Obsidian 桌面端；移动端仍可使用离线转写。");
			return;
		}
		if (!(this.app.vault.adapter instanceof FileSystemAdapter)) {
			new Notice("实时录音仅支持本地文件系统 Vault。");
			return;
		}
		if (typeof this.app.vault.appendBinary !== "function") {
			new Notice("实时录音需要 Obsidian 1.12.3 或更高版本，请升级 Obsidian 后重试。");
			return;
		}
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		const sourceNote = view?.file;
		if (!view || !sourceNote || sourceNote.extension !== "md") {
			new Notice("请先打开一篇已保存的 Markdown 笔记，再开始实时转写。");
			return;
		}

		const storageSettings = { ...this.settings.recordingStorage };
		const sourcePath = sourceNote.path;
		const storageError = this.recordingStorage.validate(storageSettings, sourcePath);
		if (storageError) {
			new Notice(`录音存放位置配置不可用：${storageError}`);
			return;
		}
		const config = { ...this.settings.realtimeTranscription };
		const transcriptService = new TranscriptService(this.app, { ...this.settings });
		const apiKey = this.getApiKey(config.provider);
		const diagnostics = diagnoseTranscriptionProviderSettings(config, apiKey, {
			isMobile: false,
			isFileSystemVault: this.app.vault.adapter instanceof FileSystemAdapter,
			usage: "realtime"
		});
		const diagnostic = this.startDiagnosticSession("transcription");
		this.diagnostics.record(diagnostic.id, "configuration", "realtime-transcription-configuration", {
			provider: config.provider,
			baseUrl: config.baseUrl,
			model: config.model,
			language: config.language || "auto",
			keyPresent: Boolean(apiKey.trim()),
			localChecks: diagnostics.items.map((item) => ({ severity: item.severity, title: item.title }))
		});
		if (!diagnostics.canAttemptTranscription) {
			this.diagnostics.complete(diagnostic.id, "failed", { error: "实时转写配置不可用" });
			new Notice(
				`实时转写配置不可用：${diagnostics.items
					.filter((item) => item.severity === "error")
					.map((item) => item.detail)
					.join("；")}`
			);
			return;
		}

		let mediaStream: MediaStream | null = null;
		let mediaRecorder: ChunkedMediaRecorder | null = null;
		let pcmCapture: RealtimePcmCapture | null = null;
		let agentPlanSession: AgentPlanRealtimeSession | null = null;
		let audioPath = "";
		let catalogRecordingId: string | undefined;
		const ensureStarting = (): void => {
			if (this.realtimeUnloading) throw new Error("Echo Notes 插件已停用，实时录音启动已取消。");
		};
		this.realtimeStarting = true;
		try {
			mediaStream = await requestRealtimeMicrophone(config.inputDeviceId);
			this.realtimeStartingStream = mediaStream;
			ensureStarting();
			const audioName = `Recording ${formatRecordingTimestamp(new Date())}`;
			const sink = await this.recordingStorage.create({
				settings: storageSettings, sourcePath, name: audioName, extension: REALTIME_RECORDING_EXTENSION
			}, async (path) => {
				ensureStarting();
				audioPath = path;
				this.realtimeAudioPaths.add(path);
				return VaultRecordingSink.create(this.app, path);
			});
			ensureStarting();
			const audioFile = sink.file;
			const startedAt = Date.now();
			const startedMonotonic = performance.now();
			const catalogRecording = await this.meetingWorkspace.recordingStarted(startedAt, audioFile.path);
			catalogRecordingId = catalogRecording.id;
			const streamingState: StreamingTranscriptionState = {
				text: "",
				provisionalText: "",
				utterances: undefined,
				processedSeconds: 0,
				totalSeconds: 0,
				realtime: true,
				connectionStatus: "正在连接 AgentPlan"
			};
			const transcriptFile = await transcriptService.writeTranscribingTranscript(
				audioFile,
				sourceNote,
				config.provider,
				config.model,
				[],
				streamingState
			);
			ensureStarting();
			try {
				if (view.file === sourceNote && this.app.workspace.getActiveFile() === sourceNote) {
					this.insertRealtimeLinks(view.editor, sourceNote, audioFile, transcriptFile);
				} else {
					const audioLink = this.app.fileManager.generateMarkdownLink(audioFile, sourceNote.path);
					const transcriptLink = this.linkService.createTranscriptLink(transcriptFile, sourceNote.path);
					await this.app.vault.process(sourceNote, (content) => {
						const lines = getMissingRealtimeLinkLines(content, audioLink, transcriptLink);
						return lines.length ? `${content}\n${lines.join("\n")}\n` : content;
					});
				}
			} catch (error) {
				new Notice("录音和转写稿已创建，但未能写入当前笔记；实时录音仍会继续。");
				this.log("实时录音链接写回失败", error);
			}

			ensureStarting();
			const socketFactory = await loadAgentPlanSocketFactory();
			ensureStarting();
			const session = new AgentPlanRealtimeSession({
				url: config.baseUrl,
				apiKey,
				language: config.language,
				createSocket: socketFactory,
				diagnostics: this.diagnostics.getSink(diagnostic.id),
				onProgress: (progress) => {
					const recording = this.activeRealtimeRecording;
					if (!recording || recording.audioFile.path !== audioFile.path) {
						return;
					}
					recording.streamingState.text = progress.text;
					recording.streamingState.utterances = progress.utterances;
					recording.streamingState.provisionalText = progress.provisionalText;
					recording.streamingState.traceId = progress.traceId;
					recording.streamingState.connectionStatus = "AgentPlan 已连接";
					this.queueRealtimeTranscriptWrite(recording);
					this.updateRealtimeTask(recording);
				}
			});
			agentPlanSession = session;
			mediaRecorder = new ChunkedMediaRecorder(mediaStream, sink);
			pcmCapture = new RealtimePcmCapture(mediaStream, (packet) => {
				const recording = this.activeRealtimeRecording;
				if (!recording || recording.asrError) {
					return;
				}
				try {
					session.pushPcm(packet);
				} catch (error) {
					recording.asrError = normalizeAgentPlanError(error);
					recording.streamingState.connectionStatus = "AgentPlan 已中断，本地录音继续";
					this.queueRealtimeTranscriptWrite(recording, true);
				}
			});
			const taskId = createTaskId("transcription", audioFile.path, "realtime");
			const recording: ActiveRealtimeRecording = {
				catalogRecordingId: catalogRecording.id,
				audioFile,
				sourceNote,
				transcriptFile,
				transcriptService,
				provider: config.provider,
				model: config.model,
				mediaStream,
				mediaRecorder,
				pcmCapture,
				agentPlanSession,
				startedAt,
				startedMonotonic,
				streamingState,
				stopping: false,
				writeQueue: Promise.resolve(),
				taskId,
				diagnosticSessionId: diagnostic.id,
				diagnosticChainId: diagnostic.chainId
			};
			this.activeRealtimeRecording = recording;
			this.taskCenter.upsertTask({
				id: taskId,
				kind: "transcription",
				title: audioFile.name,
				status: "running",
				stage: "正在实时录音，连接 AgentPlan",
				provider: config.provider,
				model: config.model,
				targetPath: audioFile.path,
				sourcePath: sourceNote.path,
				outputPath: transcriptFile.path,
				bytes: 0,
				error: undefined,
				traceId: undefined,
				diagnosticSessionId: diagnostic.id,
				diagnosticChainId: diagnostic.chainId,
				recovery: {
					kind: "transcription",
					audioPath: audioFile.path,
					sourcePath: sourceNote.path,
					audioLinkPath: audioFile.path
				},
				completedAt: undefined
			});
			mediaRecorder.start();
			await pcmCapture.start();
			// 已有会话由 stopRealtimeTranscription 收尾，不能在停用后重新连接或启动计时器。
			if (this.realtimeUnloading || recording.stopping) return;
			void agentPlanSession.start().catch((error) => {
				if (!this.activeRealtimeRecording || this.activeRealtimeRecording !== recording) {
					return;
				}
				recording.asrError = normalizeAgentPlanError(error);
				recording.streamingState.connectionStatus = "AgentPlan 已中断，本地录音继续";
				this.queueRealtimeTranscriptWrite(recording, true);
				this.updateRealtimeTask(recording);
			});
			this.startRealtimeStatusTimer();
			this.updateRealtimeUi();
			new Notice(`已开始实时转写：${audioFile.name}`);
		} catch (error) {
			if (catalogRecordingId) await this.meetingWorkspace.catalog.setRecordingState(catalogRecordingId, "interrupted").catch(() => undefined);
			this.diagnostics.complete(diagnostic.id, "failed", {
				error: getErrorMessage(error),
				errorCategory: classifyDiagnosticError(error)
			});
			agentPlanSession?.abort("实时录音启动失败，已中止 AgentPlan 会话。");
			await pcmCapture?.stop().catch(() => undefined);
			await mediaRecorder?.stop().catch(() => undefined);
			mediaStream?.getTracks().forEach((track) => track.stop());
			if (audioPath) {
				this.realtimeAudioPaths.delete(audioPath);
			}
			this.activeRealtimeRecording = null;
			this.updateRealtimeUi();
			new Notice(`无法开始实时转写：${getErrorMessage(error)}`);
			this.log("开始实时转写失败", error);
		} finally {
			this.realtimeStartingStream = null;
			this.realtimeStarting = false;
		}
	}

	private async stopRealtimeTranscription(): Promise<void> {
		const recording = this.activeRealtimeRecording;
		if (!recording || recording.stopping) {
			return;
		}
		recording.stopping = true;
		const recordingEndedAt = Date.now();
		const recordingDurationMs = Math.max(0, performance.now() - recording.startedMonotonic);
		const recordingTiming = { startedAt: recording.startedAt, endedAt: recordingEndedAt, durationMs: recordingDurationMs };
		const reliableTiming = formatRecordingSessionTiming(recordingTiming) !== null ? recordingTiming : undefined;
		recording.streamingState.connectionStatus = "正在完成录音和最终识别";
		this.queueRealtimeTranscriptWrite(recording, true);
		this.updateRealtimeUi();

		let remainder: Uint8Array | null = null;
		try {
			remainder = await recording.pcmCapture.stop();
		} catch (error) {
			recording.asrError ??= toError(error);
		}
		if (remainder && !recording.asrError) {
			try {
				recording.agentPlanSession.pushPcm(remainder);
			} catch (error) {
				recording.asrError = normalizeAgentPlanError(error);
			}
		}

		const audioResult = recording.mediaRecorder.stop();
		const asrResult: Promise<AgentPlanRealtimeSessionResult> = recording.asrError
			? Promise.reject(recording.asrError)
			: recording.agentPlanSession.finish();
		const [savedAudio, finalAsr] = await Promise.allSettled([audioResult, asrResult]);
		if (recording.catalogRecordingId) {
			try {
				if (savedAudio.status === "fulfilled") await this.meetingWorkspace.recordingSaved(recording.catalogRecordingId, recording.audioFile.path, reliableTiming?.endedAt, reliableTiming?.durationMs);
				else await this.meetingWorkspace.catalog.setRecordingState(recording.catalogRecordingId, "interrupted");
			} catch (error) { new Notice(`录音已保留，会议登记需要检查：${getErrorMessage(error)}`); }
		}
		recording.mediaStream.getTracks().forEach((track) => track.stop());
		recording.streamingState.processedSeconds = recordingDurationMs / 1000;

		const audioSaveError =
			savedAudio.status === "rejected"
				? new Error(`本地录音保存失败：${getErrorMessage(savedAudio.reason)}`)
				: null;
		if (recording.writeTimer !== undefined) {
			window.clearTimeout(recording.writeTimer);
			recording.writeTimer = undefined;
		}

		if (finalAsr.status === "fulfilled" && !audioSaveError) {
			const result = finalAsr.value;
			await recording.writeQueue;
			const transcriptFile = await recording.transcriptService.writeSuccessTranscript(
				recording.audioFile,
				recording.sourceNote,
				{
					text: result.text,
					utterances: result.utterances,
					provider: recording.provider,
					model: recording.model,
					traceId: result.traceId,
					raw: result.raw
				}
			);
			recording.transcriptFile = transcriptFile;
			try { await this.meetingWorkspace.registerTranscript(recording.transcriptFile.path, recording.audioFile.path); }
			catch (error) { new Notice(`转写已保留，来源登记需要检查：${getErrorMessage(error)}`); }
			this.taskCenter.updateTask(recording.taskId, {
				status: "success",
				stage: "实时转写完成",
				bytes: savedAudio.status === "fulfilled" ? savedAudio.value : undefined,
				outputPath: transcriptFile.path,
				traceId: result.traceId,
				error: undefined,
				completedAt: Date.now()
			});
			this.diagnostics.complete(recording.diagnosticSessionId, "success", {
				traceId: result.traceId,
				utteranceCount: result.utterances?.length ?? 0
			});
			new Notice(`实时转写完成：${recording.audioFile.name}`);
			this.startAnalysisTasks(
				transcriptFile,
				this.getDefaultAnalysisTemplatesForAnalysis(),
				recording.diagnosticChainId
			);
		} else {
			if (finalAsr.status === "fulfilled") {
				recording.streamingState.text = finalAsr.value.text;
				recording.streamingState.utterances = finalAsr.value.utterances;
				recording.streamingState.traceId = finalAsr.value.traceId;
			}
			const error =
				audioSaveError ??
				normalizeAgentPlanError(
					finalAsr.status === "rejected"
						? finalAsr.reason
						: recording.asrError ?? "AgentPlan 实时转写失败"
				);
				recording.streamingState.provisionalText = "";
			recording.streamingState.connectionStatus = audioSaveError
				? "本地录音保存失败"
				: "实时识别已中断";
			await recording.writeQueue;
			const transcriptFile = await recording.transcriptService.writeFailedTranscript(
				recording.audioFile,
				recording.sourceNote,
				recording.provider,
				recording.model,
				getErrorMessage(error),
				recording.streamingState.traceId,
				[],
				recording.streamingState
			);
			recording.transcriptFile = transcriptFile;
			// Realtime recordings have their own source record, including interrupted sessions.
			// Register only after the final partial write so metadata cannot invalidate the write baseline.
			try { await this.meetingWorkspace.registerTranscript(transcriptFile.path, recording.audioFile.path); }
			catch (registrationError) { new Notice("录音已保留，来源登记需要检查。" + getErrorMessage(registrationError)); }
			this.taskCenter.updateTask(recording.taskId, {
				status: "failed",
				stage: audioSaveError
					? "本地录音保存失败，转写内容已保留"
					: "实时识别中断，本地录音已保留",
				bytes: savedAudio.status === "fulfilled" ? savedAudio.value : undefined,
				outputPath: transcriptFile.path,
				error: getErrorMessage(error),
				traceId: recording.streamingState.traceId,
				completedAt: Date.now(),
				retry: {
					label: "使用离线服务商重试",
					run: () => this.retryTranscriptionTask(
						recording.audioFile.path,
						recording.sourceNote.path,
						recording.audioFile.path,
						recording.diagnosticChainId,
						recording.diagnosticSessionId
					)
				}
			});
			this.diagnostics.complete(recording.diagnosticSessionId, "failed", {
				error: getErrorMessage(error),
				traceId: recording.streamingState.traceId,
				errorCategory: classifyDiagnosticError(error)
			});
			new Notice(
				audioSaveError
					? `实时转写已结束，但本地录音保存失败：${getErrorMessage(error)}`
					: `实时识别已中断，本地录音和部分文字已保留：${getErrorMessage(error)}`
			);
		}

		this.realtimeAudioPaths.delete(recording.audioFile.path);
		this.activeRealtimeRecording = null;
		this.stopRealtimeStatusTimer();
		this.updateRealtimeUi();
	}

	private insertRealtimeLinks(editor: Editor, sourceNote: TFile, audioFile: TFile, transcriptFile: TFile): void {
		const audioLink = this.app.fileManager.generateMarkdownLink(audioFile, sourceNote.path);
		const transcriptLink = this.linkService.createTranscriptLink(transcriptFile, sourceNote.path);
		const content = editor.getValue();
		const missingLines = getMissingRealtimeLinkLines(content, audioLink, transcriptLink);
		if (missingLines.length === 0) {
			return;
		}
		const block = missingLines.join("\n");
		const insertAt = editor.getCursor("to");
		const leadingNewline = insertAt.ch > 0 ? "\n" : "";
		this.mutatingFiles.add(sourceNote.path);
		editor.replaceRange(`${leadingNewline}${block}\n`, insertAt);
		window.setTimeout(() => this.mutatingFiles.delete(sourceNote.path), 1500);
	}

	private queueRealtimeTranscriptWrite(recording: ActiveRealtimeRecording, force = false): void {
		recording.streamingState.processedSeconds = (Date.now() - recording.startedAt) / 1000;
		if (recording.writeTimer !== undefined) {
			if (!force) {
				return;
			}
			window.clearTimeout(recording.writeTimer);
			recording.writeTimer = undefined;
		}
		const write = (): void => {
			recording.writeTimer = undefined;
			recording.writeQueue = recording.writeQueue
				.then(async () => {
					recording.transcriptFile = await recording.transcriptService.writeTranscribingTranscript(
						recording.audioFile,
						recording.sourceNote,
						recording.provider,
						recording.model,
						[],
						{ ...recording.streamingState }
					);
				})
				.catch((error) => {
					this.log("实时转写稿写入失败", error);
				});
		};
		if (force) {
			write();
		} else {
			recording.writeTimer = window.setTimeout(write, 500);
		}
	}

	private updateRealtimeTask(recording: ActiveRealtimeRecording): void {
		const elapsed = Math.max(0, Math.round((Date.now() - recording.startedAt) / 1000));
		const utteranceCount = recording.streamingState.utterances?.length ?? 0;
		this.taskCenter.updateTask(recording.taskId, {
			stage: `实时录音 ${formatSegmentTimestamp(elapsed)} · ${recording.streamingState.connectionStatus ?? "连接中"} · ${utteranceCount} 个确定分句`,
			traceId: recording.streamingState.traceId
		});
		this.updateRealtimeUi();
	}

	private startRealtimeStatusTimer(): void {
		this.stopRealtimeStatusTimer();
		this.realtimeStatusTimer = window.setInterval(() => {
			const recording = this.activeRealtimeRecording;
			if (!recording) {
				return;
			}
			this.updateRealtimeTask(recording);
			this.queueRealtimeTranscriptWrite(recording);
		}, 1000);
	}

	private stopRealtimeStatusTimer(): void {
		if (this.realtimeStatusTimer !== null) {
			window.clearInterval(this.realtimeStatusTimer);
			this.realtimeStatusTimer = null;
		}
	}

	private updateRealtimeUi(): void {
		const recording = this.activeRealtimeRecording;
		if (this.realtimeRibbonEl) {
			this.realtimeRibbonEl.toggleClass("is-active", Boolean(recording));
			this.realtimeRibbonEl.toggle(
				!Platform.isMobile &&
					(this.settings.transcriptionMode === "realtime" || Boolean(recording))
			);
			this.realtimeRibbonEl.setAttribute(
				"aria-label",
				recording ? "停止 Echo Notes 实时转写" : "开始 Echo Notes 实时转写"
			);
		}
		if (!this.realtimeStatusEl) {
			return;
		}
		if (!recording) {
			clearStatusIndicator(this.realtimeStatusEl);
			this.realtimeStatusEl.hide();
			return;
		}
		const elapsed = Math.max(0, Math.round((Date.now() - recording.startedAt) / 1000));
		renderStatusIndicator(this.realtimeStatusEl, {
			tone: "running",
			text: `Echo Notes ${formatSegmentTimestamp(elapsed)} · ${recording.streamingState.connectionStatus ?? "连接中"}`
		}, setIcon);
		this.realtimeStatusEl.show();
	}

	private scheduleMarkdownScan(file: TFile): void {
		const existingTimer = this.markdownDebounceTimers.get(file.path);
		if (existingTimer !== undefined) {
			window.clearTimeout(existingTimer);
		}

		const timer = window.setTimeout(() => {
			this.markdownDebounceTimers.delete(file.path);
			void this.handleAutoMarkdownFile(file).catch((error) => {
				this.log("Markdown 音频链接自动化扫描失败", {
					path: file.path,
					error: getErrorMessage(error)
				});
				new Notice(`Echo Notes 自动化扫描失败：${getErrorMessage(error)}`);
			});
		}, 1000);
		this.markdownDebounceTimers.set(file.path, timer);
	}

	private async handleAutoMarkdownFile(file: TFile): Promise<void> {
		if (!this.settings.autoTranscribeOnAudioLink || !this.isScannableMarkdown(file)) {
			return;
		}
		const currentFile = this.app.vault.getAbstractFileByPath(file.path);
		if (!(currentFile instanceof TFile) || currentFile !== file) {
			this.log("跳过已移动或删除的 Markdown 文件", file.path);
			return;
		}

		const content = await this.app.vault.cachedRead(file);
		if (shouldSkipAutomationForPrivateNote(content)) {
			this.log("跳过隐私标记笔记的 Markdown 音频链接自动化", file.path);
			return;
		}

		const matches = parseAudioLinks(content);
		if (matches.length === 0) {
			return;
		}
		if (this.settings.offlineTranscription.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID) {
			this.notifyGoogleAutoTranscribeSkipped();
			return;
		}

		const fingerprints = createAudioLinkFingerprints(file.path, matches);
		for (const [index, audioMatch] of matches.entries()) {
			const fingerprint = fingerprints[index];
			if (this.processedMarkdownAudioLinks.has(fingerprint)) {
				this.log("跳过已处理的 Markdown 音频链接", {
					source: file.path,
					audioLink: audioMatch.linkPath,
					lineStart: audioMatch.lineStart
				});
				continue;
			}

			const audioFile = this.audioFileService.resolveAudioFile(audioMatch.linkPath, file);
			if (audioFile && this.realtimeAudioPaths.has(audioFile.path)) {
				continue;
			}
			if (!audioFile) {
				this.log("自动扫描未能解析音频文件", audioMatch.linkPath);
				continue;
			}
			const anchor = this.transcriptLinkService.captureAnchor(file, audioFile, audioMatch.linkPath, content);

			const analysisTemplates = this.resolveAnalysisTemplatesForAudioMatch(content, audioMatch);
			const result = await this.processAudioToTranscript(audioFile, file, {
				allowUploadConfirmation: false,
				audioLinkPath: audioMatch.linkPath,
				onTranscriptFileReady: async (transcriptFile) => {
					return this.insertTranscriptLink(anchor, transcriptFile, false);
				}
			});
			if (!result) {
				continue;
			}
			this.processedMarkdownAudioLinks.add(fingerprint);
			const transcriptFile = result.transcriptFile;

			if (result.analysisEligible) {
				this.startAnalysisTasks(transcriptFile, analysisTemplates, result.diagnosticChainId);
			}
		}
	}

	private async confirmTranscriptionUpload(
		audioFile: TFile,
		settings: EchoNotesSettings
	): Promise<boolean | { confirmed: boolean; allowGoogle503Retry?: boolean; rememberChoice?: boolean }> {
		const isGoogle = settings.offlineTranscription.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID;
		if (this.unloading) {
			return isGoogle ? { confirmed: false, allowGoogle503Retry: false } : false;
		}
		const modals = (this.activeUploadConfirmModals ??= new Set());
		return new Promise((resolve) => {
			const modal = new TranscriptionUploadConfirmModal(this.app, settings, audioFile, (decision) => {
				modals.delete(modal);
				if (this.unloading) {
					resolve(isGoogle ? { confirmed: false, allowGoogle503Retry: false } : false);
					return;
				}
				resolve(isGoogle ? decision : decision.confirmed);
			});
			modals.add(modal);
			modal.open();
		});
	}

	private async withMutatingFile(file: TFile, operation: () => Promise<void>): Promise<void> {
		this.mutatingFiles.add(file.path);
		try {
			await operation();
		} finally {
			window.setTimeout(() => {
				this.mutatingFiles.delete(file.path);
			}, 1500);
		}
	}

	private isScannableMarkdown(file: TFile): boolean {
		return file.extension === "md" && !file.basename.endsWith(".transcript");
	}

	private isTranscriptMarkdownFile(file: TFile): boolean {
		return file.extension === "md" && file.basename.endsWith(".transcript");
	}

	private getTranscriptMarkdownFiles(): TFile[] {
		return this.app.vault.getMarkdownFiles()
			.filter((file) => this.isTranscriptMarkdownFile(file))
			.sort((left, right) => right.stat.mtime - left.stat.mtime);
	}

	private log(message: string, ...args: unknown[]): void {
		if (this.settings.verboseLog) {
			console.debug(`[Echo Notes] ${message}`, ...args.map(sanitizeLogValue));
		}
	}
}

function toAbsoluteMatch(match: AudioLinkMatch, lineOffset: number): AudioLinkMatch {
	return {
		...match,
		lineStart: match.lineStart + lineOffset,
		lineEnd: match.lineEnd + lineOffset
	};
}

function getTranscriptLinkResultMessage(result: TranscriptLinkResult): string {
	switch (result.reason) {
		case "initially-ambiguous":
		case "ambiguous-audio":
			return "原笔记中存在多个相同录音引用";
		case "multiple-audio-on-line":
			return "录音所在行包含多个音频引用";
		case "audio-missing":
			return "原笔记中的录音引用已不存在";
		case "source-missing":
			return "原笔记已不存在或已被替换";
		case "multiple-source-editors":
			return "同一笔记的多个编辑器内容不一致";
		case "plugin-unloaded":
			return "插件已停用";
		default:
			return "来源笔记写入失败";
	}
}

function formatRejectedMemoryAssertionSummary(count: number): string {
	return count > 0 ? `（证据校验拒绝 ${count} 条）` : "";
}

function getErrorMessage(error: unknown): string {
	return getSanitizedErrorMessage(error);
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

function formatRecordingTimestamp(date: Date): string {
	const pad = (value: number): string => value.toString().padStart(2, "0");
	return [
		date.getFullYear(),
		pad(date.getMonth() + 1),
		pad(date.getDate()),
		pad(date.getHours()),
		pad(date.getMinutes()),
		pad(date.getSeconds())
	].join("");
}

function isChunkedAnalysisProvider(provider: unknown): provider is ChunkedAnalysisProvider {
	return (
		typeof provider === "object" &&
		provider !== null &&
		"analyzeChunk" in provider &&
		typeof provider.analyzeChunk === "function" &&
		"synthesizeChunks" in provider &&
		typeof provider.synthesizeChunks === "function"
	);
}

function getPathBasename(path: string): string {
	const normalized = path.replace(/\\/g, "/");
	return normalized.split("/").filter(Boolean).pop() ?? path;
}

function uniquePaths(values: Array<string | undefined>): string[] {
	return Array.from(new Set(values.filter((value): value is string => Boolean(value))));
}

function getDesktopElectronShell(): DiagnosticFolderRevealShell | null {
	const runtime = window.activeWindow as Window & {
		require?: (moduleName: string) => unknown;
	};
	if (typeof runtime.require !== "function") {
		return null;
	}
	try {
		const electron = runtime.require("electron") as { shell?: unknown };
		const shell = electron?.shell;
		return shell && typeof (shell as DiagnosticFolderRevealShell).showItemInFolder === "function"
			? shell as DiagnosticFolderRevealShell
			: null;
	} catch {
		return null;
	}
}

function getDesktopRuntimePlatform(): string {
	const runtime = window.activeWindow as Window & {
		process?: { platform?: unknown };
	};
	return typeof runtime.process?.platform === "string" ? runtime.process.platform : "unknown";
}

function classifyDiagnosticError(error: unknown): string {
	const message = getErrorMessage(error).toLocaleLowerCase();
	if (/timeout|超时/.test(message)) {
		return "timeout";
	}
	if (/network|网络|fetch|socket|websocket|连接/.test(message)) {
		return "network";
	}
	if (/401|403|鉴权|api key|密钥|unauthorized|forbidden/.test(message)) {
		return "authentication";
	}
	if (/429|rate limit|频率|限流/.test(message)) {
		return "rate-limit";
	}
	if (/4\d\d|5\d\d|http/.test(message)) {
		return "http";
	}
	return "unknown";
}

function formatMegabytes(bytes: number): string {
	return (bytes / (1024 * 1024)).toFixed(1);
}

function getSettingsDestinationLabel(destination: EchoNotesSettingsDestination): string {
	switch (destination) {
		case "transcription-service":
			return "录音转写 → 转写服务";
		case "analysis-model":
			return "AI 分析 → 模型配置";
		case "memory-model":
			return "Echo Memory → 模型配置";
		case "memory-center":
			return "Echo Memory → 记忆中心";
		case "transcription-local-asr":
			return "录音转写 → 能力增强 → 本地服务自动启停";
		case "transcription-recording":
			return "录音转写 → 能力增强 → 快捷键配置";
	}
}

class SiliconFlowModelUpgradeModal extends Modal {
	private readonly onResolved: (decision: SiliconFlowUpgradeDecision | null) => void;
	private readonly persist: (decision: SiliconFlowUpgradeDecision) => Promise<void>;
	private resolved = false;
	private saving = false;
	private aborted = false;
	private selectedModelId = SILICONFLOW_UPGRADE_RECOMMENDED_MODEL_ID;
	private backdrop: Element | null = null;
	private readonly ignoreBackdropClick = (event: Event): void => event.stopImmediatePropagation();

	constructor(
		app: App,
		onResolved: (decision: SiliconFlowUpgradeDecision | null) => void,
		persist: (decision: SiliconFlowUpgradeDecision) => Promise<void>,
		private readonly baseUrl?: string
	) {
		super(app);
		this.onResolved = onResolved;
		this.persist = persist;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("echo-notes-siliconflow-upgrade-modal");
		this.modalEl.addClass("echo-notes-siliconflow-upgrade-dialog");
		this.backdrop = this.modalEl.closest(".modal-container")?.querySelector(".modal-bg") ?? null;
		this.backdrop?.addEventListener("click", this.ignoreBackdropClick, true);

		const eyebrow = createDiv({ cls: "echo-notes-siliconflow-upgrade-eyebrow" });
		const eyebrowIcon = eyebrow.createSpan({ cls: "echo-notes-siliconflow-upgrade-brand-mark" });
		setIcon(eyebrowIcon, "audio-waveform");
		eyebrow.createSpan({ text: "Echo Notes" });
		eyebrow.createSpan({ cls: "echo-notes-siliconflow-upgrade-separator", text: "/" });
		eyebrow.createSpan({ text: "硅基流动" });
		this.titleEl.parentElement?.insertBefore(eyebrow, this.titleEl);
		this.titleEl.setText("选择更适合的转写模型");
		this.titleEl.addClass("echo-notes-siliconflow-upgrade-title");
		this.titleEl.tabIndex = -1;
		this.titleEl.focus();
		this.titleEl.insertAdjacentElement("afterend", createDiv({
			cls: "echo-notes-siliconflow-upgrade-subtitle",
			text: "有新的模型可选。按录音特点选择，也可以继续使用当前模型。"
		}));

		const body = contentEl.createDiv({ cls: "echo-notes-siliconflow-upgrade-body" });
		const baseline = SILICONFLOW_TRANSCRIPTION_MODEL_OPTIONS.find((option) => option.id === SILICONFLOW_SENSEVOICE_MODEL_ID)!;
		const baselineEl = body.createDiv({ cls: "echo-notes-siliconflow-current-model" });
		baselineEl.createSpan({ cls: "echo-notes-siliconflow-current-model-label", text: "当前模型" });
		baselineEl.createEl("code", { text: baseline.id });
		baselineEl.createSpan({ text: siliconFlowPriceLabel(baseline.id, this.baseUrl) });

		const group = body.createEl("fieldset", { cls: "echo-notes-siliconflow-model-fieldset" });
		group.createEl("legend", { text: "选择新模型" });
		const grid = group.createDiv({ cls: "echo-notes-siliconflow-model-options" });
		const presentation: Record<string, { title: string; icon: string; description: string; note?: string }> = {
			"Qwen/Qwen3-ASR-1.7B": { title: "综合且快速", icon: "globe-2", description: "支持 52 种语言和方言识别，适合日常录音与多语言内容。", note: undefined },
			"XingChenAGI/XingChenASR-Diarize-V3.0": { title: "说话人分离", icon: "users-round", description: "针对多人会议优化，结合语音识别与说话人分离，适应复杂交流场景。", note: "当前插件使用服务返回的文本；结构化说话人展示尚未接入。" },
			"XingChenAGI/XingChenASR-V3.2-Ultra": { title: "方言优化", icon: "message-square", description: "支持中英与 60 种方言混合识别，可将粤语、上海话转为普通话文本。", note: undefined },
			"XingChenAGI/XingChenGSR-V1.0": { title: "语义理解矫正", icon: "sparkles", description: "融合上下文理解，在语音识别的同时优化语义，让转写更符合自然表达。", note: undefined }
		};
		for (const option of SILICONFLOW_TRANSCRIPTION_MODEL_OPTIONS) {
			if (!isSiliconFlowUpgradeModel(option.id)) continue;
			const detail = presentation[option.id];
			const label = grid.createEl("label", { cls: "echo-notes-siliconflow-model-option" });
			const input = label.createEl("input", {
				type: "radio",
				attr: { name: "echo-notes-siliconflow-upgrade-model", value: option.id }
			});
			input.checked = option.id === this.selectedModelId;
			const card = label.createDiv({ cls: "echo-notes-siliconflow-model-card" });
			const cardTop = card.createDiv({ cls: "echo-notes-siliconflow-model-card-top" });
			const heading = cardTop.createDiv({ cls: "echo-notes-siliconflow-model-card-heading" });
			const icon = heading.createSpan({ cls: "echo-notes-siliconflow-model-card-icon" });
			setIcon(icon, detail.icon);
			const cardTitle = siliconFlowPriceLabel(option.id, this.baseUrl) + detail.title;
			heading.createEl("strong", { text: cardTitle });
			cardTop.createSpan({ cls: "echo-notes-siliconflow-model-radio-mark", attr: { "aria-hidden": "true" } });
			card.createDiv({ cls: "echo-notes-siliconflow-model-option-description", text: detail.description });
			if (detail.note) card.createDiv({ cls: "echo-notes-siliconflow-model-option-note", text: detail.note });
			card.createEl("code", { cls: "echo-notes-siliconflow-model-id", text: option.id });
			input.addEventListener("change", () => {
				if (input.checked) this.selectedModelId = input.value;
			});
		}

		const footer = contentEl.createDiv({ cls: "echo-notes-siliconflow-upgrade-footer" });
		const saveNote = footer.createEl("p", { cls: "echo-notes-siliconflow-save-note" });
		const saveIcon = saveNote.createSpan({ attr: { "aria-hidden": "true" } });
		setIcon(saveIcon, "info");
		saveNote.appendText("更换将保存到设置，");
		saveNote.createEl("strong", { text: "本批次及后续转写" });
		saveNote.appendText("均使用新模型。");
		const status = footer.createDiv({ cls: "echo-notes-inline-validation", attr: { role: "status", "aria-live": "polite" } });
		const actions = footer.createDiv({ cls: "echo-notes-siliconflow-upgrade-actions" });
		const dontRemind = actions.createEl("button", { cls: "echo-notes-siliconflow-upgrade-quiet-action", text: "不再提醒，继续转写" });
		dontRemind.type = "button";
		dontRemind.addEventListener("click", () => void this.saveAndResolve({ kind: "dont-remind" }, status));
		const primaryActions = actions.createDiv({ cls: "echo-notes-siliconflow-upgrade-primary-actions" });
		const close = primaryActions.createEl("button", { text: "本次关闭，继续转写" });
		close.type = "button";
		close.addEventListener("click", () => this.resolve({ kind: "close" }));
		const change = primaryActions.createEl("button", { cls: "mod-cta", text: "一键更换并转写" });
		change.type = "button";
		change.addEventListener("click", () => void this.saveAndResolve({ kind: "switch", modelId: this.selectedModelId }, status));
	}

	close(): void {
		if (this.saving && !this.aborted) return;
		super.close();
	}

	abort(): void {
		this.aborted = true;
		this.close();
	}

	onClose(): void {
		this.backdrop?.removeEventListener("click", this.ignoreBackdropClick, true);
		this.backdrop = null;
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolved = true;
			this.onResolved(this.aborted ? null : { kind: "close" });
		}
	}

	private async saveAndResolve(decision: SiliconFlowUpgradeDecision, status: HTMLElement): Promise<void> {
		if (this.resolved || this.saving) return;
		this.saving = true;
		this.contentEl.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input").forEach((element) => {
			element.disabled = true;
		});
		status.setText("正在保存…");
		try {
			await this.persist(decision);
			if (!this.aborted) {
				this.saving = false;
				this.resolve(decision);
			}
		} catch (error) {
			if (!this.aborted) {
				status.setText(`保存失败：${getErrorMessage(error)}`);
				this.contentEl.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input").forEach((element) => {
					element.disabled = false;
				});
			}
		} finally {
			this.saving = false;
		}
	}

	private resolve(decision: SiliconFlowUpgradeDecision): void {
		if (this.resolved || this.saving && decision.kind === "close") return;
		this.resolved = true;
		this.onResolved(decision);
		this.close();
	}
}

interface UploadConfirmationDecision {
	confirmed: boolean;
	allowGoogle503Retry: boolean;
	rememberChoice?: boolean;
}

class TranscriptionUploadConfirmModal extends Modal {
	private settings: EchoNotesSettings;
	private audioFile: UploadPreviewAudioFile;
	private onResolved: (decision: UploadConfirmationDecision) => void;
	private resolved = false;
	private retryOn503Checkbox: HTMLInputElement | null = null;
	private rememberChoiceCheckbox: HTMLInputElement | null = null;

	constructor(
		app: App,
		settings: EchoNotesSettings,
		audioFile: UploadPreviewAudioFile,
		onResolved: (decision: UploadConfirmationDecision) => void
	) {
		super(app);
		this.settings = settings;
		this.audioFile = audioFile;
		this.onResolved = onResolved;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("echo-notes-upload-confirm-modal");
		this.retryOn503Checkbox = null;
		this.rememberChoiceCheckbox = null;
		const provider = this.settings.offlineTranscription.provider;
		const dialogCopy = getTranscriptionUploadConfirmCopy(provider, this.settings.copyLanguage);
		this.titleEl.setText(dialogCopy.title);

		contentEl.createEl("p", {
			text: dialogCopy.lead
		});

		const preview = buildTranscriptionUploadPreview(
			{
				...this.settings.offlineTranscription,
				auxiliaryModel: this.settings.dualModelProofreading.enabled ? this.settings.dualModelProofreading.auxiliaryModel : undefined,
				copyLanguage: this.settings.copyLanguage,
				analysisEnabled: this.settings.analysisEnabled,
				analysisProvider: this.settings.analysisProvider,
				analysisBaseUrl: this.settings.analysisBaseUrl,
				analysisModel: this.settings.analysisModel
			},
			this.audioFile
		);
		const tableEl = contentEl.createDiv({ cls: "echo-notes-upload-preview-table" });
		for (const row of preview.rows) {
			const rowEl = tableEl.createDiv({ cls: "echo-notes-upload-preview-row" });
			rowEl.createDiv({ cls: "echo-notes-upload-preview-label", text: row.label });
			rowEl.createDiv({ cls: "echo-notes-upload-preview-value", text: row.value });
		}

		if (preview.warnings.length > 0) {
			const warningEl = contentEl.createDiv({ cls: "echo-notes-upload-preview-warning" });
			warningEl.createDiv({ cls: "echo-notes-upload-preview-warning-title", text: dialogCopy.warningsTitle });
			const listEl = warningEl.createEl("ul");
			for (const warning of preview.warnings) {
				listEl.createEl("li", { text: warning });
			}
		}

		if (provider === GOOGLE_TRANSCRIBE_PROVIDER_ID && dialogCopy.retryOn503Option) {
			const retryOptionEl = contentEl.createDiv({ cls: "echo-notes-upload-confirm-retry-option" });
			const retryLabelEl = retryOptionEl.createEl("label", { cls: "echo-notes-upload-confirm-retry-label" });
			const checkbox = retryLabelEl.createEl("input", {
				type: "checkbox",
				cls: "echo-notes-upload-confirm-retry-checkbox",
				attr: { "data-google-503-retry-checkbox": "true" }
			});
			// Always default off and never persist to settings or subsequent files.
			checkbox.checked = false;
			this.retryOn503Checkbox = checkbox;
			const retryTextEl = retryLabelEl.createDiv({ cls: "echo-notes-upload-confirm-retry-text" });
			retryTextEl.createDiv({
				cls: "echo-notes-upload-confirm-retry-title",
				text: dialogCopy.retryOn503Option.label
			});
			retryTextEl.createDiv({
				cls: "echo-notes-upload-confirm-retry-desc",
				text: dialogCopy.retryOn503Option.description
			});
		}

		const actionsEl = contentEl.createDiv({ cls: "echo-notes-upload-confirm-actions" });
		if (provider === GOOGLE_TRANSCRIBE_PROVIDER_ID && dialogCopy.rememberChoiceOption) {
			const rememberOptionEl = actionsEl.createDiv({ cls: "echo-notes-upload-confirm-remember-option" });
			const rememberLabelEl = rememberOptionEl.createEl("label", { cls: "echo-notes-upload-confirm-remember-label" });
			const rememberCheckbox = rememberLabelEl.createEl("input", {
				type: "checkbox",
				cls: "echo-notes-upload-confirm-remember-checkbox",
				attr: { "data-google-remember-choice-checkbox": "true" }
			});
			// Always default off; completely independent from the per-file 503 retry option.
			rememberCheckbox.checked = false;
			this.rememberChoiceCheckbox = rememberCheckbox;
			const rememberTextEl = rememberLabelEl.createDiv({ cls: "echo-notes-upload-confirm-remember-text" });
			rememberTextEl.createDiv({
				cls: "echo-notes-upload-confirm-remember-title",
				text: dialogCopy.rememberChoiceOption.label
			});
			rememberTextEl.createDiv({
				cls: "echo-notes-upload-confirm-remember-desc",
				text: dialogCopy.rememberChoiceOption.description
			});
		}

		new Setting(actionsEl)
			.addButton((button) =>
				button
					.setButtonText(dialogCopy.cancelLabel)
					.onClick(() => {
						this.resolve(false);
					})
			)
			.addButton((button) =>
				button
					.setButtonText(dialogCopy.confirmLabel)
					.setCta()
					.onClick(() => {
						this.resolve(true);
					})
			);
	}

	onClose(): void {
		this.retryOn503Checkbox = null;
		this.rememberChoiceCheckbox = null;
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolved = true;
			this.onResolved({ confirmed: false, allowGoogle503Retry: false });
		}
	}

	private resolve(confirmed: boolean): void {
		if (this.resolved) {
			return;
		}

		const isGoogle = this.settings.offlineTranscription.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID;
		const allowGoogle503Retry =
			confirmed &&
			isGoogle &&
			this.retryOn503Checkbox?.checked === true;
		const rememberChoice =
			confirmed &&
			isGoogle &&
			this.rememberChoiceCheckbox?.checked === true;
		this.resolved = true;
		this.onResolved(
			rememberChoice
				? { confirmed, allowGoogle503Retry, rememberChoice: true }
				: { confirmed, allowGoogle503Retry }
		);
		this.close();
	}
}

class EchoNotesConfirmModal extends Modal {
	private readonly message: string;
	private readonly confirmLabel: string;
	private readonly onResolved: (confirmed: boolean) => void;
	private readonly warning: boolean;
	private resolved = false;

	constructor(
		app: App,
		title: string,
		message: string,
		confirmLabel: string,
		onResolved: (confirmed: boolean) => void,
		warning = false
	) {
		super(app);
		this.setTitle(title);
		this.message = message;
		this.confirmLabel = confirmLabel;
		this.onResolved = onResolved;
		this.warning = warning;
	}

	onOpen(): void {
		this.contentEl.createEl("p", { text: this.message });
		new Setting(this.contentEl)
			.addButton((button) => button.setButtonText("取消").onClick(() => this.resolve(false)))
			.addButton((button) => {
				button.setButtonText(this.confirmLabel);
				if (this.warning) button.buttonEl.addClass("mod-warning");
				else button.setCta();
				return button.onClick(() => this.resolve(true));
			});
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolved = true;
			this.onResolved(false);
		}
	}

	private resolve(confirmed: boolean): void {
		if (this.resolved) {
			return;
		}
		this.resolved = true;
		this.onResolved(confirmed);
		this.close();
	}
}

class AnalysisTemplatePickerModal extends Modal {
	private templates: AnalysisTemplateConfig[];
	private onSelect: (template: AnalysisTemplateConfig) => void;

	constructor(app: App, templates: AnalysisTemplateConfig[], onSelect: (template: AnalysisTemplateConfig) => void) {
		super(app);
		this.templates = templates;
		this.onSelect = onSelect;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("echo-notes-analysis-template-picker-modal");
		this.titleEl.setText("选择 AI 纪要模板");

		const groupsEl = contentEl.createDiv({ cls: "echo-notes-analysis-template-picker-groups" });
		for (const group of groupAnalysisTemplatesByCategory(this.templates)) {
			if (group.templates.length === 0) {
				continue;
			}

			const groupEl = groupsEl.createEl("section", {
				cls: "echo-notes-analysis-template-picker-group",
				attr: { "data-template-category": group.category.id }
			});
			groupEl.createEl("h3", {
				cls: "echo-notes-analysis-template-picker-group-title",
				text: group.category.label
			});
			const listEl = groupEl.createDiv({ cls: "echo-notes-analysis-template-picker-list" });
			for (const template of group.templates) {
				const itemEl = listEl.createEl("button", { cls: "echo-notes-analysis-template-picker-item" });
				itemEl.type = "button";
				itemEl.createDiv({ cls: "echo-notes-analysis-template-picker-title", text: template.name || template.id });
				itemEl.createDiv({
					cls: "echo-notes-analysis-template-picker-desc",
					text: template.description || template.recognitionKeywords.join("、") || template.id
				});
				itemEl.addEventListener("click", () => {
					this.onSelect(template);
					this.close();
				});
			}
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
