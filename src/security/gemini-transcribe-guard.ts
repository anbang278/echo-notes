import type { App, TFile } from "obsidian";
import {
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
	GOOGLE_TRANSCRIBE_LANGUAGES,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	isGoogleTranscribeModelId,
	type GoogleTranscribeLanguage
} from "../providers/gemini-model-catalog";
import {
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	TranscriptionError
} from "../providers/transcription-provider";
import type {
	CopyLanguage,
	EchoNotesSettings
} from "../settings/settings";

type OfflineConfig = EchoNotesSettings["offlineTranscription"];

const ALLOWED_LANGUAGES = new Set<string>(GOOGLE_TRANSCRIBE_LANGUAGES);

export function isGoogleTranscribeProvider(provider: string | undefined): boolean {
	return provider === GOOGLE_TRANSCRIBE_PROVIDER_ID;
}

export function isValidGoogleTranscribeLanguage(language: string): language is GoogleTranscribeLanguage {
	return ALLOWED_LANGUAGES.has(language);
}

export function isValidGoogleTranscribeConfig(config: Pick<OfflineConfig, "provider" | "baseUrl" | "model" | "language">): boolean {
	return (
		config.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID &&
		config.baseUrl === GOOGLE_TRANSCRIBE_BASE_URL &&
		isGoogleTranscribeModelId(config.model) &&
		isValidGoogleTranscribeLanguage(config.language)
	);
}

/**
 * Google AI Studio (by default before an explicit local Vault opt-out) and MeetingSense
 * require manual upload confirmation regardless of the global confirmBeforeTranscription toggle.
 */
export function requiresPerFileUploadConfirmation(
	provider: string,
	confirmBeforeTranscription: boolean
): boolean {
	if (provider === GOOGLE_TRANSCRIBE_PROVIDER_ID || provider === "meetingsense") {
		return true;
	}
	return confirmBeforeTranscription;
}

export const GOOGLE_TRANSCRIBE_GUARD_NOTICES = {
	unsupportedCrossProviderMode: "Google AI Studio 转写不支持跨服务恢复或双模型辅助转写，请从原笔记手动发起。",
	pendingOrChangedInFlight: "此录音当前存在尚未确认或配置已变化的 Google 转写请求，请先完成或重新发起。",
	sourceNoteMissingOrMoved: "来源笔记已移动或删除，未向 Google 上传音频。",
	sourceNotePrivate: "来源笔记包含私密标记，已阻止向 Google 上传音频。",
	sourceLinkRemoved: "来源笔记中的录音引用已移除或变化，未向 Google 上传音频。",
	sourceNoteUnverifiable: "来源笔记缺失或无法核对，未向 Google 上传音频。",
	transcriptMetadataCorrupt: "既有转写稿元数据损坏，无法核对来源隐私，未向 Google 上传音频。",
	declaredSourceMissing: "既有转写稿关联的来源笔记已不存在或无法核对，已阻止向 Google 上传音频。",
	declaredSourcePrivate: "关联来源笔记包含私密标记，已阻止向 Google 上传音频。",
	declaredSourceLinkRemoved: "关联来源笔记已移除该音频引用，已阻止向 Google 上传音频。",
	vaultReferencingNotePrivate: "Vault 中引用该音频的来源笔记包含私密标记，已阻止向 Google 上传音频。",
	sourceVerificationFailed: "来源核验未通过，未向 Google 上传音频。",
	sourceGenericBlocked: "来源笔记为私密、已变化或无法核对，未向 Google 上传音频。",
	invalidConfig: "Google AI Studio 转写配置无效（仅支持官方地址、gemini-transcribe-1 / gemini-3.5-transcribe 与 auto/zh/en），未上传音频。",
	configChangedAfterConfirm: "Google 转写配置、模型、语言或 API Key 已变化，已取消本次上传。",
	guardChangedAfterConfirm: "音频文件、来源隐私、模型、语言或 Google 凭据在确认后发生变化，已中止上传。",
	crossProviderRetryBlocked: "原任务与当前 Google AI Studio 服务或模型配置不匹配，已阻止跨服务或跨模型静默重定向。请切回原配置后重试，或从原笔记重新发起转写。"
} as const;

export function getGoogleTranscribeAutoSkipMessage(copyLanguage: CopyLanguage = "zh"): string {
	return copyLanguage === "en"
		? "Google AI Studio does not allow background automatic upload. Please trigger transcription manually (Transcribe selected audio, Transcribe all audio in current note, or Check & complete recordings)."
		: "Google AI Studio 不支持后台自动上传，已跳过自动转写。请手动执行「转写选中音频」、「转写当前笔记全部音频」或「检查并补全本篇录音」后再上传。";
}

