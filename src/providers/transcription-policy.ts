import type { OfflineTranscriptionProviderId } from "../settings/settings";
import { MEETINGSENSE_MAX_SECONDS } from "../security/meetingsense-endpoint";
import {
	GOOGLE_TRANSCRIBE_MAX_DIRECT_BINARY_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MODELS,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS
} from "./gemini-transcribe-protocol";

const MB = 1024 * 1024;

export interface ProviderTranscriptionPolicy {
	provider: OfflineTranscriptionProviderId;
	model?: string;
	supportsChunking: boolean;
	maxSourceBytes?: number;
	maxSourceDurationSeconds?: number;
	targetSegmentSeconds?: number;
	minSegmentSeconds?: number;
	retryableHttpStatuses: readonly number[];
	retryDelaysMs: readonly number[];
	maxSplitDepth: number;
}

export interface TranscriptionPolicyInput {
	provider: OfflineTranscriptionProviderId;
	model: string;
}

export interface PreChunkDecisionInput {
	policy: ProviderTranscriptionPolicy;
	sourceBytes: number;
	durationSeconds?: number;
}

const RETRYABLE_SERVER_STATUSES = [500, 502, 503, 504] as const;
const DEFAULT_RETRY_DELAYS_MS = [1000, 3000] as const;
const GSR_RETRY_DELAYS_MS = [1000, 3000, 7000] as const;
export const SILICONFLOW_GSR_MODEL = "XingChenAGI/XingChenGSR-V1.0";
const SILICONFLOW_RETRYABLE_STATUSES = [429, 500, 502, 503, 504] as const;

const SILICONFLOW_POLICY: Omit<ProviderTranscriptionPolicy, "model"> = {
	provider: "siliconflow",
	supportsChunking: true,
	maxSourceBytes: 50 * MB,
	maxSourceDurationSeconds: 60 * 60,
	targetSegmentSeconds: 10 * 60,
	minSegmentSeconds: 60,
	retryableHttpStatuses: RETRYABLE_SERVER_STATUSES,
	retryDelaysMs: DEFAULT_RETRY_DELAYS_MS,
	maxSplitDepth: 4
};

const MOSI_POLICY: Omit<ProviderTranscriptionPolicy, "model"> = {
	provider: "mosi",
	supportsChunking: true,
	maxSourceDurationSeconds: 3 * 60,
	targetSegmentSeconds: 3 * 60,
	minSegmentSeconds: 30,
	retryableHttpStatuses: RETRYABLE_SERVER_STATUSES,
	retryDelaysMs: DEFAULT_RETRY_DELAYS_MS,
	maxSplitDepth: 4
};

const GOOGLE_TRANSCRIBE_POLICY: Omit<ProviderTranscriptionPolicy, "model"> = {
	provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
	supportsChunking: true,
	maxSourceBytes: GOOGLE_TRANSCRIBE_MAX_DIRECT_BINARY_BYTES,
	maxSourceDurationSeconds: GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
	targetSegmentSeconds: GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
	minSegmentSeconds: GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
	retryableHttpStatuses: [],
	retryDelaysMs: [],
	maxSplitDepth: 0
};

