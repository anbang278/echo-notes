import {
	createAudioSegmentRanges,
	LONG_AUDIO_SILENCE_RMS_THRESHOLD,
	LONG_AUDIO_SILENCE_SEARCH_SECONDS,
	LONG_AUDIO_SILENCE_WINDOW_SECONDS,
	splitWavAudioSegment,
	WAV_SEGMENT_MIME_TYPE,
	type WavAudioSegment
} from "../audio/audio-segmenter";
import { sanitizeSensitiveText } from "../security/redaction";
import {
	buildGoogleTranscribeApiPath,
	buildGoogleTranscribeEndpoint,
	getGoogleTranscribeModelPolicy,
	GOOGLE_TRANSCRIBE_1_DIRECT_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_1_OFFICIAL_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_DIRECT_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_MODEL_ID,
	GOOGLE_TRANSCRIBE_35_OFFICIAL_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_SOFT_TARGET_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_CONSERVATIVE_DIRECT_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL_ID,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_SPEAKERS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_MODEL_IDS,
	GOOGLE_TRANSCRIBE_MODEL_POLICIES,
	GOOGLE_TRANSCRIBE_MODELS,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
	isGoogleTranscribeModel,
	isGoogleTranscribeModelId,
	resolveGoogleTranscribeModelPolicy,
	type GoogleTranscribeLanguage,
	type GoogleTranscribeModelId,
	type GoogleTranscribeModelPolicy
} from "./gemini-model-catalog";
import {
	formatGoogleTranscribeControlledErrorMessage,
	formatGoogleTranscribeQualityWarnings,
	getGoogleTranscribeControlledErrorMessage,
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
	mergeGoogleTranscribeQualitySummaries,
	normalizeGoogleTranscribeBlockReason,
	normalizeGoogleTranscribeFinishReason,
	sanitizeGoogleTranscribeQualitySummary,
	TranscriptionError,
	type GoogleTranscribeControlledFinishReason,
	type GoogleTranscribeErrorDetails,
	type GoogleTranscribeFailureKind,
	type GoogleTranscribeQualitySummary,
	type GoogleTranscribeQualityWarningCode,
	type TranscriptionErrorCode,
	type TranscriptionSegment,
	type TranscriptionUtterance,
	type TranscriptionWord
} from "./transcription-provider";

export {
	buildGoogleTranscribeApiPath,
	buildGoogleTranscribeEndpoint,
	getGoogleTranscribeModelPolicy,
	GOOGLE_TRANSCRIBE_1_DIRECT_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_1_OFFICIAL_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_DIRECT_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_MODEL_ID,
	GOOGLE_TRANSCRIBE_35_OFFICIAL_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_SOFT_TARGET_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_CONSERVATIVE_DIRECT_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL_ID,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_SPEAKERS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_MODEL_IDS,
	GOOGLE_TRANSCRIBE_MODEL_POLICIES,
	GOOGLE_TRANSCRIBE_MODELS,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
	isGoogleTranscribeModel,
	isGoogleTranscribeModelId,
	resolveGoogleTranscribeModelPolicy,
	type GoogleTranscribeModelId,
	type GoogleTranscribeModelPolicy
};

export const GOOGLE_TRANSCRIBE_API_PATH = buildGoogleTranscribeApiPath(GOOGLE_TRANSCRIBE_DEFAULT_MODEL);
export const GOOGLE_TRANSCRIBE_ENDPOINT = buildGoogleTranscribeEndpoint(GOOGLE_TRANSCRIBE_DEFAULT_MODEL);

/** 纯 Base64 膨胀率为 4/3，用于策略层预判是否必须走本地解码重编码。 */
export const GOOGLE_TRANSCRIBE_MAX_DIRECT_BINARY_BYTES = 74_999_000;
export const GOOGLE_TRANSCRIBE_DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

/** 受控 HTTP 503 退避重试常量：仅在本次确认同意下生效，默认关闭。 */
export const GOOGLE_TRANSCRIBE_503_MAX_RETRIES = GOOGLE_TRANSCRIBE_MAX_503_RETRIES;
export const GOOGLE_TRANSCRIBE_503_RETRY_BASE_DELAYS_MS = [2_000, 5_000] as const;
export const GOOGLE_TRANSCRIBE_503_MAX_RETRY_WAIT_MS = 30_000;

const MAX_FORCED_SPLIT_DEPTH = 16;
const MAX_RETRY_AFTER_SECONDS = 86_400 * 365;
const SEGMENT_CONTINUITY_TOLERANCE_SECONDS = 0.001;
const SPEAKER_LABEL_PATTERN = /^spk:([0-7])$/;
const DURATION_SECONDS_PATTERN = /^\d+(?:\.\d+)?s$/;
const SAFE_TRACE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const BLOCKED_FINISH_REASONS = new Set<GoogleTranscribeControlledFinishReason>([
	"SAFETY",
	"RECITATION",
	"LANGUAGE",
	"BLOCKLIST",
	"PROHIBITED_CONTENT",
	"SPII",
	"IMAGE_SAFETY",
	"IMAGE_PROHIBITED_CONTENT",
	"IMAGE_RECITATION"
]);

const BENIGN_EMPTY_AUDIO_TRANSCRIPTION_KEYS = new Set<string>([
	"text",
	"speakerLabel",
	"words",
	"languageCode",
	"confidence",
	"channelTag",
	"startOffset",
	"endOffset"
]);

const BENIGN_EMPTY_PART_KEYS = new Set<string>([
	"text",
	"audioTranscription",
	"thought",
	"thoughtSignature"
]);

const BENIGN_WORD_METADATA_KEYS = new Set<string>([
	"word",
	"startOffset",
	"endOffset",
	"confidence",
	"speakerLabel",
	"speakerTag"
]);

/**
 * Google AI Studio 可确认直传的音频格式映射。
 * 专路径将 m4a 映射为 audio/m4a，避免全局改动 audio-detector.ts 影响其他 Provider。
 * mp4 / mpeg / mpga 等不确定容器走本地解码为 16kHz mono WAV。
 */
const GOOGLE_DIRECT_AUDIO_MIME_TYPES: Readonly<Record<string, string>> = {
	m4a: "audio/m4a",
	wav: "audio/wav",
	mp3: "audio/mpeg",
	ogg: "audio/ogg",
	webm: "audio/webm"
};

const GOOGLE_LANGUAGE_CODE_MAP: Readonly<Record<Exclude<GoogleTranscribeLanguage, "auto">, readonly [string]>> = {
	zh: ["cmn-Hans-CN"],
	en: ["en-US"]
};

export interface GeminiAudioTranscriptionConfig {
	mode: "VERBATIM";
	wordTimestamp: true;
	diarization: true;
	languageCodes?: readonly [string];
}

export interface GeminiGenerateContentRequestBody {
	contents: [
		{
			parts: [
				{
					inlineData: {
						mimeType: string;
						data: string;
					};
				}
			];
		}
	];
	generationConfig: {
		audioTranscriptionConfig: GeminiAudioTranscriptionConfig;
	};
}

export interface GeminiBuiltRequest {
	model: GoogleTranscribeModelId;
	url: string;
	headers: Record<string, string>;
	body: string;
	bodyBytes: number;
}

export interface GeminiParsedSegmentResult {
	text: string;
	utterances?: TranscriptionUtterance[];
	qualityWarnings: string[];
	googleQuality?: GoogleTranscribeQualitySummary;
	traceId?: string;
}

export interface ParseGeminiResponseOptions {
	model?: GoogleTranscribeModelId;
	maxSegmentSeconds?: number;
	segmentOffsetSeconds?: number;
	segmentDurationSeconds?: number;
	traceId?: string;
	apiKey?: string;
	errorDetails?: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">>;
}

export interface EnforceGeminiChunkLimitsOptions {
	model?: GoogleTranscribeModelId;
	language: GoogleTranscribeLanguage;
	maxSegmentSeconds?: number;
	maxRequestJsonBytes?: number;
	expectedStartSeconds?: number;
	splitSegment?: (segment: WavAudioSegment) => WavAudioSegment[];
	errorDetails?: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">>;
}

export interface RebaseGeminiChunksOptions {
	model?: GoogleTranscribeModelId;
	language: GoogleTranscribeLanguage;
	targetSegmentSeconds?: number;
	minSegmentSeconds?: number;
	maxSegmentSeconds?: number;
	maxRequestJsonBytes?: number;
	splitSegment?: (segment: WavAudioSegment) => WavAudioSegment[];
	errorDetails?: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">>;
}

export interface SanitizeGeminiResumeSegmentsOptions {
	model?: GoogleTranscribeModelId;
	maxSegmentSeconds?: number;
}

export interface ParsedRetryAfter {
	delayMs: number;
	seconds: number;
}

export interface ComputeGemini503RetryDelayOptions {
	attemptIndex: number;
	baseDelaysMs?: readonly number[];
	retryAfterMs?: number;
	maxWaitMs?: number;
	random?: () => number;
}

export interface ComputedGemini503RetryDelay {
	shouldAbortDueToLongWait: boolean;
	delayMs: number;
	suggestedWaitSeconds: number;
}

export function createGoogleErrorDetails(
	failureKind: GoogleTranscribeFailureKind,
	overrides: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> = {}
): GoogleTranscribeErrorDetails {
	return {
		failureKind,
		completedSegments: overrides.completedSegments ?? 0,
		retryAttempts: overrides.retryAttempts ?? 0,
		maxRetryAttempts: overrides.maxRetryAttempts ?? GOOGLE_TRANSCRIBE_503_MAX_RETRIES,
		retryConsentGranted: overrides.retryConsentGranted === true,
		...(overrides.httpStatus !== undefined ? { httpStatus: overrides.httpStatus } : {}),
		...(overrides.model && isGoogleTranscribeModelId(overrides.model) ? { model: overrides.model } : {}),
		...(overrides.audioDurationSeconds !== undefined ? { audioDurationSeconds: overrides.audioDurationSeconds } : {}),
		...(overrides.segmentDurationSeconds !== undefined ? { segmentDurationSeconds: overrides.segmentDurationSeconds } : {}),
		...(overrides.segmentStartSeconds !== undefined ? { segmentStartSeconds: overrides.segmentStartSeconds } : {}),
		...(overrides.segmentEndSeconds !== undefined ? { segmentEndSeconds: overrides.segmentEndSeconds } : {}),
		...(overrides.segmentRangeText !== undefined ? { segmentRangeText: overrides.segmentRangeText } : {}),
		...(overrides.segmentIndex !== undefined ? { segmentIndex: overrides.segmentIndex } : {}),
		...(overrides.totalSegments !== undefined ? { totalSegments: overrides.totalSegments } : {}),
		...(overrides.retryAfterSeconds !== undefined ? { retryAfterSeconds: overrides.retryAfterSeconds } : {}),
		...(overrides.retryWaitExceeded === true ? { retryWaitExceeded: true } : {}),
		...(overrides.suggestedWaitSeconds !== undefined ? { suggestedWaitSeconds: overrides.suggestedWaitSeconds } : {}),
		...(overrides.finishReason !== undefined ? { finishReason: overrides.finishReason } : {}),
		...(overrides.blockReason !== undefined ? { blockReason: overrides.blockReason } : {}),
		...(typeof overrides.candidateCount === "number" &&
		Number.isInteger(overrides.candidateCount) &&
		overrides.candidateCount >= 0
			? { candidateCount: overrides.candidateCount }
			: {}),
		...(overrides.diagnosticSessionId !== undefined ? { diagnosticSessionId: overrides.diagnosticSessionId } : {})
	};
}

