import type { TFile } from "obsidian";
import type { DiagnosticSink } from "../diagnostics/diagnostic-types";
import { getSanitizedErrorMessage, sanitizeSensitiveText } from "../security/redaction";
import {
	formatGoogleTranscribeControlledErrorMessage,
	formatGoogleTranscribeQualityWarning,
	formatGoogleTranscribeQualityWarnings,
	getGoogleTranscribeControlledErrorMessage,
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
	inferGoogleFailureKindFromCode,
	isControlledGoogleTranscribeErrorMessage,
	mergeGoogleTranscribeQualitySummaries,
	normalizeGoogleTranscribeBlockReason,
	normalizeGoogleTranscribeFinishReason,
	resolveGoogleSegmentRangeText,
	sanitizeGoogleTranscribeErrorDetails,
	sanitizeGoogleTranscribeQualitySummary,
	type GoogleTranscribeControlledBlockReason,
	type GoogleTranscribeControlledFinishReason,
	type GoogleTranscribeErrorDetails,
	type GoogleTranscribeFailureKind,
	type GoogleTranscribeQualitySummary,
	type GoogleTranscribeQualityWarningCode
} from "./gemini-transcribe-errors";

export {
	formatGoogleTranscribeControlledErrorMessage,
	formatGoogleTranscribeQualityWarning,
	formatGoogleTranscribeQualityWarnings,
	getGoogleTranscribeControlledErrorMessage,
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
	inferGoogleFailureKindFromCode,
	isControlledGoogleTranscribeErrorMessage,
	mergeGoogleTranscribeQualitySummaries,
	normalizeGoogleTranscribeBlockReason,
	normalizeGoogleTranscribeFinishReason,
	resolveGoogleSegmentRangeText,
	sanitizeGoogleTranscribeErrorDetails,
	sanitizeGoogleTranscribeQualitySummary,
	type GoogleTranscribeControlledBlockReason,
	type GoogleTranscribeControlledFinishReason,
	type GoogleTranscribeErrorDetails,
	type GoogleTranscribeFailureKind,
	type GoogleTranscribeQualitySummary,
	type GoogleTranscribeQualityWarningCode
};

export interface TranscriptionSegmentRange {
	index: number;
	total: number;
	startSeconds: number;
	endSeconds: number;
}

export interface TranscriptionSegment extends TranscriptionSegmentRange {
	text: string;
	traceId?: string;
	utterances?: TranscriptionUtterance[];
	/** Strictly sanitized controlled quality warning summary persisted with Google checkpoints. */
	googleQuality?: GoogleTranscribeQualitySummary;
}

export type LocalSpeakerNumber = 1 | 2 | 3 | 4;

/** Local diarization can mark uncertainty without inventing another speaker. */
export interface LocalSpeakerAttribution {
	kind: "identified" | "unassigned" | "overlap" | "boundary";
	speakers: LocalSpeakerNumber[];
}

export interface TranscriptionUtterance {
	localSpeaker?: LocalSpeakerAttribution;
	speakerId: string;
	text: string;
	startSeconds?: number;
	endSeconds?: number;
	words?: TranscriptionWord[];
}

export interface TranscriptionWord {
	text: string;
	startSeconds?: number;
	endSeconds?: number;
}

export type TranscriptionHotwordWeight = 1 | 2 | 3 | 4 | 5 | 50;

export interface TranscriptionHotword {
	id: string;
	text: string;
	weight: TranscriptionHotwordWeight;
}

export interface TranscriptionEnhancementSnapshot {
	hotwords: TranscriptionHotword[];
	contextText?: string;
	scopeIds: string[];
	memoryAssertionIds: string[];
	omittedHotwordCount: number;
	omittedContextCount: number;
	fingerprint: string;
}

export type RemoteTranscriptionTaskStatus = "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELED" | "UNKNOWN";

export interface RemoteTranscriptionTaskResume {
	taskId: string;
	origin?: string;
	status: RemoteTranscriptionTaskStatus;
	submittedAt: number;
	configurationFingerprint: string;
}

export type LocalTranscriptionPhase =
	| "creating" | "uploading" | "waiting" | "decoding" | "diarizing"
	| "transcribing" | "aligning" | "saving" | "canceling" | "canceled" | "cleanup-pending" | "pausing" | "paused" | "failed";

/** Safe recovery metadata only; never persist audio, credentials or raw responses. */
export interface LocalTranscriptionTaskResume {
	protocol: 1;
	origin: string;
	clientRequestId: string;
	jobId?: string;
	instanceId: string;
	sourcePath: string;
	sourceSize: number;
	sourceMtimeMs: number;
	sourceIdentity: string;
	model: string;
	language: string;
	configurationFingerprint: string;
	confirmedOffset: number;
	phase: LocalTranscriptionPhase;
	cancelRequested?: boolean;
	/** Only present on a negotiated, durable MOSS service. */
	recoveryId?: string;
	completedSegments?: number;
	totalSegments?: number;
	processedSeconds?: number;
	totalSeconds?: number;
}