const EXACT_MODEL_POLICIES: ProviderTranscriptionPolicy[] = [
	{
		provider: "siliconflow",
		model: SILICONFLOW_GSR_MODEL,
		supportsChunking: true,
		maxSourceBytes: 50 * MB,
		maxSourceDurationSeconds: 60 * 60,
		targetSegmentSeconds: 3 * 60,
		minSegmentSeconds: 30,
		retryableHttpStatuses: SILICONFLOW_RETRYABLE_STATUSES,
		retryDelaysMs: GSR_RETRY_DELAYS_MS,
		maxSplitDepth: 4
	},
	{
		...SILICONFLOW_POLICY,
		model: "FunAudioLLM/SenseVoiceSmall"
	},
	{
		...SILICONFLOW_POLICY,
		model: "TeleAI/TeleSpeechASR"
	},
	{
		// 带说话人分离的模型在长整段请求上容易积压。按目标片段主动切分，
		// 服务端 5xx 则直接缩小失败片段，避免重新上传整段录音。
		provider: "siliconflow",
		model: "XingChenAGI/XingChenASR-Diarize-V3.0",
		supportsChunking: true,
		maxSourceBytes: 50 * MB,
		maxSourceDurationSeconds: 10 * 60,
		targetSegmentSeconds: 10 * 60,
		minSegmentSeconds: 60,
		retryableHttpStatuses: RETRYABLE_SERVER_STATUSES,
		retryDelaysMs: [],
		maxSplitDepth: 4
	},
	{
		provider: "aliyun-bailian",
		model: "qwen3-asr-flash",
		supportsChunking: true,
		targetSegmentSeconds: 3 * 60,
		minSegmentSeconds: 30,
		retryableHttpStatuses: [],
		retryDelaysMs: [],
		maxSplitDepth: 0
	},
	{
		...MOSI_POLICY,
		model: "moss-transcribe-diarize"
	},
	...GOOGLE_TRANSCRIBE_MODELS.map((model) => ({
		...GOOGLE_TRANSCRIBE_POLICY,
		model
	}))
];

const PROVIDER_POLICIES: Partial<Record<OfflineTranscriptionProviderId, ProviderTranscriptionPolicy>> = {
	meetingsense: {
		provider: "meetingsense",
		supportsChunking: false,
		maxSourceDurationSeconds: MEETINGSENSE_MAX_SECONDS,
		retryableHttpStatuses: [],
		retryDelaysMs: [],
		maxSplitDepth: 0
	},
	siliconflow: {
		...SILICONFLOW_POLICY
	},
	"aliyun-bailian": {
		provider: "aliyun-bailian",
		supportsChunking: true,
		targetSegmentSeconds: 3 * 60,
		minSegmentSeconds: 30,
		retryableHttpStatuses: [],
		retryDelaysMs: [],
		maxSplitDepth: 0
	},
	mosi: {
		...MOSI_POLICY
	},
	"google-transcribe": {
		...GOOGLE_TRANSCRIBE_POLICY
	}
};

export function resolveProviderTranscriptionPolicy(
	input: TranscriptionPolicyInput
): ProviderTranscriptionPolicy {
	const model = input.model.trim();
	const exactPolicy = EXACT_MODEL_POLICIES.find(
		(policy) => policy.provider === input.provider && policy.model === model
	);
	if (exactPolicy) {
		return clonePolicy(exactPolicy);
	}

	const providerPolicy = PROVIDER_POLICIES[input.provider];
	if (providerPolicy) {
		return {
			...clonePolicy(providerPolicy),
			model: model || undefined
		};
	}

	return {
		provider: input.provider,
		model: model || undefined,
		supportsChunking: false,
		retryableHttpStatuses: [],
		retryDelaysMs: [],
		maxSplitDepth: 0
	};
}

export function shouldPreChunkTranscription(input: PreChunkDecisionInput): boolean {
	if (!input.policy.supportsChunking) {
		return false;
	}

	if (
		input.policy.maxSourceBytes !== undefined &&
		input.sourceBytes > input.policy.maxSourceBytes
	) {
		return true;
	}

	return (
		input.policy.maxSourceDurationSeconds !== undefined &&
		input.durationSeconds !== undefined &&
		Number.isFinite(input.durationSeconds) &&
		input.durationSeconds > input.policy.maxSourceDurationSeconds
	);
}

export function isRetryablePolicyStatus(
	policy: ProviderTranscriptionPolicy,
	httpStatus: number | undefined
): boolean {
	return httpStatus !== undefined && policy.retryableHttpStatuses.includes(httpStatus);
}

export function shouldSplitPolicyError(
	policy: ProviderTranscriptionPolicy,
	httpStatus: number | undefined
): boolean {
	return policy.supportsChunking && (httpStatus === 413 || isRetryablePolicyStatus(policy, httpStatus));
}

function clonePolicy(policy: ProviderTranscriptionPolicy): ProviderTranscriptionPolicy {
	return {
		...policy,
		retryableHttpStatuses: [...policy.retryableHttpStatuses],
		retryDelaysMs: [...policy.retryDelaysMs]
	};
}
