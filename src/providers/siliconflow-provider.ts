import { App, requestUrl } from "obsidian";
import { checkSiliconFlowUpload, type UploadWindow } from "./siliconflow-billing";
import { runAdaptiveAudioChunkPipeline } from "../audio/audio-chunk-pipeline";
import { probeAudioDurationSeconds } from "../audio/audio-duration";
import { getAudioMimeType, isSupportedAudioFile } from "../audio/audio-detector";
import { buildMultipartFormDataBody } from "../network/multipart-form-data";
import {
	createWavAudioSegments,
	formatSegmentTimeRange,
	splitWavAudioSegment,
	type WavAudioSegment
} from "../audio/audio-segmenter";
import type { TranscriptionConfig } from "../settings/settings";
import {
	isRetryablePolicyStatus,
	resolveProviderTranscriptionPolicy,
	shouldPreChunkTranscription,
	shouldSplitPolicyError,
	SILICONFLOW_GSR_MODEL,
	type ProviderTranscriptionPolicy
} from "./transcription-policy";
import {
	createHttpTranscriptionError,
	createNetworkTranscriptionError,
	TranscriptionError,
	type TranscriptionInput,
	type TranscriptionProvider,
	type TranscriptionResult
} from "./transcription-provider";

interface SiliconFlowTranscriptionResponse {
	text?: string;
}

interface SiliconFlowSegmentResult {
	text: string;
	traceId?: string;
	raw: SiliconFlowTranscriptionResponse;
}

interface SiliconFlowProviderDependencies {
	probeDuration?: typeof probeAudioDurationSeconds;
	sleep?: (delayMs: number) => Promise<void>;
}

export class SiliconFlowTeleSpeechProvider implements TranscriptionProvider {
	id = "siliconflow";
	name = "SiliconFlow";

	private app: App;
	private settings: TranscriptionConfig;
	private apiKey: string;
	private probeDuration: typeof probeAudioDurationSeconds;
	private sleep: (delayMs: number) => Promise<void>;

	constructor(
		app: App,
		settings: TranscriptionConfig,
		apiKey: string,
		dependencies: SiliconFlowProviderDependencies = {}
	) {
		this.app = app;
		this.settings = { ...settings };
		this.apiKey = apiKey;
		this.probeDuration = dependencies.probeDuration ?? probeAudioDurationSeconds;
		this.sleep =
			dependencies.sleep ??
			((delayMs: number) => new Promise<void>((resolve) => window.setTimeout(resolve, delayMs)));
	}

	async transcribe(input: TranscriptionInput): Promise<TranscriptionResult> {
		const result = await this.runTranscription(input);
		input.siliconFlowBilling?.complete(input.audioFile);
		return result;
	}

	private async runTranscription(input: TranscriptionInput): Promise<TranscriptionResult> {
		const apiKey = this.apiKey.trim();
		if (!apiKey) {
			throw new TranscriptionError("missing_api_key", "请先在 Echo Notes 设置中配置 API Key。");
		}

		if (!isSupportedAudioFile(input.audioFile)) {
			throw new TranscriptionError("unsupported_format", `不支持的音频格式：${input.audioFile.extension}`);
		}

		const audioBuffer = input.preparedAudio ?? await this.app.vault.readBinary(input.audioFile);
		const mimeType = getAudioMimeType(input.audioFile);
		const policy = resolveProviderTranscriptionPolicy({
			provider: "siliconflow",
			model: this.settings.model
		});
		const durationSeconds = await this.probeDuration(audioBuffer, mimeType);
		input.diagnostics?.event("configuration", "siliconflow-transcription-configuration", {
			provider: this.id,
			protocol: "multipart/form-data",
			endpoint: `${this.settings.baseUrl.replace(/\/+$/, "")}/v1/audio/transcriptions`,
			model: this.settings.model,
			audioBytes: audioBuffer.byteLength,
			durationSeconds,
			preChunking: shouldPreChunkTranscription({ policy, sourceBytes: input.audioFile.stat.size, durationSeconds }),
			resumedSegments: input.resumeSegments?.length ?? 0
		});
		if (input.resumeSegments && input.resumeSegments.length > 0) {
			return this.transcribeLongAudio(audioBuffer, input, policy, true);
		}
		if (
			shouldPreChunkTranscription({
				policy,
				sourceBytes: input.audioFile.stat.size,
				durationSeconds
			})
		) {
			return this.transcribeLongAudio(audioBuffer, input, policy);
		}

		try {
			const result = await this.transcribeWholeAudioWithRetry(
				audioBuffer,
				mimeType,
				input.audioFile.name,
				input,
				policy,
				durationSeconds
			);

			return {
				text: result.text,
				provider: this.id,
				model: this.settings.model,
				traceId: result.traceId,
				raw: result.raw
			};
		} catch (error) {
			const httpStatus = readHttpStatus(error);
			if (!shouldSplitSiliconFlowError(policy, error)) {
				throw error;
			}
			return this.transcribeLongAudio(audioBuffer, input, policy, httpStatus === 413);
		}
	}

