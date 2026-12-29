import {
	ALIYUN_TRANSCRIPTION_MODELS,
	GOOGLE_TRANSCRIBE_MODELS,
	LOCAL_OPENAI_DIARIZATION_MODEL,
	LOCAL_OPENAI_MOSS_MODEL,
	LOCAL_OPENAI_TRANSCRIPTION_MODEL,
	isAliyunFiletransModel,
	isProviderId,
	type TranscriptionMode,
	type TranscriptionProviderId
} from "../settings/settings";
import { resolveGoogleTranscribeModelPolicy } from "./gemini-model-catalog";
import { siliconFlowRate } from "./siliconflow-pricing";
import { SILICONFLOW_TRANSCRIPTION_MODELS } from "./siliconflow-model-catalog";
import { MEETINGSENSE_MAX_BODY_BYTES, MEETINGSENSE_MAX_SECONDS, MEETINGSENSE_MODEL } from "../security/meetingsense-endpoint";

export type ProviderUploadMode =
	| "multipart"
	| "streaming-multipart"
	| "base64-data-url"
	| "inline-base64"
	| "temporary-oss-url"
	| "websocket-stream";

export type ProviderEndpointShape =
	| "openai-audio"
	| "chat-audio"
	| "dashscope-async-filetrans"
	| "agentplan-asr-websocket"
	| "mosi-transcription"
	| "gemini-generate-content"
	| "meetingsense-transcription"
	| "custom";

export interface ProviderCapability {
	maxAudioBytes: number | null;
	/** Full multipart request, including field headers and boundaries. */
	maxRequestBodyBytes?: number;
	/** Full JSON request with inline Base64 audio payload. */
	maxInlineRequestBytes?: number;
	maxAudioDurationSeconds?: number;
	maxBase64DataUrlBytes?: number;
	supportsChunking: boolean;
	supportsLanguage: boolean;
	supportsTimestamp: boolean;
	supportsSpeakerDiarization: boolean;
	/** Real-time transcription, independent of how an existing audio file is uploaded. */
	supportsStreaming: boolean;
	supportsStreamingUpload?: boolean;
	supportsAsyncTasks?: boolean;
	supportsNativeHotwords?: boolean;
	supportsContextEnhancement?: boolean;
	uploadMode: ProviderUploadMode;
	endpointShape: ProviderEndpointShape;
	agentPlanConnectionMode?: "realtime";
	recommendedModels: string[];
	transcriptionPolicy?: {
		targetSegmentSeconds: number;
		minSegmentSeconds: number;
		retryableHttpStatuses: readonly number[];
		maxSplitDepth: number;
	};
	notes: string[];
}

const MB = 1024 * 1024;
const DECIMAL_MB = 1_000_000;
const OPENAI_COMPATIBLE_MAX_AUDIO_BYTES = 25 * MB;
const SILICONFLOW_MAX_AUDIO_BYTES = 50 * MB;
const BAILIAN_MAX_BASE64_DATA_URL_BYTES = 10 * MB;
const BAILIAN_TEMP_UPLOAD_MAX_AUDIO_BYTES = 1024 * MB;

export const OPENAI_COMPATIBLE_TRANSCRIPTION_PROVIDER_IDS = [
	"ollama",
	"lm-studio"
] as const satisfies readonly TranscriptionProviderId[];

type OpenAICompatibleTranscriptionProviderId = (typeof OPENAI_COMPATIBLE_TRANSCRIPTION_PROVIDER_IDS)[number];

const OPENAI_COMPATIBLE_RECOMMENDED_MODELS: Record<OpenAICompatibleTranscriptionProviderId, string[]> = {
	ollama: ["whisper-1"],
	"lm-studio": ["whisper-1"]
};