export interface LocalTaskControlResult {
	confirmed: boolean;
	/** A verified new service instance makes the old task terminal. */
	expired?: boolean;
	task: LocalTranscriptionTaskResume;
}

export interface StreamingTranscriptionState {
	text: string;
	utterances?: TranscriptionUtterance[];
	provisionalText?: string;
	realtime?: boolean;
	connectionStatus?: string;
	processedSeconds: number;
	totalSeconds: number;
	traceId?: string;
}

export type TranscriptionProgress =
	| {
			type: "local-asr-progress";
			phase: LocalTranscriptionPhase;
			uploadedBytes?: number;
			totalBytes?: number;
			completedSegments?: number;
			totalSegments?: number;
			processedSeconds?: number;
			totalSeconds?: number;
	  }
	| {
			type: "long-audio-preparing";
			segments: TranscriptionSegment[];
	  }
	| {
			type: "long-audio-started";
			totalSegments: number;
			segments: TranscriptionSegment[];
	  }
	| {
			type: "segment-started";
			segment: TranscriptionSegmentRange;
			segments: TranscriptionSegment[];
	  }
	| {
			type: "segment-completed";
			segment: TranscriptionSegment;
			segments: TranscriptionSegment[];
	  }
	| {
			type: "segment-retrying";
			segment?: TranscriptionSegmentRange;
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			httpStatus?: number;
			retryAfterSeconds?: number;
			segments: TranscriptionSegment[];
	  }
	| {
			type: "segment-split";
			segment: TranscriptionSegmentRange;
			replacementSegments: TranscriptionSegmentRange[];
			totalSegments: number;
			segments: TranscriptionSegment[];
	  }
	| {
			type: "whole-audio-request-started";
			attempt: number;
			totalAttempts: number;
			audioBytes: number;
			durationSeconds?: number;
	  }
	| {
			type: "streaming-result";
			text: StreamingTranscriptionState["text"];
			utterances?: StreamingTranscriptionState["utterances"];
			processedSeconds: StreamingTranscriptionState["processedSeconds"];
			totalSeconds: StreamingTranscriptionState["totalSeconds"];
			traceId?: StreamingTranscriptionState["traceId"];
	  }
	| {
			type: "filetrans-upload-started";
			audioBytes: number;
			convertedToMono: boolean;
	  }
	| {
			type: "filetrans-upload-completed";
			audioBytes: number;
	  }
	| {
			type: "filetrans-task-submitted";
			task: RemoteTranscriptionTaskResume;
			traceId?: string;
	  }
	| {
			type: "filetrans-task-status";
			task: RemoteTranscriptionTaskResume;
			traceId?: string;
			pollDelayMs: number;
	  }
	| {
			type: "filetrans-result-downloading";
			task: RemoteTranscriptionTaskResume;
	  };

export interface TranscriptionInput {
	/** Revalidate the original audio, settings and personal credential at each network boundary. */
	assertMeetingSenseCurrent?: () => void;
	beforeMeetingSenseUpload?: () => Promise<void>;
	/** Revalidate file identity, privacy, settings, key snapshot, cancellation and plugin lifecycle around every Google request. */
	assertGeminiCurrent?: () => Promise<void>;
	/** Per-file in-memory consent from upload confirmation modal to retry explicit HTTP 503 up to 2 extra times; never persisted. */
	allowGoogle503Retry?: boolean;
	/** Per-batch consent remains in memory and is rechecked immediately before every POST. */
	siliconFlowBilling?: import("./siliconflow-billing").SiliconFlowUploadGuard;
	audioFile: TFile;
	/** 同一会话双路识别共享已读取的音频字节；不得持久化。 */
	preparedAudio?: ArrayBuffer;
	sourceNote?: TFile;
	language?: string;
	resumeSegments?: TranscriptionSegment[];
	resumeRemoteTask?: RemoteTranscriptionTaskResume;
	resumeLocalTask?: LocalTranscriptionTaskResume;
	/** Must be awaited before creating a job and after every acknowledged mutation. */
	onLocalCheckpoint?: (task: LocalTranscriptionTaskResume) => Promise<void> | void;
	enhancement?: TranscriptionEnhancementSnapshot;
	configurationFingerprint?: string;
	signal?: AbortSignal;
	onProgress?: (progress: TranscriptionProgress) => Promise<void> | void;
	diagnostics?: DiagnosticSink;
}

