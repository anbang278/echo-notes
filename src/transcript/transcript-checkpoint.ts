import type { TFile } from "obsidian";
import {
	getGoogleTranscribeModelPolicy,
	GOOGLE_TRANSCRIBE_35_MODEL_ID,
	GOOGLE_TRANSCRIBE_CONSERVATIVE_DIRECT_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_SPEAKERS,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS
} from "../providers/gemini-model-catalog";
import {
	mergeGoogleTranscribeQualitySummaries,
	sanitizeGoogleTranscribeQualitySummary,
	type TranscriptionSegment,
	type TranscriptionUtterance
} from "../providers/transcription-provider";
import type { TranscriptionConfig } from "../settings/settings";
import { createSourceAudioMetadata, type SourceAudioMetadata } from "./transcript-source-metadata";

export const TRANSCRIPTION_CHECKPOINT_SCHEMA_VERSION = 1;
export const TRANSCRIPTION_SEGMENTATION_VERSION = 1;
export const TRANSCRIPTION_CHECKPOINT_START = "%% echo-notes-checkpoint:start";
export const TRANSCRIPTION_CHECKPOINT_END = "echo-notes-checkpoint:end %%";

const MAX_CHECKPOINT_SEGMENTS = 1000;
const RANGE_TOLERANCE_SECONDS = 0.001;

export interface TranscriptionCheckpointIdentity {
	sourceAudio: SourceAudioMetadata;
	provider: string;
	model: string;
	configurationFingerprint: string;
}

export interface TranscriptionCheckpoint extends TranscriptionCheckpointIdentity {
	schemaVersion: number;
	segmentationVersion: number;
	updatedAt: string;
	segments: TranscriptionSegment[];
}

export function createTranscriptionCheckpointIdentity(
	audioFile: TFile,
	config: TranscriptionConfig,
	providerRevision?: string
): TranscriptionCheckpointIdentity {
	return {
		sourceAudio: createSourceAudioMetadata(audioFile),
		provider: config.provider,
		model: config.model,
		configurationFingerprint: createTranscriptionConfigurationFingerprint(config, providerRevision)
	};
}

export function createTranscriptionConfigurationFingerprint(
	config: TranscriptionConfig,
	providerRevision?: string
): string {
	const enhancementFingerprint = config.provider === "meetingsense" ? undefined : providerRevision;
	const googlePolicy =
		config.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID
			? getGoogleTranscribeModelPolicy(config.model.trim())
			: undefined;
	return createStableFingerprint(JSON.stringify({
		segmentationVersion: TRANSCRIPTION_SEGMENTATION_VERSION,
		provider: config.provider,
		baseUrl: config.baseUrl.trim().replace(/\/+$/, ""),
		model: config.model.trim(),
		language: config.language.trim(),
		// A random SecretStorage revision identifies a binding, never a hash of the API key.
		credentialRevision: config.provider === "meetingsense" ? providerRevision : undefined,
		aliyunFiletrans: config.aliyunFiletrans
			? {
				diarizationEnabled: config.aliyunFiletrans.diarizationEnabled,
				speakerCount: config.aliyunFiletrans.speakerCount,
				hotwordEnhancementEnabled: config.aliyunFiletrans.hotwordEnhancementEnabled,
				contextEnhancementEnabled: config.aliyunFiletrans.contextEnhancementEnabled,
				enhancementFingerprint
			}
			: undefined,
		localEnhancement: config.provider === "local-openai-compatible" &&
			(config.localEnhancement?.hotwordEnhancementEnabled || config.localEnhancement?.contextEnhancementEnabled)
			? { ...config.localEnhancement, enhancementFingerprint } : undefined,
		googleTranscribe: config.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID
			? googlePolicy
				? {
					maxSegmentSeconds: googlePolicy.directMaxDurationSeconds,
					softTargetSegmentSeconds: googlePolicy.targetSegmentSeconds,
					localChunkMaxSegmentSeconds: googlePolicy.maxSegmentSeconds,
					localChunkMaxRequestJsonBytes: googlePolicy.maxLocalSegmentJsonBytes,
					maxSpeakers: googlePolicy.maxSpeakers,
					mode: "VERBATIM",
					diarization: true,
					wordTimestamp: true
				}
				: { unsupportedModel: true }
			: undefined
	}));
}