export function createControlledGoogleError(
	code: TranscriptionErrorCode,
	traceId?: string,
	httpStatus?: number,
	stopBatch?: boolean,
	googleDetails?: GoogleTranscribeErrorDetails
): TranscriptionError {
	const message = googleDetails
		? formatGoogleTranscribeControlledErrorMessage(code, googleDetails)
		: getGoogleTranscribeControlledErrorMessage(code);
	return new TranscriptionError(
		code,
		message,
		traceId,
		httpStatus,
		stopBatch || googleDetails
			? {
				...(stopBatch ? { stopBatch: true } : {}),
				...(googleDetails ? { googleDetails } : {})
			}
			: undefined
	);
}

export function isGoogleTranscribeBaseUrl(value: string): boolean {
	return value.trim().replace(/\/+$/, "") === GOOGLE_TRANSCRIBE_BASE_URL;
}

/** 严格白名单解析模型 ID：仅允许 gemini-transcribe-1 与 gemini-3.5-transcribe，拒绝空白包裹/大小写/注入且绝不回显非法值。 */
export function resolveGoogleTranscribeModel(
	value: string | undefined,
	detailsContext: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind" | "model">> = {}
): GoogleTranscribeModelId {
	if (typeof value === "string" && isGoogleTranscribeModelId(value)) {
		return value;
	}
	throw createControlledGoogleError(
		"invalid_model",
		undefined,
		undefined,
		false,
		createGoogleErrorDetails("invalid_model", detailsContext)
	);
}

export function resolveGoogleTranscribeLanguage(
	language: string | undefined,
	detailsContext: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> = {}
): GoogleTranscribeLanguage {
	if (language === undefined || language.trim() === "") {
		return "auto";
	}
	const normalized = language.trim().toLowerCase();
	if (normalized === "auto" || normalized === "zh" || normalized === "en") {
		return normalized;
	}
	throw createControlledGoogleError(
		"invalid_model",
		undefined,
		undefined,
		false,
		createGoogleErrorDetails("invalid_model", detailsContext)
	);
}

/** 仅拒绝空值与控制字符，不做任何密钥前缀白名单拦截。 */
export function validateGoogleApiKey(
	rawKey: string,
	detailsContext: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> = {}
): string {
	const key = rawKey.trim();
	if (!key || /[\r\n\0]/.test(key)) {
		throw createControlledGoogleError(
			"missing_api_key",
			undefined,
			undefined,
			false,
			createGoogleErrorDetails("missing_api_key", detailsContext)
		);
	}
	return key;
}

export function resolveGoogleDirectAudioMimeType(extension: string): string | undefined {
	const normalized = extension.trim().toLowerCase().replace(/^\./, "");
	return GOOGLE_DIRECT_AUDIO_MIME_TYPES[normalized];
}

export function createGeminiAudioTranscriptionConfig(
	language: GoogleTranscribeLanguage
): GeminiAudioTranscriptionConfig {
	if (language === "auto") {
		return {
			mode: "VERBATIM",
			wordTimestamp: true,
			diarization: true
		};
	}
	return {
		mode: "VERBATIM",
		wordTimestamp: true,
		diarization: true,
		languageCodes: [...GOOGLE_LANGUAGE_CODE_MAP[language]] as [string]
	};
}

export function estimateGeminiRequestJsonBytes(
	binaryByteLength: number,
	mimeType: string,
	language: GoogleTranscribeLanguage
): number {
	const safeBinaryBytes = Math.max(0, Math.ceil(binaryByteLength));
	const skeleton: GeminiGenerateContentRequestBody = {
		contents: [
			{
				parts: [
					{
						inlineData: {
							mimeType,
							data: ""
						}
					}
				]
			}
		],
		generationConfig: {
			audioTranscriptionConfig: createGeminiAudioTranscriptionConfig(language)
		}
	};
	const skeletonBytes = new TextEncoder().encode(JSON.stringify(skeleton)).byteLength;
	const base64Bytes = Math.ceil(safeBinaryBytes / 3) * 4;
	return skeletonBytes + base64Bytes;
}

export function encodeArrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	if (bytes.byteLength === 0) {
		return "";
	}
	// 纯跨平台 Web/TypedArray 路径（兼容桌面与移动端，无 Node Buffer 依赖）：按 3 的倍数分块编码。
	const chunkSize = 3 * 4096;
	const parts: string[] = [];
	for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
		const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
		parts.push(btoa(String.fromCharCode(...slice)));
	}
	return parts.join("");
}

export function buildGeminiGenerateContentRequest(input: {
	model?: string;
	apiKey: string;
	audioBuffer: ArrayBuffer;
	mimeType: string;
	language: GoogleTranscribeLanguage;
	maxRequestJsonBytes?: number;
	errorDetails?: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">>;
}): GeminiBuiltRequest {
	const selectedModel = resolveGoogleTranscribeModel(input.model ?? GOOGLE_TRANSCRIBE_DEFAULT_MODEL, input.errorDetails);
	const apiKey = validateGoogleApiKey(input.apiKey, { ...input.errorDetails, model: selectedModel });
	const limit = Math.min(
		input.maxRequestJsonBytes ?? GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
		GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES
	);
	const estimatedBytes = estimateGeminiRequestJsonBytes(
		input.audioBuffer.byteLength,
		input.mimeType,
		input.language
	);
	if (estimatedBytes >= limit) {
		throw createControlledGoogleError(
			"file_too_large",
			undefined,
			413,
			false,
			createGoogleErrorDetails("http_413", { ...input.errorDetails, model: selectedModel, httpStatus: 413 })
		);
	}

	const payload: GeminiGenerateContentRequestBody = {
		contents: [
			{
				parts: [
					{
						inlineData: {
							mimeType: input.mimeType,
							data: encodeArrayBufferToBase64(input.audioBuffer)
						}
					}
				]
			}
		],
		generationConfig: {
			audioTranscriptionConfig: createGeminiAudioTranscriptionConfig(input.language)
		}
	};
	const body = JSON.stringify(payload);
	const bodyBytes = new TextEncoder().encode(body).byteLength;
	if (bodyBytes >= limit) {
		throw createControlledGoogleError(
			"file_too_large",
			undefined,
			413,
			false,
			createGoogleErrorDetails("http_413", { ...input.errorDetails, model: selectedModel, httpStatus: 413 })
		);
	}

	return {
		model: selectedModel,
		url: buildGoogleTranscribeEndpoint(selectedModel),
		headers: {
			"x-goog-api-key": apiKey,
			"Content-Type": "application/json"
		},
		body,
		bodyBytes
	};
}

/**
 * 解析 HTTP Retry-After 响应头（支持非负整数秒数与标准 HTTP-date）。
 * 绝不回显原始头字符串，非法或超界值返回 undefined。
 */
export function parseRetryAfterHeader(
	headers: Record<string, string> | undefined,
	nowMs = Date.now()
): ParsedRetryAfter | undefined {
	if (!headers) {
		return undefined;
	}
	const key = Object.keys(headers).find((header) => header.toLowerCase() === "retry-after");
	if (!key) {
		return undefined;
	}
	const raw = headers[key];
	if (typeof raw !== "string") {
		return undefined;
	}
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > 128) {
		return undefined;
	}

	if (/^\d+$/.test(trimmed)) {
		const seconds = Number(trimmed);
		if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > MAX_RETRY_AFTER_SECONDS) {
			return undefined;
		}
		return { delayMs: seconds * 1000, seconds };
	}

	// 拒绝数字/符号开头的非标准字符串，防止 V8 Date.parse 将 "-5" 等误解析为日期。
	if (/^[+-]?\d/.test(trimmed) || !/[A-Za-z]{3}/.test(trimmed)) {
		return undefined;
	}

	const parsedMs = Date.parse(trimmed);
	if (!Number.isFinite(parsedMs)) {
		return undefined;
	}
	const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
	const delayMs = Math.max(0, parsedMs - safeNowMs);
	const seconds = Math.ceil(delayMs / 1000);
	if (!Number.isFinite(delayMs) || seconds > MAX_RETRY_AFTER_SECONDS) {
		return undefined;
	}
	return { delayMs, seconds };
}

/** 计算带抖动的 HTTP 503 退避等待时间，尊重 Retry-After 并在要求等待过长时转手动重试。 */
export function computeGemini503RetryDelay(
	options: ComputeGemini503RetryDelayOptions
): ComputedGemini503RetryDelay {
	const baseDelaysMs = options.baseDelaysMs ?? GOOGLE_TRANSCRIBE_503_RETRY_BASE_DELAYS_MS;
	const maxWaitMs = options.maxWaitMs ?? GOOGLE_TRANSCRIBE_503_MAX_RETRY_WAIT_MS;
	const randomUnit = clampUnitRandom(options.random ? options.random() : Math.random());

	if (
		options.retryAfterMs !== undefined &&
		Number.isFinite(options.retryAfterMs) &&
		options.retryAfterMs > maxWaitMs
	) {
		return {
			shouldAbortDueToLongWait: true,
			delayMs: 0,
			suggestedWaitSeconds: Math.max(1, Math.ceil(options.retryAfterMs / 1000))
		};
	}

	const base =
		baseDelaysMs[options.attemptIndex] ??
		baseDelaysMs[baseDelaysMs.length - 1] ??
		5_000;
	const jitteredBase = Math.max(1, Math.round(base * (0.75 + randomUnit * 0.5)));

	let delayMs: number;
	if (options.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs) && options.retryAfterMs > 0) {
		delayMs =
			options.retryAfterMs > jitteredBase
				? Math.min(maxWaitMs, Math.round(options.retryAfterMs + randomUnit * 500))
				: Math.min(maxWaitMs, jitteredBase);
	} else {
		delayMs = Math.min(maxWaitMs, jitteredBase);
	}

	return {
		shouldAbortDueToLongWait: false,
		delayMs,
		suggestedWaitSeconds: Math.max(1, Math.ceil(delayMs / 1000))
	};
}