	private async transcribeLongAudio(
		audioBuffer: ArrayBuffer,
		input: TranscriptionInput,
		policy: ProviderTranscriptionPolicy,
		forceInitialSplit = false
	): Promise<TranscriptionResult> {
		let totalSeconds: number | undefined;
		const pipelineResult = await runAdaptiveAudioChunkPipeline<
			WavAudioSegment,
			SiliconFlowTranscriptionResponse
		>({
			onProgress: input.onProgress,
			initialSegments: input.resumeSegments,
			createChunks: async () => {
				const chunks = await this.createLongAudioChunks(audioBuffer, policy);
				totalSeconds = chunks.at(-1)?.endSeconds;
				if (
					forceInitialSplit &&
					chunks.length === 1 &&
					chunks[0].endSeconds - chunks[0].startSeconds >= (policy.minSegmentSeconds ?? 60) * 2
				) {
					const splitChunks = splitWavAudioSegment(chunks[0]);
					chunks[0].audioBuffer = new ArrayBuffer(0);
					return splitChunks;
				}
				return chunks;
			},
			transcribeChunk: async (chunk) => {
				try {
					this.assertChunkWithinMultipartLimit(chunk, policy);
					const result = await this.transcribeAudioBuffer(
						chunk.audioBuffer,
						chunk.mimeType,
						buildSegmentFileName(input.audioFile.name, chunk),
						input, totalSeconds, chunk.startSeconds
					);
					return {
						text: result.text,
						traceId: result.traceId,
						raw: result.raw
					};
				} catch (error) {
					if (error instanceof TranscriptionError) {
						throw new TranscriptionError(
							error.code,
							`分段 ${chunk.index}/${chunk.total}（${formatSegmentTimeRange(chunk)}）转写失败：${error.message}`,
							error.traceId,
							error.httpStatus
						);
					}
					throw error;
				}
			},
			splitChunk: (chunk) => splitWavAudioSegment(chunk),
			shouldRetry: (error) => isRetryableSiliconFlowError(policy, error),
			shouldSplit: (error) => shouldSplitSiliconFlowError(policy, error),
			retryDelaysMs: policy.retryDelaysMs,
			maxSplitDepth: policy.maxSplitDepth,
			minSegmentSeconds: policy.minSegmentSeconds ?? 60,
			sleep: this.sleep
		});

		return {
			text: pipelineResult.text,
			provider: this.id,
			model: this.settings.model,
			traceId: pipelineResult.traceId,
			segments: pipelineResult.segments,
			raw: {
				segments: pipelineResult.rawSegments
			}
		};
	}