/**
 * Legacy 0.6.4 fingerprint strictly scoped to google-transcribe + gemini-transcribe-1.
 * Never returns a fingerprint for gemini-3.5-transcribe or any other provider/model so
 * cross-model checkpoint reuse is impossible.
 */
export function createLegacyGoogle064ConfigurationFingerprint(config: TranscriptionConfig): string | null {
	if (config.provider !== GOOGLE_TRANSCRIBE_PROVIDER_ID || config.model.trim() !== GOOGLE_TRANSCRIBE_DEFAULT_MODEL) {
		return null;
	}
	return createStableFingerprint(JSON.stringify({
		segmentationVersion: TRANSCRIPTION_SEGMENTATION_VERSION,
		provider: config.provider,
		baseUrl: config.baseUrl.trim().replace(/\/+$/, ""),
		model: config.model.trim(),
		language: config.language.trim(),
		credentialRevision: undefined,
		aliyunFiletrans: config.aliyunFiletrans
			? {
				diarizationEnabled: config.aliyunFiletrans.diarizationEnabled,
				speakerCount: config.aliyunFiletrans.speakerCount,
				hotwordEnhancementEnabled: config.aliyunFiletrans.hotwordEnhancementEnabled,
				contextEnhancementEnabled: config.aliyunFiletrans.contextEnhancementEnabled,
				enhancementFingerprint: undefined
			}
			: undefined,
		localEnhancement: undefined,
		googleTranscribe: { maxSegmentSeconds: 900, maxSpeakers: 8, mode: "VERBATIM", diarization: true, wordTimestamp: true }
	}));
}

/**
 * Legacy 0.6.7 fingerprint strictly scoped to google-transcribe + gemini-3.5-transcribe
 * (which previously used the uniform 900s / 300s / 360s / <16 MB strategy).
 * Never matches gemini-transcribe-1 or any other provider/model.
 */
export function createLegacyGoogle067ConfigurationFingerprint(config: TranscriptionConfig): string | null {
	if (config.provider !== GOOGLE_TRANSCRIBE_PROVIDER_ID || config.model.trim() !== GOOGLE_TRANSCRIBE_35_MODEL_ID) {
		return null;
	}
	return createStableFingerprint(JSON.stringify({
		segmentationVersion: TRANSCRIPTION_SEGMENTATION_VERSION,
		provider: config.provider,
		baseUrl: config.baseUrl.trim().replace(/\/+$/, ""),
		model: config.model.trim(),
		language: config.language.trim(),
		credentialRevision: undefined,
		aliyunFiletrans: config.aliyunFiletrans
			? {
				diarizationEnabled: config.aliyunFiletrans.diarizationEnabled,
				speakerCount: config.aliyunFiletrans.speakerCount,
				hotwordEnhancementEnabled: config.aliyunFiletrans.hotwordEnhancementEnabled,
				contextEnhancementEnabled: config.aliyunFiletrans.contextEnhancementEnabled,
				enhancementFingerprint: undefined
			}
			: undefined,
		localEnhancement: undefined,
		googleTranscribe: {
			maxSegmentSeconds: GOOGLE_TRANSCRIBE_CONSERVATIVE_DIRECT_MAX_SEGMENT_SECONDS,
			softTargetSegmentSeconds: GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
			localChunkMaxSegmentSeconds: GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
			localChunkMaxRequestJsonBytes: GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
			maxSpeakers: GOOGLE_TRANSCRIBE_MAX_SPEAKERS,
			mode: "VERBATIM",
			diarization: true,
			wordTimestamp: true
		}
	}));
}

/**
 * Resolve all strictly model-scoped legacy Google fingerprints for checkpoint resumption:
 * - gemini-transcribe-1: legacy 0.6.4 (current 0.6.8 fingerprint stays identical to 0.6.7)
 * - gemini-3.5-transcribe: legacy 0.6.7 (900s/300s/360s/16MB -> 1800s/600s/720s/32MB)
 * Never returns cross-model or unknown-model fingerprints.
 */
