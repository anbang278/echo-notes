import { requestUrl, type App, type RequestUrlResponse } from "obsidian";
import { runAudioChunkPipeline } from "../audio/audio-chunk-pipeline";
import { getAudioMimeType, isSupportedAudioFile } from "../audio/audio-detector";
import { probeAudioDurationSeconds } from "../audio/audio-duration";
import {
	createWavAudioSegments,
	formatSegmentTimeRange,
	type WavAudioSegment
} from "../audio/audio-segmenter";
import type { OfflineTranscriptionProviderId, TranscriptionConfig } from "../settings/settings";
import {
	buildGeminiGenerateContentRequest,
	classifyGoogleTranscribeHttpError,
	createControlledGoogleError,
	createGoogleCancelledError,
	createGoogleNetworkError,
	createGoogleTimeoutError,
	enforceGeminiChunkLimits,
	estimateGeminiRequestJsonBytes,
	GOOGLE_TRANSCRIBE_DEFAULT_REQUEST_TIMEOUT_MS,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_ENDPOINT,
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
	isGoogleTranscribeBaseUrl,
	isGoogleTranscribeModel,
	parseGeminiGenerateContentResponse,
	readGoogleResponseTraceId,
	resolveGoogleDirectAudioMimeType,
	resolveGoogleTranscribeLanguage,
	sanitizeGeminiResumeSegments,
	validateGoogleApiKey,
	type GeminiParsedSegmentResult
} from "./gemini-transcribe-protocol";
import {
	TranscriptionError,
	type TranscriptionInput,
	type TranscriptionProvider,
	type TranscriptionResult
} from "./transcription-provider";

export interface GeminiTranscribeProviderDependencies {
	probeDuration?: (audioBuffer: ArrayBuffer, mimeType: string, extension: string) => Promise<number | undefined>;
	createSegments?: (
		sourceAudioBuffer: ArrayBuffer,
		options?: { targetSegmentSeconds?: number; minSegmentSeconds?: number }
	) => Promise<WavAudioSegment[]>;
	requestTimeoutMs?: number;
	maxRequestJsonBytes?: number;
}

/**
 * Google Gemini Transcribe 1 文件转写 Provider。
 * 固定端点与模型，强制要求每段请求前后通过 assertGeminiCurrent 校验，
 * 不重试风暴、不回退付费、严格执行单段 15 分钟与 100 MB JSON 硬限。
 */
export class GeminiTranscribeProvider implements TranscriptionProvider {
	readonly id = GOOGLE_TRANSCRIBE_PROVIDER_ID;
	readonly name = GOOGLE_TRANSCRIBE_DISPLAY_NAME;

	private readonly app: App;
	private readonly settings: TranscriptionConfig<OfflineTranscriptionProviderId>;
	private readonly apiKey: string;
	private readonly probeDuration: (
		audioBuffer: ArrayBuffer,
		mimeType: string,
		extension: string
	) => Promise<number | undefined>;
	private readonly createSegments: (
		sourceAudioBuffer: ArrayBuffer,
		options?: { targetSegmentSeconds?: number; minSegmentSeconds?: number }
	) => Promise<WavAudioSegment[]>;
	private readonly requestTimeoutMs: number;
	private readonly maxRequestJsonBytes: number;

	constructor(
		app: App,
		config: TranscriptionConfig<OfflineTranscriptionProviderId>,
		apiKey: string,
		dependencies: GeminiTranscribeProviderDependencies = {}
	) {
		this.app = app;
		// 快照配置，防止运行期间外部对象被原地修改导致跨配置发送。
		this.settings = { ...config };
		this.apiKey = apiKey;
		this.probeDuration = dependencies.probeDuration ?? defaultProbeGeminiAudioDuration;
		this.createSegments = dependencies.createSegments ?? createWavAudioSegments;
		this.requestTimeoutMs = dependencies.requestTimeoutMs ?? GOOGLE_TRANSCRIBE_DEFAULT_REQUEST_TIMEOUT_MS;
		this.maxRequestJsonBytes = dependencies.maxRequestJsonBytes ?? GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES;
	}