export interface TranscriptionResult {
	qualityWarnings?: string[];
	/** Strictly sanitized controlled quality warning summary for Google transcription. */
	googleQuality?: GoogleTranscribeQualitySummary;
	localTask?: LocalTranscriptionTaskResume;
	text: string;
	provider: string;
	model: string;
	traceId?: string;
	segments?: TranscriptionSegment[];
	utterances?: TranscriptionUtterance[];
	raw?: unknown;
	configurationFingerprint?: string;
}

export interface TranscriptionProvider {
	id: string;
	name: string;
	transcribe(input: TranscriptionInput): Promise<TranscriptionResult>;
	pauseLocalTask?(task: LocalTranscriptionTaskResume): Promise<LocalTaskControlResult>;
	cancelLocalTask?(task: LocalTranscriptionTaskResume): Promise<LocalTaskControlResult>;
	/** Call only after the successful transcript has been durably saved. */
	acknowledgeLocalResult?(task: LocalTranscriptionTaskResume): Promise<LocalTaskControlResult>;
}

export type TranscriptionErrorCode =
	| "cancelled"
	| "local_paused"
	| "local_task_expired"
	| "local_configuration_changed"
	| "source_changed"
	| "result_unknown"
	| "missing_api_key"
	| "unsupported_audio"
	| "unsupported_format"
	| "file_too_large"
	| "audio_decode_error"
	| "authentication_failed"
	| "free_tier_verification_required"
	| "region_unavailable"
	| "rate_limited"
	| "quota_exceeded"
	| "invalid_model"
	| "api_error"
	| "invalid_response"
	| "network_error";

export interface TranscriptionErrorOptions {
	stopBatch?: boolean;
	googleDetails?: GoogleTranscribeErrorDetails;
}

export class TranscriptionError extends Error {
	code: TranscriptionErrorCode;
	traceId?: string;
	httpStatus?: number;
	stopBatch?: boolean;
	googleDetails?: GoogleTranscribeErrorDetails;

	constructor(
		code: TranscriptionErrorCode,
		message: string,
		traceId?: string,
		httpStatus?: number,
		options?: TranscriptionErrorOptions
	) {
		super(sanitizeSensitiveText(message));
		this.name = "TranscriptionError";
		this.code = code;
		this.traceId = traceId;
		this.httpStatus = httpStatus;
		this.stopBatch = options?.stopBatch;
		this.googleDetails = sanitizeGoogleTranscribeErrorDetails(options?.googleDetails);
	}
}

export function createHttpTranscriptionError(
	providerName: string,
	status: number,
	responseText: string,
	traceId?: string
): TranscriptionError {
	const code = classifyHttpTranscriptionError(status, responseText);
	const sanitizedResponse = sanitizeSensitiveText(responseText || "No response body.");
	return new TranscriptionError(
		code,
		`${providerName} API 请求失败：HTTP ${status} ${sanitizedResponse}`,
		traceId,
		status
	);
}

export function createNetworkTranscriptionError(providerName: string, error: unknown): TranscriptionError {
	return new TranscriptionError("network_error", `${providerName} API 调用失败：${getSanitizedErrorMessage(error)}`);
}

export function classifyHttpTranscriptionError(status: number, responseText: string): TranscriptionErrorCode {
	const normalized = responseText.toLowerCase();

	if (status === 401 || status === 403) {
		return "authentication_failed";
	}

	if (status === 413) {
		return "file_too_large";
	}

	if (status === 429) {
		return "rate_limited";
	}

	if (status === 402 || /quota|insufficient_quota|billing|credit|balance/.test(normalized)) {
		return "quota_exceeded";
	}

	if (/invalid[_ -]?model|model_not_found|model not found|no such model|model .*does not exist/.test(normalized)) {
		return "invalid_model";
	}

	return "api_error";
}

/** Batch stop-on-limit protection applies exclusively to google-transcribe; never alter other providers. */
export function shouldStopBatchOnTranscriptionError(provider: string | undefined, error: unknown): boolean {
	if (provider !== "google-transcribe" || !(error instanceof TranscriptionError)) {
		return false;
	}

	return (
		error.stopBatch === true ||
		error.code === "rate_limited" ||
		error.code === "quota_exceeded" ||
		error.code === "free_tier_verification_required" ||
		error.code === "region_unavailable"
	);
}

export function shouldWriteFailedTranscript(error: unknown): boolean {
	if (!(error instanceof TranscriptionError)) {
		return true;
	}

	return (
		error.code === "audio_decode_error" ||
		error.code === "file_too_large" ||
		(error.code === "unsupported_format" && error.httpStatus === 415 && Boolean(error.googleDetails)) ||
		error.code === "authentication_failed" ||
		error.code === "free_tier_verification_required" ||
		error.code === "region_unavailable" ||
		error.code === "rate_limited" ||
		error.code === "quota_exceeded" ||
		error.code === "invalid_model" ||
		error.code === "api_error" ||
		error.code === "invalid_response" ||
		error.code === "network_error"
	);
}
