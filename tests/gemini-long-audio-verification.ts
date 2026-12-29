import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { App, RequestUrlResponse, TFile } from "obsidian";
import { createWavAudioSegments, WAV_SEGMENT_SAMPLE_RATE } from "../src/audio/audio-segmenter";
import {
	buildGoogleTranscribeEndpoint,
	GOOGLE_TRANSCRIBE_503_MAX_RETRIES,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS
} from "../src/providers/gemini-transcribe-protocol";
import { GeminiTranscribeProvider } from "../src/providers/gemini-transcribe-provider";
import { createTranscriptionProvider } from "../src/providers/provider-registry";
import {
	isControlledGoogleTranscribeErrorMessage,
	TranscriptionError,
	type TranscriptionProgress
} from "../src/providers/transcription-provider";
import type { OfflineTranscriptionProviderId, TranscriptionConfig } from "../src/settings/settings";
import { validateResult } from "../src/transcript/transcript-validation";
import { queueResponse, requests, resetRequests } from "./fixtures/openai-official-obsidian";

/**
 * 隔离专项验证：真实等时长 1213.637s 合成 16kHz 单声道 PCM 样本切片、实际 Base64 + JSON 序列化体积、
 * 首段 HTTP 503 退避重试恢复与重试耗尽上限实测。
 *
 * 注意：全程仅使用程序生成的合成 PCM 样本与内存 mock 网络层，绝不读取用户真实资料、绝不真实联网。
 */
const SYNTHETIC_DURATION_SECONDS = 1213.637;
const SYNTHETIC_SAMPLE_RATE = WAV_SEGMENT_SAMPLE_RATE; // 16000 Hz
const SYNTHETIC_SAMPLE_COUNT = Math.round(SYNTHETIC_DURATION_SECONDS * SYNTHETIC_SAMPLE_RATE);
const SYNTHETIC_API_KEY = "synthetic-long-audio-verification-key-0001";

function createSynthetic1213sChannelData(): Float32Array {
	const data = new Float32Array(SYNTHETIC_SAMPLE_COUNT);
	// 填充确定性低幅正弦波形，模拟持续人声能量；在 300s / 600s / 900s 附近各放置 0.6s 低能量静音谷，
	// 供真实 createWavAudioSegments -> findLowEnergyBoundary 真实检索切分点。
	const silenceAnchorsSeconds = [298.4, 599.2, 901.6];
	for (let i = 0; i < SYNTHETIC_SAMPLE_COUNT; i += 1) {
		data[i] = Math.sin(i * 0.08) * 0.12;
	}
	for (const anchor of silenceAnchorsSeconds) {
		const start = Math.max(0, Math.floor((anchor - 0.3) * SYNTHETIC_SAMPLE_RATE));
		const end = Math.min(SYNTHETIC_SAMPLE_COUNT, Math.ceil((anchor + 0.3) * SYNTHETIC_SAMPLE_RATE));
		data.fill(0, start, end);
	}
	return data;
}

class SyntheticAudioContext {
	private readonly channelData: Float32Array;

	constructor(channelData: Float32Array) {
		this.channelData = channelData;
	}

	async decodeAudioData(_buffer: ArrayBuffer): Promise<AudioBuffer> {
		const channelData = this.channelData;
		const length = channelData.length;
		return {
			sampleRate: SYNTHETIC_SAMPLE_RATE,
			length,
			duration: length / SYNTHETIC_SAMPLE_RATE,
			numberOfChannels: 1,
			getChannelData: (channel: number) => {
				if (channel !== 0) {
					throw new RangeError("Only mono channel 0 exists in synthetic sample.");
				}
				return channelData;
			}
		} as unknown as AudioBuffer;
	}

	async close(): Promise<void> {
		return undefined;
	}
}

function createSyntheticM4aContainerHeader(durationSeconds: number, timescale = 1000): ArrayBuffer {
	const mvhdSize = 32;
	const moovSize = 8 + mvhdSize;
	const ftypSize = 16;
	const buffer = new ArrayBuffer(ftypSize + moovSize);
	const view = new DataView(buffer);
	const writeTag = (offset: number, tag: string): void => {
		for (let i = 0; i < 4; i += 1) {
			view.setUint8(offset + i, tag.charCodeAt(i));
		}
	};
	view.setUint32(0, ftypSize, false);
	writeTag(4, "ftyp");
	writeTag(8, "M4A ");
	view.setUint32(12, 0, false);
	view.setUint32(ftypSize, moovSize, false);
	writeTag(ftypSize + 4, "moov");
	const mvhdOffset = ftypSize + 8;
	view.setUint32(mvhdOffset, mvhdSize, false);
	writeTag(mvhdOffset + 4, "mvhd");
	view.setUint8(mvhdOffset + 8, 0);
	view.setUint32(mvhdOffset + 20, timescale, false);
	view.setUint32(mvhdOffset + 24, Math.round(durationSeconds * timescale), false);
	return buffer;
}

function createMockApp(audioBuffer: ArrayBuffer): App {
	return {
		vault: {
			readBinary: async () => audioBuffer
		}
	} as unknown as App;
}

