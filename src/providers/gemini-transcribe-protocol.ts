import { splitWavAudioSegment, type WavAudioSegment } from "../audio/audio-segmenter";
import { sanitizeSensitiveText } from "../security/redaction";
import {
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_SPEAKERS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
	type GoogleTranscribeLanguage
} from "../settings/settings";
import {
	getGoogleTranscribeControlledErrorMessage,
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	TranscriptionError,
	type TranscriptionErrorCode,
	type TranscriptionSegment,
	type TranscriptionUtterance,
	type TranscriptionWord
} from "./transcription-provider";

export {
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_SPEAKERS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS
};

export const GOOGLE_TRANSCRIBE_API_PATH = `/v1beta/models/${GOOGLE_TRANSCRIBE_MODEL}:generateContent`;
export const GOOGLE_TRANSCRIBE_ENDPOINT = `${GOOGLE_TRANSCRIBE_BASE_URL}${GOOGLE_TRANSCRIBE_API_PATH}`;

/** 纯 Base64 膨胀率为 4/3，用于策略层预判是否必须走本地解码重编码。 */
export const GOOGLE_TRANSCRIBE_MAX_DIRECT_BINARY_BYTES = 74_999_000;
export const GOOGLE_TRANSCRIBE_DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

const MAX_FORCED_SPLIT_DEPTH = 16;
const SEGMENT_CONTINUITY_TOLERANCE_SECONDS = 0.001;
const SPEAKER_LABEL_PATTERN = /^spk:([0-7])$/;
const DURATION_SECONDS_PATTERN = /^\d+(?:\.\d+)?s$/;
const SAFE_TRACE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Google Gemini Transcribe 1 可确认直传的音频格式映射。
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
	url: string;
	headers: Record<string, string>;
	body: string;
	bodyBytes: number;
}

export interface GeminiParsedSegmentResult {
	text: string;
	utterances?: TranscriptionUtterance[];
	qualityWarnings: string[];
	traceId?: string;
}

export interface ParseGeminiResponseOptions {
	segmentOffsetSeconds?: number;
	segmentDurationSeconds?: number;
	traceId?: string;
	apiKey?: string;
}

export interface EnforceGeminiChunkLimitsOptions {
	language: GoogleTranscribeLanguage;
	maxSegmentSeconds?: number;
	maxRequestJsonBytes?: number;
	splitSegment?: (segment: WavAudioSegment) => WavAudioSegment[];
}

export function createControlledGoogleError(
	code: TranscriptionErrorCode,
	traceId?: string,
	httpStatus?: number,
	stopBatch?: boolean
): TranscriptionError {
	return new TranscriptionError(
		code,
		getGoogleTranscribeControlledErrorMessage(code),
		traceId,
		httpStatus,
		stopBatch ? { stopBatch: true } : undefined
	);
}

export function isGoogleTranscribeBaseUrl(value: string): boolean {
	return value.trim().replace(/\/+$/, "") === GOOGLE_TRANSCRIBE_BASE_URL;
}

export function isGoogleTranscribeModel(value: string): boolean {
	return value.trim() === GOOGLE_TRANSCRIBE_MODEL;
}

export function resolveGoogleTranscribeLanguage(language: string | undefined): GoogleTranscribeLanguage {
	if (language === undefined || language.trim() === "") {
		return "auto";
	}
	const normalized = language.trim().toLowerCase();
	if (normalized === "auto" || normalized === "zh" || normalized === "en") {
		return normalized;
	}
	throw createControlledGoogleError("invalid_model");
}

/** 仅拒绝空值与控制字符，不做任何密钥前缀白名单拦截。 */
export function validateGoogleApiKey(rawKey: string): string {
	const key = rawKey.trim();
	if (!key || /[\r\n\0]/.test(key)) {
		throw createControlledGoogleError("missing_api_key");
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
	apiKey: string;
	audioBuffer: ArrayBuffer;
	mimeType: string;
	language: GoogleTranscribeLanguage;
	maxRequestJsonBytes?: number;
}): GeminiBuiltRequest {
	const apiKey = validateGoogleApiKey(input.apiKey);
	const limit = input.maxRequestJsonBytes ?? GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES;
	const estimatedBytes = estimateGeminiRequestJsonBytes(
		input.audioBuffer.byteLength,
		input.mimeType,
		input.language
	);
	if (estimatedBytes >= limit) {
		throw createControlledGoogleError("file_too_large", undefined, 413);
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
		throw createControlledGoogleError("file_too_large", undefined, 413);
	}

	return {
		url: GOOGLE_TRANSCRIBE_ENDPOINT,
		headers: {
			"x-goog-api-key": apiKey,
			"Content-Type": "application/json"
		},
		body,
		bodyBytes
	};
}

