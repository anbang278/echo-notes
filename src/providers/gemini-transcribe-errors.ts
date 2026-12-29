import {
	isGoogleTranscribeModelId,
	type GoogleTranscribeCopyLanguage,
	type GoogleTranscribeModelId
} from "./gemini-model-catalog";
import type { TranscriptionErrorCode } from "./transcription-provider";

export const GOOGLE_TRANSCRIBE_MAX_503_RETRIES = 2;

export type GoogleTranscribeFailureKind =
	| "http_400"
	| "http_401"
	| "http_403"
	| "http_413"
	| "http_415"
	| "http_429"
	| "http_500"
	| "http_502"
	| "http_503"
	| "http_504"
	| "http_other"
	| "authentication_failed"
	| "free_tier_verification_required"
	| "region_unavailable"
	| "quota_exceeded"
	| "invalid_model"
	| "invalid_response"
	| "response_truncated"
	| "response_blocked"
	| "response_incomplete"
	| "response_empty"
	| "response_structure_invalid"
	| "response_json_invalid"
	| "audio_decode_error"
	| "missing_api_key"
	| "unsupported_format"
	| "unsupported_audio"
	| "timeout"
	| "network"
	| "cancelled"
	| "source_changed"
	| "local_configuration_changed";

export type GoogleTranscribeControlledFinishReason =
	| "MAX_TOKENS"
	| "SAFETY"
	| "RECITATION"
	| "LANGUAGE"
	| "OTHER"
	| "BLOCKLIST"
	| "PROHIBITED_CONTENT"
	| "SPII"
	| "MALFORMED_FUNCTION_CALL"
	| "IMAGE_SAFETY"
	| "IMAGE_PROHIBITED_CONTENT"
	| "IMAGE_RECITATION"
	| "FINISH_REASON_UNSPECIFIED"
	| "MISSING"
	| "UNKNOWN";

export type GoogleTranscribeControlledBlockReason =
	| "SAFETY"
	| "OTHER"
	| "BLOCKLIST"
	| "PROHIBITED_CONTENT"
	| "IMAGE_SAFETY"
	| "UNKNOWN";

export type GoogleTranscribeQualityWarningCode =
	| "word_timestamps_degraded"
	| "word_timestamps_missing"
	| "speaker_labels_missing"
	| "speaker_labels_invalid"
	| "metadata_absent_plain_text";

export interface GoogleTranscribeQualitySummary {
	warnings: GoogleTranscribeQualityWarningCode[];
	affectedSegments?: number;
	totalSegments?: number;
	degradedTimestampCount?: number;
	missingTimestampParts?: number;
	unidentifiedSpeakerParts?: number;
}

export interface GoogleTranscribeErrorDetails {
	failureKind: GoogleTranscribeFailureKind;
	httpStatus?: number;
	/** Whitelisted Google model ID only; unknown or injected values are dropped. */
	model?: GoogleTranscribeModelId;
	/** Whitelisted controlled finishReason only; unknown strings collapse to "UNKNOWN". */
	finishReason?: GoogleTranscribeControlledFinishReason;
	/** Whitelisted controlled blockReason only; unknown strings collapse to "UNKNOWN". */
	blockReason?: GoogleTranscribeControlledBlockReason;
	/** Non-negative integer candidate count for candidate/structure anomalies. */
	candidateCount?: number;
	audioDurationSeconds?: number;
	segmentDurationSeconds?: number;
	segmentStartSeconds?: number;
	segmentEndSeconds?: number;
	segmentRangeText?: string;
	segmentIndex?: number;
	totalSegments?: number;
	completedSegments: number;
	retryAttempts: number;
	maxRetryAttempts: number;
	retryConsentGranted: boolean;
	/** True when attributed from a legacy 0.6.4 task/session that had no 503 retry checkbox. */
	legacyNoRetryOption?: boolean;
	retryAfterSeconds?: number;
	retryWaitExceeded?: boolean;
	suggestedWaitSeconds?: number;
	/** Bound diagnostic session ID for strict attribution; never inferred from unrelated logs. */
	diagnosticSessionId?: string;
}

const VALID_GOOGLE_FAILURE_KINDS = new Set<GoogleTranscribeFailureKind>([
	"http_400",
	"http_401",
	"http_403",
	"http_413",
	"http_415",
	"http_429",
	"http_500",
	"http_502",
	"http_503",
	"http_504",
	"http_other",
	"authentication_failed",
	"free_tier_verification_required",
	"region_unavailable",
	"quota_exceeded",
	"invalid_model",
	"invalid_response",
	"response_truncated",
	"response_blocked",
	"response_incomplete",
	"response_empty",
	"response_structure_invalid",
	"response_json_invalid",
	"audio_decode_error",
	"missing_api_key",
	"unsupported_format",
	"unsupported_audio",
	"timeout",
	"network",
	"cancelled",
	"source_changed",
	"local_configuration_changed"
]);

const VALID_GOOGLE_FINISH_REASONS = new Set<GoogleTranscribeControlledFinishReason>([
	"MAX_TOKENS",
	"SAFETY",
	"RECITATION",
	"LANGUAGE",
	"OTHER",
	"BLOCKLIST",
	"PROHIBITED_CONTENT",
	"SPII",
	"MALFORMED_FUNCTION_CALL",
	"IMAGE_SAFETY",
	"IMAGE_PROHIBITED_CONTENT",
	"IMAGE_RECITATION",
	"FINISH_REASON_UNSPECIFIED",
	"MISSING",
	"UNKNOWN"
]);

const VALID_GOOGLE_BLOCK_REASONS = new Set<GoogleTranscribeControlledBlockReason>([
	"SAFETY",
	"OTHER",
	"BLOCKLIST",
	"PROHIBITED_CONTENT",
	"IMAGE_SAFETY",
	"UNKNOWN"
]);

const GOOGLE_QUALITY_WARNING_ORDER: readonly GoogleTranscribeQualityWarningCode[] = [
	"word_timestamps_degraded",
	"word_timestamps_missing",
	"speaker_labels_missing",
	"speaker_labels_invalid",
	"metadata_absent_plain_text"
];

const VALID_GOOGLE_QUALITY_WARNING_CODES = new Set<GoogleTranscribeQualityWarningCode>(
	GOOGLE_QUALITY_WARNING_ORDER
);

const GOOGLE_QUALITY_WARNING_COPY: Readonly<
	Record<GoogleTranscribeQualityWarningCode, Readonly<Record<GoogleTranscribeCopyLanguage, string>>>