const openAICompatibleCapabilities = Object.fromEntries(
	OPENAI_COMPATIBLE_TRANSCRIPTION_PROVIDER_IDS.map((providerId) => [
		providerId,
		createOpenAICompatibleCapability(OPENAI_COMPATIBLE_RECOMMENDED_MODELS[providerId])
	])
) as Record<OpenAICompatibleTranscriptionProviderId, ProviderCapability>;

export const TRANSCRIPTION_PROVIDER_CAPABILITIES: Record<TranscriptionProviderId, ProviderCapability> = {
	"volcengine-agentplan": {
		maxAudioBytes: null,
		supportsChunking: false,
		supportsLanguage: true,
		supportsTimestamp: true,
		supportsSpeakerDiarization: true,
		supportsStreaming: true,
		uploadMode: "websocket-stream",
		endpointShape: "agentplan-asr-websocket",
		agentPlanConnectionMode: "realtime",
		recommendedModels: ["doubao-seed-asr-2.0"],
		notes: [
			"仅支持 Obsidian 桌面端；移动端无法在 WebSocket 握手阶段写入 AgentPlan 鉴权请求头。",
			"Echo Notes 独立采集麦克风，连续转换为 16 kHz、16-bit、mono PCM，在同一条优化双流 WebSocket 中以 200 ms 分包实时发送。",
			"已确定的二遍高精度分句会持续写入转写稿；失败时保留已经写入的正文。",
			"本地录音使用 WebM Opus 约每秒追加到附件；AgentPlan 中断不会停止本地录音。",
			"始终启用说话人聚类并返回 utterance 级时间范围；仅识别说话人编号，不识别真实姓名。"
		]
	},
	siliconflow: {
		maxAudioBytes: SILICONFLOW_MAX_AUDIO_BYTES,
		maxAudioDurationSeconds: 60 * 60,
		supportsChunking: true,
		supportsLanguage: false,
		supportsTimestamp: false,
		supportsSpeakerDiarization: false,
		supportsStreaming: false,
		uploadMode: "multipart",
		endpointShape: "custom",
		get recommendedModels() { return SILICONFLOW_TRANSCRIPTION_MODELS.filter((id) => !siliconFlowRate(id)?.retirementReview); },
		transcriptionPolicy: {
			targetSegmentSeconds: 10 * 60,
			minSegmentSeconds: 60,
			retryableHttpStatuses: [500, 502, 503, 504],
			maxSplitDepth: 4
		},
		notes: [
			"SiliconFlow 由 Echo Notes 走专用 multipart 接口；官方单次限制为不超过 50 MB 且不超过 1 小时。",
			"超过任一限制时会在本地解码为约 10 分钟一段的 16 kHz mono WAV，再按原顺序逐段上传。",
			"HTTP 500/502/503/504 会退避重试；仍失败或收到 413 时只缩小失败分段，已完成分段不会重传。"
		]
	},
	"aliyun-bailian": {
		maxAudioBytes: BAILIAN_TEMP_UPLOAD_MAX_AUDIO_BYTES,
		maxAudioDurationSeconds: 12 * 60 * 60,
		supportsChunking: false,
		supportsLanguage: true,
		supportsTimestamp: true,
		supportsSpeakerDiarization: true,
		supportsStreaming: false,
		supportsAsyncTasks: true,
		supportsNativeHotwords: true,
		supportsContextEnhancement: true,
		uploadMode: "temporary-oss-url",
		endpointShape: "dashscope-async-filetrans",
		recommendedModels: [...ALIYUN_TRANSCRIPTION_MODELS],
		notes: [
			"本地文件先上传到百炼临时 OSS（最高 1GB、48 小时有效），再提交异步任务并轮询结果。",
			"支持即时热词、input.context、句子/词级时间戳和说话人分离；Memory 增强默认关闭。",
			"说话人分离开启时整段转为 16 kHz mono WAV，建议音频不超过 2 小时且不会分段。"
		]
	},
	mosi: {
		maxAudioBytes: null,
		supportsChunking: true,
		supportsLanguage: false,
		supportsTimestamp: true,
		supportsSpeakerDiarization: true,
		supportsStreaming: false,
		uploadMode: "multipart",
		endpointShape: "mosi-transcription",
		recommendedModels: ["moss-transcribe", "moss-transcribe-diarize"],
		transcriptionPolicy: {
			targetSegmentSeconds: 3 * 60,
			minSegmentSeconds: 30,
			retryableHttpStatuses: [500, 502, 503, 504],
			maxSplitDepth: 4
		},
		notes: [
			"可在官方普通转写 moss-transcribe 与多说话人转写 moss-transcribe-diarize 之间切换；两种模式都使用同步非流式接口和固定版本。",
			"超过 3 分钟时会在本地解码为约 3 分钟一段的 16 kHz mono WAV，并在每段完成后立即回写。",
			"开启说话人分离时，独立请求的说话人编号只在当前分段内有效；时间范围会偏移到原音频的绝对时间轴。关闭后只输出普通正文。",
			"官方未公布稳定的文件大小上限；HTTP 500/502/503/504 重试后仍失败、收到 413 或明确过长错误时，只缩小当前失败段。"
		]
	},
	"google-transcribe": createGoogleTranscribeCapability(),
	...openAICompatibleCapabilities,
	meetingsense: {
		maxAudioBytes: null,
		maxRequestBodyBytes: MEETINGSENSE_MAX_BODY_BYTES,
		maxAudioDurationSeconds: MEETINGSENSE_MAX_SECONDS,
		supportsChunking: false,
		supportsLanguage: true,
		supportsTimestamp: true,
		supportsSpeakerDiarization: true,
		supportsStreaming: false,
		supportsStreamingUpload: true,
		uploadMode: "streaming-multipart",
		endpointShape: "meetingsense-transcription",
		recommendedModels: [MEETINGSENSE_MODEL],
		notes: [
			"仅限公司办公网。桌面端经确认后将整场录音发送至公司 Windows 服务，自动区分发言人并标注时间。",
			"网关可能另有限制。服务忙时请稍后重试。上传后失联不会自动重发。"
		]
	},
	"local-openai-compatible": {
		maxAudioBytes: null,
		supportsChunking: false,
		supportsLanguage: true,
		supportsTimestamp: false,
		supportsSpeakerDiarization: false,
		supportsStreaming: false,
		supportsStreamingUpload: true,
		uploadMode: "streaming-multipart",
		endpointShape: "openai-audio",
		recommendedModels: [LOCAL_OPENAI_TRANSCRIPTION_MODEL, LOCAL_OPENAI_DIARIZATION_MODEL, LOCAL_OPENAI_MOSS_MODEL],
		notes: [
			"桌面本机服务通过流式上传处理已有长音频；不设固定 25 MiB 客户端限制，实际容量由服务决定。",
			"当前 MLX 服务能力核验通过后使用分块上传与可恢复任务，支持单文件 1 GiB、解码时长 8 小时；上传分块不会拆成独立转写。",
			"普通 OpenAI 兼容服务使用 /audio/transcriptions；不保证断点续传或服务端取消，中断后需核对结果再重试。",
			"流式上传不是麦克风实时识别；仅支持桌面端、本地文件系统 Vault 与本机回环地址。"
		]
	}
};

