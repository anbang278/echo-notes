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
	buildGoogleTranscribeEndpoint,
	classifyGoogleTranscribeHttpError,
	computeGemini503RetryDelay,
	createControlledGoogleError,
	createGoogleCancelledError,
	createGoogleErrorDetails,
	createGoogleNetworkError,
	createGoogleTimeoutError,
	enforceGeminiChunkLimits,
	estimateGeminiRequestJsonBytes,
	getGoogleTranscribeModelPolicy,
	GOOGLE_TRANSCRIBE_503_MAX_RETRIES,
	GOOGLE_TRANSCRIBE_503_MAX_RETRY_WAIT_MS,
	GOOGLE_TRANSCRIBE_503_RETRY_BASE_DELAYS_MS,
	GOOGLE_TRANSCRIBE_DEFAULT_REQUEST_TIMEOUT_MS,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	isGoogleTranscribeBaseUrl,
	isRetryableGemini503Failure,
	parseGeminiGenerateContentResponse,
	parseRetryAfterHeader,
	readGoogleResponseTraceId,
	rebaseGeminiChunksAfterResumePrefix,
	resolveGoogleDirectAudioMimeType,
	resolveGoogleTranscribeLanguage,
	resolveGoogleTranscribeModel,
	sanitizeGeminiResumeSegments,
	validateGoogleApiKey,
	type GeminiParsedSegmentResult,
	type GoogleTranscribeModelId
} from "./gemini-transcribe-protocol";
import {
	formatGoogleTranscribeQualityWarnings,
	inferGoogleFailureKindFromCode,
	mergeGoogleTranscribeQualitySummaries,
	TranscriptionError,
	type GoogleTranscribeErrorDetails,
	type TranscriptionInput,
	type TranscriptionProgress,
	type TranscriptionProvider,
	type TranscriptionResult,
	type TranscriptionSegment,
	type TranscriptionSegmentRange
} from "./transcription-provider";

export interface GeminiTranscribeProviderDependencies {
	probeDuration?: (audioBuffer: ArrayBuffer, mimeType: string, extension: string) => Promise<number | undefined>;
	createSegments?: (
		sourceAudioBuffer: ArrayBuffer,
		options?: { targetSegmentSeconds?: number; minSegmentSeconds?: number }
	) => Promise<WavAudioSegment[]>;
	requestTimeoutMs?: number;
	maxRequestJsonBytes?: number;
	localChunkMaxSegmentSeconds?: number;
	localChunkMaxRequestJsonBytes?: number;
	sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
	random?: () => number;
	now?: () => number;
	retry503BaseDelaysMs?: readonly number[];
	max503RetryWaitMs?: number;
}

