export const GOOGLE_TRANSCRIBE_PROVIDER_ID = "google-transcribe" as const;
export const GOOGLE_TRANSCRIBE_DISPLAY_NAME = "Google AI Studio";
export const GOOGLE_TRANSCRIBE_BASE_URL = "https://generativelanguage.googleapis.com";

export const GOOGLE_TRANSCRIBE_DEFAULT_MODEL = "gemini-transcribe-1" as const;
export const GOOGLE_TRANSCRIBE_DEFAULT_MODEL_ID = GOOGLE_TRANSCRIBE_DEFAULT_MODEL;
/** 兼容既有默认模型导出名，始终指向默认选中模型 gemini-transcribe-1。 */
export const GOOGLE_TRANSCRIBE_MODEL = GOOGLE_TRANSCRIBE_DEFAULT_MODEL;
export const GOOGLE_TRANSCRIBE_35_MODEL_ID = "gemini-3.5-transcribe" as const;

export const GOOGLE_TRANSCRIBE_MODELS = [
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
	GOOGLE_TRANSCRIBE_35_MODEL_ID
] as const;
export const GOOGLE_TRANSCRIBE_MODEL_IDS = GOOGLE_TRANSCRIBE_MODELS;

export type GoogleTranscribeModelId = (typeof GOOGLE_TRANSCRIBE_MODELS)[number];

export const GOOGLE_TRANSCRIBE_LANGUAGES = ["auto", "zh", "en"] as const;
export type GoogleTranscribeLanguage = (typeof GOOGLE_TRANSCRIBE_LANGUAGES)[number];

/** 开启词级时间戳与发言人分离时，gemini-transcribe-1 官方单次上限为 15 分钟（900s）。 */
export const GOOGLE_TRANSCRIBE_1_OFFICIAL_MAX_SEGMENT_SECONDS = 15 * 60;
/** gemini-3.5-transcribe 文件模式官方单次上限为 30 分钟（1800s）。 */
export const GOOGLE_TRANSCRIBE_35_OFFICIAL_MAX_SEGMENT_SECONDS = 30 * 60;
/** gemini-transcribe-1 可直传单次上限（15 分钟 / 900s）。 */
export const GOOGLE_TRANSCRIBE_1_DIRECT_MAX_SEGMENT_SECONDS = GOOGLE_TRANSCRIBE_1_OFFICIAL_MAX_SEGMENT_SECONDS;
/** gemini-3.5-transcribe 可直传单次上限（30 分钟 / 1800s）。 */
export const GOOGLE_TRANSCRIBE_35_DIRECT_MAX_SEGMENT_SECONDS = GOOGLE_TRANSCRIBE_35_OFFICIAL_MAX_SEGMENT_SECONDS;
/** 兼容既有导出名，指向默认模型 gemini-transcribe-1 的 15 分钟（900s）直传上限，不再作为 gemini-3.5-transcribe 上限。 */
export const GOOGLE_TRANSCRIBE_CONSERVATIVE_DIRECT_MAX_SEGMENT_SECONDS = GOOGLE_TRANSCRIBE_1_DIRECT_MAX_SEGMENT_SECONDS;
/** 兼容既有导出名，语义等同默认模型 gemini-transcribe-1 单次直传上限（900s）。 */
export const GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS = GOOGLE_TRANSCRIBE_1_DIRECT_MAX_SEGMENT_SECONDS;

/** gemini-transcribe-1 长录音本地解码为 16 kHz mono WAV 时的切段软目标（300s / 5 分钟）。 */
export const GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS = 5 * 60;
/** gemini-transcribe-1 长录音本地 WAV 切段硬上限（360s / 6 分钟，含尾段强拆）。 */
export const GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS = 6 * 60;
/** gemini-transcribe-1 长录音本地 WAV 单段内联 JSON 请求体积上限（16 MB；360s 16 kHz mono WAV 编码后约 15.36 MB）。 */
export const GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES = 16_000_000;

/** gemini-3.5-transcribe 长录音本地解码为 16 kHz mono WAV 时的切段软目标（600s / 10 分钟）。 */
export const GOOGLE_TRANSCRIBE_35_SOFT_TARGET_SEGMENT_SECONDS = 10 * 60;
/** gemini-3.5-transcribe 长录音本地 WAV 切段硬上限（720s / 12 分钟，含尾段强拆）。 */
export const GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_SEGMENT_SECONDS = 12 * 60;
/** gemini-3.5-transcribe 长录音本地 WAV 单段内联 JSON 请求体积上限（32 MB；720s 16 kHz mono WAV 编码后约 30.72 MB）。 */
export const GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES = 32_000_000;