/** 仅允许对明确 HTTP 503 服务暂不可用执行受控重试，排除 429/认证/额度/验证/地区/其他 5xx 等所有场景。 */
export function isRetryableGemini503Failure(status: number, error: TranscriptionError): boolean {
	return (
		status === 503 &&
		error.httpStatus === 503 &&
		error.code === "api_error" &&
		error.stopBatch !== true &&
		error.googleDetails?.failureKind === "http_503"
	);
}

/**
 * 强制校验并二次切分所有本地 WAV 分段（显式覆盖尾段合并或静音浮动产生的最后一段），
 * 依据单一模型策略解析器执行分模型上限（Transcribe 1: 360s/<16 MB；3.5: 720s/<32 MB），
 * 且永不突破对应模型直传上限（900s/1800s）与官方 100 MB 单次内联 JSON 硬限。
 */
export function enforceGeminiChunkLimits(
	chunks: WavAudioSegment[],
	options: EnforceGeminiChunkLimitsOptions
): WavAudioSegment[] {
	const errorDetails = options.errorDetails ?? {};
	if (chunks.length === 0) {
		throw createControlledGoogleError(
			"audio_decode_error",
			undefined,
			undefined,
			false,
			createGoogleErrorDetails("audio_decode_error", errorDetails)
		);
	}

	const modelPolicy = resolveProtocolModelPolicy(options.model, errorDetails);
	const maxSegmentSeconds = Math.min(
		options.maxSegmentSeconds ?? modelPolicy.maxSegmentSeconds,
		modelPolicy.directMaxDurationSeconds
	);
	const maxRequestJsonBytes = Math.min(
		options.maxRequestJsonBytes ?? modelPolicy.maxLocalSegmentJsonBytes,
		modelPolicy.maxInlineRequestBytes
	);
	const expectedStartBase = options.expectedStartSeconds ?? 0;
	const splitSegment = options.splitSegment ?? splitWavAudioSegment;

	const queue: Array<{ chunk: WavAudioSegment; depth: number }> = chunks.map((chunk) => ({
		chunk,
		depth: 0
	}));
	const verified: WavAudioSegment[] = [];

	const releaseQueueBuffers = (): void => {
		for (const item of queue) {
			item.chunk.audioBuffer = new ArrayBuffer(0);
		}
		for (const item of verified) {
			item.audioBuffer = new ArrayBuffer(0);
		}
	};

	while (queue.length > 0) {
		const current = queue.shift();
		if (!current) {
			break;
		}
		const { chunk, depth } = current;
		const durationSeconds = chunk.endSeconds - chunk.startSeconds;
		if (
			!Number.isFinite(chunk.startSeconds) ||
			!Number.isFinite(chunk.endSeconds) ||
			chunk.startSeconds < 0 ||
			durationSeconds <= 0
		) {
			chunk.audioBuffer = new ArrayBuffer(0);
			releaseQueueBuffers();
			throw createControlledGoogleError(
				"audio_decode_error",
				undefined,
				undefined,
				false,
				createGoogleErrorDetails("audio_decode_error", errorDetails)
			);
		}

		const estimatedJsonBytes = estimateGeminiRequestJsonBytes(
			chunk.audioBuffer.byteLength,
			chunk.mimeType,
			options.language
		);
		const exceedsDuration = durationSeconds > maxSegmentSeconds;
		const exceedsSize = estimatedJsonBytes >= maxRequestJsonBytes;

		if (!exceedsDuration && !exceedsSize) {
			verified.push(chunk);
			continue;
		}

		if (depth >= MAX_FORCED_SPLIT_DEPTH) {
			chunk.audioBuffer = new ArrayBuffer(0);
			releaseQueueBuffers();
			throw createControlledGoogleError(
				"file_too_large",
				undefined,
				413,
				false,
				createGoogleErrorDetails("http_413", { ...errorDetails, httpStatus: 413 })
			);
		}

		let replacementChunks: WavAudioSegment[];
		try {
			replacementChunks = splitSegment(chunk);
		} catch {
			chunk.audioBuffer = new ArrayBuffer(0);
			releaseQueueBuffers();
			throw createControlledGoogleError(
				"file_too_large",
				undefined,
				413,
				false,
				createGoogleErrorDetails("http_413", { ...errorDetails, httpStatus: 413 })
			);
		}
		chunk.audioBuffer = new ArrayBuffer(0);

		if (replacementChunks.length < 2) {
			for (const replacement of replacementChunks) {
				replacement.audioBuffer = new ArrayBuffer(0);
			}
			releaseQueueBuffers();
			throw createControlledGoogleError(
				"file_too_large",
				undefined,
				413,
				false,
				createGoogleErrorDetails("http_413", { ...errorDetails, httpStatus: 413 })
			);
		}

		for (let index = replacementChunks.length - 1; index >= 0; index -= 1) {
			queue.unshift({ chunk: replacementChunks[index], depth: depth + 1 });
		}
	}

	// 最终连续性与硬限复核（显式覆盖包括最后一段在内的所有分段）；原位编号避免保留重复 chunk 对象的 audioBuffer 引用。
	let expectedStart = expectedStartBase;
	for (let index = 0; index < verified.length; index += 1) {
		const chunk = verified[index];
		chunk.index = index + 1;
		chunk.total = verified.length;
		const durationSeconds = chunk.endSeconds - chunk.startSeconds;
		const estimatedJsonBytes = estimateGeminiRequestJsonBytes(
			chunk.audioBuffer.byteLength,
			chunk.mimeType,
			options.language
		);
		if (
			Math.abs(chunk.startSeconds - expectedStart) > SEGMENT_CONTINUITY_TOLERANCE_SECONDS ||
			durationSeconds <= 0 ||
			durationSeconds > maxSegmentSeconds ||
			estimatedJsonBytes >= maxRequestJsonBytes
		) {
			for (const item of verified) {
				item.audioBuffer = new ArrayBuffer(0);
			}
			throw createControlledGoogleError(
				"file_too_large",
				undefined,
				413,
				false,
				createGoogleErrorDetails("http_413", { ...errorDetails, httpStatus: 413 })
			);
		}
		expectedStart = chunk.endSeconds;
	}

	return verified;
}

/**
 * 衔接断点前缀与新分段计划：
 * 1. 边界完全匹配时直接返回原分段（由管道跳过已完成段）；
 * 2. 同音频同模型 0.6.4 旧 840s 合法连续前缀接入 300s/360s 新策略时，保留有效成功前缀并从前缀终点起按新策略精准重切尾部 16kHz mono PCM；
 * 3. 断点不连续、越界或无法安全对齐 PCM 时明确拒绝并释放缓存，严禁静默错位拼接或遗漏段落。
 */
export function rebaseGeminiChunksAfterResumePrefix(
	preparedChunks: WavAudioSegment[],
	rawResumeSegments: readonly TranscriptionSegment[] | undefined,
	options: RebaseGeminiChunksOptions
): WavAudioSegment[] {
	if (!rawResumeSegments || rawResumeSegments.length === 0) {
		return preparedChunks;
	}

	const errorDetails = options.errorDetails ?? {};
	const modelPolicy = resolveProtocolModelPolicy(options.model, errorDetails);
	const releaseChunks = (chunks: readonly WavAudioSegment[]): void => {
		for (const chunk of chunks) {
			chunk.audioBuffer = new ArrayBuffer(0);
		}
	};
	const buildUnsafeResumeError = (): TranscriptionError => {
		releaseChunks(preparedChunks);
		return createControlledGoogleError(
			"local_configuration_changed",
			undefined,
			undefined,
			false,
			createGoogleErrorDetails("local_configuration_changed", errorDetails)
		);
	};

	if (preparedChunks.length === 0) {
		throw buildUnsafeResumeError();
	}

	let expectedStart = 0;
	for (const chunk of preparedChunks) {
		if (
			!Number.isFinite(chunk.startSeconds) ||
			!Number.isFinite(chunk.endSeconds) ||
			chunk.endSeconds <= chunk.startSeconds ||
			Math.abs(chunk.startSeconds - expectedStart) > SEGMENT_CONTINUITY_TOLERANCE_SECONDS
		) {
			throw buildUnsafeResumeError();
		}
		expectedStart = chunk.endSeconds;
	}
	const totalDuration = expectedStart;

	const validPrefix = sanitizeGeminiResumeSegments(rawResumeSegments, {
		model: modelPolicy.modelId
	});
	if (validPrefix.length !== rawResumeSegments.length) {
		throw buildUnsafeResumeError();
	}

	// Case 1: 现有分段前缀边界与断点逐段精确匹配，沿用常规跳过续传。
	if (validPrefix.length <= preparedChunks.length) {
		const exactMatch = validPrefix.every(
			(segment, index) =>
				Math.abs(preparedChunks[index].startSeconds - segment.startSeconds) <= SEGMENT_CONTINUITY_TOLERANCE_SECONDS &&
				Math.abs(preparedChunks[index].endSeconds - segment.endSeconds) <= SEGMENT_CONTINUITY_TOLERANCE_SECONDS
		);
		if (exactMatch) {
			return preparedChunks;
		}
	}

	// Case 2: 跨策略（如 0.6.4 840s -> 300s/360s）安全保留有效前缀并从前缀终点精准截取剩余 PCM 重切尾段。
	const resumeEnd = validPrefix[validPrefix.length - 1].endSeconds;
	if (
		!Number.isFinite(resumeEnd) ||
		resumeEnd <= SEGMENT_CONTINUITY_TOLERANCE_SECONDS ||
		resumeEnd >= totalDuration - SEGMENT_CONTINUITY_TOLERANCE_SECONDS
	) {
		throw buildUnsafeResumeError();
	}

	let sampleRate = 0;
	let totalTailBytes = 0;
	const tailPcmSlices: Uint8Array[] = [];

	for (const chunk of preparedChunks) {
		if (chunk.endSeconds <= resumeEnd + SEGMENT_CONTINUITY_TOLERANCE_SECONDS) {
			chunk.audioBuffer = new ArrayBuffer(0);
			continue;
		}

		const wav = tryReadPcm16MonoWav(chunk.audioBuffer);
		chunk.audioBuffer = new ArrayBuffer(0);
		if (!wav || wav.sampleCount <= 0) {
			throw buildUnsafeResumeError();
		}
		if (sampleRate === 0) {
			sampleRate = wav.sampleRate;
		} else if (wav.sampleRate !== sampleRate) {
			throw buildUnsafeResumeError();
		}

		const logicalDuration = chunk.endSeconds - chunk.startSeconds;
		const pcmDuration = wav.sampleCount / wav.sampleRate;
		const maxAllowedDrift = Math.max(0.1, logicalDuration * 0.02);
		if (Math.abs(pcmDuration - logicalDuration) > maxAllowedDrift) {
			throw buildUnsafeResumeError();
		}

		const localClipStart = Math.max(0, resumeEnd - chunk.startSeconds);
		const startSample = Math.min(wav.sampleCount, Math.round(localClipStart * wav.sampleRate));
		if (startSample < wav.sampleCount) {
			const slice = wav.pcmBytes.subarray(startSample * 2);
			tailPcmSlices.push(slice);
			totalTailBytes += slice.byteLength;
		}
	}

	const totalTailSamples = Math.floor(totalTailBytes / 2);
	if (sampleRate <= 0 || totalTailSamples < 2) {
		throw buildUnsafeResumeError();
	}

	const mergedTailPcm = new Uint8Array(totalTailSamples * 2);
	let byteOffset = 0;
	for (const slice of tailPcmSlices) {
		const copyLength = Math.min(slice.byteLength, mergedTailPcm.byteLength - byteOffset);
		mergedTailPcm.set(slice.subarray(0, copyLength), byteOffset);
		byteOffset += copyLength;
	}

	const remainingDuration = totalDuration - resumeEnd;
	const relativeRanges = createAudioSegmentRanges(
		remainingDuration,
		{
			targetSegmentSeconds: options.targetSegmentSeconds ?? modelPolicy.targetSegmentSeconds,
			minSegmentSeconds: options.minSegmentSeconds ?? modelPolicy.minSegmentSeconds
		},
		(targetSeconds) => findLowEnergyPcm16Boundary(mergedTailPcm, sampleRate, targetSeconds)
	);
	if (relativeRanges.length === 0) {
		throw buildUnsafeResumeError();
	}

	const rawTailChunks: WavAudioSegment[] = [];
	let sampleCursor = 0;
	for (let i = 0; i < relativeRanges.length; i += 1) {
		const range = relativeRanges[i];
		const isLast = i === relativeRanges.length - 1;
		const nextSampleCursor = isLast
			? totalTailSamples
			: Math.min(
				totalTailSamples - 1,
				Math.max(sampleCursor + 1, Math.round((range.endSeconds / remainingDuration) * totalTailSamples))
			);
		const segmentPcm = mergedTailPcm.subarray(sampleCursor * 2, nextSampleCursor * 2);
		const segStart = i === 0 ? resumeEnd : rawTailChunks[i - 1].endSeconds;
		const segEnd = isLast ? totalDuration : roundSeconds(resumeEnd + range.endSeconds);
		rawTailChunks.push({
			index: i + 1,
			total: relativeRanges.length,
			startSeconds: segStart,
			endSeconds: segEnd,
			audioBuffer: encodePcm16MonoWav(segmentPcm, sampleRate),
			mimeType: WAV_SEGMENT_MIME_TYPE
		});
		sampleCursor = nextSampleCursor;
	}

	const verifiedTailChunks = enforceGeminiChunkLimits(rawTailChunks, {
		model: modelPolicy.modelId,
		language: options.language,
		maxSegmentSeconds: options.maxSegmentSeconds ?? modelPolicy.maxSegmentSeconds,
		maxRequestJsonBytes: options.maxRequestJsonBytes ?? modelPolicy.maxLocalSegmentJsonBytes,
		expectedStartSeconds: resumeEnd,
		splitSegment: options.splitSegment,
		errorDetails
	});

	const placeholderPrefixChunks: WavAudioSegment[] = validPrefix.map((segment, index) => ({
		index: index + 1,
		total: validPrefix.length + verifiedTailChunks.length,
		startSeconds: segment.startSeconds,
		endSeconds: segment.endSeconds,
		audioBuffer: new ArrayBuffer(0),
		mimeType: WAV_SEGMENT_MIME_TYPE
	}));

	const combined = [...placeholderPrefixChunks, ...verifiedTailChunks];
	const finalTotal = combined.length;
	let cursor = 0;
	for (let index = 0; index < finalTotal; index += 1) {
		const item = combined[index];
		item.index = index + 1;
		item.total = finalTotal;
		if (
			Math.abs(item.startSeconds - cursor) > SEGMENT_CONTINUITY_TOLERANCE_SECONDS ||
			item.endSeconds <= item.startSeconds
		) {
			releaseChunks(combined);
			throw buildUnsafeResumeError();
		}
		cursor = item.endSeconds;
	}
	if (Math.abs(cursor - totalDuration) > SEGMENT_CONTINUITY_TOLERANCE_SECONDS) {
		releaseChunks(combined);
		throw buildUnsafeResumeError();
	}

	return combined;
}