	async transcribe(input: TranscriptionInput): Promise<TranscriptionResult> {
		const assertCurrent = createGeminiCurrentGate(input);
		await assertCurrent();

		if (this.settings.provider !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
			throw createControlledGoogleError("api_error");
		}
		if (!isGoogleTranscribeBaseUrl(this.settings.baseUrl)) {
			throw createControlledGoogleError("api_error");
		}
		if (!isGoogleTranscribeModel(this.settings.model)) {
			throw createControlledGoogleError("invalid_model");
		}
		if (input.resumeRemoteTask || input.resumeLocalTask) {
			throw createControlledGoogleError("api_error");
		}

		const apiKey = validateGoogleApiKey(this.apiKey);
		const language = resolveGoogleTranscribeLanguage(input.language ?? this.settings.language);
		if (!isSupportedAudioFile(input.audioFile)) {
			throw new TranscriptionError("unsupported_format", "请选择受支持的音频格式后再转写。");
		}

		let audioBuffer: ArrayBuffer;
		try {
			audioBuffer = input.preparedAudio ?? (await this.app.vault.readBinary(input.audioFile));
		} catch {
			// 避免原生读取错误暴露绝对路径或用户文件名。
			throw new TranscriptionError("unsupported_audio", "无法读取录音文件，请检查文件是否存在及访问权限。");
		}
		await assertCurrent();

		if (audioBuffer.byteLength <= 0) {
			throw createControlledGoogleError("audio_decode_error");
		}

		const directMimeType = resolveGoogleDirectAudioMimeType(input.audioFile.extension);
		const browserProbeMimeType = getAudioMimeType(input.audioFile);
		const durationSeconds = await this.probeDuration(
			audioBuffer,
			browserProbeMimeType,
			input.audioFile.extension
		);
		await assertCurrent();

		const sanitizedResumeSegments = sanitizeGeminiResumeSegments(input.resumeSegments);
		const hasResumeSegments = sanitizedResumeSegments.length > 0;
		const directEstimatedJsonBytes = directMimeType
			? estimateGeminiRequestJsonBytes(audioBuffer.byteLength, directMimeType, language)
			: Number.POSITIVE_INFINITY;
		const canDirectUpload =
			!hasResumeSegments &&
			directMimeType !== undefined &&
			durationSeconds !== undefined &&
			Number.isFinite(durationSeconds) &&
			durationSeconds > 0 &&
			durationSeconds <= GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS &&
			directEstimatedJsonBytes < this.maxRequestJsonBytes;

		input.diagnostics?.event("configuration", "google-transcribe-configuration", {
			provider: this.id,
			protocol: "gemini-generateContent-inline-json",
			endpoint: GOOGLE_TRANSCRIBE_ENDPOINT,
			model: GOOGLE_TRANSCRIBE_MODEL,
			language,
			audioBytes: audioBuffer.byteLength,
			durationSeconds,
			directUpload: canDirectUpload,
			resumedSegments: sanitizedResumeSegments.length
		});

		if (canDirectUpload && directMimeType) {
			await input.onProgress?.({
				type: "whole-audio-request-started",
				attempt: 1,
				totalAttempts: 1,
				audioBytes: audioBuffer.byteLength,
				durationSeconds
			});
			const parsed = await this.sendGenerateContentRequest({
				apiKey,
				audioBuffer,
				mimeType: directMimeType,
				language,
				input,
				assertCurrent,
				segmentOffsetSeconds: 0,
				segmentDurationSeconds: durationSeconds
			});
			return {
				text: parsed.text,
				provider: this.id,
				model: GOOGLE_TRANSCRIBE_MODEL,
				traceId: parsed.traceId,
				utterances: parsed.utterances,
				...(parsed.qualityWarnings.length > 0 ? { qualityWarnings: parsed.qualityWarnings } : {}),
				configurationFingerprint: input.configurationFingerprint
			};
		}

		const preparedChunks = await this.decodeAndEnforceWavChunks(audioBuffer, language);
		return this.transcribePreparedWavChunks({
			apiKey,
			preparedChunks,
			language,
			input,
			assertCurrent,
			resumeSegments: sanitizedResumeSegments
		});
	}