	private async createLongAudioChunks(
		audioBuffer: ArrayBuffer,
		policy: ProviderTranscriptionPolicy
	): Promise<WavAudioSegment[]> {
		try {
			return await createWavAudioSegments(audioBuffer, {
				targetSegmentSeconds: policy.targetSegmentSeconds,
				minSegmentSeconds: policy.minSegmentSeconds
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new TranscriptionError("audio_decode_error", `音频解码失败，无法进行硅基流动长音频分段转写：${message}`);
		}
	}

	private assertChunkWithinMultipartLimit(
		chunk: WavAudioSegment,
		policy: ProviderTranscriptionPolicy
	): void {
		if (!policy.maxSourceBytes || chunk.audioBuffer.byteLength <= policy.maxSourceBytes) {
			return;
		}

		throw new TranscriptionError(
			"file_too_large",
			`长音频分段 ${chunk.index}/${chunk.total}（${formatSegmentTimeRange(chunk)}）仍超过 SiliconFlow 50MB 单段上传限制。`,
			undefined,
			413
		);
	}

	private async transcribeWholeAudioWithRetry(
		audioBuffer: ArrayBuffer,
		mimeType: string,
		fileName: string,
		input: TranscriptionInput,
		policy: ProviderTranscriptionPolicy,
		durationSeconds?: number
	): Promise<SiliconFlowSegmentResult> {
		for (let attempt = 0; ; attempt += 1) {
			try {
				return await this.transcribeAudioBuffer(audioBuffer, mimeType, fileName, input, durationSeconds);
			} catch (error) {
				const delayMs = policy.retryDelaysMs[attempt];
				if (delayMs === undefined || !isRetryableSiliconFlowError(policy, error)) {
					throw error;
				}

				await input.onProgress?.({
					type: "segment-retrying",
					segment:
						durationSeconds !== undefined
							? {
									index: 1,
									total: 1,
									startSeconds: 0,
									endSeconds: durationSeconds
								}
							: undefined,
					attempt: attempt + 1,
					maxAttempts: policy.retryDelaysMs.length,
					delayMs,
					httpStatus: readHttpStatus(error),
					segments: []
				});
				await this.sleep(delayMs);
			}
		}
	}

	private async transcribeAudioBuffer(
		audioBuffer: ArrayBuffer,
		mimeType: string,
		fileName: string,
		input: TranscriptionInput,
		totalSeconds: number | undefined,
		startSeconds = 0
	): Promise<SiliconFlowSegmentResult> {
		const apiKey = this.apiKey.trim();
		const boundary = `----EchoNotesBoundary${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
		const body = buildMultipartFormDataBody(boundary, [
			{
				name: "model",
				value: this.settings.model
			},
			{
				name: "file",
				fileName,
				contentType: mimeType,
				value: audioBuffer
			}
		]);

		const baseUrl = this.settings.baseUrl.replace(/\/+$/, "");
		const url = `${baseUrl}/v1/audio/transcriptions`;
		const upload: UploadWindow = {
			file: input.audioFile, baseUrl, model: this.settings.model, startSeconds, totalSeconds, signal: input.signal
		};
		await input.siliconFlowBilling?.authorize(upload);
		checkSiliconFlowUpload(upload, input.siliconFlowBilling);

		try {
			const requestStartedAt = Date.now();
			input.diagnostics?.event("request", "siliconflow-request-started", {
				endpoint: url,
				model: this.settings.model,
				audioBytes: audioBuffer.byteLength,
				upload: "multipart"
			});
			const response = await requestUrl({
				url,
				method: "POST",
				throw: false,
				headers: {
					Authorization: `Bearer ${apiKey}`,
					"Content-Type": `multipart/form-data; boundary=${boundary}`
				},
				body
			});

			const traceId = readTraceId(response.headers);
			input.diagnostics?.event("request", "siliconflow-request-finished", {
				status: response.status,
				traceId,
				durationMs: Date.now() - requestStartedAt
			});
			if (response.status < 200 || response.status >= 300) {
				throw createHttpTranscriptionError("SiliconFlow", response.status, response.text, traceId);
			}

			const data = response.json as SiliconFlowTranscriptionResponse;
			if (!data || typeof data.text !== "string" || !data.text.trim()) {
				throw new TranscriptionError("invalid_response", "SiliconFlow API 响应中缺少 text 字段。", traceId);
			}

			return {
				text: data.text,
				traceId,
				raw: data
			};
		} catch (error) {
			const transcriptionError =
				error instanceof TranscriptionError
					? error
					: createNetworkTranscriptionError("SiliconFlow", error);
			input.diagnostics?.event("result", "siliconflow-request-failed", {
				error: transcriptionError.message,
				retryCategory: classifySiliconFlowFailure(transcriptionError),
				httpStatus: transcriptionError.httpStatus
			});
			throw transcriptionError;
		}
	}
}

function buildSegmentFileName(sourceFileName: string, chunk: WavAudioSegment): string {
	const extensionIndex = sourceFileName.lastIndexOf(".");
	const basename = extensionIndex > 0 ? sourceFileName.slice(0, extensionIndex) : sourceFileName;
	return `${basename}.segment-${chunk.index.toString().padStart(2, "0")}.wav`;
}

function readTraceId(headers: Record<string, string>): string | undefined {
	const foundKey = Object.keys(headers).find((key) => key.toLowerCase() === "x-siliconcloud-trace-id");
	return foundKey ? headers[foundKey] : undefined;
}

function readHttpStatus(error: unknown): number | undefined {
	return error instanceof TranscriptionError ? error.httpStatus : undefined;
}

function isRetryableSiliconFlowError(policy: ProviderTranscriptionPolicy, error: unknown): boolean {
	if (isRetryablePolicyStatus(policy, readHttpStatus(error))) {
		return true;
	}

	return policy.model === SILICONFLOW_GSR_MODEL && isTransientNetworkError(error);
}

function shouldSplitSiliconFlowError(policy: ProviderTranscriptionPolicy, error: unknown): boolean {
	if (shouldSplitPolicyError(policy, readHttpStatus(error))) {
		return true;
	}

	return policy.model === SILICONFLOW_GSR_MODEL && isTransientNetworkError(error);
}

function isTransientNetworkError(error: unknown): boolean {
	if (!(error instanceof TranscriptionError) || error.code !== "network_error") {
		return false;
	}

	return /timeout|timed out|abort|econnreset|socket|network|fetch/i.test(error.message);
}

function classifySiliconFlowFailure(error: unknown): string {
	const status = readHttpStatus(error);
	if (status !== undefined) {
		return `http_${status}`;
	}
	return isTransientNetworkError(error) ? "transient_network" : "non_retryable";
}