/**
 * 校验并清理断点前缀：仅保留从 0 开始连续、每段不超过对应模型单次直传上限（900s/1800s）的合法前缀；
 * 对段内异常可选元数据（坏时间/单侧缺失/越界/句起点回退/坏 words/非法说话人）安全剥离并补齐受控质量告警，
 * 确保断点恢复绝不因局部坏元数据二次失败或重发已完成段，并完整保留已有受控 googleQuality。
 */
export function sanitizeGeminiResumeSegments(
	segments: readonly TranscriptionSegment[] | undefined,
	options: SanitizeGeminiResumeSegmentsOptions = {}
): TranscriptionSegment[] {
	if (!segments || segments.length === 0) {
		return [];
	}

	const modelPolicy = options.model !== undefined ? getGoogleTranscribeModelPolicy(options.model) : undefined;
	const maxSegmentSeconds =
		options.maxSegmentSeconds !== undefined && Number.isFinite(options.maxSegmentSeconds) && options.maxSegmentSeconds > 0
			? options.maxSegmentSeconds
			: modelPolicy?.directMaxDurationSeconds ?? GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS;

	const validPrefix: TranscriptionSegment[] = [];
	let expectedStart = 0;
	for (const segment of segments) {
		const durationSeconds = segment.endSeconds - segment.startSeconds;
		if (
			!Number.isFinite(segment.startSeconds) ||
			!Number.isFinite(segment.endSeconds) ||
			segment.startSeconds < 0 ||
			durationSeconds <= 0 ||
			durationSeconds > maxSegmentSeconds ||
			Math.abs(segment.startSeconds - expectedStart) > SEGMENT_CONTINUITY_TOLERANCE_SECONDS ||
			typeof segment.text !== "string" ||
			!segment.text.trim()
		) {
			break;
		}

		const existingQuality = sanitizeGoogleTranscribeQualitySummary(segment.googleQuality);
		let cleanedUtterances: TranscriptionUtterance[] | undefined;
		let repairedQuality: GoogleTranscribeQualitySummary | undefined;

		if (segment.utterances !== undefined) {
			const sanitized = sanitizeResumeSegmentUtterances(
				segment.utterances,
				segment.text,
				segment.startSeconds,
				segment.endSeconds
			);
			cleanedUtterances = sanitized.utterances;
			repairedQuality = sanitized.quality;
		}

		const mergedQuality = mergeGoogleTranscribeQualitySummaries(
			[existingQuality, repairedQuality],
			1
		);
		const normalizedSegmentQuality = mergedQuality
			? sanitizeGoogleTranscribeQualitySummary({
				...mergedQuality,
				affectedSegments: 1,
				totalSegments: 1
			})
			: undefined;

		validPrefix.push({
			index: segment.index,
			total: segment.total,
			startSeconds: segment.startSeconds,
			endSeconds: segment.endSeconds,
			text: segment.text,
			...(segment.traceId !== undefined ? { traceId: segment.traceId } : {}),
			...(cleanedUtterances ? { utterances: cleanedUtterances } : {}),
			...(normalizedSegmentQuality ? { googleQuality: normalizedSegmentQuality } : {})
		});
		expectedStart = segment.endSeconds;
	}

	return validPrefix;
}

export function parseGoogleDurationOffsetSeconds(value: unknown): number | null {
	if (typeof value !== "string") {
		return null;
	}
	const trimmed = value.trim();
	if (!DURATION_SECONDS_PATTERN.test(trimmed)) {
		return null;
	}
	const seconds = Number(trimmed.slice(0, -1));
	if (!Number.isFinite(seconds) || seconds < 0) {
		return null;
	}
	return seconds;
}