export interface GoogleRetryGuardInput {
	previousTaskProvider?: string;
	previousTaskModel?: string;
	existingTranscriptProvider?: string;
	existingTranscriptModel?: string;
	hasPreviousTask: boolean;
	previousTaskCurrent: boolean;
	currentConfig: Pick<OfflineConfig, "provider" | "baseUrl" | "model" | "language">;
	hasResumeRemoteTask?: boolean;
	hasResumeLocalTask?: boolean;
}

/** Prevent cross-provider or silent cross-model task redirection into or out of Google AI Studio. */
export function canRetryWithGoogleGuard(input: GoogleRetryGuardInput): boolean {
	const previousIsGoogle = input.previousTaskProvider === GOOGLE_TRANSCRIBE_PROVIDER_ID;
	const currentIsGoogle = input.currentConfig.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID;
	if (!previousIsGoogle && !currentIsGoogle) {
		return true;
	}
	if (input.hasResumeRemoteTask || input.hasResumeLocalTask) {
		return false;
	}
	if (!currentIsGoogle || !isValidGoogleTranscribeConfig(input.currentConfig)) {
		return false;
	}
	if (input.hasPreviousTask) {
		if (!previousIsGoogle || !input.previousTaskCurrent) {
			return false;
		}
		// Legacy 0.6.4 tasks without an explicit model field strictly map to gemini-transcribe-1;
		// never silently redirect them to gemini-3.5-transcribe.
		const effectivePreviousModel = input.previousTaskModel?.trim() || GOOGLE_TRANSCRIBE_DEFAULT_MODEL;
		if (effectivePreviousModel !== input.currentConfig.model) {
			return false;
		}
		return true;
	}
	// Without an active task record, only resume an existing incomplete Google transcript for the matching model.
	if (input.existingTranscriptProvider !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
		return false;
	}
	const effectiveExistingModel = input.existingTranscriptModel?.trim() || GOOGLE_TRANSCRIBE_DEFAULT_MODEL;
	if (effectiveExistingModel !== input.currentConfig.model) {
		return false;
	}
	return true;
}

export interface GeminiApprovedAnalysisSnapshot {
	enabled: boolean;
	provider: string;
	baseUrl: string;
	model: string;
}

export interface GeminiAnalysisApprovalCheck {
	allowed: boolean;
	reason?: "analysis-enabled-after-confirm" | "analysis-target-changed";
}

function normalizeAnalysisSnapshot(snapshot: GeminiApprovedAnalysisSnapshot): GeminiApprovedAnalysisSnapshot {
	return {
		enabled: Boolean(snapshot.enabled),
		provider: snapshot.provider.trim(),
		baseUrl: snapshot.baseUrl.trim().replace(/\/+$/, ""),
		model: snapshot.model.trim()
	};
}

export function areGeminiAnalysisSnapshotsEqual(
	left: GeminiApprovedAnalysisSnapshot,
	right: GeminiApprovedAnalysisSnapshot
): boolean {
	const a = normalizeAnalysisSnapshot(left);
	const b = normalizeAnalysisSnapshot(right);
	if (a.enabled !== b.enabled) {
		return false;
	}
	if (!a.enabled) {
		return true;
	}
	return a.provider === b.provider && a.baseUrl === b.baseUrl && a.model === b.model;
}

export interface CaptureGeminiRequestInput {
	app: Pick<App, "vault">;
	audio: TFile;
	config: OfflineConfig;
	getCurrentConfig: () => OfflineConfig;
	getCurrentApiKey: () => string;
	getCurrentAnalysisConfig?: () => GeminiApprovedAnalysisSnapshot;
	isUnloading: () => boolean;
	checkSource: () => Promise<boolean>;
}

export interface GeminiTranscribeRequest {
	readonly path: string;
	readonly size: number;
	readonly mtime: number;
	readonly baseUrl: string;
	readonly model: string;
	readonly language: string;
	readonly hasApiKey: boolean;
	markConfirmed: (approvedAnalysis?: GeminiApprovedAnalysisSnapshot, allowRetryOn503?: boolean) => void;
	isConfirmed: () => boolean;
	isRetryOn503Allowed: () => boolean;
	bindSignal: (signal: AbortSignal) => void;
	isCurrentSync: () => boolean;
	assertCurrentSync: () => void;
	assertCurrent: () => Promise<void>;
	isApprovedAnalysisTargetCurrent: () => GeminiAnalysisApprovalCheck;
}

/**
 * Snapshot audio identity, validated Google config, API key, and approved analysis target before confirmation.
 * Every chunk upload, response writeback, and TranscriptService commit gate re-runs the guard so any change
 * (model, language, key, provider, file, privacy, cancel, or unload) stops before writing or sending.
 */