> = {
	word_timestamps_degraded: {
		zh: "部分词级或片段时间戳存在异常（如倒退、错位、缺单侧或越界），已忽略不可靠时间戳并完整保留转写正文与有效时间，请对照录音核对。",
		en: "Some word or segment timestamps were unreliable (such as out-of-order, incomplete, or out-of-range offsets); unreliable timestamps were ignored while the full transcript text and valid timings were preserved. Please verify against the recording."
	},
	word_timestamps_missing: {
		zh: "部分或全部片段缺少词级时间戳，已保留完整正文并跳过缺失时段的时间显示，请对照录音核对时间。",
		en: "Some or all segments lacked word-level timestamps; the full transcript text was preserved with missing timings omitted. Please verify timing against the recording."
	},
	speaker_labels_missing: {
		zh: "部分转写片段缺少发言人标记，已保留全部正文与有效时间且未杜撰发言人，请对照录音核对。",
		en: "Some transcript segments lacked speaker labels; all text and valid timings were preserved without inventing speakers. Please verify against the recording."
	},
	speaker_labels_invalid: {
		zh: "部分发言人标记不完整或超出单段最多 8 位发言人范围，已保留完整转写正文与有效时间且未杜撰发言人，请对照录音核对。",
		en: "Some speaker labels were malformed or exceeded the 8-speaker per-segment limit; full transcript text and valid timings were preserved without inventing speakers. Please verify against the recording."
	},
	metadata_absent_plain_text: {
		zh: "Google 未返回可靠的发言人或时间标记，已降级保留完整纯文本转写正文，请对照录音核对。",
		en: "Google returned no reliable speaker or timestamp metadata; the full plain-text transcript was preserved. Please verify against the recording."
	}
};

/** Exact legacy quality warning texts from 0.6.4–0.6.6 mapped strictly back to controlled codes; never echoes arbitrary strings. */
const LEGACY_GOOGLE_QUALITY_TEXT_TO_CODE: ReadonlyArray<readonly [string, GoogleTranscribeQualityWarningCode]> = [
	["Google 未返回发言人或时间标记，已保留完整转写正文，请对照录音核对。", "metadata_absent_plain_text"],
	["Google 未返回可靠的发言人或时间标记，已降级保留完整纯文本转写正文，请对照录音核对。", "metadata_absent_plain_text"],
	["发言人标记超出支持范围（最多 8 位匿名发言人），已保留完整转写正文，请对照录音核对。", "speaker_labels_invalid"],
	["部分发言人标记不完整或超出单段最多 8 位发言人范围，已保留完整转写正文与有效时间且未杜撰发言人，请对照录音核对。", "speaker_labels_invalid"],
	["部分转写片段缺少发言人标记，已保留全部正文与有效时间且未杜撰发言人，请对照录音核对。", "speaker_labels_missing"],
	["部分或全部片段缺少词级时间戳，已保留正文并跳过缺失时段的时间显示，请对照录音核对时间。", "word_timestamps_missing"],
	["部分或全部片段缺少词级时间戳，已保留完整正文并跳过缺失时段的时间显示，请对照录音核对时间。", "word_timestamps_missing"],
	[GOOGLE_QUALITY_WARNING_COPY.word_timestamps_degraded.zh, "word_timestamps_degraded"]
];

const SAFE_SEGMENT_RANGE_PATTERN = /^\d{2}:\d{2}(?::\d{2})?-\d{2}:\d{2}(?::\d{2})?$/;
const SAFE_DIAGNOSTIC_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

function readStrictNonNegativeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0
		? value
		: undefined;
}

export function normalizeGoogleTranscribeFinishReason(
	value: unknown
): GoogleTranscribeControlledFinishReason | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== "string") {
		return "UNKNOWN";
	}
	const normalized = value.trim().toUpperCase();
	if (!normalized) {
		return "MISSING";
	}
	return VALID_GOOGLE_FINISH_REASONS.has(normalized as GoogleTranscribeControlledFinishReason)
		? (normalized as GoogleTranscribeControlledFinishReason)
		: "UNKNOWN";
}

export function normalizeGoogleTranscribeBlockReason(
	value: unknown
): GoogleTranscribeControlledBlockReason | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== "string") {
		return "UNKNOWN";
	}
	const normalized = value.trim().toUpperCase();
	if (!normalized || normalized === "BLOCK_REASON_UNSPECIFIED") {
		return undefined;
	}
	return VALID_GOOGLE_BLOCK_REASONS.has(normalized as GoogleTranscribeControlledBlockReason)
		? (normalized as GoogleTranscribeControlledBlockReason)
		: "UNKNOWN";
}

/** Strictly sanitize structured Google quality warnings so only controlled enum codes and non-negative integers persist. */
export function sanitizeGoogleTranscribeQualitySummary(value: unknown): GoogleTranscribeQualitySummary | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const raw = value as Record<string, unknown>;
	if (!Array.isArray(raw.warnings)) {
		return undefined;
	}
	const seen = new Set<GoogleTranscribeQualityWarningCode>();
	for (const entry of raw.warnings) {
		if (typeof entry === "string" && VALID_GOOGLE_QUALITY_WARNING_CODES.has(entry as GoogleTranscribeQualityWarningCode)) {
			seen.add(entry as GoogleTranscribeQualityWarningCode);
		}
	}
	if (seen.size === 0) {
		return undefined;
	}
	const warnings = GOOGLE_QUALITY_WARNING_ORDER.filter((code) => seen.has(code));
	const totalSegments = readPositiveInt(raw.totalSegments);
	const rawAffectedSegments = readPositiveInt(raw.affectedSegments);
	const affectedSegments =
		rawAffectedSegments !== undefined
			? totalSegments !== undefined
				? Math.min(rawAffectedSegments, totalSegments)
				: rawAffectedSegments
			: undefined;
	const degradedTimestampCount = readPositiveInt(raw.degradedTimestampCount);
	const missingTimestampParts = readPositiveInt(raw.missingTimestampParts);
	const unidentifiedSpeakerParts = readPositiveInt(raw.unidentifiedSpeakerParts);

	return {
		warnings,
		...(affectedSegments !== undefined ? { affectedSegments } : {}),
		...(totalSegments !== undefined ? { totalSegments } : {}),
		...(degradedTimestampCount !== undefined ? { degradedTimestampCount } : {}),
		...(missingTimestampParts !== undefined ? { missingTimestampParts } : {}),
		...(unidentifiedSpeakerParts !== undefined ? { unidentifiedSpeakerParts } : {})
	};
}