export function parseGeminiGenerateContentResponse(
	data: unknown,
	options: ParseGeminiResponseOptions = {}
): GeminiParsedSegmentResult {
	const confirmedHttpStatus =
		typeof options.errorDetails?.httpStatus === "number" &&
		Number.isInteger(options.errorDetails.httpStatus) &&
		options.errorDetails.httpStatus >= 100 &&
		options.errorDetails.httpStatus <= 599
			? options.errorDetails.httpStatus
			: undefined;

	const buildInvalidResponseError = (
		failureKind: GoogleTranscribeFailureKind,
		traceId?: string,
		extraDetails: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> = {}
	): TranscriptionError =>
		createControlledGoogleError(
			"invalid_response",
			traceId,
			confirmedHttpStatus,
			false,
			createGoogleErrorDetails(failureKind, {
				...options.errorDetails,
				...(confirmedHttpStatus !== undefined ? { httpStatus: confirmedHttpStatus } : {}),
				...extraDetails
			})
		);

	const offsetSeconds = options.segmentOffsetSeconds ?? 0;
	if (!Number.isFinite(offsetSeconds) || offsetSeconds < 0) {
		throw buildInvalidResponseError("response_structure_invalid", options.traceId);
	}

	if (!isRecord(data) || data.error != null) {
		throw buildInvalidResponseError("response_structure_invalid", options.traceId);
	}

	const responseTraceId = sanitizeTraceId(
		options.traceId ?? (typeof data.responseId === "string" ? data.responseId : undefined),
		options.apiKey
	);

	if (isRecord(data.promptFeedback)) {
		const blockReason = normalizeGoogleTranscribeBlockReason(data.promptFeedback.blockReason);
		if (blockReason) {
			throw buildInvalidResponseError("response_blocked", responseTraceId, { blockReason });
		}
		if (hasBlockedSafetyRating(data.promptFeedback.safetyRatings)) {
			throw buildInvalidResponseError("response_blocked", responseTraceId, { blockReason: "SAFETY" });
		}
	}

	if (!Array.isArray(data.candidates)) {
		throw buildInvalidResponseError("response_structure_invalid", responseTraceId);
	}
	if (data.candidates.length !== 1) {
		throw buildInvalidResponseError("response_structure_invalid", responseTraceId, {
			candidateCount: data.candidates.length
		});
	}

	const candidate: unknown = data.candidates[0];
	if (!isRecord(candidate)) {
		throw buildInvalidResponseError("response_structure_invalid", responseTraceId, { candidateCount: 1 });
	}
	if (hasBlockedSafetyRating(candidate.safetyRatings)) {
		throw buildInvalidResponseError("response_blocked", responseTraceId, {
			finishReason: "SAFETY",
			candidateCount: 1
		});
	}
	if (candidate.finishReason !== "STOP") {
		const finishReason = normalizeControlledFinishReason(candidate.finishReason);
		const failureKind: GoogleTranscribeFailureKind =
			finishReason === "MAX_TOKENS"
				? "response_truncated"
				: BLOCKED_FINISH_REASONS.has(finishReason)
					? "response_blocked"
					: "response_incomplete";
		throw buildInvalidResponseError(failureKind, responseTraceId, {
			finishReason,
			candidateCount: 1
		});
	}

	if (!isRecord(candidate.content) || !Array.isArray(candidate.content.parts)) {
		throw buildInvalidResponseError("response_structure_invalid", responseTraceId, { candidateCount: 1 });
	}
	if (candidate.content.parts.length === 0) {
		throw buildInvalidResponseError("response_empty", responseTraceId, { candidateCount: 1 });
	}

	const explicitModel = options.model ?? options.errorDetails?.model;
	const responseModelPolicy =
		explicitModel !== undefined ? getGoogleTranscribeModelPolicy(explicitModel) : undefined;
	const baseDirectLimit =
		options.maxSegmentSeconds !== undefined &&
		Number.isFinite(options.maxSegmentSeconds) &&
		options.maxSegmentSeconds > 0
			? options.maxSegmentSeconds
			: responseModelPolicy?.directMaxDurationSeconds ?? GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS;
	const hardLocalLimit = baseDirectLimit + durationTolerance(baseDirectLimit);
	const expectedDuration = options.segmentDurationSeconds;
	const localLimit =
		expectedDuration !== undefined && Number.isFinite(expectedDuration) && expectedDuration > 0
			? Math.min(hardLocalLimit, expectedDuration + durationTolerance(expectedDuration))
			: hardLocalLimit;
	const roundedOffset = roundSeconds(offsetSeconds);
	const minGlobalStart = roundedOffset < offsetSeconds ? roundSeconds(roundedOffset + 0.001) : roundedOffset;
	const toGlobalSeconds = (localSeconds: number): number => {
		const rounded = roundSeconds(localSeconds + offsetSeconds);
		return rounded < offsetSeconds ? minGlobalStart : rounded;
	};

	interface ExtractedPart {
		text: string;
		speakerId: string;
		speakerInvalid: boolean;
		startLocal?: number;
		endLocal?: number;
		startSeconds?: number;
		endSeconds?: number;
		words?: TranscriptionWord[];
		missingTimestamp: boolean;
		degradedTimestamp: boolean;
	}

	const extractedParts: ExtractedPart[] = [];

	for (const part of candidate.content.parts) {
		if (!isRecord(part)) {
			throw buildInvalidResponseError("response_structure_invalid", responseTraceId, { candidateCount: 1 });
		}
		if (part.thought === true) {
			throw buildInvalidResponseError("response_structure_invalid", responseTraceId, { candidateCount: 1 });
		}

		const audioTranscription = part.audioTranscription;
		if (audioTranscription !== undefined && !isRecord(audioTranscription)) {
			throw buildInvalidResponseError("response_structure_invalid", responseTraceId, { candidateCount: 1 });
		}

		if (audioTranscription?.text !== undefined && typeof audioTranscription.text !== "string") {
			throw buildInvalidResponseError("response_structure_invalid", responseTraceId, { candidateCount: 1 });
		}
		if (part.text !== undefined && typeof part.text !== "string") {
			throw buildInvalidResponseError("response_structure_invalid", responseTraceId, { candidateCount: 1 });
		}

		// 逐 part 仅取 audioTranscription.text 或回落同 part.text 一次，严禁双取重复或以 words 拼接猜测正文。
		const rawAtText = typeof audioTranscription?.text === "string" ? audioTranscription.text : undefined;
		const rawPartText = typeof part.text === "string" ? part.text : undefined;
		const chosenText =
			rawAtText !== undefined && rawAtText.trim().length > 0
				? rawAtText
				: rawPartText ?? rawAtText ?? "";

		if (chosenText.includes("\0")) {
			throw buildInvalidResponseError("response_structure_invalid", responseTraceId, { candidateCount: 1 });
		}

		const trimmedText = chosenText.trim();
		if (!trimmedText) {
			// 若该 part 缺失可靠正文但包含 words 文字或其他不可解析载荷，必须整段拒绝；纯空 part 直接跳过且绝不污染下一句。
			if (hasUnparseablePartTextContent(part, audioTranscription)) {
				throw buildInvalidResponseError("response_structure_invalid", responseTraceId, { candidateCount: 1 });
			}
			continue;
		}

		// 逐 part 校验可选词级时间元数据：词级单调约束仅作用于本 part 内部，不跨 part 错杀多人插话重叠；
		// 本 part 内任意词级时间异常均只剥离该 part 不可信时间与 words，保全正文与合规说话人。
		let parsedWords: TranscriptionWord[] | undefined;
		let partStartLocal: number | undefined;
		let partEndLocal: number | undefined;
		let missingTimestamp = false;
		let degradedTimestamp = false;

		if (!audioTranscription || audioTranscription.words === undefined) {
			missingTimestamp = true;
		} else if (!Array.isArray(audioTranscription.words)) {
			degradedTimestamp = true;
		} else if (audioTranscription.words.length === 0) {
			missingTimestamp = true;
		} else {
			const wordsList: TranscriptionWord[] = [];
			let partLastWordStart = 0;
			let hasAnyTimestampInPart = false;
			let hasMissingTimestampInPart = false;
			let partWordInvalid = false;

			for (const wordEntry of audioTranscription.words) {
				if (!isRecord(wordEntry)) {
					partWordInvalid = true;
					break;
				}
				if (wordEntry.word !== undefined && typeof wordEntry.word !== "string") {
					partWordInvalid = true;
					break;
				}

				const hasStart = wordEntry.startOffset !== undefined;
				const hasEnd = wordEntry.endOffset !== undefined;
				if (!hasStart && !hasEnd) {
					hasMissingTimestampInPart = true;
					continue;
				}
				if (hasStart !== hasEnd) {
					partWordInvalid = true;
					break;
				}

				const startLocal = parseGoogleDurationOffsetSeconds(wordEntry.startOffset);
				const endLocal = parseGoogleDurationOffsetSeconds(wordEntry.endOffset);
				if (
					startLocal === null ||
					endLocal === null ||
					endLocal < startLocal ||
					startLocal < partLastWordStart ||
					startLocal > localLimit ||
					endLocal > localLimit
				) {
					partWordInvalid = true;
					break;
				}

				// 仅在此处将段内局部秒值向全局时间偏移一次；亚毫秒段起点下舍入时上齐至 minGlobalStart，避免误杀合法 0s 时间戳。
				const wordStartGlobal = toGlobalSeconds(startLocal);
				const wordEndGlobal = toGlobalSeconds(endLocal);
				if (
					wordStartGlobal < offsetSeconds ||
					wordEndGlobal < wordStartGlobal ||
					wordEndGlobal > offsetSeconds + localLimit
				) {
					partWordInvalid = true;
					break;
				}

				hasAnyTimestampInPart = true;
				partLastWordStart = startLocal;
				partStartLocal = partStartLocal === undefined ? startLocal : Math.min(partStartLocal, startLocal);
				partEndLocal = partEndLocal === undefined ? endLocal : Math.max(partEndLocal, endLocal);

				if (typeof wordEntry.word === "string" && wordEntry.word.length > 0) {
					wordsList.push({
						text: wordEntry.word,
						startSeconds: wordStartGlobal,
						endSeconds: wordEndGlobal
					});
				}
			}

			if (partWordInvalid || (hasMissingTimestampInPart && hasAnyTimestampInPart)) {
				degradedTimestamp = true;
				partStartLocal = undefined;
				partEndLocal = undefined;
				parsedWords = undefined;
			} else if (!hasAnyTimestampInPart || partStartLocal === undefined || partEndLocal === undefined) {
				missingTimestamp = true;
				partStartLocal = undefined;
				partEndLocal = undefined;
				parsedWords = undefined;
			} else {
				const partStartGlobal = toGlobalSeconds(partStartLocal);
				const partEndGlobal = toGlobalSeconds(partEndLocal);
				if (
					partStartGlobal < offsetSeconds ||
					partEndGlobal < partStartGlobal ||
					partEndGlobal > offsetSeconds + localLimit
				) {
					degradedTimestamp = true;
					partStartLocal = undefined;
					partEndLocal = undefined;
					parsedWords = undefined;
				} else {
					parsedWords = wordsList.length > 0 ? wordsList : undefined;
				}
			}
		}

		// 校验发言人标签：仅接受匿名 spk:0 ~ spk:7（最多 8 位发言人），不杜撰、不接受人名或超范围编号。
		let speakerId = "";
		let speakerInvalid = false;
		if (audioTranscription && audioTranscription.speakerLabel !== undefined && audioTranscription.speakerLabel !== null) {
			if (typeof audioTranscription.speakerLabel === "string") {
				const trimmedSpeaker = audioTranscription.speakerLabel.trim();
				if (SPEAKER_LABEL_PATTERN.test(trimmedSpeaker)) {
					speakerId = trimmedSpeaker;
				} else if (trimmedSpeaker.length > 0) {
					speakerInvalid = true;
				}
			} else {
				speakerInvalid = true;
			}
		}

		extractedParts.push({
			text: trimmedText,
			speakerId,
			speakerInvalid,
			startLocal: partStartLocal,
			endLocal: partEndLocal,
			startSeconds: partStartLocal !== undefined ? toGlobalSeconds(partStartLocal) : undefined,
			endSeconds: partEndLocal !== undefined ? toGlobalSeconds(partEndLocal) : undefined,
			words: parsedWords,
			missingTimestamp,
			degradedTimestamp
		});
	}

	if (extractedParts.length === 0) {
		throw buildInvalidResponseError("response_empty", responseTraceId, { candidateCount: 1 });
	}

	// 跨 part 句起点有序校验（LNDS）：允许句起点有序的跨说话人插话重叠，精准剥离真正句起点回退或孤立跳高错位句的时间元数据，绝不改变原文顺序。
	const keptStartIndices = selectLongestNonDecreasingStartIndices(
		extractedParts.map((part) => part.startLocal)
	);
	for (let index = 0; index < extractedParts.length; index += 1) {
		const part = extractedParts[index];
		if (part.startLocal !== undefined && !keptStartIndices.has(index)) {
			part.startLocal = undefined;
			part.endLocal = undefined;
			part.startSeconds = undefined;
			part.endSeconds = undefined;
			part.words = undefined;
			part.degradedTimestamp = true;
		}
	}

	const fullText = extractedParts.reduce(
		(accumulated, part) => joinSpeechFragments(accumulated, part.text),
		""
	);
	if (!fullText.trim()) {
		throw buildInvalidResponseError("response_empty", responseTraceId, { candidateCount: 1 });
	}

	const partsWithSpeaker = extractedParts.filter((part) => part.speakerId !== "");
	const uniqueSpeakers = new Set(partsWithSpeaker.map((part) => part.speakerId));
	const hasAnySpeaker = uniqueSpeakers.size > 0 && uniqueSpeakers.size <= GOOGLE_TRANSCRIBE_MAX_SPEAKERS;
	const hasAnyTimestamp = extractedParts.some(
		(part) => part.startSeconds !== undefined && part.endSeconds !== undefined
	);
	const degradedTimestampCount = extractedParts.filter((part) => part.degradedTimestamp).length;
	const missingTimestampParts = extractedParts.filter((part) => !part.degradedTimestamp && part.missingTimestamp).length;
	const invalidSpeakerParts = extractedParts.filter((part) => part.speakerInvalid).length;
	const unidentifiedSpeakerParts = extractedParts.filter((part) => part.speakerId === "").length;
	const hasMissingSpeakerOnly = extractedParts.some((part) => part.speakerId === "" && !part.speakerInvalid);

	const warningCodes: GoogleTranscribeQualityWarningCode[] = [];

	// 完全没有任何发言人标记与有效时间戳时，降级为纯文本并提示，不杜撰任何标记。
	if (!hasAnySpeaker && !hasAnyTimestamp) {
		if (degradedTimestampCount > 0) {
			warningCodes.push("word_timestamps_degraded");
		}
		if (invalidSpeakerParts > 0) {
			warningCodes.push("speaker_labels_invalid");
		}
		if (degradedTimestampCount === 0 && invalidSpeakerParts === 0) {
			warningCodes.push("metadata_absent_plain_text");
		} else if (missingTimestampParts > 0) {
			warningCodes.push("word_timestamps_missing");
		}
		const googleQuality = sanitizeGoogleTranscribeQualitySummary({
			warnings: warningCodes,
			affectedSegments: 1,
			totalSegments: 1,
			...(degradedTimestampCount > 0 ? { degradedTimestampCount } : {}),
			...(missingTimestampParts > 0 ? { missingTimestampParts } : {}),
			...(unidentifiedSpeakerParts > 0 ? { unidentifiedSpeakerParts } : {})
		});
		return {
			text: fullText,
			utterances: undefined,
			qualityWarnings: formatGoogleTranscribeQualityWarnings(googleQuality, "zh"),
			...(googleQuality ? { googleQuality } : {}),
			traceId: responseTraceId
		};
	}

	// 混合标签 / 半结构化：100% 保留所有非空片段及其各自可靠时间；
	// 缺标签或超范围片段置 speakerId: ""，由模板渲染为“说话人未识别”，绝不漏句、绝不丢失有效时间、绝不杜撰发言人编号。
	if (invalidSpeakerParts > 0) {
		warningCodes.push("speaker_labels_invalid");
	}
	if (hasMissingSpeakerOnly) {
		warningCodes.push("speaker_labels_missing");
	}
	if (degradedTimestampCount > 0) {
		warningCodes.push("word_timestamps_degraded");
	}
	if (missingTimestampParts > 0) {
		warningCodes.push("word_timestamps_missing");
	}

	const googleQuality =
		warningCodes.length > 0
			? sanitizeGoogleTranscribeQualitySummary({
				warnings: warningCodes,
				affectedSegments: 1,
				totalSegments: 1,
				...(degradedTimestampCount > 0 ? { degradedTimestampCount } : {}),
				...(missingTimestampParts > 0 ? { missingTimestampParts } : {}),
				...(unidentifiedSpeakerParts > 0 ? { unidentifiedSpeakerParts } : {})
			})
			: undefined;

	const utterances: TranscriptionUtterance[] = extractedParts.map((part) => ({
		speakerId: uniqueSpeakers.size <= GOOGLE_TRANSCRIBE_MAX_SPEAKERS ? part.speakerId : "",
		text: part.text,
		...(part.startSeconds !== undefined && part.endSeconds !== undefined
			? { startSeconds: part.startSeconds, endSeconds: part.endSeconds }
			: {}),
		...(part.words ? { words: part.words } : {})
	}));

	return {
		text: fullText,
		utterances,
		qualityWarnings: formatGoogleTranscribeQualityWarnings(googleQuality, "zh"),
		...(googleQuality ? { googleQuality } : {}),
		traceId: responseTraceId
	};
}