	private async transcribePreparedWavChunks(params: {
		apiKey: string;
		preparedChunks: WavAudioSegment[];
		language: ReturnType<typeof resolveGoogleTranscribeLanguage>;
		input: TranscriptionInput;
		assertCurrent: () => Promise<void>;
		resumeSegments: ReturnType<typeof sanitizeGeminiResumeSegments>;
	}): Promise<TranscriptionResult> {
		const { apiKey, preparedChunks, language, input, assertCurrent, resumeSegments } = params;
		const releaseAllChunks = (): void => {
			for (const chunk of preparedChunks) {
				chunk.audioBuffer = new ArrayBuffer(0);
			}
		};

		try {
			await assertCurrent();
		} catch (error) {
			releaseAllChunks();
			throw error;
		}

		// 若因时长未知/格式不确定/原始体积过大进入解码，且转成 16kHz mono WAV 后只需单段（无断点续传），仅发一次。
		if (preparedChunks.length === 1 && resumeSegments.length === 0) {
			const singleChunk = preparedChunks[0];
			const durationSeconds = singleChunk.endSeconds - singleChunk.startSeconds;
			try {
				await input.onProgress?.({
					type: "whole-audio-request-started",
					attempt: 1,
					totalAttempts: 1,
					audioBytes: singleChunk.audioBuffer.byteLength,
					durationSeconds
				});
				const parsed = await this.sendGenerateContentRequest({
					apiKey,
					audioBuffer: singleChunk.audioBuffer,
					mimeType: singleChunk.mimeType,
					language,
					input,
					assertCurrent,
					segmentOffsetSeconds: 0,
					segmentDurationSeconds: durationSeconds
				});
				return {
					text: parsed.text,
					provider: this.id,
					model: GOOGLE_TRANSCRIBE_MODEL,
					traceId: parsed.traceId,
					utterances: parsed.utterances,
					...(parsed.qualityWarnings.length > 0 ? { qualityWarnings: parsed.qualityWarnings } : {}),
					configurationFingerprint: input.configurationFingerprint
				};
			} finally {
				releaseAllChunks();
			}
		}

		const collectedWarnings = new Set<string>();
		let pipelineResult;
		try {
			pipelineResult = await runAudioChunkPipeline<WavAudioSegment, undefined>({
				onProgress: input.onProgress,
				initialSegments: resumeSegments,
				releaseChunkBuffer: true,
				createChunks: async () => preparedChunks,
				transcribeChunk: async (chunk) => {
					try {
						await assertCurrent();
						const chunkDurationSeconds = chunk.endSeconds - chunk.startSeconds;
						input.diagnostics?.event("progress", "google-transcribe-segment-started", {
							segmentIndex: chunk.index,
							totalSegments: chunk.total,
							startSeconds: chunk.startSeconds,
							endSeconds: chunk.endSeconds,
							audioBytes: chunk.audioBuffer.byteLength
						});
						const parsed = await this.sendGenerateContentRequest({
							apiKey,
							audioBuffer: chunk.audioBuffer,
							mimeType: chunk.mimeType,
							language,
							input,
							assertCurrent,
							segmentOffsetSeconds: chunk.startSeconds,
							segmentDurationSeconds: chunkDurationSeconds
						});
						for (const warning of parsed.qualityWarnings) {
							collectedWarnings.add(warning);
						}
						return {
							text: parsed.text,
							traceId: parsed.traceId,
							utterances: parsed.utterances,
							raw: undefined
						};
					} catch (error) {
						if (error instanceof TranscriptionError) {
							if (
								error.code === "cancelled" ||
								error.code === "source_changed" ||
								error.code === "local_configuration_changed"
							) {
								throw error;
							}
							throw new TranscriptionError(
								error.code,
								`分段 ${chunk.index}/${chunk.total}（${formatSegmentTimeRange(chunk)}）转写失败：${error.message}`,
								error.traceId,
								error.httpStatus,
								error.stopBatch ? { stopBatch: true } : undefined
							);
						}
						throw error;
					}
				}
			});
		} finally {
			releaseAllChunks();
		}

		await assertCurrent();
		// 多段结果严禁把各段 utterances 扁平化到顶层，确保按段重置匿名发言人编号。
		return {
			text: pipelineResult.text,
			provider: this.id,
			model: GOOGLE_TRANSCRIBE_MODEL,
			traceId: pipelineResult.traceId,
			segments: pipelineResult.segments,
			...(collectedWarnings.size > 0 ? { qualityWarnings: Array.from(collectedWarnings) } : {}),
			configurationFingerprint: input.configurationFingerprint
		};
	}