export function getTranscriptionProviderCapability(
	providerId: string,
	_usage: TranscriptionMode = "offline",
	model?: string
): ProviderCapability {
	const normalizedProviderId = isProviderId(providerId) ? providerId : "aliyun-bailian";
	if (normalizedProviderId === "aliyun-bailian" && model && !isAliyunFiletransModel(model)) {
		return createAliyunLegacyCapability();
	}
	if (normalizedProviderId === "google-transcribe") {
		return createGoogleTranscribeCapability(model);
	}
	const capability = TRANSCRIPTION_PROVIDER_CAPABILITIES[normalizedProviderId];
	if (normalizedProviderId === "local-openai-compatible" && model === LOCAL_OPENAI_MOSS_MODEL) {
		return { ...capability, supportsTimestamp: true, supportsSpeakerDiarization: true,
			notes: ["MOSS 单次推理最多 30 分钟。标准同步端点上限 256 MiB，配套异步服务在能力检查通过后支持自动分段、暂停和断点续转。"] };
	}
	if (normalizedProviderId === "local-openai-compatible" && (model === LOCAL_OPENAI_TRANSCRIPTION_MODEL || model === LOCAL_OPENAI_DIARIZATION_MODEL)) {
		return { ...capability, supportsNativeHotwords: true, supportsContextEnhancement: true,
			supportsTimestamp: model === LOCAL_OPENAI_DIARIZATION_MODEL, supportsSpeakerDiarization: model === LOCAL_OPENAI_DIARIZATION_MODEL };
	}
	return capability;
}