/**
 * 将 Google HTTP 非 2xx 响应精确分类为受控结构化错误。
 * 原始响应文本仅在内存用于模式匹配分类，绝不拼入异常消息或诊断日志。
 */
export function classifyGoogleTranscribeHttpError(
	status: number,
	data: unknown,
	rawText: string,
	traceId?: string,
	detailsContext: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind" | "httpStatus">> = {}
): TranscriptionError {
	const signal = extractGoogleErrorClassificationSignals(data, rawText);
	const withStatus = { ...detailsContext, httpStatus: status };

	if (isFreeTierVerificationRequired(signal)) {
		return createControlledGoogleError(
			"free_tier_verification_required",
			traceId,
			status,
			true,
			createGoogleErrorDetails("free_tier_verification_required", withStatus)
		);
	}

	if (isRegionUnavailable(status, signal)) {
		return createControlledGoogleError(
			"region_unavailable",
			traceId,
			status,
			true,
			createGoogleErrorDetails("region_unavailable", withStatus)
		);
	}

	if (isQuotaOrBillingExhausted(status, signal)) {
		return createControlledGoogleError(
			"quota_exceeded",
			traceId,
			status,
			true,
			createGoogleErrorDetails("quota_exceeded", withStatus)
		);
	}

	if (status === 429 || signal.statuses.has("RESOURCE_EXHAUSTED")) {
		return createControlledGoogleError(
			"rate_limited",
			traceId,
			status,
			true,
			createGoogleErrorDetails("http_429", withStatus)
		);
	}

	if (status === 415) {
		return createControlledGoogleError(
			"unsupported_format",
			traceId,
			status,
			false,
			createGoogleErrorDetails("http_415", withStatus)
		);
	}

	if (status === 413 || isPayloadTooLarge(signal)) {
		return createControlledGoogleError(
			"file_too_large",
			traceId,
			status,
			false,
			createGoogleErrorDetails("http_413", withStatus)
		);
	}

	if (status === 404 || isInvalidModel(signal)) {
		return createControlledGoogleError(
			"invalid_model",
			traceId,
			status,
			false,
			createGoogleErrorDetails("invalid_model", withStatus)
		);
	}

	if (status === 401 || status === 403 || isAuthenticationOrPermissionError(signal)) {
		const authFailureKind: GoogleTranscribeFailureKind =
			status === 401 ? "http_401" : status === 403 ? "http_403" : "authentication_failed";
		return createControlledGoogleError(
			"authentication_failed",
			traceId,
			status,
			false,
			createGoogleErrorDetails(authFailureKind, withStatus)
		);
	}

	const httpFailureKind = mapHttpStatusToFailureKind(status);
	return createControlledGoogleError(
		"api_error",
		traceId,
		status,
		false,
		createGoogleErrorDetails(httpFailureKind, withStatus)
	);
}

export function createGoogleNetworkError(
	detailsContext: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> = {}
): TranscriptionError {
	return createControlledGoogleError(
		"network_error",
		undefined,
		undefined,
		false,
		createGoogleErrorDetails("network", detailsContext)
	);
}

export function createGoogleTimeoutError(
	detailsContext: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> = {}
): TranscriptionError {
	return createControlledGoogleError(
		"network_error",
		undefined,
		undefined,
		false,
		createGoogleErrorDetails("timeout", detailsContext)
	);
}

export function createGoogleCancelledError(
	detailsContext: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> = {}
): TranscriptionError {
	return createControlledGoogleError(
		"cancelled",
		undefined,
		undefined,
		false,
		createGoogleErrorDetails("cancelled", detailsContext)
	);
}

export function sanitizeTraceId(raw: string | undefined, apiKey?: string): string | undefined {
	if (!raw) {
		return undefined;
	}
	const trimmed = raw.trim();
	if (!trimmed || !SAFE_TRACE_ID_PATTERN.test(trimmed)) {
		return undefined;
	}
	const key = apiKey?.trim();
	if (key && trimmed.includes(key)) {
		return undefined;
	}
	const sanitized = sanitizeSensitiveText(trimmed, 128);
	return sanitized === trimmed ? trimmed : undefined;
}

export function readGoogleResponseTraceId(
	headers: Record<string, string> | undefined,
	data: unknown,
	apiKey?: string
): string | undefined {
	if (headers) {
		const traceHeaderNames = ["x-request-id", "x-goog-request-id", "x-guploader-uploadid", "request-id"];
		for (const target of traceHeaderNames) {
			const key = Object.keys(headers).find((header) => header.toLowerCase() === target);
			if (key) {
				const safe = sanitizeTraceId(headers[key], apiKey);
				if (safe) {
					return safe;
				}
			}
		}
	}
	if (isRecord(data) && typeof data.responseId === "string") {
		return sanitizeTraceId(data.responseId, apiKey);
	}
	return undefined;
}

function mapHttpStatusToFailureKind(status: number): GoogleTranscribeFailureKind {
	switch (status) {
		case 400:
			return "http_400";
		case 401:
			return "http_401";
		case 403:
			return "http_403";
		case 413:
			return "http_413";
		case 415:
			return "http_415";
		case 429:
			return "http_429";
		case 500:
			return "http_500";
		case 502:
			return "http_502";
		case 503:
			return "http_503";
		case 504:
			return "http_504";
		default:
			return "http_other";
	}
}

function clampUnitRandom(value: number): number {
	if (!Number.isFinite(value)) {
		return 0.5;
	}
	return Math.min(1, Math.max(0, value));
}

function durationTolerance(seconds: number): number {
	return Math.max(1, seconds * 0.001);
}

function roundSeconds(seconds: number): number {
	return Math.round(seconds * 1000) / 1000;
}

function tryReadPcm16MonoWav(buffer: ArrayBuffer): {
	sampleRate: number;
	sampleCount: number;
	pcmBytes: Uint8Array;
} | null {
	if (buffer.byteLength < 44) {
		return null;
	}
	const view = new DataView(buffer);
	if (readAscii(view, 0, 4) !== "RIFF" || readAscii(view, 8, 4) !== "WAVE") {
		return null;
	}

	let offset = 12;
	let sampleRate = 0;
	let channels = 0;
	let bitsPerSample = 0;
	let audioFormat = 0;
	let pcmBytes: Uint8Array | undefined;

	while (offset + 8 <= buffer.byteLength) {
		const chunkId = readAscii(view, offset, 4);
		const chunkSize = view.getUint32(offset + 4, true);
		const dataOffset = offset + 8;
		if (dataOffset + chunkSize > buffer.byteLength) {
			return null;
		}
		if (chunkId === "fmt " && chunkSize >= 16) {
			audioFormat = view.getUint16(dataOffset, true);
			channels = view.getUint16(dataOffset + 2, true);
			sampleRate = view.getUint32(dataOffset + 4, true);
			bitsPerSample = view.getUint16(dataOffset + 14, true);
		} else if (chunkId === "data") {
			pcmBytes = new Uint8Array(buffer.slice(dataOffset, dataOffset + chunkSize));
		}
		offset = dataOffset + chunkSize + (chunkSize % 2);
	}

	if (audioFormat !== 1 || channels !== 1 || bitsPerSample !== 16 || sampleRate <= 0 || !pcmBytes) {
		return null;
	}
	return {
		sampleRate,
		sampleCount: Math.floor(pcmBytes.byteLength / 2),
		pcmBytes
	};
}