export function mergeGoogleTranscribeQualitySummaries(
	summaries: readonly (GoogleTranscribeQualitySummary | undefined)[],
	totalSegments?: number
): GoogleTranscribeQualitySummary | undefined {
	const seen = new Set<GoogleTranscribeQualityWarningCode>();
	let affectedSegments = 0;
	let maxTotalSegments = readPositiveInt(totalSegments);
	let degradedTimestampCount = 0;
	let missingTimestampParts = 0;
	let unidentifiedSpeakerParts = 0;

	for (const item of summaries) {
		const safe = sanitizeGoogleTranscribeQualitySummary(item);
		if (!safe) {
			continue;
		}
		for (const code of safe.warnings) {
			seen.add(code);
		}
		affectedSegments += safe.affectedSegments ?? 1;
		if (safe.totalSegments !== undefined) {
			maxTotalSegments = maxTotalSegments !== undefined
				? Math.max(maxTotalSegments, safe.totalSegments)
				: safe.totalSegments;
		}
		degradedTimestampCount += safe.degradedTimestampCount ?? 0;
		missingTimestampParts += safe.missingTimestampParts ?? 0;
		unidentifiedSpeakerParts += safe.unidentifiedSpeakerParts ?? 0;
	}

	if (seen.size === 0) {
		return undefined;
	}

	return sanitizeGoogleTranscribeQualitySummary({
		warnings: GOOGLE_QUALITY_WARNING_ORDER.filter((code) => seen.has(code)),
		...(affectedSegments > 0 ? { affectedSegments } : {}),
		...(maxTotalSegments !== undefined ? { totalSegments: maxTotalSegments } : {}),
		...(degradedTimestampCount > 0 ? { degradedTimestampCount } : {}),
		...(missingTimestampParts > 0 ? { missingTimestampParts } : {}),
		...(unidentifiedSpeakerParts > 0 ? { unidentifiedSpeakerParts } : {})
	});
}

export function formatGoogleTranscribeQualityWarning(
	code: GoogleTranscribeQualityWarningCode,
	language: GoogleTranscribeCopyLanguage = "zh"
): string {
	return GOOGLE_QUALITY_WARNING_COPY[code][language];
}

export function formatGoogleTranscribeQualityWarnings(
	summary: GoogleTranscribeQualitySummary | undefined,
	language: GoogleTranscribeCopyLanguage = "zh"
): string[] {
	const safe = sanitizeGoogleTranscribeQualitySummary(summary);
	if (!safe) {
		return [];
	}
	return safe.warnings.map((code) => formatGoogleTranscribeQualityWarning(code, language));
}

export function inferLegacyGoogleQualitySummaryFromText(
	text: string | undefined
): GoogleTranscribeQualitySummary | undefined {
	if (!text) {
		return undefined;
	}
	const parts = text.split(/[；;\n]+/).map((part) => part.trim()).filter(Boolean);
	if (parts.length === 0) {
		return undefined;
	}
	const matched = new Set<GoogleTranscribeQualityWarningCode>();
	for (const part of parts) {
		const hit = LEGACY_GOOGLE_QUALITY_TEXT_TO_CODE.find(([legacyText]) => legacyText === part);
		if (!hit) {
			return undefined;
		}
		matched.add(hit[1]);
	}
	return matched.size > 0
		? sanitizeGoogleTranscribeQualitySummary({ warnings: Array.from(matched) })
		: undefined;
}

function readNonNegativeFinite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.round(value * 1000) / 1000
		: undefined;
}

function readNonNegativeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.floor(value)
		: undefined;
}

function readPositiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 1
		? Math.floor(value)
		: undefined;
}

function formatControlledClock(seconds: number): string {
	const totalSeconds = Math.max(0, Math.round(seconds));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const remainingSeconds = totalSeconds % 60;
	if (hours > 0) {
		return [hours, minutes, remainingSeconds].map((part) => String(part).padStart(2, "0")).join(":");
	}
	return [minutes, remainingSeconds].map((part) => String(part).padStart(2, "0")).join(":");
}

export function resolveGoogleSegmentRangeText(details: GoogleTranscribeErrorDetails): string | undefined {
	if (details.segmentRangeText && SAFE_SEGMENT_RANGE_PATTERN.test(details.segmentRangeText)) {
		return details.segmentRangeText;
	}
	if (
		details.segmentStartSeconds !== undefined &&
		details.segmentEndSeconds !== undefined &&
		details.segmentEndSeconds >= details.segmentStartSeconds
	) {
		return `${formatControlledClock(details.segmentStartSeconds)}-${formatControlledClock(details.segmentEndSeconds)}`;
	}
	return undefined;
}

/** Strictly sanitize structured Google failure metadata so no raw body, key, transcript, or filename can ever enter. */
export function sanitizeGoogleTranscribeErrorDetails(value: unknown): GoogleTranscribeErrorDetails | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const raw = value as Record<string, unknown>;
	if (typeof raw.failureKind !== "string" || !VALID_GOOGLE_FAILURE_KINDS.has(raw.failureKind as GoogleTranscribeFailureKind)) {
		return undefined;
	}
	const httpStatus = readPositiveInt(raw.httpStatus);
	const safeHttpStatus = httpStatus !== undefined && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : undefined;
	const model = typeof raw.model === "string" && isGoogleTranscribeModelId(raw.model) ? raw.model : undefined;
	const finishReason = normalizeGoogleTranscribeFinishReason(raw.finishReason);
	const blockReason = normalizeGoogleTranscribeBlockReason(raw.blockReason);
	const candidateCount = readStrictNonNegativeInt(raw.candidateCount);
	const audioDurationSeconds = readNonNegativeFinite(raw.audioDurationSeconds);
	const segmentDurationSeconds = readNonNegativeFinite(raw.segmentDurationSeconds);
	const segmentStartSeconds = readNonNegativeFinite(raw.segmentStartSeconds);
	const segmentEndSeconds = readNonNegativeFinite(raw.segmentEndSeconds);
	const segmentRangeText =
		typeof raw.segmentRangeText === "string" && SAFE_SEGMENT_RANGE_PATTERN.test(raw.segmentRangeText.trim())
			? raw.segmentRangeText.trim()
			: segmentStartSeconds !== undefined && segmentEndSeconds !== undefined && segmentEndSeconds >= segmentStartSeconds
				? `${formatControlledClock(segmentStartSeconds)}-${formatControlledClock(segmentEndSeconds)}`
				: undefined;
	const totalSegments = readPositiveInt(raw.totalSegments);
	const segmentIndex = readPositiveInt(raw.segmentIndex);
	const completedSegments = readNonNegativeInt(raw.completedSegments) ?? 0;
	const retryAttempts = readNonNegativeInt(raw.retryAttempts) ?? 0;
	const maxRetryAttempts = readNonNegativeInt(raw.maxRetryAttempts) ?? GOOGLE_TRANSCRIBE_MAX_503_RETRIES;
	const retryAfterSeconds = readNonNegativeInt(raw.retryAfterSeconds);
	const suggestedWaitSeconds = readNonNegativeInt(raw.suggestedWaitSeconds);
	const diagnosticSessionId =
		typeof raw.diagnosticSessionId === "string" && SAFE_DIAGNOSTIC_SESSION_ID_PATTERN.test(raw.diagnosticSessionId.trim())
			? raw.diagnosticSessionId.trim()
			: undefined;

	return {
		failureKind: raw.failureKind as GoogleTranscribeFailureKind,
		...(safeHttpStatus !== undefined ? { httpStatus: safeHttpStatus } : {}),
		...(model ? { model } : {}),
		...(finishReason ? { finishReason } : {}),
		...(blockReason ? { blockReason } : {}),
		...(candidateCount !== undefined ? { candidateCount } : {}),
		...(audioDurationSeconds !== undefined ? { audioDurationSeconds } : {}),
		...(segmentDurationSeconds !== undefined ? { segmentDurationSeconds } : {}),
		...(segmentStartSeconds !== undefined ? { segmentStartSeconds } : {}),
		...(segmentEndSeconds !== undefined ? { segmentEndSeconds } : {}),
		...(segmentRangeText ? { segmentRangeText } : {}),
		...(segmentIndex !== undefined ? { segmentIndex } : {}),
		...(totalSegments !== undefined ? { totalSegments } : {}),
		completedSegments: totalSegments !== undefined ? Math.min(completedSegments, totalSegments) : completedSegments,
		retryAttempts,
		maxRetryAttempts,
		retryConsentGranted: raw.retryConsentGranted === true,
		...(raw.legacyNoRetryOption === true ? { legacyNoRetryOption: true } : {}),
		...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
		...(raw.retryWaitExceeded === true ? { retryWaitExceeded: true } : {}),
		...(suggestedWaitSeconds !== undefined ? { suggestedWaitSeconds } : {}),
		...(diagnosticSessionId ? { diagnosticSessionId } : {})
	};
}