export const GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS = 30;

/** Google 官方单次内联请求体硬限 100 MB（十进制 100,000,000 字节，含 Base64 与 JSON 包装）。 */
export const GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES = 100_000_000;
export const GOOGLE_TRANSCRIBE_MAX_SPEAKERS = 8;

export const GOOGLE_TRANSCRIBE_API_KEYS_URL = "https://aistudio.google.com/api-keys";
export const GOOGLE_TRANSCRIBE_PROJECTS_URL = "https://aistudio.google.com/projects";
export const GOOGLE_TRANSCRIBE_RATE_LIMIT_URL = "https://aistudio.google.com/rate-limit";

export type GoogleTranscribeCopyLanguage = "zh" | "en";

export interface GoogleTranscribeModelPolicy {
	readonly modelId: GoogleTranscribeModelId;
	readonly directMaxDurationSeconds: number;
	readonly directMaxDurationMinutes: 15 | 30;
	readonly targetSegmentSeconds: number;
	readonly targetSegmentMinutes: 5 | 10;
	readonly maxSegmentSeconds: number;
	readonly maxSegmentMinutes: 6 | 12;
	readonly maxLocalSegmentJsonBytes: number;
	readonly maxLocalSegmentJsonMegabytes: 16 | 32;
	readonly minSegmentSeconds: number;
	readonly maxInlineRequestBytes: number;
	readonly maxSpeakers: number;
}

export const GOOGLE_TRANSCRIBE_MODEL_POLICIES: Readonly<
	Record<GoogleTranscribeModelId, GoogleTranscribeModelPolicy>
> = {
	[GOOGLE_TRANSCRIBE_DEFAULT_MODEL]: {
		modelId: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		directMaxDurationSeconds: GOOGLE_TRANSCRIBE_1_DIRECT_MAX_SEGMENT_SECONDS,
		directMaxDurationMinutes: 15,
		targetSegmentSeconds: GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
		targetSegmentMinutes: 5,
		maxSegmentSeconds: GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
		maxSegmentMinutes: 6,
		maxLocalSegmentJsonBytes: GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
		maxLocalSegmentJsonMegabytes: 16,
		minSegmentSeconds: GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
		maxInlineRequestBytes: GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
		maxSpeakers: GOOGLE_TRANSCRIBE_MAX_SPEAKERS
	},
	[GOOGLE_TRANSCRIBE_35_MODEL_ID]: {
		modelId: GOOGLE_TRANSCRIBE_35_MODEL_ID,
		directMaxDurationSeconds: GOOGLE_TRANSCRIBE_35_DIRECT_MAX_SEGMENT_SECONDS,
		directMaxDurationMinutes: 30,
		targetSegmentSeconds: GOOGLE_TRANSCRIBE_35_SOFT_TARGET_SEGMENT_SECONDS,
		targetSegmentMinutes: 10,
		maxSegmentSeconds: GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
		maxSegmentMinutes: 12,
		maxLocalSegmentJsonBytes: GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
		maxLocalSegmentJsonMegabytes: 32,
		minSegmentSeconds: GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
		maxInlineRequestBytes: GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
		maxSpeakers: GOOGLE_TRANSCRIBE_MAX_SPEAKERS
	}
};

export interface GoogleTranscribeModelOption {
	readonly id: GoogleTranscribeModelId;
	readonly label: string;
	readonly officialMaxDurationMinutes: 15 | 30;
	readonly officialMaxDurationSeconds: number;
	readonly policy: GoogleTranscribeModelPolicy;
	readonly pricePrefix: Readonly<Record<GoogleTranscribeCopyLanguage, string>>;
	readonly description: Readonly<Record<GoogleTranscribeCopyLanguage, string>>;
}