/**
 * 强制校验并二次切分所有 WAV 分段（尤其是尾段合并或静音浮动产生的最后一段），
 * 确保任意分段都不超过 900 秒硬限且 JSON 请求严格低于 100 MB。
 */
export function enforceGeminiChunkLimits(
	chunks: WavAudioSegment[],
	options: EnforceGeminiChunkLimitsOptions
): WavAudioSegment[] {
	if (chunks.length === 0) {
		throw createControlledGoogleError("audio_decode_error");
	}

	const maxSegmentSeconds = options.maxSegmentSeconds ?? GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS;
	const maxRequestJsonBytes = options.maxRequestJsonBytes ?? GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES;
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
			throw createControlledGoogleError("audio_decode_error");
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
			throw createControlledGoogleError("file_too_large", undefined, 413);
		}

		let replacementChunks: WavAudioSegment[];
		try {
			replacementChunks = splitSegment(chunk);
		} catch {
			chunk.audioBuffer = new ArrayBuffer(0);
			releaseQueueBuffers();
			throw createControlledGoogleError("file_too_large", undefined, 413);
		}
		chunk.audioBuffer = new ArrayBuffer(0);

		if (replacementChunks.length < 2) {
			for (const replacement of replacementChunks) {
				replacement.audioBuffer = new ArrayBuffer(0);
			}
			releaseQueueBuffers();
			throw createControlledGoogleError("file_too_large", undefined, 413);
		}

		for (let index = replacementChunks.length - 1; index >= 0; index -= 1) {
			queue.unshift({ chunk: replacementChunks[index], depth: depth + 1 });
		}
	}

	// 最终连续性与硬限复核（显式覆盖包括最后一段在内的所有分段）；原位编号避免保留重复 chunk 对象的 audioBuffer 引用。
	let expectedStart = 0;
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
			throw createControlledGoogleError("file_too_large", undefined, 413);
		}
		expectedStart = chunk.endSeconds;
	}

	return verified;
}