export function formatProviderCapabilityBytes(bytes: number): string {
	const megabytes = bytes / MB;
	return `${Number.isInteger(megabytes) ? megabytes : megabytes.toFixed(1)} MB`;
}

function formatDecimalMegabytes(bytes: number): string {
	const megabytes = bytes / DECIMAL_MB;
	return `${Number.isInteger(megabytes) ? megabytes : megabytes.toFixed(1)} MB`;
}

export function getProviderCapabilitySummary(capability: ProviderCapability): string[] {
	const uploadLimit = capability.maxRequestBodyBytes
		? `单次请求上限：${capability.maxRequestBodyBytes / MB} MiB（含表单）`
		: capability.maxInlineRequestBytes
			? `单次请求上限：${formatDecimalMegabytes(capability.maxInlineRequestBytes)}（含 Base64 的单次 JSON）`
		: capability.maxAudioBytes
			? `单次音频上限：${formatProviderCapabilityBytes(capability.maxAudioBytes)}`
			: capability.maxBase64DataUrlBytes
				? `单次编码输入上限：${formatProviderCapabilityBytes(capability.maxBase64DataUrlBytes)}`
				: "单次音频上限：由服务商决定";
	const longAudioSummary =
		capability.agentPlanConnectionMode === "realtime"
			? "实时音频：单连接持续发送"
			: capability.endpointShape === "meetingsense-transcription"
				? "长音频：整场流式上传，保持同一场发言人编号"
				: capability.supportsStreamingUpload
					? "长音频：流式上传，容量由本地服务决定"
					: capability.supportsChunking
						? "长音频分段：支持"
						: "长音频分段：暂不支持";
	const durationLimit =
		capability.maxAudioDurationSeconds !== undefined
			? `单次时长上限：${formatDurationLimit(capability.maxAudioDurationSeconds)}`
			: undefined;

	return [
		uploadLimit,
		...(durationLimit ? [durationLimit] : []),
		longAudioSummary,
		capability.supportsLanguage ? "语言参数：支持" : "语言参数：暂不支持",
		capability.supportsTimestamp ? "时间戳：支持" : "时间戳：暂不支持",
		capability.supportsSpeakerDiarization ? "说话人分离：支持" : "说话人分离：暂不支持"
	];
}

function formatDurationLimit(seconds: number): string {
	if (seconds % 3600 === 0) {
		return `${seconds / 3600} 小时`;
	}
	if (seconds % 60 === 0) {
		return `${seconds / 60} 分钟`;
	}
	return `${seconds} 秒`;
}

function createOpenAICompatibleCapability(recommendedModels: string[]): ProviderCapability {
	return {
		maxAudioBytes: OPENAI_COMPATIBLE_MAX_AUDIO_BYTES,
		supportsChunking: false,
		supportsLanguage: true,
		supportsTimestamp: false,
		supportsSpeakerDiarization: false,
		supportsStreaming: false,
		uploadMode: "multipart",
		endpointShape: "openai-audio",
		recommendedModels,
		notes: ["按 OpenAI-compatible `/audio/transcriptions` 接口调用；实际可用性取决于该服务商是否实现音频端点。"]
	};
}