export const GOOGLE_TRANSCRIBE_MODEL_OPTIONS: readonly GoogleTranscribeModelOption[] = [
	{
		id: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		label: "Gemini Transcribe 1",
		officialMaxDurationMinutes: 15,
		officialMaxDurationSeconds: GOOGLE_TRANSCRIBE_1_OFFICIAL_MAX_SEGMENT_SECONDS,
		policy: GOOGLE_TRANSCRIBE_MODEL_POLICIES[GOOGLE_TRANSCRIBE_DEFAULT_MODEL],
		pricePrefix: {
			zh: "【有免费额度】",
			en: "[Free tier]"
		},
		description: {
			zh: "gemini-transcribe-1 · 默认，支持逐字转写、词级时间戳和说话人分离。",
			en: "gemini-transcribe-1 · Default. Verbatim text, word timestamps, and speaker diarization."
		}
	},
	{
		id: GOOGLE_TRANSCRIBE_35_MODEL_ID,
		label: "Gemini 3.5 Transcribe",
		officialMaxDurationMinutes: 30,
		officialMaxDurationSeconds: GOOGLE_TRANSCRIBE_35_OFFICIAL_MAX_SEGMENT_SECONDS,
		policy: GOOGLE_TRANSCRIBE_MODEL_POLICIES[GOOGLE_TRANSCRIBE_35_MODEL_ID],
		pricePrefix: {
			zh: "【有免费额度】",
			en: "[Free tier]"
		},
		description: {
			zh: "gemini-3.5-transcribe · 上一代文件转写模型，支持同样的时间戳和说话人分离。",
			en: "gemini-3.5-transcribe · Previous file model with the same timestamps and speaker diarization."
		}
	}
];

/** 严格精确校验双模型白名单，拒绝任何未知值、空白包裹、大小写变体或路径注入。 */
export function isGoogleTranscribeModelId(value: string): value is GoogleTranscribeModelId {
	return value === GOOGLE_TRANSCRIBE_DEFAULT_MODEL || value === GOOGLE_TRANSCRIBE_35_MODEL_ID;
}

export const isGoogleTranscribeModel = isGoogleTranscribeModelId;

export function normalizeGoogleTranscribeModel(value: unknown): GoogleTranscribeModelId {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (isGoogleTranscribeModelId(trimmed)) {
			return trimmed;
		}
	}
	return GOOGLE_TRANSCRIBE_DEFAULT_MODEL;
}

/** 严格按双模型白名单解析分段与直传策略；未知、空白包裹或非法模型返回 undefined，供协议/Provider/预览异常态严格判定。 */
export function getGoogleTranscribeModelPolicy(
	modelId: string | undefined
): GoogleTranscribeModelPolicy | undefined {
	if (typeof modelId === "string" && isGoogleTranscribeModelId(modelId)) {
		return GOOGLE_TRANSCRIBE_MODEL_POLICIES[modelId];
	}
	return undefined;
}

/** UI/能力/设置默认文案兜底解析器：未指定或未知值回退默认模型策略，绝不用于外发请求白名单鉴权。 */
export function resolveGoogleTranscribeModelPolicy(modelId: unknown): GoogleTranscribeModelPolicy {
	return GOOGLE_TRANSCRIBE_MODEL_POLICIES[normalizeGoogleTranscribeModel(modelId)];
}

export function getGoogleTranscribeModelOption(modelId: string): GoogleTranscribeModelOption | undefined {
	return GOOGLE_TRANSCRIBE_MODEL_OPTIONS.find((option) => option.id === modelId);
}

/** 中文采用与硅基流动一致的全角【】直连无空格；英文采用 [Free tier] + 空格。 */
export function formatGoogleTranscribeModelDisplayLabel(
	optionOrId: GoogleTranscribeModelOption | GoogleTranscribeModelId,
	language: GoogleTranscribeCopyLanguage = "zh"
): string {
	const option = typeof optionOrId === "string"
		? getGoogleTranscribeModelOption(optionOrId) ?? GOOGLE_TRANSCRIBE_MODEL_OPTIONS[0]
		: optionOrId;
	return language === "en"
		? `${option.pricePrefix.en} ${option.label}`
		: `${option.pricePrefix.zh}${option.label}`;
}

export function buildGoogleTranscribeApiPath(model: GoogleTranscribeModelId): string {
	if (!isGoogleTranscribeModelId(model)) {
		throw new RangeError("Unsupported Google transcription model.");
	}
	return `/v1beta/models/${model}:generateContent`;
}

export function buildGoogleTranscribeEndpoint(model: GoogleTranscribeModelId): string {
	return `${GOOGLE_TRANSCRIBE_BASE_URL}${buildGoogleTranscribeApiPath(model)}`;
}