	private async decodeAndEnforceWavChunks(
		audioBuffer: ArrayBuffer,
		language: ReturnType<typeof resolveGoogleTranscribeLanguage>
	): Promise<WavAudioSegment[]> {
		let rawChunks: WavAudioSegment[];
		try {
			rawChunks = await this.createSegments(audioBuffer, {
				targetSegmentSeconds: GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
				minSegmentSeconds: GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS
			});
		} catch {
			throw createControlledGoogleError("audio_decode_error");
		}

		return enforceGeminiChunkLimits(rawChunks, {
			language,
			maxSegmentSeconds: GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
			maxRequestJsonBytes: this.maxRequestJsonBytes
		});
	}

	private async sendGenerateContentRequest(params: {
		apiKey: string;
		audioBuffer: ArrayBuffer;
		mimeType: string;
		language: ReturnType<typeof resolveGoogleTranscribeLanguage>;
		input: TranscriptionInput;
		assertCurrent: () => Promise<void>;
		segmentOffsetSeconds: number;
		segmentDurationSeconds: number;
	}): Promise<GeminiParsedSegmentResult> {
		const {
			apiKey,
			audioBuffer,
			mimeType,
			language,
			input,
			assertCurrent,
			segmentOffsetSeconds,
			segmentDurationSeconds
		} = params;

		// 请求前强制执行门禁校验。
		await assertCurrent();

		const built = buildGeminiGenerateContentRequest({
			apiKey,
			audioBuffer,
			mimeType,
			language,
			maxRequestJsonBytes: this.maxRequestJsonBytes
		});

		const startedAt = Date.now();
		input.diagnostics?.event("request", "google-transcribe-request-started", {
			endpoint: GOOGLE_TRANSCRIBE_ENDPOINT,
			model: GOOGLE_TRANSCRIBE_MODEL,
			language,
			mimeType,
			audioBytes: audioBuffer.byteLength,
			requestJsonBytes: built.bodyBytes
		});

		let response: RequestUrlResponse;
		try {
			response = await raceGeminiRequestWithTimeoutAndAbort(
				() =>
					requestUrl({
						url: built.url,
						method: "POST",
						throw: false,
						headers: built.headers,
						body: built.body
					}),
				{
					timeoutMs: this.requestTimeoutMs,
					signal: input.signal
				}
			);
		} catch (error) {
			const failure =
				error instanceof TranscriptionError
					? error
					: input.signal?.aborted
						? createGoogleCancelledError()
						: createGoogleNetworkError();
			input.diagnostics?.event("result", "google-transcribe-request-failed", {
				code: failure.code,
				stopBatch: failure.stopBatch === true,
				durationMs: Date.now() - startedAt
			});
			throw failure;
		}

		// 响应到达后、任何解析/写回/进度更新前再次强制执行门禁校验，并立即忽略已取消/失效的迟到响应。
		await assertCurrent();

		let parsedJson: unknown;
		let jsonParseFailed = false;
		try {
			parsedJson = response.json;
		} catch {
			jsonParseFailed = true;
		}

		const traceId = readGoogleResponseTraceId(response.headers, parsedJson, apiKey);
		input.diagnostics?.event("request", "google-transcribe-request-finished", {
			status: response.status,
			traceId,
			durationMs: Date.now() - startedAt
		});

		if (response.status < 200 || response.status >= 300) {
			const rawText = typeof response.text === "string" ? response.text : "";
			const failure = classifyGoogleTranscribeHttpError(response.status, parsedJson, rawText, traceId);
			input.diagnostics?.event("result", "google-transcribe-request-failed", {
				code: failure.code,
				httpStatus: response.status,
				stopBatch: failure.stopBatch === true,
				traceId
			});
			throw failure;
		}

		if (jsonParseFailed) {
			throw createControlledGoogleError("invalid_response", traceId, response.status);
		}

		return parseGeminiGenerateContentResponse(parsedJson, {
			segmentOffsetSeconds,
			segmentDurationSeconds,
			traceId,
			apiKey
		});
	}
}