export function captureGeminiTranscribeRequest(input: CaptureGeminiRequestInput): GeminiTranscribeRequest {
	const {
		app,
		audio,
		config,
		getCurrentConfig,
		getCurrentApiKey,
		getCurrentAnalysisConfig,
		isUnloading,
		checkSource
	} = input;
	const { path, stat: { size, mtime } } = audio;
	const baseUrl = config.baseUrl;
	const model = config.model;
	const language = config.language;
	const keySnapshot = getCurrentApiKey().trim();
	let confirmed = false;
	let retryOn503Allowed = false;
	let approvedAnalysis: GeminiApprovedAnalysisSnapshot | null = null;
	let boundSignal: AbortSignal | undefined;

	const matchesConfigAndKey = (): boolean => {
		const next = getCurrentConfig();
		return (
			isValidGoogleTranscribeConfig(config) &&
			isValidGoogleTranscribeConfig(next) &&
			next.baseUrl === baseUrl &&
			next.model === model &&
			next.language === language &&
			keySnapshot.length > 0 &&
			getCurrentApiKey().trim() === keySnapshot
		);
	};

	const matchesAudioFile = (): boolean => {
		return (
			audio.path === path &&
			audio.stat.size === size &&
			audio.stat.mtime === mtime &&
			app.vault.getAbstractFileByPath(path) === audio
		);
	};

	const isCurrentSync = (): boolean => {
		return (
			!isUnloading() &&
			!boundSignal?.aborted &&
			matchesConfigAndKey() &&
			matchesAudioFile()
		);
	};

	const assertCurrentSync = (): void => {
		if (isUnloading()) {
			throw new TranscriptionError("cancelled", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.cancelled);
		}
		if (boundSignal?.aborted) {
			throw new TranscriptionError("cancelled", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.cancelled);
		}
		if (!confirmed) {
			throw new TranscriptionError("local_configuration_changed", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.local_configuration_changed);
		}
		if (!isValidGoogleTranscribeConfig(config)) {
			throw new TranscriptionError("local_configuration_changed", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.local_configuration_changed);
		}
		if (!matchesConfigAndKey()) {
			throw new TranscriptionError("local_configuration_changed", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.local_configuration_changed);
		}
		if (!matchesAudioFile()) {
			throw new TranscriptionError("source_changed", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.source_changed);
		}
	};

	const assertCurrent = async (): Promise<void> => {
		assertCurrentSync();
		let sourceAllowed: boolean;
		try {
			sourceAllowed = await checkSource();
		} catch {
			sourceAllowed = false;
		}
		if (!sourceAllowed) {
			throw new TranscriptionError("source_changed", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.source_changed);
		}
		// Re-check synchronous invariants after the async source read.
		assertCurrentSync();
	};

	const isApprovedAnalysisTargetCurrent = (): GeminiAnalysisApprovalCheck => {
		if (!getCurrentAnalysisConfig) {
			return { allowed: true };
		}
		const current = normalizeAnalysisSnapshot(getCurrentAnalysisConfig());
		if (!current.enabled) {
			return { allowed: false };
		}
		if (!confirmed || !approvedAnalysis) {
			return { allowed: false, reason: "analysis-enabled-after-confirm" };
		}
		if (!approvedAnalysis.enabled) {
			return { allowed: false, reason: "analysis-enabled-after-confirm" };
		}
		if (
			current.provider !== approvedAnalysis.provider ||
			current.baseUrl !== approvedAnalysis.baseUrl ||
			current.model !== approvedAnalysis.model
		) {
			return { allowed: false, reason: "analysis-target-changed" };
		}
		return { allowed: true };
	};

	return {
		path,
		size,
		mtime,
		baseUrl,
		model,
		language,
		hasApiKey: keySnapshot.length > 0,
		markConfirmed: (snapshot?: GeminiApprovedAnalysisSnapshot, allowRetryOn503 = false) => {
			confirmed = true;
			retryOn503Allowed = allowRetryOn503 === true;
			approvedAnalysis = snapshot
				? normalizeAnalysisSnapshot(snapshot)
				: getCurrentAnalysisConfig
					? normalizeAnalysisSnapshot(getCurrentAnalysisConfig())
					: null;
		},
		isConfirmed: () => confirmed,
		isRetryOn503Allowed: () => confirmed && retryOn503Allowed,
		bindSignal: (signal: AbortSignal) => {
			boundSignal = signal;
		},
		isCurrentSync,
		assertCurrentSync,
		assertCurrent,
		isApprovedAnalysisTargetCurrent
	};
}