function encodePcm16MonoWav(pcmBytes: Uint8Array, sampleRate: number): ArrayBuffer {
	const buffer = new ArrayBuffer(44 + pcmBytes.byteLength);
	const view = new DataView(buffer);
	writeAscii(view, 0, "RIFF");
	view.setUint32(4, 36 + pcmBytes.byteLength, true);
	writeAscii(view, 8, "WAVE");
	writeAscii(view, 12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	writeAscii(view, 36, "data");
	view.setUint32(40, pcmBytes.byteLength, true);
	new Uint8Array(buffer, 44).set(pcmBytes);
	return buffer;
}

function readAscii(view: DataView, offset: number, length: number): string {
	let result = "";
	for (let i = 0; i < length; i += 1) {
		result += String.fromCharCode(view.getUint8(offset + i));
	}
	return result;
}

function writeAscii(view: DataView, offset: number, value: string): void {
	for (let i = 0; i < value.length; i += 1) {
		view.setUint8(offset + i, value.charCodeAt(i));
	}
}

function normalizeControlledFinishReason(value: unknown): GoogleTranscribeControlledFinishReason {
	return normalizeGoogleTranscribeFinishReason(value) ?? "MISSING";
}

function hasBlockedSafetyRating(value: unknown): boolean {
	if (!Array.isArray(value)) {
		return false;
	}
	return value.some((entry) => isRecord(entry) && entry.blocked === true);
}

function doesUtterancesCoverSegmentText(
	utterances: readonly { text: string }[],
	segmentText: string
): boolean {
	const joined = utterances.reduce(
		(accumulated, item) => joinSpeechFragments(accumulated, item.text.trim()),
		""
	);
	const trimmedSegment = segmentText.trim();
	if (joined.trim() === trimmedSegment) {
		return true;
	}
	const stripWhitespace = (value: string): string => value.replace(/\s+/g, "");
	return stripWhitespace(joined) === stripWhitespace(trimmedSegment);
}

function containsNonWhitespaceText(value: unknown, depth = 0): boolean {
	if (depth > 4 || value === null || value === undefined) {
		return false;
	}
	if (typeof value === "string") {
		return value.trim().length > 0;
	}
	if (Array.isArray(value)) {
		return value.some((entry) => containsNonWhitespaceText(entry, depth + 1));
	}
	if (isRecord(value)) {
		return Object.values(value).some((entry) => containsNonWhitespaceText(entry, depth + 1));
	}
	return false;
}

/**
 * 识别缺失标准正文（audioTranscription.text / part.text 为空）却携带文字或其他不可解析载荷的 part，
 * 防止静默丢句，也绝不以 words 拼接猜测缺失正文。
 */
function hasUnparseablePartTextContent(
	part: Record<string, unknown>,
	audioTranscription: Record<string, unknown> | undefined
): boolean {
	if (audioTranscription) {
		const rawWords = audioTranscription.words;
		if (rawWords !== undefined) {
			if (!Array.isArray(rawWords)) {
				if (containsNonWhitespaceText(rawWords)) {
					return true;
				}
			} else {
				for (const entry of rawWords) {
					if (typeof entry === "string" && entry.trim().length > 0) {
						return true;
					}
					if (isRecord(entry)) {
						if (typeof entry.word === "string" && entry.word.trim().length > 0) {
							return true;
						}
						if (typeof entry.text === "string" && entry.text.trim().length > 0) {
							return true;
						}
						for (const [key, val] of Object.entries(entry)) {
							if (!BENIGN_WORD_METADATA_KEYS.has(key) && containsNonWhitespaceText(val)) {
								return true;
							}
						}
					}
				}
			}
		}

		for (const [key, val] of Object.entries(audioTranscription)) {
			if (!BENIGN_EMPTY_AUDIO_TRANSCRIPTION_KEYS.has(key) && containsNonWhitespaceText(val)) {
				return true;
			}
		}
	}

	for (const [key, val] of Object.entries(part)) {
		if (!BENIGN_EMPTY_PART_KEYS.has(key) && containsNonWhitespaceText(val)) {
			return true;
		}
	}

	return false;
}

/**
 * 在保留原文顺序的前提下，选出最长非递减句起点子序列（LNDS）。
 * 平局优先保留先出现的起点，允许句起点有序的跨说话人插话重叠，精准识别并剥离句起点回退或孤立跳高异常。
 */
function selectLongestNonDecreasingStartIndices(
	starts: readonly (number | undefined)[]
): Set<number> {
	const timedIndices: number[] = [];
	for (let index = 0; index < starts.length; index += 1) {
		if (starts[index] !== undefined) {
			timedIndices.push(index);
		}
	}
	if (timedIndices.length <= 1) {
		return new Set<number>(timedIndices);
	}

	let alreadyOrdered = true;
	for (let index = 1; index < timedIndices.length; index += 1) {
		if (starts[timedIndices[index]]! < starts[timedIndices[index - 1]]!) {
			alreadyOrdered = false;
			break;
		}
	}
	if (alreadyOrdered) {
		return new Set<number>(timedIndices);
	}

	const count = timedIndices.length;
	const dp = new Array<number>(count).fill(1);
	const prev = new Array<number>(count).fill(-1);

	let bestLength = 1;
	let bestEnd = 0;

	for (let current = 0; current < count; current += 1) {
		const currentStart = starts[timedIndices[current]]!;
		for (let earlier = 0; earlier < current; earlier += 1) {
			const earlierStart = starts[timedIndices[earlier]]!;
			if (currentStart >= earlierStart && dp[earlier] + 1 > dp[current]) {
				dp[current] = dp[earlier] + 1;
				prev[current] = earlier;
			}
		}
		if (dp[current] > bestLength) {
			bestLength = dp[current];
			bestEnd = current;
		}
	}

	const kept = new Set<number>();
	for (let cursor = bestEnd; cursor !== -1; cursor = prev[cursor]) {
		kept.add(timedIndices[cursor]);
	}
	return kept;
}

function areResumeUtteranceWordsValid(
	words: unknown,
	utteranceStart: number,
	utteranceEnd: number,
	minBound: number,
	maxBound: number
): words is readonly TranscriptionWord[] {
	if (!Array.isArray(words)) {
		return false;
	}
	let lastWordStart = minBound;
	for (const word of words as readonly unknown[]) {
		if (!isRecord(word) || typeof word.text !== "string") {
			return false;
		}
		const hasStart = word.startSeconds !== undefined;
		const hasEnd = word.endSeconds !== undefined;
		if (hasStart !== hasEnd) {
			return false;
		}
		if (hasStart && hasEnd) {
			if (
				typeof word.startSeconds !== "number" ||
				typeof word.endSeconds !== "number" ||
				!Number.isFinite(word.startSeconds) ||
				!Number.isFinite(word.endSeconds) ||
				word.startSeconds < minBound ||
				word.startSeconds < lastWordStart ||
				word.endSeconds < word.startSeconds ||
				word.endSeconds > maxBound ||
				word.startSeconds < utteranceStart ||
				word.endSeconds > utteranceEnd
			) {
				return false;
			}
			lastWordStart = word.startSeconds;
		}
	}
	return true;
}

function sanitizeResumeSegmentUtterances(
	rawUtterances: readonly TranscriptionUtterance[],
	segmentText: string,
	segmentStartSeconds: number,
	segmentEndSeconds: number
): { utterances?: TranscriptionUtterance[]; quality?: GoogleTranscribeQualitySummary } {
	if (!Array.isArray(rawUtterances) || rawUtterances.length === 0) {
		return { utterances: undefined, quality: undefined };
	}

	const tolerance = durationTolerance(segmentEndSeconds - segmentStartSeconds);
	const minBound = Math.max(0, segmentStartSeconds - SEGMENT_CONTINUITY_TOLERANCE_SECONDS);
	const maxBound = segmentEndSeconds + tolerance;

	interface CleanedResumeUtterance {
		speakerId: string;
		text: string;
		startSeconds?: number;
		endSeconds?: number;
		words?: TranscriptionWord[];
	}

	const cleaned: CleanedResumeUtterance[] = [];
	let degradedTimestampCount = 0;
	let invalidSpeakerCount = 0;
	let unidentifiedSpeakerParts = 0;

	for (const utterance of rawUtterances) {
		if (!isRecord(utterance) || typeof utterance.text !== "string" || !utterance.text.trim()) {
			// 若任一 utterance 缺失正文，整组回退为纯文本（由 segment.text 完整保全正文），绝不丢失正文或崩溃。
			return {
				utterances: undefined,
				quality: sanitizeGoogleTranscribeQualitySummary({
					warnings: ["metadata_absent_plain_text"],
					affectedSegments: 1,
					totalSegments: 1
				})
			};
		}

		let speakerId = "";
		if (typeof utterance.speakerId === "string") {
			const trimmedSpeaker = utterance.speakerId.trim();
			if (trimmedSpeaker) {
				if (SPEAKER_LABEL_PATTERN.test(trimmedSpeaker)) {
					speakerId = trimmedSpeaker;
				} else {
					invalidSpeakerCount += 1;
				}
			}
		} else {
			invalidSpeakerCount += 1;
		}
		if (!speakerId) {
			unidentifiedSpeakerParts += 1;
		}

		const hasStart = utterance.startSeconds !== undefined;
		const hasEnd = utterance.endSeconds !== undefined;
		const hasWords = utterance.words !== undefined;
		let startSeconds: number | undefined;
		let endSeconds: number | undefined;
		let words: TranscriptionWord[] | undefined;
		let timingDegraded = false;

		if (hasStart || hasEnd) {
			if (
				typeof utterance.startSeconds === "number" &&
				typeof utterance.endSeconds === "number" &&
				Number.isFinite(utterance.startSeconds) &&
				Number.isFinite(utterance.endSeconds) &&
				utterance.startSeconds >= minBound &&
				utterance.endSeconds >= utterance.startSeconds &&
				utterance.endSeconds <= maxBound
			) {
				if (hasWords) {
					const candidateWords: unknown = utterance.words;
					if (
						areResumeUtteranceWordsValid(
							candidateWords,
							utterance.startSeconds,
							utterance.endSeconds,
							minBound,
							maxBound
						)
					) {
						startSeconds = utterance.startSeconds;
						endSeconds = utterance.endSeconds;
						words = candidateWords.map((word): TranscriptionWord => ({
							text: word.text,
							...(word.startSeconds !== undefined && word.endSeconds !== undefined
								? { startSeconds: word.startSeconds, endSeconds: word.endSeconds }
								: {})
						}));
					} else {
						timingDegraded = true;
					}
				} else {
					startSeconds = utterance.startSeconds;
					endSeconds = utterance.endSeconds;
				}
			} else {
				timingDegraded = true;
			}
		} else if (hasWords) {
			// 无句级时间但存在异常 words 时直接剥离并告警，防止脏 words 透传
			if (!Array.isArray(utterance.words) || utterance.words.length > 0) {
				timingDegraded = true;
			}
		}

		if (timingDegraded) {
			degradedTimestampCount += 1;
		}

		cleaned.push({
			speakerId,
			text: utterance.text,
			...(startSeconds !== undefined && endSeconds !== undefined ? { startSeconds, endSeconds } : {}),
			...(words ? { words } : {})
		});
	}

	if (!doesUtterancesCoverSegmentText(cleaned, segmentText)) {
		// 断点 utterances 缺失或篡改了 segment.text 中的句子：回退为纯文本（由 segment.text 完整保留正文），避免模板仅渲染残缺 utterances 导致漏字。
		const fallbackWarnings: GoogleTranscribeQualityWarningCode[] = ["metadata_absent_plain_text"];
		if (degradedTimestampCount > 0) {
			fallbackWarnings.push("word_timestamps_degraded");
		}
		if (invalidSpeakerCount > 0) {
			fallbackWarnings.push("speaker_labels_invalid");
		}
		return {
			utterances: undefined,
			quality: sanitizeGoogleTranscribeQualitySummary({
				warnings: fallbackWarnings,
				affectedSegments: 1,
				totalSegments: 1,
				...(degradedTimestampCount > 0 ? { degradedTimestampCount } : {}),
				...(unidentifiedSpeakerParts > 0 ? { unidentifiedSpeakerParts } : {})
			})
		};
	}

	const keptStarts = selectLongestNonDecreasingStartIndices(
		cleaned.map((item) => item.startSeconds)
	);
	for (let index = 0; index < cleaned.length; index += 1) {
		const item = cleaned[index];
		if (item.startSeconds !== undefined && !keptStarts.has(index)) {
			item.startSeconds = undefined;
			item.endSeconds = undefined;
			item.words = undefined;
			degradedTimestampCount += 1;
		}
	}

	const hasAnySpeaker = cleaned.some((item) => item.speakerId !== "");
	const hasAnyTimestamp = cleaned.some((item) => item.startSeconds !== undefined && item.endSeconds !== undefined);

	const warningCodes: GoogleTranscribeQualityWarningCode[] = [];
	if (degradedTimestampCount > 0) {
		warningCodes.push("word_timestamps_degraded");
	}
	if (invalidSpeakerCount > 0) {
		warningCodes.push("speaker_labels_invalid");
	}

	const quality =
		warningCodes.length > 0
			? sanitizeGoogleTranscribeQualitySummary({
				warnings: warningCodes,
				affectedSegments: 1,
				totalSegments: 1,
				...(degradedTimestampCount > 0 ? { degradedTimestampCount } : {}),
				...(unidentifiedSpeakerParts > 0 ? { unidentifiedSpeakerParts } : {})
			})
			: undefined;

	if (!hasAnySpeaker && !hasAnyTimestamp) {
		return { utterances: undefined, quality };
	}

	return {
		utterances: cleaned.map((item) => ({
			speakerId: item.speakerId,
			text: item.text,
			...(item.startSeconds !== undefined && item.endSeconds !== undefined
				? { startSeconds: item.startSeconds, endSeconds: item.endSeconds }
				: {}),
			...(item.words ? { words: item.words } : {})
		})),
		quality
	};
}

function joinSpeechFragments(left: string, right: string): string {
	if (!left) {
		return right;
	}
	if (!right) {
		return left;
	}
	const needsSpace =
		(/[A-Za-z0-9.,!?;:)\]"']$/.test(left) && /^[A-Za-z0-9(["']/.test(right)) ||
		(/[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right));
	return needsSpace ? `${left} ${right}` : `${left}${right}`;
}

interface GoogleErrorSignals {
	statuses: Set<string>;
	reasons: Set<string>;
	combinedLower: string;
}

function extractGoogleErrorClassificationSignals(data: unknown, rawText: string): GoogleErrorSignals {
	const statuses = new Set<string>();
	const reasons = new Set<string>();
	const textParts: string[] = [];

	if (isRecord(data) && isRecord(data.error)) {
		if (typeof data.error.status === "string") {
			statuses.add(data.error.status.trim().toUpperCase());
			textParts.push(data.error.status);
		}
		if (typeof data.error.message === "string") {
			textParts.push(data.error.message);
		}
		if (Array.isArray(data.error.details)) {
			for (const detail of data.error.details) {
				if (!isRecord(detail)) {
					continue;
				}
				if (typeof detail.reason === "string") {
					reasons.add(detail.reason.trim().toUpperCase());
					textParts.push(detail.reason);
				}
				if (typeof detail.message === "string") {
					textParts.push(detail.message);
				}
				if (isRecord(detail.metadata)) {
					for (const value of Object.values(detail.metadata)) {
						if (typeof value === "string") {
							textParts.push(value);
						}
					}
				}
			}
		}
	}

	if (textParts.length === 0 && rawText) {
		textParts.push(rawText.slice(0, 2000));
	}

	return {
		statuses,
		reasons,
		combinedLower: textParts.join(" ").toLowerCase()
	};
}

function isFreeTierVerificationRequired(signal: GoogleErrorSignals): boolean {
	return (
		signal.reasons.has("FREE_TIER_VERIFICATION_REQUIRED") ||
		signal.statuses.has("FREE_TIER_VERIFICATION_REQUIRED") ||
		/free_tier_verification_required|free tier verification/i.test(signal.combinedLower)
	);
}

function isRegionUnavailable(status: number, signal: GoogleErrorSignals): boolean {
	if (status !== 400 && status !== 403 && status !== 451) {
		return false;
	}
	return (
		signal.reasons.has("USER_LOCATION_NOT_SUPPORTED") ||
		signal.reasons.has("LOCATION_NOT_SUPPORTED") ||
		/user location is not supported|location is not supported|region is not supported|not available in your (country|region|location)|restricted location|geo[_ -]?blocked/.test(
			signal.combinedLower
		)
	);
}

function isQuotaOrBillingExhausted(status: number, signal: GoogleErrorSignals): boolean {
	if (status === 402) {
		return true;
	}
	if (
		signal.reasons.has("QUOTA_EXCEEDED") ||
		signal.reasons.has("RATE_LIMIT_EXCEEDED_DAILY") ||
		signal.reasons.has("BILLING_DISABLED") ||
		signal.reasons.has("BILLING_NOT_ACTIVE") ||
		signal.reasons.has("FREE_TIER_EXCEEDED")
	) {
		return true;
	}
	return (
		(status === 429 || status === 403 || signal.statuses.has("RESOURCE_EXHAUSTED")) &&
		/exceeded your current quota|insufficient[_ -]?quota|quota[_ -]?exceeded|daily quota|per[- ]?day|rpd|limit:\s*0|billing|credit|balance|free tier.*limit|paid tier/.test(
			signal.combinedLower
		)
	);
}

function isPayloadTooLarge(signal: GoogleErrorSignals): boolean {
	return (
		signal.reasons.has("PAYLOAD_TOO_LARGE") ||
		signal.reasons.has("REQUEST_TOO_LARGE") ||
		/payload too large|request entity too large|request payload size exceeds|exceeds the maximum size|100\s*mb/.test(
			signal.combinedLower
		)
	);
}

function isInvalidModel(signal: GoogleErrorSignals): boolean {
	return (
		signal.statuses.has("NOT_FOUND") ||
		signal.reasons.has("MODEL_NOT_FOUND") ||
		/models\/[^\s]+ is not found|model not found|invalid[_ -]?model|not supported for generatecontent|unknown model/.test(
			signal.combinedLower
		)
	);
}

function isAuthenticationOrPermissionError(signal: GoogleErrorSignals): boolean {
	return (
		signal.statuses.has("UNAUTHENTICATED") ||
		signal.statuses.has("PERMISSION_DENIED") ||
		signal.reasons.has("API_KEY_INVALID") ||
		signal.reasons.has("API_KEY_SERVICE_BLOCKED") ||
		/api key not valid|invalid api key|api_key_invalid|permission denied|unauthenticated/.test(
			signal.combinedLower
		)
	);
}

function resolveProtocolModelPolicy(
	model: string | undefined,
	detailsContext: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind" | "model">> = {}
): GoogleTranscribeModelPolicy {
	if (model === undefined) {
		return resolveGoogleTranscribeModelPolicy(GOOGLE_TRANSCRIBE_DEFAULT_MODEL);
	}
	const validated = resolveGoogleTranscribeModel(model, detailsContext);
	return resolveGoogleTranscribeModelPolicy(validated);
}

function findLowEnergyPcm16Boundary(
	pcmBytes: Uint8Array,
	sampleRate: number,
	targetSeconds: number
): number | null {
	const sampleCount = Math.floor(pcmBytes.byteLength / 2);
	if (sampleRate <= 0 || sampleCount <= 0) {
		return null;
	}
	const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 2);
	const searchStartSample = Math.max(0, Math.floor((targetSeconds - LONG_AUDIO_SILENCE_SEARCH_SECONDS) * sampleRate));
	const searchEndSample = Math.min(sampleCount, Math.ceil((targetSeconds + LONG_AUDIO_SILENCE_SEARCH_SECONDS) * sampleRate));
	const windowSampleCount = Math.max(1, Math.round(LONG_AUDIO_SILENCE_WINDOW_SECONDS * sampleRate));
	const stepSampleCount = Math.max(1, Math.round(windowSampleCount / 2));

	let bestRms = Number.POSITIVE_INFINITY;
	let bestSample = -1;
	let bestDistanceToTarget = Number.POSITIVE_INFINITY;

	for (
		let sampleIndex = searchStartSample;
		sampleIndex + windowSampleCount <= searchEndSample;
		sampleIndex += stepSampleCount
	) {
		let sumSquares = 0;
		for (let offset = 0; offset < windowSampleCount; offset += 1) {
			const normalized = view.getInt16((sampleIndex + offset) * 2, true) / 0x8000;
			sumSquares += normalized * normalized;
		}
		const rms = Math.sqrt(sumSquares / windowSampleCount);
		const centerSample = sampleIndex + Math.floor(windowSampleCount / 2);
		const distanceToTarget = Math.abs(centerSample / sampleRate - targetSeconds);
		if (rms < bestRms || (rms === bestRms && distanceToTarget < bestDistanceToTarget)) {
			bestRms = rms;
			bestSample = centerSample;
			bestDistanceToTarget = distanceToTarget;
		}
	}

	if (bestSample < 0 || bestRms > LONG_AUDIO_SILENCE_RMS_THRESHOLD) {
		return null;
	}
	return bestSample / sampleRate;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