function createGeminiCurrentGate(input: TranscriptionInput): () => Promise<void> {
	if (typeof input.assertGeminiCurrent !== "function") {
		throw createControlledGoogleError("api_error");
	}
	const assertGeminiCurrent = input.assertGeminiCurrent;
	return async () => {
		if (input.signal?.aborted) {
			throw createGoogleCancelledError();
		}
		try {
			await assertGeminiCurrent();
		} catch (error) {
			if (error instanceof TranscriptionError) {
				throw error;
			}
			if (input.signal?.aborted) {
				throw createGoogleCancelledError();
			}
			throw createControlledGoogleError("source_changed");
		}
		if (input.signal?.aborted) {
			throw createGoogleCancelledError();
		}
	};
}

function raceGeminiRequestWithTimeoutAndAbort<T>(
	createRequest: () => Promise<T>,
	options: { timeoutMs: number; signal?: AbortSignal }
): Promise<T> {
	if (options.signal?.aborted) {
		return Promise.reject(createGoogleCancelledError());
	}
	if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
		return Promise.reject(createGoogleTimeoutError());
	}

	const toError = (error: unknown): Error =>
		error instanceof Error ? error : createGoogleNetworkError();

	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const onAbort = (): void => finish(() => reject(createGoogleCancelledError()));
		const cleanup = (): void => {
			window.clearTimeout(timeoutId);
			options.signal?.removeEventListener("abort", onAbort);
		};
		const finish = (settle: () => void): void => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			settle();
		};

		const timeoutId = window.setTimeout(() => {
			finish(() => reject(createGoogleTimeoutError()));
		}, options.timeoutMs);

		options.signal?.addEventListener("abort", onAbort, { once: true });
		if (options.signal?.aborted) {
			onAbort();
			return;
		}

		let requestPromise: Promise<T>;
		try {
			requestPromise = createRequest();
		} catch (error) {
			finish(() => reject(toError(error)));
			return;
		}

		// 迟到的 resolve/reject 会被 settled 守卫彻底丢弃，同时避免触发未捕获 rejection。
		requestPromise.then(
			(value) => finish(() => resolve(value)),
			(error: unknown) => finish(() => reject(toError(error)))
		);
	});
}

async function defaultProbeGeminiAudioDuration(
	audioBuffer: ArrayBuffer,
	browserMimeType: string,
	extension: string
): Promise<number | undefined> {
	const headerDuration = readInlineAudioContainerDurationSeconds(audioBuffer, extension);
	if (headerDuration !== undefined) {
		return headerDuration;
	}
	return probeAudioDurationSeconds(audioBuffer, browserMimeType);
}