export function createLegacyGoogleConfigurationFingerprints(config: TranscriptionConfig): string[] {
	if (config.provider !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
		return [];
	}
	const fingerprints: string[] = [];
	const legacy064 = createLegacyGoogle064ConfigurationFingerprint(config);
	if (legacy064) {
		fingerprints.push(legacy064);
	}
	const legacy067 = createLegacyGoogle067ConfigurationFingerprint(config);
	if (legacy067) {
		fingerprints.push(legacy067);
	}
	return fingerprints;
}

export function createTranscriptionCheckpoint(
	identity: TranscriptionCheckpointIdentity,
	segments: readonly TranscriptionSegment[],
	updatedAt = new Date().toISOString()
): TranscriptionCheckpoint {
	const isGoogle = identity.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID;
	return {
		schemaVersion: TRANSCRIPTION_CHECKPOINT_SCHEMA_VERSION,
		segmentationVersion: TRANSCRIPTION_SEGMENTATION_VERSION,
		...identity,
		updatedAt,
		segments: segments.map((segment) => cloneSegment(segment, isGoogle))
	};
}

export function renderTranscriptionCheckpoint(checkpoint: TranscriptionCheckpoint): string {
	const json = JSON.stringify(checkpoint, null, 2).replace(/%%/g, "%\\u0025");
	return [TRANSCRIPTION_CHECKPOINT_START, json, TRANSCRIPTION_CHECKPOINT_END].join("\n");
}

export function readResumableTranscriptionSegments(
	content: string,
	expected: TranscriptionCheckpointIdentity,
	legacyConfigurationFingerprints?: readonly string[]
): TranscriptionSegment[] {
	const checkpoint = parseTranscriptionCheckpoint(content);
	if (!checkpoint) {
		return [];
	}
	const isGoogle = checkpoint.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID;
	if (matchesIdentity(checkpoint, expected)) {
		return isContinuousSegmentPrefix(checkpoint.segments)
			? checkpoint.segments.map((segment) => cloneSegment(segment, isGoogle))
			: [];
	}
	if (
		legacyConfigurationFingerprints &&
		legacyConfigurationFingerprints.length > 0 &&
		matchesBaseIdentity(checkpoint, expected) &&
		legacyConfigurationFingerprints.includes(checkpoint.configurationFingerprint)
	) {
		return isContinuousSegmentPrefix(checkpoint.segments)
			? checkpoint.segments.map((segment) => cloneSegment(segment, isGoogle))
			: [];
	}
	return [];
}

export function parseTranscriptionCheckpoint(content: string): TranscriptionCheckpoint | null {
	const startIndex = content.indexOf(TRANSCRIPTION_CHECKPOINT_START);
	const endIndex = content.indexOf(
		TRANSCRIPTION_CHECKPOINT_END,
		startIndex + TRANSCRIPTION_CHECKPOINT_START.length
	);
	if (startIndex === -1 || endIndex === -1) {
		return null;
	}
	const json = content.slice(startIndex + TRANSCRIPTION_CHECKPOINT_START.length, endIndex).trim();
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		return null;
	}
	return parseCheckpoint(value);
}