function createAudioFile(size: number): TFile {
	const mtime = 1_700_000_000_000;
	return {
		name: "synthetic-1213s-sample.m4a",
		path: "recordings/synthetic-1213s-sample.m4a",
		basename: "synthetic-1213s-sample",
		extension: "m4a",
		stat: { size, mtime, ctime: mtime }
	} as unknown as TFile;
}

function createConfig(): TranscriptionConfig<OfflineTranscriptionProviderId> {
	return {
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		language: "auto"
	};
}

function makeSuccessResponse(segmentIndex: number): RequestUrlResponse {
	const json = {
		candidates: [
			{
				finishReason: "STOP",
				content: {
					role: "model",
					parts: [
						{
							text: `合成样本第 ${segmentIndex} 段转写成功。`,
							audioTranscription: {
								text: `合成样本第 ${segmentIndex} 段转写成功。`,
								speakerLabel: "spk:0",
								words: [
									{ word: `合成样本第${segmentIndex}段`, startOffset: "1.0s", endOffset: "3.0s" }
								]
							}
						}
					]
				}
			}
		],
		responseId: `resp-synthetic-seg-${segmentIndex}`
	};
	return {
		status: 200,
		headers: { "x-request-id": `req-synthetic-seg-${segmentIndex}` },
		json,
		text: JSON.stringify(json),
		arrayBuffer: new ArrayBuffer(0)
	};
}

function make503Response(retryAfter?: string): RequestUrlResponse {
	const json = {
		error: {
			code: 503,
			status: "UNAVAILABLE",
			message: "Synthetic backend temporarily unavailable"
		}
	};
	return {
		status: 503,
		headers: {
			"x-request-id": "req-synthetic-503",
			...(retryAfter ? { "Retry-After": retryAfter } : {})
		},
		json,
		text: JSON.stringify(json),
		arrayBuffer: new ArrayBuffer(0)
	};
}

const sharedSyntheticChannelData = createSynthetic1213sChannelData();

beforeEach(() => {
	resetRequests();
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			setTimeout,
			clearTimeout,
			AudioContext: class extends SyntheticAudioContext {
				constructor() {
					super(sharedSyntheticChannelData);
				}
			}
		}
	});
});

afterEach(() => {
	resetRequests();
	Reflect.deleteProperty(globalThis, "window");
});