/**
 * 纯内存读取 WAV 与 M4A/MP4 容器头时长（兼容桌面与移动端，不依赖 Node fs）。
 * 无法安全识别时返回 undefined，交由后续探测或本地解码处理。
 */
export function readInlineAudioContainerDurationSeconds(
	buffer: ArrayBuffer,
	extension: string
): number | undefined {
	const normalizedExt = extension.trim().toLowerCase().replace(/^\./, "");
	if (buffer.byteLength < 12) {
		return undefined;
	}
	const view = new DataView(buffer);
	const readTag = (offset: number): string =>
		String.fromCharCode(
			view.getUint8(offset),
			view.getUint8(offset + 1),
			view.getUint8(offset + 2),
			view.getUint8(offset + 3)
		);

	if (normalizedExt === "wav" || (readTag(0) === "RIFF" && readTag(8) === "WAVE")) {
		if (readTag(0) !== "RIFF" || readTag(8) !== "WAVE") {
			return undefined;
		}
		let sampleRate = 0;
		let blockAlign = 0;
		for (let offset = 12, count = 0; offset + 8 <= buffer.byteLength && count < 64; count += 1) {
			const chunkId = readTag(offset);
			const chunkSize = view.getUint32(offset + 4, true);
			const dataOffset = offset + 8;
			if (dataOffset + chunkSize > buffer.byteLength) {
				return undefined;
			}
			if (chunkId === "fmt " && chunkSize >= 16) {
				const audioFormat = view.getUint16(dataOffset, true);
				if (audioFormat === 1 || audioFormat === 3) {
					sampleRate = view.getUint32(dataOffset + 4, true);
					blockAlign = view.getUint16(dataOffset + 12, true);
				}
			} else if (chunkId === "data" && sampleRate > 0 && blockAlign > 0 && chunkSize > 0) {
				const duration = chunkSize / (sampleRate * blockAlign);
				return Number.isFinite(duration) && duration > 0 ? duration : undefined;
			}
			offset = dataOffset + chunkSize + (chunkSize % 2);
		}
		return undefined;
	}

	if (readTag(4) === "ftyp") {
		let end = buffer.byteLength;
		let inMoov = false;
		for (let offset = 0, count = 0; offset + 8 <= end && count < 64; count += 1) {
			const size32 = view.getUint32(offset, false);
			const atomType = readTag(offset + 4);
			let headerSize = 8;
			let atomSize = size32;
			if (size32 === 1) {
				if (offset + 16 > end) {
					return undefined;
				}
				headerSize = 16;
				atomSize = Number(view.getBigUint64(offset + 8, false));
			} else if (size32 === 0) {
				atomSize = end - offset;
			}
			if (atomSize < headerSize || offset + atomSize > end) {
				return undefined;
			}
			if (atomType === "moov" && !inMoov) {
				inMoov = true;
				end = offset + atomSize;
				offset += headerSize;
				continue;
			}
			if (atomType === "mvhd" && inMoov && atomSize >= headerSize + 20) {
				const version = view.getUint8(offset + headerSize);
				if (version === 0) {
					const timescale = view.getUint32(offset + headerSize + 12, false);
					const duration = view.getUint32(offset + headerSize + 16, false);
					if (timescale > 0 && duration > 0 && duration !== 0xffffffff) {
						return duration / timescale;
					}
				} else if (version === 1 && atomSize >= headerSize + 32) {
					const timescale = view.getUint32(offset + headerSize + 20, false);
					const duration = Number(view.getBigUint64(offset + headerSize + 24, false));
					if (timescale > 0 && duration > 0 && Number.isSafeInteger(duration)) {
						return duration / timescale;
					}
				}
				return undefined;
			}
			offset += atomSize;
		}
	}

	return undefined;
}