/** 校验并裁剪断点前缀：仅保留从 0 开始连续、每段 <= 900s 且段内时间合法的前缀（兼容混合标签 speakerId: ""）。 */
export function sanitizeGeminiResumeSegments(
	segments: readonly TranscriptionSegment[] | undefined
): TranscriptionSegment[] {
	if (!segments || segments.length === 0) {
		return [];
	}

	const validPrefix: TranscriptionSegment[] = [];
	let expectedStart = 0;
	for (const segment of segments) {
		const durationSeconds = segment.endSeconds - segment.startSeconds;
		if (
			!Number.isFinite(segment.startSeconds) ||
			!Number.isFinite(segment.endSeconds) ||
			segment.startSeconds < 0 ||
			durationSeconds <= 0 ||
			durationSeconds > GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS ||
			Math.abs(segment.startSeconds - expectedStart) > SEGMENT_CONTINUITY_TOLERANCE_SECONDS ||
			typeof segment.text !== "string"
		) {
			break;
		}
		if (segment.utterances && !areSegmentUtterancesValid(segment.utterances, segment.startSeconds, segment.endSeconds)) {
			break;
		}
		validPrefix.push({
			...segment,
			utterances: segment.utterances?.map((utterance) => ({
				...utterance,
				words: utterance.words?.map((word) => ({ ...word }))
			}))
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
	const offsetSeconds = options.segmentOffsetSeconds ?? 0;
	if (!Number.isFinite(offsetSeconds) || offsetSeconds < 0) {
		throw createControlledGoogleError("invalid_response", options.traceId);
	}

	if (!isRecord(data) || data.error != null) {
		throw createControlledGoogleError("invalid_response", options.traceId);
	}

	const responseTraceId = sanitizeTraceId(
		options.traceId ?? (typeof data.responseId === "string" ? data.responseId : undefined),
		options.apiKey
	);

	if (isRecord(data.promptFeedback)) {
		const blockReason = data.promptFeedback.blockReason;
		if (typeof blockReason === "string" && blockReason.trim() && blockReason !== "BLOCK_REASON_UNSPECIFIED") {
			throw createControlledGoogleError("invalid_response", responseTraceId);
		}
	}

	if (!Array.isArray(data.candidates) || data.candidates.length !== 1) {
		throw createControlledGoogleError("invalid_response", responseTraceId);
	}

	const candidate: unknown = data.candidates[0];
	if (!isRecord(candidate) || candidate.finishReason !== "STOP") {
		throw createControlledGoogleError("invalid_response", responseTraceId);
	}

	if (!isRecord(candidate.content) || !Array.isArray(candidate.content.parts) || candidate.content.parts.length === 0) {
		throw createControlledGoogleError("invalid_response", responseTraceId);
	}

	const hardLocalLimit = GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS + durationTolerance(GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS);
	const expectedDuration = options.segmentDurationSeconds;
	const localLimit =
		expectedDuration !== undefined && Number.isFinite(expectedDuration) && expectedDuration > 0
			? Math.min(hardLocalLimit, expectedDuration + durationTolerance(expectedDuration))
			: hardLocalLimit;

	interface ExtractedPart {
		text: string;
		speakerId: string;
		speakerInvalid: boolean;
		startSeconds?: number;
		endSeconds?: number;
		words?: TranscriptionWord[];
		missingTimestamp: boolean;
	}

	const extractedParts: ExtractedPart[] = [];
	let lastWordStart = 0;
	let lastPartStart = 0;

	for (const part of candidate.content.parts) {
		if (!isRecord(part)) {
			throw createControlledGoogleError("invalid_response", responseTraceId);
		}

		const audioTranscription = part.audioTranscription;
		if (audioTranscription !== undefined && !isRecord(audioTranscription)) {
			throw createControlledGoogleError("invalid_response", responseTraceId);
		}

		if (audioTranscription?.text !== undefined && typeof audioTranscription.text !== "string") {
			throw createControlledGoogleError("invalid_response", responseTraceId);
		}
		if (part.text !== undefined && typeof part.text !== "string") {
			throw createControlledGoogleError("invalid_response", responseTraceId);
		}

		// 逐 part 仅取 audioTranscription.text 或回落同 part.text 一次，严禁双取重复。
		const rawAtText = typeof audioTranscription?.text === "string" ? audioTranscription.text : undefined;
		const rawPartText = typeof part.text === "string" ? part.text : undefined;
		const chosenText =
			rawAtText !== undefined && rawAtText.trim().length > 0
				? rawAtText
				: rawPartText ?? rawAtText ?? "";

		if (chosenText.includes("\0")) {
			throw createControlledGoogleError("invalid_response", responseTraceId);
		}

		// 校验该 part 内的 words 与时间戳（即使文本为空，非法时间戳也必须拒绝）。
		let parsedWords: TranscriptionWord[] | undefined;
		let partStartLocal: number | undefined;
		let partEndLocal: number | undefined;
		let missingTimestamp = true;

		if (audioTranscription && audioTranscription.words !== undefined) {
			if (!Array.isArray(audioTranscription.words)) {
				throw createControlledGoogleError("invalid_response", responseTraceId);
			}

			const wordsList: TranscriptionWord[] = [];
			for (const wordEntry of audioTranscription.words) {
				if (!isRecord(wordEntry)) {
					throw createControlledGoogleError("invalid_response", responseTraceId);
				}
				if (wordEntry.word !== undefined && typeof wordEntry.word !== "string") {
					throw createControlledGoogleError("invalid_response", responseTraceId);
				}

				const hasStart = wordEntry.startOffset !== undefined;
				const hasEnd = wordEntry.endOffset !== undefined;
				if (hasStart !== hasEnd) {
					throw createControlledGoogleError("invalid_response", responseTraceId);
				}

				let wordStartGlobal: number | undefined;
				let wordEndGlobal: number | undefined;
				if (hasStart && hasEnd) {
					const startLocal = parseGoogleDurationOffsetSeconds(wordEntry.startOffset);
					const endLocal = parseGoogleDurationOffsetSeconds(wordEntry.endOffset);
					if (
						startLocal === null ||
						endLocal === null ||
						endLocal < startLocal ||
						startLocal < lastWordStart ||
						startLocal > localLimit ||
						endLocal > localLimit
					) {
						throw createControlledGoogleError("invalid_response", responseTraceId);
					}
					lastWordStart = startLocal;
					partStartLocal = partStartLocal === undefined ? startLocal : Math.min(partStartLocal, startLocal);
					partEndLocal = partEndLocal === undefined ? endLocal : Math.max(partEndLocal, endLocal);

					// 仅在此处将段内局部秒值向全局时间偏移一次。
					wordStartGlobal = roundSeconds(startLocal + offsetSeconds);
					wordEndGlobal = roundSeconds(endLocal + offsetSeconds);
				}

				if (typeof wordEntry.word === "string" && wordEntry.word.length > 0) {
					wordsList.push({
						text: wordEntry.word,
						...(wordStartGlobal !== undefined && wordEndGlobal !== undefined
							? { startSeconds: wordStartGlobal, endSeconds: wordEndGlobal }
							: {})
					});
				}
			}

			if (partStartLocal !== undefined && partEndLocal !== undefined) {
				if (partStartLocal < lastPartStart || partEndLocal < partStartLocal || partEndLocal > localLimit) {
					throw createControlledGoogleError("invalid_response", responseTraceId);
				}
				lastPartStart = partStartLocal;
				missingTimestamp = false;
			}
			if (wordsList.length > 0) {
				parsedWords = wordsList;
			}
		}

		const trimmedText = chosenText.trim();
		if (!trimmedText) {
			continue;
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
			startSeconds: partStartLocal !== undefined ? roundSeconds(partStartLocal + offsetSeconds) : undefined,
			endSeconds: partEndLocal !== undefined ? roundSeconds(partEndLocal + offsetSeconds) : undefined,
			words: parsedWords,
			missingTimestamp
		});
	}

	if (extractedParts.length === 0) {
		throw createControlledGoogleError("invalid_response", responseTraceId);
	}

	const fullText = extractedParts.reduce(
		(accumulated, part) => joinSpeechFragments(accumulated, part.text),
		""
	);
	if (!fullText.trim()) {
		throw createControlledGoogleError("invalid_response", responseTraceId);
	}

	const qualityWarnings: string[] = [];
	const partsWithSpeaker = extractedParts.filter((part) => part.speakerId !== "");
	const uniqueSpeakers = new Set(partsWithSpeaker.map((part) => part.speakerId));
	const hasAnySpeaker = uniqueSpeakers.size > 0 && uniqueSpeakers.size <= GOOGLE_TRANSCRIBE_MAX_SPEAKERS;
	const hasAnyTimestamp = extractedParts.some(
		(part) => part.startSeconds !== undefined && part.endSeconds !== undefined
	);
	const hasMissingSpeaker = extractedParts.some((part) => part.speakerId === "");
	const hasInvalidSpeaker = extractedParts.some((part) => part.speakerInvalid);
	const hasMissingTimestamp = extractedParts.some((part) => part.missingTimestamp);

	// 完全没有任何发言人标记与时间戳时，降级为纯文本并提示，不杜撰任何标记。
	if (!hasAnySpeaker && !hasAnyTimestamp) {
		qualityWarnings.push(
			hasInvalidSpeaker
				? "发言人标记超出支持范围（最多 8 位匿名发言人），已保留完整转写正文，请对照录音核对。"
				: "Google 未返回发言人或时间标记，已保留完整转写正文，请对照录音核对。"
		);
		return {
			text: fullText,
			utterances: undefined,
			qualityWarnings,
			traceId: responseTraceId
		};
	}

	// 混合标签 / 半结构化：100% 保留所有非空片段及其各自有效时间；
	// 缺标签或超范围片段置 speakerId: ""，由模板渲染为“说话人未识别”，绝不漏句、绝不丢失有效时间、绝不杜撰发言人编号。
	if (hasInvalidSpeaker) {
		qualityWarnings.push(
			"部分发言人标记不完整或超出单段最多 8 位发言人范围，已保留完整转写正文与有效时间且未杜撰发言人，请对照录音核对。"
		);
	} else if (hasMissingSpeaker) {
		qualityWarnings.push(
			"部分转写片段缺少发言人标记，已保留全部正文与有效时间且未杜撰发言人，请对照录音核对。"
		);
	}

	if (hasMissingTimestamp) {
		qualityWarnings.push(
			"部分或全部片段缺少词级时间戳，已保留正文并跳过缺失时段的时间显示，请对照录音核对时间。"
		);
	}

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
		qualityWarnings,
		traceId: responseTraceId
	};
}

/**
 * 将 Google HTTP 非 2xx 响应分类为共享受控错误常量。
 * 原始响应文本仅在内存用于模式匹配分类，绝不拼入异常消息或诊断日志。
 */
export function classifyGoogleTranscribeHttpError(
	status: number,
	data: unknown,
	rawText: string,
	traceId?: string
): TranscriptionError {
	const signal = extractGoogleErrorClassificationSignals(data, rawText);

	if (isFreeTierVerificationRequired(signal)) {
		return createControlledGoogleError("free_tier_verification_required", traceId, status, true);
	}

	if (isRegionUnavailable(status, signal)) {
		return createControlledGoogleError("region_unavailable", traceId, status, true);
	}

	if (isQuotaOrBillingExhausted(status, signal)) {
		return createControlledGoogleError("quota_exceeded", traceId, status, true);
	}

	if (status === 429 || signal.statuses.has("RESOURCE_EXHAUSTED")) {
		return createControlledGoogleError("rate_limited", traceId, status, true);
	}

	if (status === 413 || isPayloadTooLarge(signal)) {
		return createControlledGoogleError("file_too_large", traceId, status);
	}

	if (status === 404 || isInvalidModel(signal)) {
		return createControlledGoogleError("invalid_model", traceId, status);
	}

	if (status === 401 || status === 403 || isAuthenticationOrPermissionError(signal)) {
		return createControlledGoogleError("authentication_failed", traceId, status);
	}

	return createControlledGoogleError("api_error", traceId, status);
}

export function createGoogleNetworkError(): TranscriptionError {
	return createControlledGoogleError("network_error");
}

export function createGoogleTimeoutError(): TranscriptionError {
	return createControlledGoogleError("network_error");
}

export function createGoogleCancelledError(): TranscriptionError {
	return createControlledGoogleError("cancelled");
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

function durationTolerance(seconds: number): number {
	return Math.max(1, seconds * 0.001);
}

function roundSeconds(seconds: number): number {
	return Math.round(seconds * 1000) / 1000;
}

function areSegmentUtterancesValid(
	utterances: readonly TranscriptionUtterance[],
	segmentStartSeconds: number,
	segmentEndSeconds: number
): boolean {
	const tolerance = durationTolerance(segmentEndSeconds - segmentStartSeconds);
	let lastStart = segmentStartSeconds - SEGMENT_CONTINUITY_TOLERANCE_SECONDS;
	for (const utterance of utterances) {
		if (!utterance.text.trim()) {
			return false;
		}
		if (utterance.speakerId.trim() && !SPEAKER_LABEL_PATTERN.test(utterance.speakerId.trim())) {
			return false;
		}
		if (utterance.startSeconds !== undefined || utterance.endSeconds !== undefined) {
			if (
				utterance.startSeconds === undefined ||
				utterance.endSeconds === undefined ||
				!Number.isFinite(utterance.startSeconds) ||
				!Number.isFinite(utterance.endSeconds) ||
				utterance.startSeconds < lastStart ||
				utterance.endSeconds < utterance.startSeconds ||
				utterance.endSeconds > segmentEndSeconds + tolerance
			) {
				return false;
			}
			lastStart = utterance.startSeconds;
		}
	}
	return true;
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

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