function parseCheckpoint(value: unknown): TranscriptionCheckpoint | null {
	if (
		!isRecord(value) ||
		value.schemaVersion !== TRANSCRIPTION_CHECKPOINT_SCHEMA_VERSION ||
		value.segmentationVersion !== TRANSCRIPTION_SEGMENTATION_VERSION ||
		!isRecord(value.sourceAudio) ||
		typeof value.sourceAudio.path !== "string" ||
		!isNonNegativeNumber(value.sourceAudio.size) ||
		!isNonNegativeNumber(value.sourceAudio.mtime) ||
		typeof value.provider !== "string" ||
		typeof value.model !== "string" ||
		typeof value.configurationFingerprint !== "string" ||
		typeof value.updatedAt !== "string" ||
		!Array.isArray(value.segments) ||
		value.segments.length > MAX_CHECKPOINT_SEGMENTS
	) {
		return null;
	}
	const isGoogle = value.provider === GOOGLE_TRANSCRIBE_PROVIDER_ID;
	const segments = value.segments.map((segment) => parseSegment(segment, isGoogle));
	if (segments.some((segment) => segment === null)) {
		return null;
	}
	return {
		schemaVersion: TRANSCRIPTION_CHECKPOINT_SCHEMA_VERSION,
		segmentationVersion: TRANSCRIPTION_SEGMENTATION_VERSION,
		sourceAudio: {
			path: value.sourceAudio.path,
			size: value.sourceAudio.size,
			mtime: value.sourceAudio.mtime
		},
		provider: value.provider,
		model: value.model,
		configurationFingerprint: value.configurationFingerprint,
		updatedAt: value.updatedAt,
		segments: segments as TranscriptionSegment[]
	};
}

function parseSegment(value: unknown, isGoogle: boolean): TranscriptionSegment | null {
	if (
		!isRecord(value) ||
		!isPositiveInteger(value.index) ||
		!isPositiveInteger(value.total) ||
		!isNonNegativeNumber(value.startSeconds) ||
		!isNonNegativeNumber(value.endSeconds) ||
		value.endSeconds <= value.startSeconds ||
		typeof value.text !== "string"
	) {
		return null;
	}
	let utterances: TranscriptionUtterance[] | undefined;
	let degradedTimestampCount = 0;
	if (value.utterances !== undefined) {
		if (!Array.isArray(value.utterances)) {
			return null;
		}
		const parsedUtterances: TranscriptionUtterance[] = [];
		for (const rawUtterance of value.utterances) {
			const parsed = parseUtterance(rawUtterance, isGoogle);
			if (parsed === null) {
				return null;
			}
			if (parsed.timestampDegraded) {
				degradedTimestampCount += 1;
			}
			parsedUtterances.push(parsed.utterance);
		}
		utterances = parsedUtterances;
	}
	const storedGoogleQuality = isGoogle ? sanitizeGoogleTranscribeQualitySummary(value.googleQuality) : undefined;
	const googleQuality = isGoogle
		? mergeSingleSegmentGoogleQuality(storedGoogleQuality, degradedTimestampCount)
		: undefined;
	return {
		index: value.index,
		total: value.total,
		startSeconds: value.startSeconds,
		endSeconds: value.endSeconds,
		text: value.text,
		traceId: typeof value.traceId === "string" ? value.traceId : undefined,
		utterances,
		...(googleQuality ? { googleQuality } : {})
	};
}

function parseUtterance(value: unknown, isGoogle: boolean): { utterance: TranscriptionUtterance; timestampDegraded: boolean } | null {
	if (
		!isRecord(value) ||
		typeof value.speakerId !== "string" ||
		typeof value.text !== "string"
	) {
		return null;
	}
	if (!isGoogle) {
		if (
			(value.startSeconds !== undefined && !isNonNegativeNumber(value.startSeconds)) ||
			(value.endSeconds !== undefined && !isNonNegativeNumber(value.endSeconds))
		) {
			return null;
		}
		return {
			utterance: {
				speakerId: value.speakerId,
				text: value.text,
				startSeconds: typeof value.startSeconds === "number" ? value.startSeconds : undefined,
				endSeconds: typeof value.endSeconds === "number" ? value.endSeconds : undefined
			},
			timestampDegraded: false
		};
	}
	const rawStart = value.startSeconds;
	const rawEnd = value.endSeconds;
	const hasAnyTime = rawStart !== undefined || rawEnd !== undefined;
	const startSeconds = isNonNegativeNumber(rawStart) ? rawStart : undefined;
	const endSeconds = isNonNegativeNumber(rawEnd) ? rawEnd : undefined;
	const hasValidRange = startSeconds !== undefined && endSeconds !== undefined && endSeconds >= startSeconds;
	return {
		utterance: {
			speakerId: value.speakerId,
			text: value.text,
			...(hasValidRange ? { startSeconds, endSeconds } : {})
		},
		timestampDegraded: hasAnyTime && !hasValidRange
	};
}