test("真实等时长 1213.637s 合成 16kHz 单声道样本：真实切片、真实序列化 JSON 体积、503 恢复与 503 重试耗尽上限", async () => {
	const m4aHeaderBytes = createSyntheticM4aContainerHeader(SYNTHETIC_DURATION_SECONDS);
	const audioFile = createAudioFile(m4aHeaderBytes.byteLength);

	// 阶段 1：直接走真实 createWavAudioSegments 核验物理切片与实际序列化 JSON 字节数
	const rawSegments = await createWavAudioSegments(m4aHeaderBytes, {
		targetSegmentSeconds: GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
		minSegmentSeconds: 30
	});
	const actualDuration = sharedSyntheticChannelData.length / SYNTHETIC_SAMPLE_RATE;

	// 阶段 2：走真实工厂 createTranscriptionProvider + 真实 createWavAudioSegments + 真实 Base64/JSON 序列化 + mock 网络
	const factoryProvider = createTranscriptionProvider(
		createMockApp(m4aHeaderBytes),
		createConfig(),
		SYNTHETIC_API_KEY
	);
	for (let i = 1; i <= rawSegments.length; i += 1) {
		queueResponse(makeSuccessResponse(i));
	}

	const baselineResult = await factoryProvider.transcribe({
		audioFile,
		language: "auto",
		assertGeminiCurrent: async () => undefined
	});

	assert.equal(requests.length, rawSegments.length);
	assert.equal(baselineResult.segments?.length, rawSegments.length);
	assert.deepEqual(validateResult(baselineResult, actualDuration), []);

	const encoder = new TextEncoder();
	const segmentMetrics = rawSegments.map((seg, idx) => {
		const req = requests[idx];
		const serializedJsonBytes = encoder.encode(String(req.body)).byteLength;
		const parsedBody = JSON.parse(String(req.body));
		const durationSeconds = Math.round((seg.endSeconds - seg.startSeconds) * 1000) / 1000;
		assert.equal(req.url, buildGoogleTranscribeEndpoint(GOOGLE_TRANSCRIBE_DEFAULT_MODEL));
		assert.equal(parsedBody.contents[0].parts[0].inlineData.mimeType, "audio/wav");
		assert.ok(
			durationSeconds <= GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
			`第 ${idx + 1} 段时长 ${durationSeconds}s 超过 360s 硬上限`
		);
		assert.ok(
			serializedJsonBytes < GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
			`第 ${idx + 1} 段实际序列化 JSON 体积 ${serializedJsonBytes} B 超过 16 MB 上限`
		);
		return {
			index: seg.index,
			total: seg.total,
			startSeconds: Math.round(seg.startSeconds * 1000) / 1000,
			endSeconds: Math.round(seg.endSeconds * 1000) / 1000,
			durationSeconds,
			wavBytes: seg.audioBuffer.byteLength,
			serializedJsonBytes
		};
	});

	// 验证连续时间轴（零缺口、零重叠、完整覆盖 0 -> 1213.637s）
	let expectedStart = 0;
	for (const metric of segmentMetrics) {
		assert.ok(Math.abs(metric.startSeconds - expectedStart) <= 0.001);
		expectedStart = metric.endSeconds;
	}
	assert.ok(Math.abs(expectedStart - SYNTHETIC_DURATION_SECONDS) <= 0.001);

	// 释放阶段 1 的 WAV 缓存
	for (const seg of rawSegments) {
		seg.audioBuffer = new ArrayBuffer(0);
	}

	// 阶段 3：真实等时长 1213.637s 样本 —— 首段 503 退避重试恢复
	resetRequests();
	const recoverySleeps: number[] = [];
	const recoveryProgress: TranscriptionProgress[] = [];
	const recoveryProvider = new GeminiTranscribeProvider(
		createMockApp(m4aHeaderBytes),
		createConfig(),
		SYNTHETIC_API_KEY,
		{
			sleep: async (ms) => { recoverySleeps.push(ms); },
			random: () => 0.5
		}
	);
	queueResponse(make503Response("4"));
	for (let i = 1; i <= segmentMetrics.length; i += 1) {
		queueResponse(makeSuccessResponse(i));
	}
	const recoveryResult = await recoveryProvider.transcribe({
		audioFile,
		language: "auto",
		allowGoogle503Retry: true,
		assertGeminiCurrent: async () => undefined,
		onProgress: (p) => { recoveryProgress.push(p); }
	});
	assert.equal(requests.length, segmentMetrics.length + 1, "首段 503 重试 1 次成功 + 其余段各 1 次");
	assert.equal(recoverySleeps.length, 1);
	assert.ok(recoverySleeps[0] >= 4_000, "首段退避须尊重 Retry-After: 4s");
	assert.equal(recoveryResult.segments?.length, segmentMetrics.length);
	assert.deepEqual(validateResult(recoveryResult, actualDuration), []);

	// 阶段 4：真实等时长 1213.637s 样本 —— 首段 503 持续失败耗尽上限（1 首发 + 2 重试 = 3 请求）
	resetRequests();
	const exhaustedSleeps: number[] = [];
	const exhaustedProvider = new GeminiTranscribeProvider(
		createMockApp(m4aHeaderBytes),
		createConfig(),
		SYNTHETIC_API_KEY,
		{
			sleep: async (ms) => { exhaustedSleeps.push(ms); },
			random: () => 0.5
		}
	);
	queueResponse(make503Response());
	queueResponse(make503Response());
	queueResponse(make503Response());
	let exhaustedError: TranscriptionError | undefined;
	try {
		await exhaustedProvider.transcribe({
			audioFile,
			language: "auto",
			allowGoogle503Retry: true,
			assertGeminiCurrent: async () => undefined
		});
	} catch (error) {
		assert.ok(error instanceof TranscriptionError);
		exhaustedError = error;
	}
	assert.ok(exhaustedError);
	assert.equal(requests.length, 3, "首段 503 持续失败最多 1 首发 + 2 重试 = 3 次请求");
	assert.equal(exhaustedSleeps.length, 2);
	assert.equal(exhaustedError.httpStatus, 503);
	assert.equal(exhaustedError.googleDetails?.failureKind, "http_503");
	assert.equal(exhaustedError.googleDetails?.retryAttempts, GOOGLE_TRANSCRIBE_503_MAX_RETRIES);
	assert.equal(exhaustedError.googleDetails?.completedSegments, 0);
	assert.equal(exhaustedError.googleDetails?.totalSegments, segmentMetrics.length);
	assert.equal(exhaustedError.message.includes("已保留已完成"), false);
	assert.equal(isControlledGoogleTranscribeErrorMessage(exhaustedError.message), true);

	const firstSeg = segmentMetrics[0];
	const lastSeg = segmentMetrics[segmentMetrics.length - 1];
	const report = {
		sampleKind: "synthetic-16kHz-mono-PCM (非用户真实录音)",
		durationSeconds: SYNTHETIC_DURATION_SECONDS,
		totalSegments: segmentMetrics.length,
		continuousEndSeconds: expectedStart,
		firstSegment: firstSeg,
		lastSegment: lastSeg,
		segments: segmentMetrics,
		retry503Recovery: {
			totalRequests: segmentMetrics.length + 1,
			backoffDelaysMs: recoverySleeps,
			retryingEvents: recoveryProgress.filter((p) => p.type === "segment-retrying").length,
			succeeded: true
		},
		retry503Exhausted: {
			totalRequests: 3,
			backoffDelaysMs: exhaustedSleeps,
			retryAttempts: exhaustedError.googleDetails?.retryAttempts,
			completedSegments: exhaustedError.googleDetails?.completedSegments,
			httpStatus: exhaustedError.httpStatus,
			controlledMessage: exhaustedError.message
		}
	};
	console.log("[GEMINI_LONG_AUDIO_SYNTHETIC_REPORT]", JSON.stringify(report, null, 2));
});