/** Never invent or guess an HTTP status code when no evidence exists. */
export function inferGoogleFailureKindFromCode(
	code: TranscriptionErrorCode,
	httpStatus?: number
): GoogleTranscribeFailureKind {
	switch (code) {
		case "free_tier_verification_required":
			return "free_tier_verification_required";
		case "region_unavailable":
			return "region_unavailable";
		case "quota_exceeded":
			return "quota_exceeded";
		case "rate_limited":
			return "http_429";
		case "file_too_large":
			return "http_413";
		case "unsupported_format":
			return httpStatus === 415 ? "http_415" : "unsupported_format";
		case "unsupported_audio":
			return "unsupported_audio";
		case "invalid_model":
			return "invalid_model";
		case "audio_decode_error":
			return "audio_decode_error";
		case "invalid_response":
			return "invalid_response";
		case "missing_api_key":
			return "missing_api_key";
		case "cancelled":
			return "cancelled";
		case "source_changed":
			return "source_changed";
		case "local_configuration_changed":
			return "local_configuration_changed";
		case "network_error":
			return "network";
		case "authentication_failed":
			if (httpStatus === 401) return "http_401";
			if (httpStatus === 403) return "http_403";
			return "authentication_failed";
		default:
			break;
	}

	switch (httpStatus) {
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

export const GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS = {
	missing_api_key: "未配置 Google AI Studio API Key，请先在设置中保存 API Key 后再试。",
	authentication_failed: "Google 认证或权限校验失败，请检查 API Key 与项目权限后手动重试。",
	free_tier_verification_required: "当前 Google 项目需要完成免费层验证（FREE_TIER_VERIFICATION_REQUIRED），请前往 AI Studio 项目页完成验证后再手动重试。",
	region_unavailable: "当前区域暂不支持 Gemini Developer API（美国可用，中国大陆地区暂未开放），已停止后续上传。",
	rate_limited: "已触发 Google 请求频率限制（HTTP 429），已停止继续上传且不自动重试，请稍后手动重试。",
	quota_exceeded: "当前 Google 项目额度不足或存在计费风险，已停止继续上传，请在 AI Studio 配额页核对。",
	file_too_large: "单段音频请求体积超限（HTTP 413），请转换或压缩音频后重试。",
	unsupported_format: "音频格式或媒体类型不受 Google 支持（HTTP 415），请转换为常见音频格式后再试。",
	unsupported_audio: "无法读取录音文件，请检查文件是否存在及访问权限。",
	invalid_model: "当前选中的 Google 转写模型不可用或配置异常，请核对模型设置与官方服务状态后重试。",
	audio_decode_error: "音频无法在本机安全解码为 16kHz 单声道 WAV，请先转换为常见音频格式后再试。",
	invalid_response: "Google 响应校验未通过（未记录具体响应子原因），已拒绝写入并保留原稿。",
	network_error: "无法连接 Google 转写服务或请求超时；已发出的请求不保证可撤销，请检查网络后手动重试。",
	api_error: "Google 转写服务返回异常或暂不可用，请稍后手动重试。",
	cancelled: "已停止本地等待并取消 Google 转写任务；已发出的请求不保证可撤销。",
	source_changed: "录音文件或来源笔记为私密或已变化，已中止 Google 转写并保留原稿。",
	local_configuration_changed: "Google 转写配置、模型、语言、确认状态或 API Key 已变化，已中止旧请求，请重新核对后发起。"
} as const satisfies Partial<Record<TranscriptionErrorCode, string>>;

/** Exact 0.6.4 static messages retained solely for backwards-compatible recognition of persisted tasks. */
const LEGACY_064_CONTROLLED_MESSAGES = new Set<string>([
	"未配置 Google API Key，请先在设置中保存 API Key 后再试。",
	"已触发 Google 请求频率限制（429），已停止继续上传并保留已完成分段，请稍后手动重试。",
	"当前 Google 项目额度不足或存在计费风险，已停止继续上传并保留已完成分段，请在 AI Studio 配额页核对。",
	"单段音频请求体积超限（413），请转换或压缩音频后重试。",
	"模型 gemini-transcribe-1 不可用或配置异常，请核对官方服务状态后重试。",
	"无法连接 Google 转写服务或请求超时，已保留已完成分段；已发出的请求不保证可撤销，请检查网络后手动重试。",
	"Google 转写服务暂时不可用或返回异常，已保留已完成分段，请稍后手动重试。",
	"Google 转写配置、语言、确认状态或 API Key 已变化，已中止旧请求，请重新核对后发起。",
	"Google 返回的转写结果为空、被屏蔽、截断或结构异常，已拒绝写入并保留原稿。"
]);

const STATIC_CONTROLLED_MESSAGES = new Set<string>([
	...Object.values(GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS),
	...LEGACY_064_CONTROLLED_MESSAGES
]);

type TemplateSlot =
	| "optStatusZh"
	| "optStatusEn"
	| "optModelZh"
	| "optModelEn"
	| "completed"
	| "total"
	| "retryAttempts"
	| "maxRetryAttempts"
	| "retryAfterSeconds"
	| "suggestedWaitSeconds";

type TemplatePart = string | { slot: TemplateSlot };

interface ClauseRenderValues {
	optStatusZh: string;
	optStatusEn: string;
	optModelZh: string;
	optModelEn: string;
	completed: string;
	total: string;
	retryAttempts: string;
	maxRetryAttempts: string;
	retryAfterSeconds: string;
	suggestedWaitSeconds: string;
}

const SLOT_PATTERNS: Readonly<Record<TemplateSlot, string>> = {
	optStatusZh: "(?:（HTTP \\d{3}）)?",
	optStatusEn: "(?: \\(HTTP \\d{3}\\))?",
	optModelZh: "(?:（(?:gemini-transcribe-1|gemini-3\\.5-transcribe)）)?",
	optModelEn: "(?: \\((?:gemini-transcribe-1|gemini-3\\.5-transcribe)\\))?",
	completed: "[1-9]\\d*",
	total: "[1-9]\\d*",
	retryAttempts: "\\d+",
	maxRetryAttempts: "\\d+",
	retryAfterSeconds: "\\d+",
	suggestedWaitSeconds: "\\d+"
};

function slot(name: TemplateSlot): { slot: TemplateSlot } {
	return { slot: name };
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderTemplate(parts: readonly TemplatePart[], values: ClauseRenderValues): string {
	return parts.map((part) => (typeof part === "string" ? part : values[part.slot])).join("");
}

function compileClausePattern(parts: readonly TemplatePart[]): string {
	return parts.map((part) => (typeof part === "string" ? escapeRegExp(part) : SLOT_PATTERNS[part.slot])).join("");
}

function compilePrefixMatchers(
	templates: readonly (readonly TemplatePart[])[],
	separator: string
): readonly RegExp[] {
	const escapedSep = escapeRegExp(separator);
	return templates.map((template) => new RegExp(`^${compileClausePattern(template)}(?:${escapedSep}|$)`));
}

const MAIN_CLAUSE_TEMPLATES: Readonly<Record<GoogleTranscribeFailureKind, Readonly<Record<GoogleTranscribeCopyLanguage, readonly TemplatePart[]>>>> = {
	http_503: {
		zh: ["Google 转写服务暂不可用（HTTP 503，无法仅凭此状态码判断具体原因）"],
		en: ["Google transcription service temporarily unavailable (HTTP 503; cannot determine whether upstream busy or gateway issue from this status alone)"]
	},
	http_400: {
		zh: ["Google 拒绝了本次请求参数或音频内容（HTTP 400）"],
		en: ["Google rejected the request parameters or audio payload (HTTP 400)"]
	},
	http_401: {
		zh: ["Google 身份认证失败（HTTP 401），请检查 API Key"],
		en: ["Google authentication failed (HTTP 401); check your API key"]
	},
	http_403: {
		zh: ["Google 权限校验失败（HTTP 403），请检查 API Key 与项目权限"],
		en: ["Google permission check failed (HTTP 403); check your API key and project permissions"]
	},
	authentication_failed: {
		zh: ["Google 认证或权限校验失败", slot("optStatusZh"), "，请检查 API Key 与项目权限"],
		en: ["Google authentication or permission check failed", slot("optStatusEn"), "; check your API key and project permissions"]
	},
	http_413: {
		zh: ["单段音频请求体积超限（HTTP 413）"],
		en: ["Segment audio request payload exceeded the size limit (HTTP 413)"]
	},
	http_415: {
		zh: ["Google 不支持该音频媒体类型（HTTP 415）"],
		en: ["Google does not support this audio media type (HTTP 415)"]
	},
	http_429: {
		zh: ["已触发 Google 请求频率限制（HTTP 429），已停止继续上传且不自动重试"],
		en: ["Google rate limit reached (HTTP 429); subsequent uploads stopped without automatic retry"]
	},
	http_500: {
		zh: ["Google 服务端内部错误（HTTP 500），未自动重试"],
		en: ["Google internal server error (HTTP 500); not retried automatically"]
	},
	http_502: {
		zh: ["Google 网关错误（HTTP 502），未自动重试"],
		en: ["Google bad gateway error (HTTP 502); not retried automatically"]
	},
	http_504: {
		zh: ["Google 网关超时（HTTP 504），未自动重试"],
		en: ["Google gateway timeout (HTTP 504); not retried automatically"]
	},
	http_other: {
		zh: ["Google 转写服务返回异常", slot("optStatusZh")],
		en: ["Google transcription service returned an error", slot("optStatusEn")]
	},
	free_tier_verification_required: {
		zh: ["当前 Google 项目需要完成免费层验证（FREE_TIER_VERIFICATION_REQUIRED）", slot("optStatusZh"), "，已停止继续上传"],
		en: ["This Google project requires Free Tier verification (FREE_TIER_VERIFICATION_REQUIRED)", slot("optStatusEn"), "; subsequent uploads stopped"]
	},
	region_unavailable: {
		zh: ["当前区域暂不支持 Gemini Developer API（美国可用，中国大陆地区暂未开放）", slot("optStatusZh"), "，已停止后续上传"],
		en: ["Gemini Developer API is unavailable in the current region (available in the US; not available in mainland China)", slot("optStatusEn"), "; subsequent uploads stopped"]
	},
	quota_exceeded: {
		zh: ["当前 Google 项目额度不足或存在计费风险", slot("optStatusZh"), "，已停止继续上传"],
		en: ["Google project quota exceeded or billing risk detected", slot("optStatusEn"), "; subsequent uploads stopped"]
	},
	invalid_model: {
		zh: ["当前选中的 Google 转写模型", slot("optModelZh"), "不可用或配置异常", slot("optStatusZh")],
		en: ["Selected Google model", slot("optModelEn"), " is unavailable or misconfigured", slot("optStatusEn")]
	},
	audio_decode_error: {
		zh: ["音频无法在本机安全解码为 16kHz 单声道 WAV"],
		en: ["Audio could not be safely decoded locally to 16kHz mono WAV"]
	},
	invalid_response: {
		zh: ["Google 响应校验未通过（历史记录未记录具体响应子原因）", slot("optStatusZh"), "，已拒绝写入并保留原稿"],
		en: ["Google response validation failed (legacy record; specific sub-reason not recorded)", slot("optStatusEn"), "; original note preserved"]
	},
	response_truncated: {
		zh: ["Google 返回的转写结果被截断", slot("optStatusZh"), "，已拒绝写入并保留原稿"],
		en: ["Google returned a truncated transcript response", slot("optStatusEn"), "; original note preserved"]
	},
	response_blocked: {
		zh: ["Google 响应被安全或内容策略阻断", slot("optStatusZh"), "，已拒绝写入并保留原稿"],
		en: ["Google blocked the transcription response due to safety or policy restrictions", slot("optStatusEn"), "; original note preserved"]
	},
	response_incomplete: {
		zh: ["Google 响应未正常结束（非 STOP 完成状态）", slot("optStatusZh"), "，已拒绝写入并保留原稿"],
		en: ["Google transcription response did not finish normally (non-STOP status)", slot("optStatusEn"), "; original note preserved"]
	},
	response_empty: {
		zh: ["Google 返回了空转写结果（无可靠正文）", slot("optStatusZh"), "，已拒绝写入并保留原稿"],
		en: ["Google returned an empty transcript response (no reliable text)", slot("optStatusEn"), "; original note preserved"]
	},
	response_structure_invalid: {
		zh: ["Google 返回的响应结构或候选内容异常", slot("optStatusZh"), "，已拒绝写入并保留原稿"],
		en: ["Google returned a response with invalid structure or candidate data", slot("optStatusEn"), "; original note preserved"]
	},
	response_json_invalid: {
		zh: ["Google 返回的响应无法按 JSON 解码", slot("optStatusZh"), "，已拒绝写入并保留原稿"],
		en: ["Google returned a response that could not be decoded as valid JSON", slot("optStatusEn"), "; original note preserved"]
	},
	missing_api_key: {
		zh: ["未配置 Google AI Studio API Key，请先在设置中保存 API Key 后再试"],
		en: ["Google AI Studio API key is not configured"]
	},
	unsupported_format: {
		zh: ["请选择受支持的音频格式后再转写"],
		en: ["Audio format is not supported by Google transcription"]
	},
	unsupported_audio: {
		zh: ["无法读取录音文件，请检查文件是否存在及访问权限"],
		en: ["Unable to read the audio file; check file existence and permissions"]
	},
	timeout: {
		zh: ["Google 转写请求超时，未自动重试；已发出的请求不保证可撤销"],
		en: ["Google transcription request timed out without automatic retry; sent requests cannot be guaranteed cancelled"]
	},
	network: {
		zh: ["无法连接 Google 转写服务（网络错误），未自动重试；已发出的请求不保证可撤销"],
		en: ["Network error while contacting Google transcription service; not retried automatically and sent requests cannot be guaranteed cancelled"]
	},
	cancelled: {
		zh: ["已停止本地等待并取消 Google 转写任务；已发出的请求不保证可撤销"],
		en: ["Stopped local waiting and cancelled the Google transcription task; sent requests cannot be guaranteed cancelled"]
	},
	source_changed: {
		zh: ["录音文件或来源笔记为私密或已变化，已中止 Google 转写并保留原稿"],
		en: ["Audio file or source note is private or changed; Google transcription aborted and original note preserved"]
	},
	local_configuration_changed: {
		zh: ["Google 转写配置、模型、语言、确认状态或 API Key 已变化，已中止旧请求"],
		en: ["Google transcription settings, model, language, confirmation, or API key changed; previous request aborted"]
	}
};

const PROGRESS_CLAUSE_TEMPLATES = {
	preserved: {
		zh: ["已保留已完成分段（", slot("completed"), "/", slot("total"), "）"] as readonly TemplatePart[],
		en: ["preserved completed segments (", slot("completed"), "/", slot("total"), ")"] as readonly TemplatePart[]
	},
	none: {
		zh: ["无已完成分段（0/", slot("total"), "）"] as readonly TemplatePart[],
		en: ["no completed segments yet (0/", slot("total"), ")"] as readonly TemplatePart[]
	}
} as const;

const RETRY_WAIT_CLAUSE_TEMPLATES = {
	retryAfterTooLong: {
		zh: [
			"服务端 Retry-After 要求等待 ", slot("retryAfterSeconds"),
			" 秒（超过自动等待上限），已停止自动重试（已额外重试 ",
			slot("retryAttempts"), "/", slot("maxRetryAttempts"), " 次），请等待后手动重试"
		] as readonly TemplatePart[],
		en: [
			"server Retry-After requested ", slot("retryAfterSeconds"),
			"s (exceeds automatic wait limit); stopped automatic retries (",
			slot("retryAttempts"), "/", slot("maxRetryAttempts"), " extra attempts) — please retry manually after waiting"
		] as readonly TemplatePart[]
	},
	legacyOffRetryAfter: {
		zh: [
			"本次未启用 503 自动重试（额外重试 0/", slot("maxRetryAttempts"),
			" 次），建议按 Retry-After 等待约 ", slot("retryAfterSeconds"), " 秒后手动重试"
		] as readonly TemplatePart[],
		en: [
			"503 automatic retry was not enabled for this attempt (extra retries 0/", slot("maxRetryAttempts"),
			"); wait about ", slot("retryAfterSeconds"), "s per Retry-After before retrying manually"
		] as readonly TemplatePart[]
	},
	legacyOffSuggestedWait: {
		zh: [
			"本次未启用 503 自动重试（额外重试 0/", slot("maxRetryAttempts"),
			" 次），建议等待约 ", slot("suggestedWaitSeconds"), " 秒后手动重试"
		] as readonly TemplatePart[],
		en: [
			"503 automatic retry was not enabled for this attempt (extra retries 0/", slot("maxRetryAttempts"),
			"); wait about ", slot("suggestedWaitSeconds"), "s before retrying manually"
		] as readonly TemplatePart[]
	},
	legacyOffDefaultWait: {
		zh: [
			"本次未启用 503 自动重试（额外重试 0/", slot("maxRetryAttempts"),
			" 次），请稍等片刻后手动重试"
		] as readonly TemplatePart[],
		en: [
			"503 automatic retry was not enabled for this attempt (extra retries 0/", slot("maxRetryAttempts"),
			"); wait a moment before retrying manually"
		] as readonly TemplatePart[]
	},
	consentOffRetryAfter: {
		zh: [
			"本次未勾选 503 自动重试（额外重试 0/", slot("maxRetryAttempts"),
			" 次），建议按 Retry-After 等待约 ", slot("retryAfterSeconds"), " 秒后手动重试"
		] as readonly TemplatePart[],
		en: [
			"503 automatic retry was not enabled for this file (extra retries 0/", slot("maxRetryAttempts"),
			"); wait about ", slot("retryAfterSeconds"), "s per Retry-After before retrying manually"
		] as readonly TemplatePart[]
	},
	consentOffSuggestedWait: {
		zh: [
			"本次未勾选 503 自动重试（额外重试 0/", slot("maxRetryAttempts"),
			" 次），建议等待约 ", slot("suggestedWaitSeconds"), " 秒后手动重试"
		] as readonly TemplatePart[],
		en: [
			"503 automatic retry was not enabled for this file (extra retries 0/", slot("maxRetryAttempts"),
			"); wait about ", slot("suggestedWaitSeconds"), "s before retrying manually"
		] as readonly TemplatePart[]
	},
	consentOffDefaultWait: {
		zh: [
			"本次未勾选 503 自动重试（额外重试 0/", slot("maxRetryAttempts"),
			" 次），请稍等片刻后手动重试"
		] as readonly TemplatePart[],
		en: [
			"503 automatic retry was not enabled for this file (extra retries 0/", slot("maxRetryAttempts"),
			"); wait a moment before retrying manually"
		] as readonly TemplatePart[]
	},
	consentOnRetryAfter: {
		zh: [
			"已额外重试 ", slot("retryAttempts"), "/", slot("maxRetryAttempts"),
			" 次仍失败，建议按 Retry-After 等待约 ", slot("retryAfterSeconds"), " 秒后手动重试"
		] as readonly TemplatePart[],
		en: [
			"stopped after ", slot("retryAttempts"), "/", slot("maxRetryAttempts"),
			" extra 503 retries; wait about ", slot("retryAfterSeconds"), "s per Retry-After before retrying manually"
		] as readonly TemplatePart[]
	},
	consentOnSuggestedWait: {
		zh: [
			"已额外重试 ", slot("retryAttempts"), "/", slot("maxRetryAttempts"),
			" 次仍失败，建议等待约 ", slot("suggestedWaitSeconds"), " 秒后手动重试"
		] as readonly TemplatePart[],
		en: [
			"stopped after ", slot("retryAttempts"), "/", slot("maxRetryAttempts"),
			" extra 503 retries; wait about ", slot("suggestedWaitSeconds"), "s before retrying manually"
		] as readonly TemplatePart[]
	},
	consentOnDefaultWait: {
		zh: [
			"已额外重试 ", slot("retryAttempts"), "/", slot("maxRetryAttempts"),
			" 次仍失败，请稍后手动重试"
		] as readonly TemplatePart[],
		en: [
			"stopped after ", slot("retryAttempts"), "/", slot("maxRetryAttempts"),
			" extra 503 retries; please retry manually later"
		] as readonly TemplatePart[]
	},
	genericRetryAfter: {
		zh: ["建议按 Retry-After 等待约 ", slot("retryAfterSeconds"), " 秒后手动重试"] as readonly TemplatePart[],
		en: ["wait about ", slot("retryAfterSeconds"), "s per Retry-After before retrying manually"] as readonly TemplatePart[]
	},
	genericManualRetry: {
		zh: ["请核对或稍后手动重试"] as readonly TemplatePart[],
		en: ["please retry manually later"] as readonly TemplatePart[]
	}
} as const;

const MANUAL_RETRY_HINT_KINDS = new Set<GoogleTranscribeFailureKind>([
	"http_400",
	"http_401",
	"http_403",
	"authentication_failed",
	"http_413",
	"http_415",
	"http_429",
	"http_500",
	"http_502",
	"http_504",
	"http_other",
	"timeout",
	"network"
]);

/** Precompiled once at module load from the exact shared templates (zero runtime RegExp construction, zero drift). */
const PRECOMPILED_SEGMENT_PREFIX_ZH =
	/^分段 [1-9]\d*\/[1-9]\d*(?:（\d{2}:\d{2}(?::\d{2})?-\d{2}:\d{2}(?::\d{2})?）)?转写失败：/;
const PRECOMPILED_SEGMENT_PREFIX_EN =
	/^Segment [1-9]\d*\/[1-9]\d*(?: \(\d{2}:\d{2}(?::\d{2})?-\d{2}:\d{2}(?::\d{2})?\))? failed: /;

/** Legacy 0.6.4–0.6.6 structured invalid_response main clauses kept solely for backwards-compatible recognition of persisted task errors. */
const LEGACY_STRUCTURED_MAIN_CLAUSES: Readonly<Record<GoogleTranscribeCopyLanguage, readonly (readonly TemplatePart[])[]>> = {
	zh: [
		["Google 返回的转写结果为空、被屏蔽、截断或结构异常，已拒绝写入并保留原稿"]
	],
	en: [
		["Google returned an empty, blocked, truncated, or malformed transcript response; original note preserved"]
	]
};

const PRECOMPILED_MATCHERS: Readonly<Record<GoogleTranscribeCopyLanguage, {
	main: readonly RegExp[];
	progress: readonly RegExp[];
	retryWait: readonly RegExp[];
	ending: string;
}>> = {
	zh: {
		main: compilePrefixMatchers(
			[...Object.values(MAIN_CLAUSE_TEMPLATES).map((entry) => entry.zh), ...LEGACY_STRUCTURED_MAIN_CLAUSES.zh],
			"；"
		),
		progress: compilePrefixMatchers(Object.values(PROGRESS_CLAUSE_TEMPLATES).map((entry) => entry.zh), "；"),
		retryWait: compilePrefixMatchers(Object.values(RETRY_WAIT_CLAUSE_TEMPLATES).map((entry) => entry.zh), "；"),
		ending: "。"
	},
	en: {
		main: compilePrefixMatchers(
			[...Object.values(MAIN_CLAUSE_TEMPLATES).map((entry) => entry.en), ...LEGACY_STRUCTURED_MAIN_CLAUSES.en],
			"; "
		),
		progress: compilePrefixMatchers(Object.values(PROGRESS_CLAUSE_TEMPLATES).map((entry) => entry.en), "; "),
		retryWait: compilePrefixMatchers(Object.values(RETRY_WAIT_CLAUSE_TEMPLATES).map((entry) => entry.en), "; "),
		ending: "."
	}
};

function consumeFirstMatch(input: string, matchers: readonly RegExp[]): string | null {
	for (const matcher of matchers) {
		const exec = matcher.exec(input);
		if (exec) {
			return input.slice(exec[0].length);
		}
	}
	return null;
}

function matchesStructuredControlledBody(body: string, language: GoogleTranscribeCopyLanguage): boolean {
	const config = PRECOMPILED_MATCHERS[language];
	if (!body.endsWith(config.ending)) {
		return false;
	}
	const withoutEnding = body.slice(0, -config.ending.length);
	if (!withoutEnding) {
		return false;
	}
	let remaining = consumeFirstMatch(withoutEnding, config.main);
	if (remaining === null) {
		return false;
	}
	if (remaining.length > 0) {
		const afterProgress = consumeFirstMatch(remaining, config.progress);
		if (afterProgress !== null) {
			remaining = afterProgress;
		}
	}
	if (remaining.length > 0) {
		const afterRetry = consumeFirstMatch(remaining, config.retryWait);
		if (afterRetry !== null) {
			remaining = afterRetry;
		}
	}
	return remaining.length === 0;
}

export function formatGoogleTranscribeControlledErrorMessage(
	code: TranscriptionErrorCode,
	rawDetails?: GoogleTranscribeErrorDetails,
	language: GoogleTranscribeCopyLanguage = "zh"
): string {
	const details = sanitizeGoogleTranscribeErrorDetails(rawDetails);
	if (!details) {
		if (language === "en") {
			return formatGoogleTranscribeControlledErrorMessage(
				code,
				{
					failureKind: inferGoogleFailureKindFromCode(code),
					completedSegments: 0,
					retryAttempts: 0,
					maxRetryAttempts: GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
					retryConsentGranted: false
				},
				"en"
			);
		}
		return (GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS as Partial<Record<TranscriptionErrorCode, string>>)[code]
			?? GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.api_error;
	}

	const english = language === "en";
	const rangeText = resolveGoogleSegmentRangeText(details);
	const prefix =
		details.segmentIndex !== undefined && details.totalSegments !== undefined
			? english
				? `Segment ${details.segmentIndex}/${details.totalSegments}${rangeText ? ` (${rangeText})` : ""} failed: `
				: `分段 ${details.segmentIndex}/${details.totalSegments}${rangeText ? `（${rangeText}）` : ""}转写失败：`
			: "";

	const values: ClauseRenderValues = {
		optStatusZh: details.httpStatus !== undefined ? `（HTTP ${details.httpStatus}）` : "",
		optStatusEn: details.httpStatus !== undefined ? ` (HTTP ${details.httpStatus})` : "",
		optModelZh: details.model ? `（${details.model}）` : "",
		optModelEn: details.model ? ` (${details.model})` : "",
		completed: String(details.completedSegments),
		total: String(details.totalSegments ?? Math.max(1, details.completedSegments)),
		retryAttempts: String(details.retryAttempts),
		maxRetryAttempts: String(details.maxRetryAttempts),
		retryAfterSeconds: String(details.retryAfterSeconds ?? 0),
		suggestedWaitSeconds: String(details.suggestedWaitSeconds ?? 0)
	};

	const clauses: string[] = [
		renderTemplate(MAIN_CLAUSE_TEMPLATES[details.failureKind][language], values)
	];

	// Only report preserved completed segments when completedSegments > 0; never misreport at 0.
	if (details.completedSegments > 0) {
		clauses.push(renderTemplate(PROGRESS_CLAUSE_TEMPLATES.preserved[language], values));
	} else if (details.totalSegments !== undefined && details.failureKind !== "cancelled") {
		clauses.push(renderTemplate(PROGRESS_CLAUSE_TEMPLATES.none[language], values));
	}

	if (details.failureKind === "http_503") {
		if (details.retryWaitExceeded && details.retryAfterSeconds !== undefined) {
			clauses.push(renderTemplate(RETRY_WAIT_CLAUSE_TEMPLATES.retryAfterTooLong[language], values));
		} else if (!details.retryConsentGranted) {
			const template = details.legacyNoRetryOption
				? details.retryAfterSeconds !== undefined
					? RETRY_WAIT_CLAUSE_TEMPLATES.legacyOffRetryAfter
					: details.suggestedWaitSeconds !== undefined
						? RETRY_WAIT_CLAUSE_TEMPLATES.legacyOffSuggestedWait
						: RETRY_WAIT_CLAUSE_TEMPLATES.legacyOffDefaultWait
				: details.retryAfterSeconds !== undefined
					? RETRY_WAIT_CLAUSE_TEMPLATES.consentOffRetryAfter
					: details.suggestedWaitSeconds !== undefined
						? RETRY_WAIT_CLAUSE_TEMPLATES.consentOffSuggestedWait
						: RETRY_WAIT_CLAUSE_TEMPLATES.consentOffDefaultWait;
			clauses.push(renderTemplate(template[language], values));
		} else {
			const template =
				details.retryAfterSeconds !== undefined
					? RETRY_WAIT_CLAUSE_TEMPLATES.consentOnRetryAfter
					: details.suggestedWaitSeconds !== undefined
						? RETRY_WAIT_CLAUSE_TEMPLATES.consentOnSuggestedWait
						: RETRY_WAIT_CLAUSE_TEMPLATES.consentOnDefaultWait;
			clauses.push(renderTemplate(template[language], values));
		}
	} else if (details.retryAfterSeconds !== undefined) {
		clauses.push(renderTemplate(RETRY_WAIT_CLAUSE_TEMPLATES.genericRetryAfter[language], values));
	} else if (MANUAL_RETRY_HINT_KINDS.has(details.failureKind)) {
		clauses.push(renderTemplate(RETRY_WAIT_CLAUSE_TEMPLATES.genericManualRetry[language], values));
	}

	const separator = english ? "; " : "；";
	const ending = english ? "." : "。";
	return `${prefix}${clauses.join(separator)}${ending}`;
}

export function getGoogleTranscribeControlledErrorMessage(
	code: TranscriptionErrorCode,
	details?: GoogleTranscribeErrorDetails,
	language: GoogleTranscribeCopyLanguage = "zh"
): string {
	if (details || language === "en") {
		return formatGoogleTranscribeControlledErrorMessage(code, details, language);
	}
	return (GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS as Partial<Record<TranscriptionErrorCode, string>>)[code]
		?? GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.api_error;
}

export function isControlledGoogleTranscribeErrorMessage(message: string): boolean {
	if (STATIC_CONTROLLED_MESSAGES.has(message)) {
		return true;
	}
	const zhBody = message.replace(PRECOMPILED_SEGMENT_PREFIX_ZH, "");
	if (STATIC_CONTROLLED_MESSAGES.has(zhBody) || matchesStructuredControlledBody(zhBody, "zh")) {
		return true;
	}
	const enBody = message.replace(PRECOMPILED_SEGMENT_PREFIX_EN, "");
	if (matchesStructuredControlledBody(enBody, "en")) {
		return true;
	}
	return false;
}