function matchesBaseIdentity(
	checkpoint: TranscriptionCheckpointIdentity,
	expected: TranscriptionCheckpointIdentity
): boolean {
	return checkpoint.sourceAudio.path === expected.sourceAudio.path &&
		checkpoint.sourceAudio.size === expected.sourceAudio.size &&
		checkpoint.sourceAudio.mtime === expected.sourceAudio.mtime &&
		checkpoint.provider === expected.provider &&
		checkpoint.model === expected.model;
}

function matchesIdentity(
	checkpoint: TranscriptionCheckpointIdentity,
	expected: TranscriptionCheckpointIdentity
): boolean {
	return matchesBaseIdentity(checkpoint, expected) &&
		checkpoint.configurationFingerprint === expected.configurationFingerprint;
}

function isContinuousSegmentPrefix(segments: readonly TranscriptionSegment[]): boolean {
	let expectedStart = 0;
	for (const [index, segment] of segments.entries()) {
		if (segment.index !== index + 1 || segment.total < segment.index) return false;
		if (Math.abs(segment.startSeconds - expectedStart) > RANGE_TOLERANCE_SECONDS) {
			return false;
		}
		expectedStart = segment.endSeconds;
	}
	return true;
}

function cloneSegment(segment: TranscriptionSegment, isGoogle: boolean): TranscriptionSegment {
	if (!isGoogle) {
		return {
			...segment,
			utterances: segment.utterances?.map((utterance) => ({
				...utterance,
				words: utterance.words?.map((word) => ({ ...word }))
			}))
		};
	}
	let degradedTimestampCount = 0;
	const utterances = segment.utterances?.map((utterance) => {
		const hasAnyTime = utterance.startSeconds !== undefined || utterance.endSeconds !== undefined;
		const hasValidRange =
			isNonNegativeNumber(utterance.startSeconds) &&
			isNonNegativeNumber(utterance.endSeconds) &&
			utterance.endSeconds >= utterance.startSeconds;
		if (hasAnyTime && !hasValidRange) {
			degradedTimestampCount += 1;
		}
		return {
			speakerId: utterance.speakerId,
			text: utterance.text,
			...(utterance.localSpeaker
				? { localSpeaker: { ...utterance.localSpeaker, speakers: [...utterance.localSpeaker.speakers] } }
				: {}),
			...(hasValidRange ? { startSeconds: utterance.startSeconds, endSeconds: utterance.endSeconds } : {})
		};
	});
	const storedGoogleQuality = sanitizeGoogleTranscribeQualitySummary(segment.googleQuality);
	const googleQuality = mergeSingleSegmentGoogleQuality(storedGoogleQuality, degradedTimestampCount);
	return {
		index: segment.index,
		total: segment.total,
		startSeconds: segment.startSeconds,
		endSeconds: segment.endSeconds,
		text: segment.text,
		...(segment.traceId !== undefined ? { traceId: segment.traceId } : {}),
		utterances,
		...(googleQuality ? { googleQuality } : {})
	};
}

function mergeSingleSegmentGoogleQuality(
	stored: ReturnType<typeof sanitizeGoogleTranscribeQualitySummary>,
	degradedTimestampCount: number
): ReturnType<typeof sanitizeGoogleTranscribeQualitySummary> {
	if (degradedTimestampCount <= 0) {
		return stored;
	}
	const merged = mergeGoogleTranscribeQualitySummaries(
		[
			stored,
			{
				warnings: ["word_timestamps_degraded"],
				affectedSegments: 1,
				degradedTimestampCount
			}
		],
		1
	);
	return merged
		? sanitizeGoogleTranscribeQualitySummary({
			...merged,
			affectedSegments: 1,
			totalSegments: 1
		})
		: undefined;
}

function createStableFingerprint(value: string): string {
	return `${hash32(value, 0x811c9dc5)}${hash32(value, 0x9e3779b9)}${value.length.toString(16).padStart(8, "0")}`;
}

function hash32(value: string, seed: number): string {
	let hash = seed >>> 0;
	for (let index = 0; index < value.length; index += 1) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