function createGoogleTranscribeCapability(model?: string): ProviderCapability {
	const policy = resolveGoogleTranscribeModelPolicy(model);
	return {
		maxAudioBytes: null,
		maxInlineRequestBytes: policy.maxInlineRequestBytes,
		maxAudioDurationSeconds: policy.directMaxDurationSeconds,
		supportsChunking: true,
		supportsLanguage: true,
		supportsTimestamp: true,
		supportsSpeakerDiarization: true,
		supportsStreaming: false,
		supportsAsyncTasks: false,
		supportsNativeHotwords: false,
		supportsContextEnhancement: false,
		uploadMode: "inline-base64",
		endpointShape: "gemini-generate-content",
		recommendedModels: [...GOOGLE_TRANSCRIBE_MODELS],
		transcriptionPolicy: {
			targetSegmentSeconds: policy.targetSegmentSeconds,
			minSegmentSeconds: policy.minSegmentSeconds,
			retryableHttpStatuses: [],
			maxSplitDepth: 0
		},
		notes: [
			"美国可用，中国大陆地区暂未开放。符合 Google Free Tier 条件的项目有免费额度，付费或已开通计费的项目可能产生费用，无法仅凭 API Key 判断项目层级或账单；建议使用专用 Free Tier API Key。",
			"固定调用官方地址 https://generativelanguage.googleapis.com，仅支持 gemini-transcribe-1（默认）与 gemini-3.5-transcribe 两款文件转写模型（generateContent 内联 Base64 JSON，官方单次请求含 JSON 低于 100 MB）。",
			`当前模型 ${policy.modelId}：已知正时长且不超过 ${policy.directMaxDurationMinutes} 分钟（${policy.directMaxDurationSeconds} 秒）、单次内联 JSON 低于 100 MB 且无已完成断点时可原格式直传（单段最多 ${policy.maxSpeakers} 位发言人）；超限、时长不确定或续传时，本地切为约 ${policy.targetSegmentMinutes} 分钟目标、最长 ${policy.maxSegmentMinutes} 分钟（单段 JSON 低于 ${policy.maxLocalSegmentJsonMegabytes} MB）的 16 kHz 单声道 WAV 分段顺序上传，发言人编号仅在段内有效。`,
			"支持 auto（自动识别）、zh（简体中文普通话）和 en（英语）；手动上传默认先提醒确认，可在弹窗勾选“我已知晓，不再提醒”仅在本机当前 Vault 记住当前模型、密钥与 AI 分析目标的免提醒选择，并随时在设置页恢复上传提醒；不支持自动后台上传或私密笔记上传。遇明确 HTTP 503 时仅在本次确认勾选同意后才对失败段最多额外顺序重发 2 次，且绝不持久化。",
			"免费服务条款下，提交的音频和转写结果可能用于产品改进及人工审阅，请勿上传个人、敏感或机密内容。"
		]
	};
}

function createAliyunLegacyCapability(): ProviderCapability {
	return {
		maxAudioBytes: null,
		maxBase64DataUrlBytes: BAILIAN_MAX_BASE64_DATA_URL_BYTES,
		supportsChunking: true,
		supportsLanguage: true,
		supportsTimestamp: false,
		supportsSpeakerDiarization: false,
		supportsStreaming: false,
		uploadMode: "base64-data-url",
		endpointShape: "chat-audio",
		recommendedModels: [...ALIYUN_TRANSCRIPTION_MODELS],
		notes: [
			"旧模型整段音频先编码为 Base64 Data URL。",
			"编码后超过 10 MB 时本地解码并切成 16 kHz mono WAV 分段。"
		]
	};
}
