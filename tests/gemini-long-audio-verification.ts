import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { App, RequestUrlResponse, TFile } from "obsidian";
import { createWavAudioSegments, WAV_SEGMENT_SAMPLE_RATE } from "../src/audio/audio-segmenter";
import {
	buildGoogleTranscribeEndpoint,
	GOOGLE_TRANSCRIBE_35_MODEL_ID,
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

function createSynthetic066ExactChannelData(): Float32Array {
	const data = new Float32Array(SYNTHETIC_SAMPLE_COUNT);
	// 在 292.9s / 601.2s / 900.0s 放置 0.2s 静音谷，使真实 createWavAudioSegments 精准切出：
	// 段 1: 0 -> 292.9s，段 2: 292.9 -> 601.2s，段 3: 601.2 -> 900.0s，段 4: 900.0 -> 1213.637s
	const silenceAnchorsSeconds = [292.9, 601.2, 900.0];
	for (let i = 0; i < SYNTHETIC_SAMPLE_COUNT; i += 1) {
		data[i] = Math.sin(i * 0.08) * 0.12;
	}
	for (const anchor of silenceAnchorsSeconds) {
		const start = Math.max(0, Math.floor((anchor - 0.12) * SYNTHETIC_SAMPLE_RATE));
		const end = Math.min(SYNTHETIC_SAMPLE_COUNT, Math.ceil((anchor + 0.12) * SYNTHETIC_SAMPLE_RATE));
		data.fill(0, start, end);
	}
	return data;
}

function makeSecondSegmentDegraded200Response(): RequestUrlResponse {
	const json = {
		candidates: [
			{
				finishReason: "STOP",
				content: {
					role: "model",
					parts: [
						{
							text: "第二段第一句正常时间。",
							audioTranscription: {
								text: "第二段第一句正常时间。",
								speakerLabel: "spk:0",
								words: [
									{ word: "第二段第一句", startOffset: "10.0s", endOffset: "12.5s" }
								]
							}
						},
						{
							text: "第二段第二句局部词时间倒退且缺结束。",
							audioTranscription: {
								text: "第二段第二句局部词时间倒退且缺结束。",
								speakerLabel: "spk:1",
								words: [
									{ word: "倒退词", startOffset: "8.0s", endOffset: "9.0s" },
									{ word: "缺结束词", startOffset: "14.0s" }
								]
							}
						},
						{
							text: "第二段第三句恢复正常时间。",
							audioTranscription: {
								text: "第二段第三句恢复正常时间。",
								speakerLabel: "spk:0",
								words: [
									{ word: "恢复正常", startOffset: "20.0s", endOffset: "23.0s" }
								]
							}
						}
					]
				}
			}
		],
		responseId: "resp-066-seg2-degraded"
	};
	return {
		status: 200,
		headers: { "x-request-id": "req-066-seg2-degraded" },
		json,
		text: JSON.stringify(json),
		arrayBuffer: new ArrayBuffer(0)
	};
}

test("0.6.6 截图同款四段 1213.637s（0/292.9/601.2/~900/1213.637）：第二段 HTTP 200 局部标记异常保全正文 + 1/4 断点续传只发 2/3/4 段且不丢段 1 告警", async () => {
	const exactChannelData = createSynthetic066ExactChannelData();
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			setTimeout,
			clearTimeout,
			AudioContext: class extends SyntheticAudioContext {
				constructor() {
					super(exactChannelData);
				}
			}
		}
	});

	const m4aHeaderBytes = createSyntheticM4aContainerHeader(SYNTHETIC_DURATION_SECONDS);
	const audioFile = createAudioFile(m4aHeaderBytes.byteLength);
	const actualDuration = exactChannelData.length / SYNTHETIC_SAMPLE_RATE;

	// 校验物理切段精确匹配 0.6.6 截图同款 4 段边界
	const exactSegments = await createWavAudioSegments(m4aHeaderBytes, {
		targetSegmentSeconds: GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
		minSegmentSeconds: 30
	});
	assert.equal(exactSegments.length, 4);
	assert.ok(Math.abs(exactSegments[0].startSeconds - 0) <= 0.001);
	assert.ok(Math.abs(exactSegments[0].endSeconds - 292.9) <= 0.2, `seg1 end=${exactSegments[0].endSeconds}`);
	assert.ok(Math.abs(exactSegments[1].endSeconds - 601.2) <= 0.2, `seg2 end=${exactSegments[1].endSeconds}`);
	assert.ok(Math.abs(exactSegments[2].endSeconds - 900.0) <= 0.5, `seg3 end=${exactSegments[2].endSeconds}`);
	assert.ok(Math.abs(exactSegments[3].endSeconds - SYNTHETIC_DURATION_SECONDS) <= 0.001);

	const seg1Boundary = { startSeconds: exactSegments[0].startSeconds, endSeconds: exactSegments[0].endSeconds };
	for (const seg of exactSegments) {
		seg.audioBuffer = new ArrayBuffer(0);
	}

	// 场景 A：完整 4 段中，第 2 段 HTTP 200 返回有效 STOP 正文但局部词级时间戳倒退/单侧缺失 -> 不得整段失败
	resetRequests();
	const providerA = createTranscriptionProvider(createMockApp(m4aHeaderBytes), createConfig(), SYNTHETIC_API_KEY);
	queueResponse(makeSuccessResponse(1));
	queueResponse(makeSecondSegmentDegraded200Response());
	queueResponse(makeSuccessResponse(3));
	queueResponse(makeSuccessResponse(4));

	const resultA = await providerA.transcribe({
		audioFile,
		language: "auto",
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(requests.length, 4);
	assert.equal(resultA.segments?.length, 4);
	assert.match(resultA.segments![1].text, /第二段第一句正常时间/);
	assert.match(resultA.segments![1].text, /第二段第二句局部词时间倒退且缺结束/);
	assert.match(resultA.segments![1].text, /第二段第三句恢复正常时间/);
	// 全局时间只偏移一次（段 2 起始约 292.9s + 局部 10.0s ≈ 302.9s），降级句不生成假时间
	const seg2Utterances = resultA.segments![1].utterances ?? [];
	assert.equal(seg2Utterances.length, 3);
	assert.ok(Math.abs((seg2Utterances[0].startSeconds ?? 0) - (seg1Boundary.endSeconds + 10.0)) <= 0.05);
	assert.equal(seg2Utterances[1].startSeconds, undefined, "局部异常句不可靠时间必须剥离，不补造假时间");
	assert.equal(seg2Utterances[1].endSeconds, undefined);
	assert.ok(Math.abs((seg2Utterances[2].startSeconds ?? 0) - (seg1Boundary.endSeconds + 20.0)) <= 0.05);
	const warningsA = validateResult(resultA, actualDuration);
	assert.ok(warningsA.length >= 1, "第二段局部时间戳降级必须产出受控质量警告");
	const qualityA = (resultA as unknown as { googleQuality?: { warnings?: string[]; affectedSegments?: number; totalSegments?: number } }).googleQuality;
	assert.ok(qualityA?.warnings?.includes("word_timestamps_degraded"), "应记录受控 word_timestamps_degraded 警告码");
	assert.equal(qualityA?.affectedSegments, 1);
	assert.equal(qualityA?.totalSegments, 4);

	// 场景 B：从 0.6.6 1/4 断点恢复（段 1 已完成且携带段 1 质量告警）-> 仅发送第 2、3、4 段，首段绝不重发，且最终结果保留段 1 质量告警
	resetRequests();
	const providerB = createTranscriptionProvider(createMockApp(m4aHeaderBytes), createConfig(), SYNTHETIC_API_KEY);
	queueResponse(makeSuccessResponse(2));
	queueResponse(makeSuccessResponse(3));
	queueResponse(makeSuccessResponse(4));

	const resumeSegment1 = {
		index: 1,
		total: 4,
		startSeconds: seg1Boundary.startSeconds,
		endSeconds: seg1Boundary.endSeconds,
		text: "0.6.6 断点已保存的第 1 段正文。",
		utterances: [
			{
				speakerId: "spk:0",
				text: "0.6.6 断点已保存的第 1 段正文。",
				startSeconds: 1,
				endSeconds: 4
			}
		],
		googleQuality: {
			warnings: ["word_timestamps_degraded"],
			affectedSegments: 1,
			degradedTimestampCount: 2
		}
	};

	const resultB = await providerB.transcribe({
		audioFile,
		language: "auto",
		resumeSegments: [resumeSegment1 as never],
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(requests.length, 3, "从 1/4 断点恢复只能发送第 2、3、4 段，首段绝不能重传");
	assert.equal(resultB.segments?.length, 4);
	assert.equal(resultB.segments![0].text, "0.6.6 断点已保存的第 1 段正文。");
	const qualityB = (resultB as unknown as { googleQuality?: { warnings?: string[]; affectedSegments?: number; totalSegments?: number } }).googleQuality;
	assert.ok(qualityB?.warnings?.includes("word_timestamps_degraded"), "断点恢复后必须保留第 1 段遗留的质量告警");
	assert.ok((resultB.qualityWarnings?.length ?? 0) >= 1, "断点恢复后最终 qualityWarnings 不得丢失第 1 段告警");
	assert.equal(qualityB?.totalSegments, 4);
	assert.ok(validateResult(resultB, actualDuration).length >= 1);
});

test("0.6.8 同一 1213.637s 合成录音分流：Transcribe 1 切 4 段 vs 3.5 合规整段直传（含 >900s 词级时间）与 3.5 旧断点仅传 2 个新余段", async () => {
	const exactChannelData = createSynthetic066ExactChannelData();
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			setTimeout,
			clearTimeout,
			AudioContext: class extends SyntheticAudioContext {
				constructor() {
					super(exactChannelData);
				}
			}
		}
	});

	const m4aHeaderBytes = createSyntheticM4aContainerHeader(SYNTHETIC_DURATION_SECONDS);
	const audioFile = createAudioFile(m4aHeaderBytes.byteLength);
	const actualDuration = exactChannelData.length / SYNTHETIC_SAMPLE_RATE;
	const encoder = new TextEncoder();

	// 1. gemini-transcribe-1: 1213.637s > 900s -> 本地切分为 4 段（<=360s, <16MB JSON）顺序上传
	resetRequests();
	const provider1 = createTranscriptionProvider(
		createMockApp(m4aHeaderBytes),
		createConfig(),
		SYNTHETIC_API_KEY
	);
	for (let i = 1; i <= 4; i += 1) {
		queueResponse(makeSuccessResponse(i));
	}
	const result1 = await provider1.transcribe({
		audioFile,
		language: "auto",
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(requests.length, 4, "Transcribe 1 对 1213.637s 必须按 300s/360s 切成 4 段");
	assert.equal(result1.segments?.length, 4);
	assert.deepEqual(validateResult(result1, actualDuration), []);

	// 2. gemini-3.5-transcribe: 同一 1213.637s 合规 m4a（<=1800s, <100MB, 无断点）-> 原格式整段直传 1 次，且 >900s 词级时间完整保留
	resetRequests();
	const config35: TranscriptionConfig<OfflineTranscriptionProviderId> = {
		...createConfig(),
		model: GOOGLE_TRANSCRIBE_35_MODEL_ID
	};
	const provider35Direct = createTranscriptionProvider(
		createMockApp(m4aHeaderBytes),
		config35,
		SYNTHETIC_API_KEY
	);
	const direct35Json = {
		candidates: [
			{
				finishReason: "STOP",
				content: {
					role: "model",
					parts: [
						{
							text: "前半程发言。",
							audioTranscription: {
								text: "前半程发言。",
								speakerLabel: "spk:0",
								words: [{ word: "前半程发言。", startOffset: "10.0s", endOffset: "14.5s" }]
							}
						},
						{
							text: "后半程超过九百秒发言。",
							audioTranscription: {
								text: "后半程超过九百秒发言。",
								speakerLabel: "spk:1",
								words: [{ word: "后半程超过九百秒发言。", startOffset: "1180.2s", endOffset: "1211.8s" }]
							}
						}
					]
				}
			}
		],
		responseId: "resp-35-direct-1213s"
	};
	queueResponse({
		status: 200,
		headers: { "x-request-id": "req-35-direct-1213s" },
		json: direct35Json,
		text: JSON.stringify(direct35Json),
		arrayBuffer: new ArrayBuffer(0)
	});
	const result35Direct = await provider35Direct.transcribe({
		audioFile,
		language: "auto",
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(requests.length, 1, "gemini-3.5-transcribe 对合规 1213.637s m4a 必须原格式直传 1 次");
	assert.equal(requests[0].url, buildGoogleTranscribeEndpoint(GOOGLE_TRANSCRIBE_35_MODEL_ID));
	assert.equal(JSON.parse(String(requests[0].body)).contents[0].parts[0].inlineData.mimeType, "audio/m4a");
	assert.equal(result35Direct.segments, undefined);
	assert.equal(result35Direct.utterances?.length, 2);
	assert.equal(result35Direct.utterances?.[1].startSeconds, 1180.2, "3.5 整段直传必须保留 >900s 词级起始时间");
	assert.equal(result35Direct.utterances?.[1].endSeconds, 1211.8, "3.5 整段直传必须保留 >900s 词级结束时间");
	assert.equal(result35Direct.qualityWarnings, undefined);
	assert.deepEqual(validateResult(result35Direct, actualDuration), []);

	// 3. gemini-3.5-transcribe 携带 0.6.7 首段断点（0~292.9s + 首段告警）重启同一 1213.637s 录音：
	//    禁止整段直传，保留首段不重传，按 3.5 新策略（600s/720s/<32MB）仅切分上传余段 920.737s 为 2 段
	resetRequests();
	const provider35Resume = createTranscriptionProvider(
		createMockApp(m4aHeaderBytes),
		config35,
		SYNTHETIC_API_KEY
	);
	queueResponse(makeSuccessResponse(2));
	queueResponse(makeSuccessResponse(3));
	const result35Resume = await provider35Resume.transcribe({
		audioFile,
		language: "auto",
		resumeSegments: [
			{
				index: 1,
				total: 4,
				startSeconds: 0,
				endSeconds: 292.9,
				text: "0.6.7 3.5 首段断点正文。",
				utterances: [{ speakerId: "spk:0", text: "0.6.7 3.5 首段断点正文。", startSeconds: 1, endSeconds: 4 }],
				googleQuality: {
					warnings: ["word_timestamps_degraded"],
					affectedSegments: 1,
					degradedTimestampCount: 1
				}
			} as never
		],
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(requests.length, 2, "3.5 携带 0.6.7 首段断点时必须禁止直传、首段零重传，并按 600s/720s 仅上传 2 个余段");
	for (const [idx, req] of requests.entries()) {
		const jsonBytes = encoder.encode(String(req.body)).byteLength;
		assert.equal(req.url, buildGoogleTranscribeEndpoint(GOOGLE_TRANSCRIBE_35_MODEL_ID));
		assert.equal(JSON.parse(String(req.body)).contents[0].parts[0].inlineData.mimeType, "audio/wav");
		assert.ok(jsonBytes < 32_000_000, `3.5 新余段 ${idx + 1} JSON 体积 ${jsonBytes} 必须严格 < 32MB`);
	}
	assert.equal(result35Resume.segments?.length, 3);
	assert.equal(result35Resume.utterances, undefined);
	assert.equal(result35Resume.segments?.[0].text, "0.6.7 3.5 首段断点正文。");
	assert.ok((result35Resume.segments?.[1].endSeconds ?? 0) - (result35Resume.segments?.[1].startSeconds ?? 0) <= 720);
	assert.ok((result35Resume.segments?.[2].endSeconds ?? 0) - (result35Resume.segments?.[2].startSeconds ?? 0) <= 720);
	assert.ok(Math.abs((result35Resume.segments?.[2].endSeconds ?? 0) - SYNTHETIC_DURATION_SECONDS) <= 0.001);
	assert.ok((result35Resume.qualityWarnings?.length ?? 0) >= 1, "续传后必须保留旧首段质量告警");
});