/**
 * Google AI Studio 文件转写 Provider（严格双模型白名单：gemini-transcribe-1 / gemini-3.5-transcribe）。
 * 强制要求每次请求（含每次 503 重试）发前与收响后通过 assertGeminiCurrent 校验；
 * 默认不重试，仅在本次显式同意下对明确 HTTP 503 执行最多额外 2 次可取消退避重试；
 * 通过单一模型策略解析器按模型执行直传与本地切段上限（Transcribe 1: ≤15m / 5m / 6m / <16 MB；3.5: ≤30m / 10m / 12m / <32 MB）。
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
	private readonly localChunkMaxSegmentSecondsOverride?: number;
	private readonly localChunkMaxRequestJsonBytesOverride?: number;
	private readonly customSleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
	private readonly random: () => number;
	private readonly now: () => number;
	private readonly retry503BaseDelaysMs: readonly number[];
	private readonly max503RetryWaitMs: number;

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
		this.localChunkMaxSegmentSecondsOverride = dependencies.localChunkMaxSegmentSeconds;
		this.localChunkMaxRequestJsonBytesOverride = dependencies.localChunkMaxRequestJsonBytes;
		this.customSleep = dependencies.sleep;
		this.random = dependencies.random ?? Math.random;
		this.now = dependencies.now ?? Date.now;
		this.retry503BaseDelaysMs = dependencies.retry503BaseDelaysMs ?? GOOGLE_TRANSCRIBE_503_RETRY_BASE_DELAYS_MS;
		this.max503RetryWaitMs = dependencies.max503RetryWaitMs ?? GOOGLE_TRANSCRIBE_503_MAX_RETRY_WAIT_MS;
	}

	async transcribe(input: TranscriptionInput): Promise<TranscriptionResult> {
		const retryConsentGranted = input.allowGoogle503Retry === true;
		const runtimeDetails: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> = {
			completedSegments: 0,
			retryAttempts: 0,
			maxRetryAttempts: GOOGLE_TRANSCRIBE_503_MAX_RETRIES,
			retryConsentGranted
		};
		const getRuntimeDetails = (): Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> => ({
			...runtimeDetails
		});
		const assertCurrent = createGeminiCurrentGate(input, getRuntimeDetails);
		await assertCurrent();

		if (this.settings.provider !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
			throw createControlledGoogleError("api_error", undefined, undefined, false, createGoogleErrorDetails("http_other", getRuntimeDetails()));
		}
		if (!isGoogleTranscribeBaseUrl(this.settings.baseUrl)) {
			throw createControlledGoogleError("api_error", undefined, undefined, false, createGoogleErrorDetails("http_other", getRuntimeDetails()));
		}
		const selectedModel = resolveGoogleTranscribeModel(this.settings.model, getRuntimeDetails());
		const modelPolicy = getGoogleTranscribeModelPolicy(selectedModel);
		if (!modelPolicy) {
			throw createControlledGoogleError(
				"invalid_model",
				undefined,
				undefined,
				false,
				createGoogleErrorDetails("invalid_model", getRuntimeDetails())
			);
		}
		const endpoint = buildGoogleTranscribeEndpoint(selectedModel);
		runtimeDetails.model = selectedModel;
		const directMaxSegmentSeconds = modelPolicy.directMaxDurationSeconds;
		const directMaxRequestJsonBytes = Math.min(this.maxRequestJsonBytes, modelPolicy.maxInlineRequestBytes);
		const localChunkTargetSegmentSeconds = modelPolicy.targetSegmentSeconds;
		const localChunkMinSegmentSeconds = modelPolicy.minSegmentSeconds;
		const localChunkMaxSegmentSeconds = Math.min(
			this.localChunkMaxSegmentSecondsOverride ?? modelPolicy.maxSegmentSeconds,
			directMaxSegmentSeconds
		);
		const localChunkMaxRequestJsonBytes = Math.min(
			directMaxRequestJsonBytes,
			this.localChunkMaxRequestJsonBytesOverride ?? modelPolicy.maxLocalSegmentJsonBytes
		);

		if (input.resumeRemoteTask || input.resumeLocalTask) {
			throw createControlledGoogleError("api_error", undefined, undefined, false, createGoogleErrorDetails("http_other", getRuntimeDetails()));
		}

		const apiKey = validateGoogleApiKey(this.apiKey, getRuntimeDetails());
		const language = resolveGoogleTranscribeLanguage(input.language ?? this.settings.language, getRuntimeDetails());
		if (!isSupportedAudioFile(input.audioFile)) {
			throw createControlledGoogleError(
				"unsupported_format",
				undefined,
				undefined,
				false,
				createGoogleErrorDetails("unsupported_format", getRuntimeDetails())
			);
		}

		let audioBuffer: ArrayBuffer;
		try {
			audioBuffer = input.preparedAudio ?? (await this.app.vault.readBinary(input.audioFile));
		} catch {
			// 避免原生读取错误暴露绝对路径或用户文件名。
			throw createControlledGoogleError(
				"unsupported_audio",
				undefined,
				undefined,
				false,
				createGoogleErrorDetails("unsupported_audio", getRuntimeDetails())
			);
		}
		await assertCurrent();

		if (audioBuffer.byteLength <= 0) {
			throw createControlledGoogleError(
				"audio_decode_error",
				undefined,
				undefined,
				false,
				createGoogleErrorDetails("audio_decode_error", getRuntimeDetails())
			);
		}

		const directMimeType = resolveGoogleDirectAudioMimeType(input.audioFile.extension);
		const browserProbeMimeType = getAudioMimeType(input.audioFile);
		const durationSeconds = await this.probeDuration(
			audioBuffer,
			browserProbeMimeType,
			input.audioFile.extension
		);
		if (durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds > 0) {
			runtimeDetails.audioDurationSeconds = durationSeconds;
		}
		await assertCurrent();

		const hasRawResumeSegments = Boolean(input.resumeSegments && input.resumeSegments.length > 0);
		const sanitizedResumeSegments = sanitizeGeminiResumeSegments(input.resumeSegments, {
			model: selectedModel
		});
		const directEstimatedJsonBytes = directMimeType
			? estimateGeminiRequestJsonBytes(audioBuffer.byteLength, directMimeType, language)
			: Number.POSITIVE_INFINITY;
		const canDirectUpload =
			!hasRawResumeSegments &&
			directMimeType !== undefined &&
			durationSeconds !== undefined &&
			Number.isFinite(durationSeconds) &&
			durationSeconds > 0 &&
			durationSeconds <= directMaxSegmentSeconds &&
			directEstimatedJsonBytes < directMaxRequestJsonBytes;

		input.diagnostics?.event("configuration", "google-transcribe-configuration", {
			provider: this.id,
			protocol: "gemini-generateContent-inline-json",
			endpoint,
			model: selectedModel,
			language,
			audioBytes: audioBuffer.byteLength,
			durationSeconds,
			directUpload: canDirectUpload,
			directMaxDurationSeconds: directMaxSegmentSeconds,
			localTargetSegmentSeconds: localChunkTargetSegmentSeconds,
			localMaxSegmentSeconds: localChunkMaxSegmentSeconds,
			localMaxRequestJsonBytes: localChunkMaxRequestJsonBytes,
			resumedSegments: sanitizedResumeSegments.length,
			allow503Retry: retryConsentGranted
		});

		if (canDirectUpload && directMimeType && durationSeconds !== undefined) {
			await input.onProgress?.({
				type: "whole-audio-request-started",
				attempt: 1,
				totalAttempts: 1,
				audioBytes: audioBuffer.byteLength,
				durationSeconds
			});
			const parsed = await this.sendGenerateContentRequestWith503Retry({
				selectedModel,
				endpoint,
				apiKey,
				audioBuffer,
				mimeType: directMimeType,
				language,
				input,
				assertCurrent,
				retryConsentGranted,
				maxRequestJsonBytes: directMaxRequestJsonBytes,
				audioDurationSeconds: durationSeconds,
				segmentOffsetSeconds: 0,
				segmentDurationSeconds: durationSeconds,
				segmentRange: { index: 1, total: 1, startSeconds: 0, endSeconds: durationSeconds },
				completedSegmentsSnapshot: []
			});
			return {
				text: parsed.text,
				provider: this.id,
				model: selectedModel,
				traceId: parsed.traceId,
				utterances: parsed.utterances,
				...(parsed.googleQuality ? { googleQuality: parsed.googleQuality } : {}),
				...(parsed.qualityWarnings.length > 0 ? { qualityWarnings: parsed.qualityWarnings } : {}),
				configurationFingerprint: input.configurationFingerprint
			};
		}

		const decodedChunks = await this.decodeAndEnforceWavChunks({
			audioBuffer,
			selectedModel,
			language,
			targetSegmentSeconds: localChunkTargetSegmentSeconds,
			minSegmentSeconds: localChunkMinSegmentSeconds,
			maxSegmentSeconds: localChunkMaxSegmentSeconds,
			maxRequestJsonBytes: localChunkMaxRequestJsonBytes,
			errorDetails: getRuntimeDetails()
		});
		const decodedTotalDuration = decodedChunks.at(-1)?.endSeconds;
		if (
			runtimeDetails.audioDurationSeconds === undefined &&
			decodedTotalDuration !== undefined &&
			Number.isFinite(decodedTotalDuration) &&
			decodedTotalDuration > 0
		) {
			runtimeDetails.audioDurationSeconds = decodedTotalDuration;
		}
		try {
			await assertCurrent();
		} catch (error) {
			for (const chunk of decodedChunks) {
				chunk.audioBuffer = new ArrayBuffer(0);
			}
			throw error;
		}
		const preparedChunks = hasRawResumeSegments
			? rebaseGeminiChunksAfterResumePrefix(decodedChunks, input.resumeSegments, {
				model: selectedModel,
				language,
				targetSegmentSeconds: localChunkTargetSegmentSeconds,
				minSegmentSeconds: localChunkMinSegmentSeconds,
				maxSegmentSeconds: localChunkMaxSegmentSeconds,
				maxRequestJsonBytes: localChunkMaxRequestJsonBytes,
				errorDetails: getRuntimeDetails()
			})
			: decodedChunks;

		const effectiveAudioDurationSeconds =
			runtimeDetails.audioDurationSeconds ?? preparedChunks.at(-1)?.endSeconds;
		if (effectiveAudioDurationSeconds !== undefined) {
			runtimeDetails.audioDurationSeconds = effectiveAudioDurationSeconds;
		}

		return this.transcribePreparedWavChunks({
			selectedModel,
			endpoint,
			apiKey,
			preparedChunks,
			language,
			input,
			assertCurrent,
			retryConsentGranted,
			maxRequestJsonBytes: localChunkMaxRequestJsonBytes,
			audioDurationSeconds: effectiveAudioDurationSeconds,
			resumeSegments: sanitizedResumeSegments
		});
	}

	private async transcribePreparedWavChunks(params: {
		selectedModel: GoogleTranscribeModelId;
		endpoint: string;
		apiKey: string;
		preparedChunks: WavAudioSegment[];
		language: ReturnType<typeof resolveGoogleTranscribeLanguage>;
		input: TranscriptionInput;
		assertCurrent: GeminiCurrentGate;
		retryConsentGranted: boolean;
		maxRequestJsonBytes: number;
		audioDurationSeconds?: number;
		resumeSegments: ReturnType<typeof sanitizeGeminiResumeSegments>;
	}): Promise<TranscriptionResult> {
		const {
			selectedModel,
			endpoint,
			apiKey,
			preparedChunks,
			language,
			input,
			assertCurrent,
			retryConsentGranted,
			maxRequestJsonBytes,
			audioDurationSeconds,
			resumeSegments
		} = params;
		const releaseAllChunks = (): void => {
			for (const chunk of preparedChunks) {
				chunk.audioBuffer = new ArrayBuffer(0);
			}
		};

		try {
			await assertCurrent({
				totalSegments: preparedChunks.length,
				completedSegments: 0
			});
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
				const parsed = await this.sendGenerateContentRequestWith503Retry({
					selectedModel,
					endpoint,
					apiKey,
					audioBuffer: singleChunk.audioBuffer,
					mimeType: singleChunk.mimeType,
					language,
					input,
					assertCurrent,
					retryConsentGranted,
					maxRequestJsonBytes,
					audioDurationSeconds: audioDurationSeconds ?? durationSeconds,
					segmentOffsetSeconds: 0,
					segmentDurationSeconds: durationSeconds,
					segmentRange: { index: 1, total: 1, startSeconds: 0, endSeconds: durationSeconds },
					completedSegmentsSnapshot: []
				});
				return {
					text: parsed.text,
					provider: this.id,
					model: selectedModel,
					traceId: parsed.traceId,
					utterances: parsed.utterances,
					...(parsed.googleQuality ? { googleQuality: parsed.googleQuality } : {}),
					...(parsed.qualityWarnings.length > 0 ? { qualityWarnings: parsed.qualityWarnings } : {}),
					configurationFingerprint: input.configurationFingerprint
				};
			} finally {
				releaseAllChunks();
			}
		}

		const normalizedResumeSegments: TranscriptionSegment[] = resumeSegments.map((segment, index) => ({
			...segment,
			index: index + 1,
			total: preparedChunks.length
		}));

		let completedSegmentsSnapshot: TranscriptionSegment[] = [];
		const wrappedOnProgress = async (progress: TranscriptionProgress): Promise<void> => {
			if (
				progress.type === "long-audio-started" ||
				progress.type === "segment-started" ||
				progress.type === "segment-completed"
			) {
				completedSegmentsSnapshot = [...progress.segments];
			}
			await input.onProgress?.(progress);
		};

		let pipelineResult;
		try {
			pipelineResult = await runAudioChunkPipeline<WavAudioSegment, undefined>({
				onProgress: wrappedOnProgress,
				initialSegments: normalizedResumeSegments,
				releaseChunkBuffer: true,
				createChunks: async () => preparedChunks,
				transcribeChunk: async (chunk) => {
					const chunkDurationSeconds = chunk.endSeconds - chunk.startSeconds;
					await assertCurrent({
						segmentIndex: chunk.index,
						totalSegments: chunk.total,
						segmentStartSeconds: chunk.startSeconds,
						segmentEndSeconds: chunk.endSeconds,
						segmentDurationSeconds: chunkDurationSeconds,
						segmentRangeText: formatSegmentTimeRange(chunk),
						completedSegments: completedSegmentsSnapshot.length
					});
					input.diagnostics?.event("progress", "google-transcribe-segment-started", {
						model: selectedModel,
						endpoint,
						segmentIndex: chunk.index,
						totalSegments: chunk.total,
						startSeconds: chunk.startSeconds,
						endSeconds: chunk.endSeconds,
						audioBytes: chunk.audioBuffer.byteLength
					});
					const parsed = await this.sendGenerateContentRequestWith503Retry({
						selectedModel,
						endpoint,
						apiKey,
						audioBuffer: chunk.audioBuffer,
						mimeType: chunk.mimeType,
						language,
						input,
						assertCurrent,
						retryConsentGranted,
						maxRequestJsonBytes,
						audioDurationSeconds,
						segmentOffsetSeconds: chunk.startSeconds,
						segmentDurationSeconds: chunkDurationSeconds,
						segmentRange: {
							index: chunk.index,
							total: chunk.total,
							startSeconds: chunk.startSeconds,
							endSeconds: chunk.endSeconds
						},
						completedSegmentsSnapshot: [...completedSegmentsSnapshot]
					});
					return {
						text: parsed.text,
						traceId: parsed.traceId,
						utterances: parsed.utterances,
						...(parsed.googleQuality ? { googleQuality: parsed.googleQuality } : {}),
						raw: undefined
					};
				}
			});
		} finally {
			releaseAllChunks();
		}

		const normalizedFinalSegments: TranscriptionSegment[] = pipelineResult.segments.map((segment, index) => ({
			...segment,
			index: index + 1,
			total: pipelineResult.segments.length
		}));
		await assertCurrent({
			totalSegments: normalizedFinalSegments.length,
			completedSegments: normalizedFinalSegments.length
		});
		// 合并已恢复断点段与本轮新完成段的受控质量摘要，确保断点重启续传后绝不丢失早期段告警。
		const mergedGoogleQuality = mergeGoogleTranscribeQualitySummaries(
			normalizedFinalSegments.map((segment) => segment.googleQuality),
			normalizedFinalSegments.length
		);
		const finalQualityWarnings = formatGoogleTranscribeQualityWarnings(mergedGoogleQuality, "zh");
		// 多段结果严禁把各段 utterances 扁平化到顶层，确保按段重置匿名发言人编号。
		return {
			text: pipelineResult.text,
			provider: this.id,
			model: selectedModel,
			traceId: pipelineResult.traceId,
			segments: normalizedFinalSegments,
			...(mergedGoogleQuality ? { googleQuality: mergedGoogleQuality } : {}),
			...(finalQualityWarnings.length > 0 ? { qualityWarnings: finalQualityWarnings } : {}),
			configurationFingerprint: input.configurationFingerprint
		};
	}

	private async decodeAndEnforceWavChunks(params: {
		audioBuffer: ArrayBuffer;
		selectedModel: GoogleTranscribeModelId;
		language: ReturnType<typeof resolveGoogleTranscribeLanguage>;
		targetSegmentSeconds: number;
		minSegmentSeconds: number;
		maxSegmentSeconds: number;
		maxRequestJsonBytes: number;
		errorDetails: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">>;
	}): Promise<WavAudioSegment[]> {
		const {
			audioBuffer,
			selectedModel,
			language,
			targetSegmentSeconds,
			minSegmentSeconds,
			maxSegmentSeconds,
			maxRequestJsonBytes,
			errorDetails
		} = params;
		let rawChunks: WavAudioSegment[];
		try {
			rawChunks = await this.createSegments(audioBuffer, {
				targetSegmentSeconds,
				minSegmentSeconds
			});
		} catch {
			throw createControlledGoogleError(
				"audio_decode_error",
				undefined,
				undefined,
				false,
				createGoogleErrorDetails("audio_decode_error", errorDetails)
			);
		}

		return enforceGeminiChunkLimits(rawChunks, {
			model: selectedModel,
			language,
			maxSegmentSeconds,
			maxRequestJsonBytes,
			errorDetails
		});
	}

	private async sendGenerateContentRequestWith503Retry(params: {
		selectedModel: GoogleTranscribeModelId;
		endpoint: string;
		apiKey: string;
		audioBuffer: ArrayBuffer;
		mimeType: string;
		language: ReturnType<typeof resolveGoogleTranscribeLanguage>;
		input: TranscriptionInput;
		assertCurrent: GeminiCurrentGate;
		retryConsentGranted: boolean;
		maxRequestJsonBytes: number;
		audioDurationSeconds?: number;
		segmentOffsetSeconds: number;
		segmentDurationSeconds: number;
		segmentRange: TranscriptionSegmentRange;
		completedSegmentsSnapshot: TranscriptionSegment[];
	}): Promise<GeminiParsedSegmentResult> {
		const {
			selectedModel,
			endpoint,
			apiKey,
			audioBuffer,
			mimeType,
			language,
			input,
			assertCurrent,
			retryConsentGranted,
			maxRequestJsonBytes,
			audioDurationSeconds,
			segmentOffsetSeconds,
			segmentDurationSeconds,
			segmentRange,
			completedSegmentsSnapshot
		} = params;

		const completedCount = completedSegmentsSnapshot.length;
		const segmentRangeText = formatSegmentTimeRange(segmentRange);
		const maxAllowedRetries = retryConsentGranted ? GOOGLE_TRANSCRIBE_503_MAX_RETRIES : 0;

		const makeContextDetails = (
			retryAttempts: number,
			extra: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> = {}
		): Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> => ({
			model: selectedModel,
			...(audioDurationSeconds !== undefined ? { audioDurationSeconds } : {}),
			segmentDurationSeconds,
			segmentStartSeconds: segmentRange.startSeconds,
			segmentEndSeconds: segmentRange.endSeconds,
			segmentRangeText,
			segmentIndex: segmentRange.index,
			totalSegments: segmentRange.total,
			completedSegments: completedCount,
			retryAttempts,
			maxRetryAttempts: GOOGLE_TRANSCRIBE_503_MAX_RETRIES,
			retryConsentGranted,
			...extra
		});

		for (let retryAttempt = 0; retryAttempt <= maxAllowedRetries; retryAttempt += 1) {
			const attemptDetails = makeContextDetails(retryAttempt);
			// 每次请求（首发及每次重试）发前均强制执行门禁校验。
			await assertCurrent(attemptDetails);

			const built = buildGeminiGenerateContentRequest({
				model: selectedModel,
				apiKey,
				audioBuffer,
				mimeType,
				language,
				maxRequestJsonBytes,
				errorDetails: attemptDetails
			});

			const startedAt = this.now();
			input.diagnostics?.event("request", "google-transcribe-request-started", {
				endpoint: built.url,
				model: built.model,
				language,
				mimeType,
				audioBytes: audioBuffer.byteLength,
				requestJsonBytes: built.bodyBytes,
				segmentIndex: segmentRange.index,
				totalSegments: segmentRange.total,
				retryAttempt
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
						signal: input.signal,
						errorDetails: attemptDetails
					}
				);
			} catch (error) {
				const failure =
					error instanceof TranscriptionError
						? error
						: input.signal?.aborted
							? createGoogleCancelledError(attemptDetails)
							: createGoogleNetworkError(attemptDetails);
				input.diagnostics?.event("result", "google-transcribe-request-failed", {
					model: selectedModel,
					code: failure.code,
					failureKind: failure.googleDetails?.failureKind,
					stopBatch: failure.stopBatch === true,
					retryAttempt,
					durationMs: Math.max(0, this.now() - startedAt)
				});
				// 非确定性超时、网络中断或取消绝不自动重试。
				throw failure;
			}

			// 响应到达后、任何解析/重试决策/写回前再次强制执行门禁校验，并立即忽略已取消/失效的迟到响应。
			await assertCurrent(attemptDetails);

			let parsedJson: unknown;
			let jsonParseFailed = false;
			try {
				parsedJson = response.json;
			} catch {
				jsonParseFailed = true;
			}

			const traceId = readGoogleResponseTraceId(response.headers, parsedJson, apiKey);
			input.diagnostics?.event("request", "google-transcribe-request-finished", {
				model: selectedModel,
				endpoint,
				status: response.status,
				traceId,
				retryAttempt,
				durationMs: Math.max(0, this.now() - startedAt)
			});

			if (response.status < 200 || response.status >= 300) {
				const rawText = typeof response.text === "string" ? response.text : "";
				const retryAfter = parseRetryAfterHeader(response.headers, this.now());
				const baseHttpDetails = makeContextDetails(retryAttempt, {
					...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter.seconds, suggestedWaitSeconds: retryAfter.seconds } : {})
				});
				const failure = classifyGoogleTranscribeHttpError(
					response.status,
					parsedJson,
					rawText,
					traceId,
					baseHttpDetails
				);

				if (retryConsentGranted && isRetryableGemini503Failure(response.status, failure)) {
					if (retryAttempt < maxAllowedRetries) {
						const computed = computeGemini503RetryDelay({
							attemptIndex: retryAttempt,
							baseDelaysMs: this.retry503BaseDelaysMs,
							retryAfterMs: retryAfter?.delayMs,
							maxWaitMs: this.max503RetryWaitMs,
							random: this.random
						});

						if (computed.shouldAbortDueToLongWait) {
							const longWaitError = createControlledGoogleError(
								"api_error",
								traceId,
								503,
								false,
								createGoogleErrorDetails(
									"http_503",
									makeContextDetails(retryAttempt, {
										httpStatus: 503,
										retryAfterSeconds: retryAfter?.seconds ?? computed.suggestedWaitSeconds,
										retryWaitExceeded: true,
										suggestedWaitSeconds: computed.suggestedWaitSeconds
									})
								)
							);
							input.diagnostics?.event("result", "google-transcribe-request-failed", {
								model: selectedModel,
								code: longWaitError.code,
								failureKind: "http_503",
								httpStatus: 503,
								retryAttempt,
								retryWaitExceeded: true,
								suggestedWaitSeconds: computed.suggestedWaitSeconds,
								traceId
							});
							throw longWaitError;
						}

						input.diagnostics?.event("lifecycle", "google-transcribe-503-retry-scheduled", {
							model: selectedModel,
							segmentIndex: segmentRange.index,
							totalSegments: segmentRange.total,
							attempt: retryAttempt + 1,
							maxAttempts: GOOGLE_TRANSCRIBE_503_MAX_RETRIES,
							delayMs: computed.delayMs,
							...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter.seconds } : {}),
							traceId
						});

						await input.onProgress?.({
							type: "segment-retrying",
							segment: { ...segmentRange },
							attempt: retryAttempt + 1,
							maxAttempts: GOOGLE_TRANSCRIBE_503_MAX_RETRIES,
							delayMs: computed.delayMs,
							httpStatus: 503,
							...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter.seconds } : {}),
							segments: [...completedSegmentsSnapshot]
						});

						await waitForGeminiBackoff(
							computed.delayMs,
							input.signal,
							this.customSleep,
							makeContextDetails(retryAttempt)
						);
						continue;
					}
				}

				input.diagnostics?.event("result", "google-transcribe-request-failed", {
					model: selectedModel,
					code: failure.code,
					failureKind: failure.googleDetails?.failureKind,
					httpStatus: response.status,
					stopBatch: failure.stopBatch === true,
					retryAttempt,
					...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter.seconds } : {}),
					traceId
				});
				throw failure;
			}

			if (jsonParseFailed) {
				const jsonFailure = createControlledGoogleError(
					"invalid_response",
					traceId,
					response.status,
					false,
					createGoogleErrorDetails(
						"response_json_invalid",
						makeContextDetails(retryAttempt, { httpStatus: response.status })
					)
				);
				input.diagnostics?.event("result", "google-transcribe-request-failed", {
					model: selectedModel,
					code: jsonFailure.code,
					failureKind: jsonFailure.googleDetails?.failureKind,
					httpStatus: response.status,
					stopBatch: false,
					retryAttempt,
					durationMs: Math.max(0, this.now() - startedAt),
					traceId
				});
				throw jsonFailure;
			}

			try {
				return parseGeminiGenerateContentResponse(parsedJson, {
					model: selectedModel,
					segmentOffsetSeconds,
					segmentDurationSeconds,
					traceId,
					apiKey,
					errorDetails: makeContextDetails(retryAttempt, { httpStatus: response.status })
				});
			} catch (error) {
				if (error instanceof TranscriptionError) {
					input.diagnostics?.event("result", "google-transcribe-request-failed", {
						model: selectedModel,
						code: error.code,
						failureKind: error.googleDetails?.failureKind,
						...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
						...(error.googleDetails?.finishReason !== undefined
							? { finishReason: error.googleDetails.finishReason }
							: {}),
						...(error.googleDetails?.blockReason !== undefined
							? { blockReason: error.googleDetails.blockReason }
							: {}),
						...(error.googleDetails?.candidateCount !== undefined
							? { candidateCount: error.googleDetails.candidateCount }
							: {}),
						stopBatch: error.stopBatch === true,
						retryAttempt,
						durationMs: Math.max(0, this.now() - startedAt),
						traceId: error.traceId ?? traceId
					});
				}
				throw error;
			}
		}

		// 理论上循环总在 return 或 throw 结束；兜底返回受控 503 错误。
		throw createControlledGoogleError(
			"api_error",
			undefined,
			503,
			false,
			createGoogleErrorDetails("http_503", makeContextDetails(maxAllowedRetries, { httpStatus: 503 }))
		);
	}
}

type GeminiCurrentGate = (
	overrides?: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">>
) => Promise<void>;

function createGeminiCurrentGate(
	input: TranscriptionInput,
	getDetailsContext: () => Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">>
): GeminiCurrentGate {
	if (typeof input.assertGeminiCurrent !== "function") {
		throw createControlledGoogleError(
			"api_error",
			undefined,
			undefined,
			false,
			createGoogleErrorDetails("http_other", getDetailsContext())
		);
	}
	const assertGeminiCurrent = input.assertGeminiCurrent;
	return async (overrides?: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">>) => {
		const mergedContext = (): Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">> => ({
			...getDetailsContext(),
			...overrides
		});
		if (input.signal?.aborted) {
			throw createGoogleCancelledError(mergedContext());
		}
		try {
			await assertGeminiCurrent();
		} catch (error) {
			if (error instanceof TranscriptionError) {
				const context = mergedContext();
				const failureKind =
					error.googleDetails?.failureKind ??
					inferGoogleFailureKindFromCode(error.code, error.httpStatus);
				const enrichedDetails = createGoogleErrorDetails(failureKind, {
					...context,
					...(error.googleDetails ?? {})
				});
				throw createControlledGoogleError(
					error.code,
					error.traceId,
					error.httpStatus,
					error.stopBatch,
					enrichedDetails
				);
			}
			if (input.signal?.aborted) {
				throw createGoogleCancelledError(mergedContext());
			}
			throw createControlledGoogleError(
				"source_changed",
				undefined,
				undefined,
				false,
				createGoogleErrorDetails("source_changed", mergedContext())
			);
		}
		if (input.signal?.aborted) {
			throw createGoogleCancelledError(mergedContext());
		}
	};
}

function waitForGeminiBackoff(
	delayMs: number,
	signal: AbortSignal | undefined,
	customSleep: ((delayMs: number, signal?: AbortSignal) => Promise<void>) | undefined,
	errorDetails: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">>
): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(createGoogleCancelledError(errorDetails));
	}
	if (!Number.isFinite(delayMs) || delayMs <= 0) {
		return Promise.resolve();
	}

	return new Promise<void>((resolve, reject) => {
		let settled = false;
		let timeoutId: number | undefined;
		const onAbort = (): void => finish(() => reject(createGoogleCancelledError(errorDetails)));
		const cleanup = (): void => {
			if (timeoutId !== undefined) {
				window.clearTimeout(timeoutId);
				timeoutId = undefined;
			}
			signal?.removeEventListener("abort", onAbort);
		};
		const finish = (settle: () => void): void => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			settle();
		};

		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) {
			onAbort();
			return;
		}

		if (customSleep) {
			let sleepPromise: Promise<void>;
			try {
				sleepPromise = customSleep(delayMs, signal);
			} catch {
				finish(() => reject(createGoogleCancelledError(errorDetails)));
				return;
			}
			sleepPromise.then(
				() => finish(() => resolve()),
				() => finish(() => reject(createGoogleCancelledError(errorDetails)))
			);
			return;
		}

		timeoutId = window.setTimeout(() => {
			finish(() => resolve());
		}, delayMs);
	});
}

function raceGeminiRequestWithTimeoutAndAbort<T>(
	createRequest: () => Promise<T>,
	options: {
		timeoutMs: number;
		signal?: AbortSignal;
		errorDetails: Partial<Omit<GoogleTranscribeErrorDetails, "failureKind">>;
	}
): Promise<T> {
	if (options.signal?.aborted) {
		return Promise.reject(createGoogleCancelledError(options.errorDetails));
	}
	if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
		return Promise.reject(createGoogleTimeoutError(options.errorDetails));
	}

	const toError = (error: unknown): Error =>
		error instanceof Error ? error : createGoogleNetworkError(options.errorDetails);

	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const onAbort = (): void => finish(() => reject(createGoogleCancelledError(options.errorDetails)));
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
			finish(() => reject(createGoogleTimeoutError(options.errorDetails)));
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
