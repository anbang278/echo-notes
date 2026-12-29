import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { App, RequestUrlResponse, TFile } from "obsidian";
import { getAudioMimeType } from "../src/audio/audio-detector";
import type { WavAudioSegment } from "../src/audio/audio-segmenter";
import {
	buildGeminiGenerateContentRequest,
	buildGoogleTranscribeEndpoint,
	classifyGoogleTranscribeHttpError,
	computeGemini503RetryDelay,
	enforceGeminiChunkLimits,
	estimateGeminiRequestJsonBytes,
	getGoogleTranscribeModelPolicy,
	GOOGLE_TRANSCRIBE_1_DIRECT_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_1_OFFICIAL_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_DIRECT_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_MODEL_ID,
	GOOGLE_TRANSCRIBE_35_OFFICIAL_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_SOFT_TARGET_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_503_MAX_RETRIES,
	GOOGLE_TRANSCRIBE_503_MAX_RETRY_WAIT_MS,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_CONSERVATIVE_DIRECT_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_ENDPOINT,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_MODELS,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
	isGoogleTranscribeModelId,
	parseGeminiGenerateContentResponse,
	parseRetryAfterHeader,
	rebaseGeminiChunksAfterResumePrefix,
	resolveGoogleDirectAudioMimeType,
	resolveGoogleTranscribeModelPolicy,
	sanitizeGeminiResumeSegments
} from "../src/providers/gemini-transcribe-protocol";
import {
	getProviderCapabilitySummary,
	getTranscriptionProviderCapability
} from "../src/providers/provider-capabilities";
import {
	GeminiTranscribeProvider,
	readInlineAudioContainerDurationSeconds
} from "../src/providers/gemini-transcribe-provider";
import { createTranscriptionProvider } from "../src/providers/provider-registry";
import { resolveProviderTranscriptionPolicy } from "../src/providers/transcription-policy";
import {
	classifyHttpTranscriptionError,
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	isControlledGoogleTranscribeErrorMessage,
	shouldStopBatchOnTranscriptionError,
	TranscriptionError,
	type TranscriptionProgress,
	type TranscriptionSegment
} from "../src/providers/transcription-provider";
import {
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES as SETTINGS_GOOGLE_LOCAL_MAX_JSON_BYTES,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS as SETTINGS_GOOGLE_LOCAL_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES as SETTINGS_GOOGLE_MAX_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS as SETTINGS_GOOGLE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS as SETTINGS_GOOGLE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS as SETTINGS_GOOGLE_TARGET_SEGMENT_SECONDS,
	type OfflineTranscriptionProviderId,
	type TranscriptionConfig
} from "../src/settings/settings";
import {
	createLegacyGoogle064ConfigurationFingerprint,
	createLegacyGoogle067ConfigurationFingerprint,
	createLegacyGoogleConfigurationFingerprints,
	createTranscriptionCheckpoint,
	createTranscriptionCheckpointIdentity,
	createTranscriptionConfigurationFingerprint,
	readResumableTranscriptionSegments,
	renderTranscriptionCheckpoint
} from "../src/transcript/transcript-checkpoint";
import {
	renderTranscriptionSegments,
	renderTranscriptionUtterances
} from "../src/transcript/transcript-template";
import { validateResult } from "../src/transcript/transcript-validation";
import { queueResponse, requests, resetRequests } from "./fixtures/openai-official-obsidian";

// 刻意使用非 AIza 前缀的新式合成密钥，验证不做前缀白名单拦截。
const SYNTHETIC_API_KEY = "synthetic-newstyle-google-token-9f8e7d6c";
const SENSITIVE_MARKER = "SENSITIVE_SYNTHETIC_LEAK_MARKER_XYZ";
const PRIVATE_FILENAME = "private-board-salary-meeting";

function createConfig(
	overrides: Partial<TranscriptionConfig<OfflineTranscriptionProviderId>> = {}
): TranscriptionConfig<OfflineTranscriptionProviderId> {
	return {
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: GOOGLE_TRANSCRIBE_MODEL,
		language: "auto",
		...overrides
	};
}

function createAudioFile(
	options: { extension?: string; size?: number; mtime?: number; name?: string } = {}
): TFile {
	const extension = options.extension ?? "m4a";
	const name = options.name ?? `${PRIVATE_FILENAME}.${extension}`;
	const size = options.size ?? 1024;
	const mtime = options.mtime ?? 1_700_000_000_000;
	return {
		name,
		path: `recordings/${name}`,
		basename: name.replace(/\.[^.]+$/, ""),
		extension,
		stat: { size, mtime, ctime: mtime }
	} as unknown as TFile;
}

function createMockApp(audioBuffer: ArrayBuffer): App {
	return {
		vault: {
			readBinary: async () => audioBuffer
		}
	} as unknown as App;
}

/** 构造真实可被 readPcm16MonoWav / splitWavAudioSegment / 容器头读取的 16kHz 单声道 PCM WAV。 */
function createSyntheticPcmWav(durationSeconds: number, sampleRate = 16000): ArrayBuffer {
	const sampleCount = Math.max(2, Math.round(durationSeconds * sampleRate));
	const dataBytes = sampleCount * 2;
	const buffer = new ArrayBuffer(44 + dataBytes);
	const view = new DataView(buffer);
	const writeAscii = (offset: number, text: string) => {
		for (let index = 0; index < text.length; index += 1) {
			view.setUint8(offset + index, text.charCodeAt(index));
		}
	};
	writeAscii(0, "RIFF");
	view.setUint32(4, 36 + dataBytes, true);
	writeAscii(8, "WAVE");
	writeAscii(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	writeAscii(36, "data");
	view.setUint32(40, dataBytes, true);
	return buffer;
}

/** 构造标准 ISO BMFF ftyp + moov + mvhd（version 0）M4A 合成字节，便于容器头时长探测。 */
function createSyntheticM4a(durationSeconds: number, timescale = 1000): ArrayBuffer {
	const mvhdSize = 32;
	const moovSize = 8 + mvhdSize;
	const ftypSize = 16;
	const buffer = new ArrayBuffer(ftypSize + moovSize);
	const view = new DataView(buffer);
	const writeTag = (offset: number, tag: string) => {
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
	view.setUint8(mvhdOffset + 8, 0); // version 0
	view.setUint32(mvhdOffset + 20, timescale, false);
	view.setUint32(mvhdOffset + 24, Math.round(durationSeconds * timescale), false);
	return buffer;
}

function makeHttpResponse(
	json: unknown,
	status = 200,
	headers: Record<string, string> = { "x-request-id": "req-gemini-synthetic-01" },
	rawText?: string
): RequestUrlResponse {
	const text = rawText ?? (json === undefined ? "" : JSON.stringify(json));
	return {
		status,
		headers,
		json,
		text,
		arrayBuffer: new ArrayBuffer(0)
	};
}

function makeGeminiSuccessJson(
	parts: Array<Record<string, unknown>>,
	overrides: Record<string, unknown> = {}
): Record<string, unknown> {
	return {
		candidates: [
			{
				finishReason: "STOP",
				content: {
					role: "model",
					parts
				}
			}
		],
		responseId: "resp-synthetic-1",
		...overrides
	};
}

function assertNoLeak(value: unknown, extraSecret?: string): void {
	const serialized = typeof value === "string" ? value : JSON.stringify(value);
	assert.equal(serialized.includes(SYNTHETIC_API_KEY), false, "不得泄漏 API Key");
	assert.equal(serialized.includes(SENSITIVE_MARKER), false, "不得泄漏原始响应或敏感标记");
	assert.equal(serialized.includes(PRIVATE_FILENAME), false, "不得泄漏用户音频文件名");
	assert.equal(serialized.includes("?key="), false, "不得在消息或日志中携带 URL key 参数");
	if (extraSecret) {
		assert.equal(serialized.includes(extraSecret), false, "不得泄漏额外敏感文本");
	}
}

beforeEach(() => {
	resetRequests();
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: { setTimeout, clearTimeout }
	});
});

afterEach(() => {
	resetRequests();
	Reflect.deleteProperty(globalThis, "window");
});

test("G2/Registry: 工厂路由 google-transcribe 双模型、拒绝 google-gemini、策略与 m4a 专路径隔离", () => {
	const app = createMockApp(createSyntheticM4a(10));
	const provider = createTranscriptionProvider(app, createConfig(), SYNTHETIC_API_KEY);
	assert.ok(provider instanceof GeminiTranscribeProvider);
	assert.equal(provider.id, "google-transcribe");
	assert.equal(provider.name, GOOGLE_TRANSCRIBE_DISPLAY_NAME);

	const provider35 = createTranscriptionProvider(
		app,
		createConfig({ model: GOOGLE_TRANSCRIBE_35_MODEL_ID }),
		SYNTHETIC_API_KEY
	);
	assert.ok(provider35 instanceof GeminiTranscribeProvider);
	assert.equal(provider35.id, "google-transcribe");
	assert.equal(provider35.name, GOOGLE_TRANSCRIBE_DISPLAY_NAME);

	assert.throws(
		() => createTranscriptionProvider(app, createConfig({ provider: "google-gemini" as never }), SYNTHETIC_API_KEY),
		(error: unknown) => error instanceof TranscriptionError && error.code === "api_error"
	);

	assert.deepEqual([...GOOGLE_TRANSCRIBE_MODELS], ["gemini-transcribe-1", "gemini-3.5-transcribe"]);
	assert.equal(GOOGLE_TRANSCRIBE_DEFAULT_MODEL, "gemini-transcribe-1");
	assert.equal(GOOGLE_TRANSCRIBE_MODEL, "gemini-transcribe-1");
	assert.equal(isGoogleTranscribeModelId("gemini-transcribe-1"), true);
	assert.equal(isGoogleTranscribeModelId("gemini-3.5-transcribe"), true);
	assert.equal(isGoogleTranscribeModelId("gemini-2.5-flash"), false);
	assert.equal(isGoogleTranscribeModelId(" gemini-transcribe-1 "), false);
	assert.equal(isGoogleTranscribeModelId("GEMINI-TRANSCRIBE-1"), false);

	for (const model of GOOGLE_TRANSCRIBE_MODELS) {
		const modelPolicy = getGoogleTranscribeModelPolicy(model);
		assert.ok(modelPolicy);
		const policy = resolveProviderTranscriptionPolicy({
			provider: "google-transcribe",
			model
		});
		assert.equal(policy.model, model);
		assert.equal(policy.supportsChunking, true);
		assert.equal(policy.maxInlineRequestBytes, modelPolicy.maxInlineRequestBytes);
		assert.equal(policy.maxSourceDurationSeconds, modelPolicy.directMaxDurationSeconds);
		assert.equal(policy.targetSegmentSeconds, modelPolicy.targetSegmentSeconds);
		assert.equal(policy.maxLocalSegmentSeconds, modelPolicy.maxSegmentSeconds);
		assert.equal(policy.maxLocalRequestJsonBytes, modelPolicy.maxLocalSegmentJsonBytes);
		assert.equal(policy.minSegmentSeconds, modelPolicy.minSegmentSeconds);
		assert.deepEqual(policy.retryableHttpStatuses, []);
		assert.deepEqual(policy.retryDelaysMs, []);
		assert.equal(policy.maxSplitDepth, 0);
	}

	// 严禁全局改动 audio-detector.ts：m4a 全局仍保持 audio/mp4，仅 Google 专路径为 audio/m4a。
	assert.equal(getAudioMimeType({ extension: "m4a" }), "audio/mp4");
	assert.equal(resolveGoogleDirectAudioMimeType("m4a"), "audio/m4a");
	assert.equal(resolveGoogleDirectAudioMimeType("wav"), "audio/wav");
	assert.equal(resolveGoogleDirectAudioMimeType("mp4"), undefined);

	// 跨层常量一致性：分模型直传与本地切段上限由单一模型策略解析器提供
	assert.equal(GOOGLE_TRANSCRIBE_1_OFFICIAL_MAX_SEGMENT_SECONDS, 900);
	assert.equal(GOOGLE_TRANSCRIBE_35_OFFICIAL_MAX_SEGMENT_SECONDS, 1800);
	assert.equal(GOOGLE_TRANSCRIBE_1_DIRECT_MAX_SEGMENT_SECONDS, 900);
	assert.equal(GOOGLE_TRANSCRIBE_35_DIRECT_MAX_SEGMENT_SECONDS, 1800);
	assert.equal(GOOGLE_TRANSCRIBE_CONSERVATIVE_DIRECT_MAX_SEGMENT_SECONDS, 900);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES, 100_000_000);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES, SETTINGS_GOOGLE_MAX_JSON_BYTES);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS, 900);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS, SETTINGS_GOOGLE_MAX_SEGMENT_SECONDS);
	assert.equal(GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS, 300);
	assert.equal(GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS, SETTINGS_GOOGLE_TARGET_SEGMENT_SECONDS);
	assert.equal(GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS, 360);
	assert.equal(GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS, SETTINGS_GOOGLE_LOCAL_MAX_SEGMENT_SECONDS);
	assert.equal(GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES, 16_000_000);
	assert.equal(GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES, SETTINGS_GOOGLE_LOCAL_MAX_JSON_BYTES);
	assert.equal(GOOGLE_TRANSCRIBE_35_SOFT_TARGET_SEGMENT_SECONDS, 600);
	assert.equal(GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_SEGMENT_SECONDS, 720);
	assert.equal(GOOGLE_TRANSCRIBE_35_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES, 32_000_000);
	assert.equal(GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS, 30);
	assert.equal(GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS, SETTINGS_GOOGLE_MIN_SEGMENT_SECONDS);

	const capability = getTranscriptionProviderCapability("google-transcribe", "offline", GOOGLE_TRANSCRIBE_MODEL);
	assert.equal(capability.maxInlineRequestBytes, GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES);
	assert.equal(capability.maxAudioDurationSeconds, GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS);
	assert.equal(capability.transcriptionPolicy?.targetSegmentSeconds, GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS);
	assert.equal(capability.transcriptionPolicy?.minSegmentSeconds, GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS);
	const summaryText = getProviderCapabilitySummary(capability).join("\n");
	assert.equal(summaryText.includes("100 MB"), true, "Google 上限必须按十进制展示为 100 MB");
	assert.equal(summaryText.includes("95"), false, "不得将 100_000_000 按二进制格式化为 95 MB");
	// 确认其他服务原有二进制单位未受影响
	const siliconflowSummary = getProviderCapabilitySummary(
		getTranscriptionProviderCapability("siliconflow", "offline")
	).join("\n");
	assert.equal(siliconflowSummary.includes("50 MB"), true);
});

test("G2/Request: 经真实工厂对双模型发出纯净 JSON、头带 Key、URL 无 Key、m4a->audio/m4a 与 auto/zh/en 映射", async () => {
	const m4aBytes = createSyntheticM4a(120);
	assert.equal(readInlineAudioContainerDurationSeconds(m4aBytes, "m4a"), 120);
	const expectedBase64 = Buffer.from(m4aBytes).toString("base64");

	const languageCases: Array<{ language: string; expectedCodes?: string[] }> = [
		{ language: "auto", expectedCodes: undefined },
		{ language: "zh", expectedCodes: ["cmn-Hans-CN"] },
		{ language: "en", expectedCodes: ["en-US"] }
	];

	for (const selectedModel of GOOGLE_TRANSCRIBE_MODELS) {
		const expectedEndpoint = buildGoogleTranscribeEndpoint(selectedModel);
		for (const item of languageCases) {
			resetRequests();
			const events: Array<[string, string, Record<string, unknown> | undefined]> = [];
			const audioFile = createAudioFile({ extension: "m4a", size: m4aBytes.byteLength });
			const provider = createTranscriptionProvider(
				createMockApp(m4aBytes),
				createConfig({ model: selectedModel, language: item.language }),
				`  ${SYNTHETIC_API_KEY}  `
			);
			queueResponse(
				makeHttpResponse(
					makeGeminiSuccessJson([
						{
							text: "会议开始。",
							audioTranscription: {
								text: "会议开始。",
								speakerLabel: "spk:0",
								words: [
									{ word: "会议", startOffset: "0.2s", endOffset: "0.8s" },
									{ word: "开始。", startOffset: "0.9s", endOffset: "1.4s" }
								]
							}
						}
					])
				)
			);

			const result = await provider.transcribe({
				audioFile,
				language: item.language,
				assertGeminiCurrent: async () => undefined,
				diagnostics: {
					event: (category, name, payload) => {
						events.push([category, name, payload as Record<string, unknown> | undefined]);
					}
				}
			});

			assert.equal(requests.length, 1);
			const req = requests[0];
			assert.equal(req.url, expectedEndpoint);
			assert.equal(req.url.includes("?"), false);
			assert.equal(req.url.includes(SYNTHETIC_API_KEY), false);
			assert.equal(req.method, "POST");
			assert.equal(req.throw, false);
			assert.deepEqual(req.headers, {
				"x-goog-api-key": SYNTHETIC_API_KEY,
				"Content-Type": "application/json"
			});

			const body = JSON.parse(String(req.body));
			assert.deepEqual(Object.keys(body).sort(), ["contents", "generationConfig"]);
			assert.equal(body.contents.length, 1);
			assert.deepEqual(Object.keys(body.contents[0]), ["parts"]);
			assert.equal(body.contents[0].parts.length, 1);
			assert.deepEqual(Object.keys(body.contents[0].parts[0]), ["inlineData"]);
			assert.deepEqual(body.contents[0].parts[0].inlineData, {
				mimeType: "audio/m4a",
				data: expectedBase64
			});
			assert.equal(body.contents[0].parts[0].inlineData.data.startsWith("data:"), false);

			const cfg = body.generationConfig.audioTranscriptionConfig;
			assert.equal(cfg.mode, "VERBATIM");
			assert.equal(cfg.wordTimestamp, true);
			assert.equal(cfg.diarization, true);
			if (item.expectedCodes === undefined) {
				assert.equal("languageCodes" in cfg, false, "auto 模式必须省略 languageCodes");
			} else {
				assert.deepEqual(cfg.languageCodes, item.expectedCodes);
			}
			assert.equal(String(req.body).includes(PRIVATE_FILENAME), false, "请求体不得夹带文件名");
			assert.equal(result.raw, undefined);
			assert.equal(result.provider, "google-transcribe");
			assert.equal(result.model, selectedModel);

			const configEvent = events.find((e) => e[1] === "google-transcribe-configuration");
			const requestEvent = events.find((e) => e[1] === "google-transcribe-request-started");
			assert.equal(configEvent?.[2]?.model, selectedModel);
			assert.equal(configEvent?.[2]?.endpoint, expectedEndpoint);
			assert.equal(requestEvent?.[2]?.model, selectedModel);
			assert.equal(requestEvent?.[2]?.endpoint, expectedEndpoint);
		}
	}
	assert.equal(GOOGLE_TRANSCRIBE_ENDPOINT, buildGoogleTranscribeEndpoint(GOOGLE_TRANSCRIBE_DEFAULT_MODEL));
});

test("G2/Gate: 缺少 assertGeminiCurrent、篡改地址/模型/语言/空 Key/跨服务恢复均 0 次请求拦截", async () => {
	const m4aBytes = createSyntheticM4a(30);
	const app = createMockApp(m4aBytes);
	const audioFile = createAudioFile({ extension: "m4a", size: m4aBytes.byteLength });

	// 1. 缺 assertGeminiCurrent 直接拒绝
	const validProvider = createTranscriptionProvider(app, createConfig(), SYNTHETIC_API_KEY);
	await assert.rejects(
		validProvider.transcribe({ audioFile }),
		(error: unknown) => error instanceof TranscriptionError && error.code === "api_error"
	);

	// 2. 各种伪造或不匹配 Base URL 拒绝
	const invalidUrls = [
		"http://generativelanguage.googleapis.com",
		"https://generativelanguage.googleapis.com:443",
		"https://generativelanguage.googleapis.com/v1beta",
		"https://generativelanguage.googleapis.com?key=leak",
		"https://generativelanguage.googleapis.com#frag",
		"https://user:pass@generativelanguage.googleapis.com",
		"https://generativelanguage.googleapis.com.evil.invalid",
		"https://proxy.example.invalid",
		""
	];
	for (const baseUrl of invalidUrls) {
		const provider = createTranscriptionProvider(app, createConfig({ baseUrl }), SYNTHETIC_API_KEY);
		await assert.rejects(
			provider.transcribe({ audioFile, assertGeminiCurrent: async () => undefined }),
			(error: unknown) => error instanceof TranscriptionError && error.code === "api_error"
		);
	}

	// 3. 严格拒绝未知或注入模型（含路径穿越、空白包裹、大小写变体、query/fragment 注入），且错误不得回显非法模型名
	const invalidModels = [
		"",
		"gemini-2.5-flash",
		"gemini-transcribe-2",
		" gemini-transcribe-1 ",
		"GEMINI-TRANSCRIBE-1",
		"gemini-transcribe-1?key=leak",
		"gemini-transcribe-1#frag",
		"../gemini-2.5-flash",
		"gemini-3.5-transcribe/extra"
	];
	for (const model of invalidModels) {
		const provider = createTranscriptionProvider(app, createConfig({ model }), SYNTHETIC_API_KEY);
		await assert.rejects(
			provider.transcribe({ audioFile, assertGeminiCurrent: async () => undefined }),
			(error: unknown) => {
				assert.ok(error instanceof TranscriptionError);
				assert.equal(error.code, "invalid_model");
				assert.equal(error.googleDetails?.model, undefined, "不得回显非法模型 ID");
				if (model.trim()) {
					assert.equal(error.message.includes(model), false, "受控消息不得回显注入模型名");
				}
				return true;
			}
		);
	}

	await assert.rejects(
		validProvider.transcribe({ audioFile, language: "ja", assertGeminiCurrent: async () => undefined }),
		(error: unknown) => error instanceof TranscriptionError && error.code === "invalid_model"
	);

	for (const badKey of ["", "   ", "bad\r\nx-injected: 1"]) {
		const provider = createTranscriptionProvider(app, createConfig(), badKey);
		await assert.rejects(
			provider.transcribe({ audioFile, assertGeminiCurrent: async () => undefined }),
			(error: unknown) => error instanceof TranscriptionError && error.code === "missing_api_key"
		);
	}

	await assert.rejects(
		validProvider.transcribe({
			audioFile: createAudioFile({ extension: "md" }),
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) => error instanceof TranscriptionError && error.code === "unsupported_format"
	);

	await assert.rejects(
		validProvider.transcribe({
			audioFile,
			resumeRemoteTask: {
				taskId: "t1",
				status: "RUNNING",
				submittedAt: Date.now(),
				configurationFingerprint: "fp"
			},
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) => error instanceof TranscriptionError && error.code === "api_error"
	);

	await assert.rejects(
		validProvider.transcribe({
			audioFile,
			resumeLocalTask: {
				protocol: 1,
				origin: "http://127.0.0.1:18080",
				clientRequestId: "c1",
				instanceId: "i1",
				sourcePath: audioFile.path,
				sourceSize: audioFile.stat.size,
				sourceMtimeMs: audioFile.stat.mtime,
				sourceIdentity: "id1",
				model: "local",
				language: "zh",
				configurationFingerprint: "fp",
				confirmedOffset: 0,
				phase: "waiting"
			},
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) => error instanceof TranscriptionError && error.code === "api_error"
	);

	assert.equal(requests.length, 0, "所有预检失败场景均必须保持 0 次网络请求");
});

test("G2/Gate: 每次请求前与响应后均 await assertGeminiCurrent，响应后失效立即丢弃不写回", async () => {
	const m4aBytes = createSyntheticM4a(15);
	const audioFile = createAudioFile({ extension: "m4a", size: m4aBytes.byteLength });
	const provider = createTranscriptionProvider(createMockApp(m4aBytes), createConfig(), SYNTHETIC_API_KEY);

	// 场景 1：验证调用时序 —— 请求前 await、响应后 await
	const trace: string[] = [];
	queueResponse(async () => {
		trace.push("http-post");
		return makeHttpResponse(
			makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "校验通过。",
						speakerLabel: "spk:0",
						words: [{ word: "校验通过。", startOffset: "0s", endOffset: "1s" }]
					}
				}
			])
		);
	});
	const res = await provider.transcribe({
		audioFile,
		assertGeminiCurrent: async () => {
			await Promise.resolve();
			trace.push("assert-current");
		}
	});
	assert.equal(res.text, "校验通过。");
	const postIdx = trace.indexOf("http-post");
	assert.ok(postIdx > 0, "发起 POST 前必须先 await assertGeminiCurrent");
	assert.ok(trace.slice(postIdx + 1).includes("assert-current"), "收到响应后必须再次 await assertGeminiCurrent");

	// 场景 2：请求发出后、响应到达前配置/来源失效 -> 响应后 assertGeminiCurrent 拒绝并丢弃结果
	resetRequests();
	let invalidatedAfterPost = false;
	queueResponse(async () => {
		invalidatedAfterPost = true;
		return makeHttpResponse(
			makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "绝不可被采纳的过期响应",
						speakerLabel: "spk:0",
						words: [{ word: "绝不可被采纳的过期响应", startOffset: "0s", endOffset: "1s" }]
					}
				}
			])
		);
	});
	await assert.rejects(
		provider.transcribe({
			audioFile,
			assertGeminiCurrent: async () => {
				if (invalidatedAfterPost) {
					throw new TranscriptionError(
						"local_configuration_changed",
						GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.local_configuration_changed
					);
				}
			}
		}),
		(error: unknown) =>
			error instanceof TranscriptionError && error.code === "local_configuration_changed"
	);
	assert.equal(requests.length, 1);
});

test("G2/Errors: 全量 HTTP/网络错误分类、受控常量无回显、停发标记仅作用于 google-transcribe", async () => {
	const m4aBytes = createSyntheticM4a(10);
	const audioFile = createAudioFile({ extension: "m4a", size: m4aBytes.byteLength });
	const provider = createTranscriptionProvider(createMockApp(m4aBytes), createConfig(), SYNTHETIC_API_KEY);

	const cases: Array<{
		name: string;
		response: RequestUrlResponse | Error;
		expectedCode: string;
		expectedFailureKind: string;
		expectedHttpStatus?: number;
		expectStopBatch: boolean;
	}> = [
		{
			name: "400 普通请求参数错误",
			response: makeHttpResponse(
				{ error: { code: 400, status: "INVALID_ARGUMENT", message: `bad audio payload ${SENSITIVE_MARKER}` } },
				400
			),
			expectedCode: "api_error",
			expectedFailureKind: "http_400",
			expectedHttpStatus: 400,
			expectStopBatch: false
		},
		{
			name: "401 认证失败",
			response: makeHttpResponse(
				{ error: { code: 401, status: "UNAUTHENTICATED", message: `${SENSITIVE_MARKER} ${SYNTHETIC_API_KEY} ?key=abc` } },
				401,
				{ "x-request-id": SYNTHETIC_API_KEY }
			),
			expectedCode: "authentication_failed",
			expectedFailureKind: "http_401",
			expectedHttpStatus: 401,
			expectStopBatch: false
		},
		{
			name: "400 API_KEY_INVALID 归类认证失败（不凭空推断 401/403）",
			response: makeHttpResponse(
				{
					error: {
						code: 400,
						status: "INVALID_ARGUMENT",
						message: `API key not valid. ${SENSITIVE_MARKER}`,
						details: [{ reason: "API_KEY_INVALID" }]
					}
				},
				400
			),
			expectedCode: "authentication_failed",
			expectedFailureKind: "authentication_failed",
			expectedHttpStatus: 400,
			expectStopBatch: false
		},
		{
			name: "403 普通权限失败",
			response: makeHttpResponse(
				{ error: { code: 403, status: "PERMISSION_DENIED", message: `forbidden ${SENSITIVE_MARKER}` } },
				403
			),
			expectedCode: "authentication_failed",
			expectedFailureKind: "http_403",
			expectedHttpStatus: 403,
			expectStopBatch: false
		},
		{
			name: "403 FREE_TIER_VERIFICATION_REQUIRED 立即停发",
			response: makeHttpResponse(
				{
					error: {
						code: 403,
						status: "PERMISSION_DENIED",
						message: `Project requires verification ${SENSITIVE_MARKER}`,
						details: [{ reason: "FREE_TIER_VERIFICATION_REQUIRED" }]
					}
				},
				403
			),
			expectedCode: "free_tier_verification_required",
			expectedFailureKind: "free_tier_verification_required",
			expectedHttpStatus: 403,
			expectStopBatch: true
		},
		{
			name: "400 区域不可用立即停发",
			response: makeHttpResponse(
				{
					error: {
						code: 400,
						status: "FAILED_PRECONDITION",
						message: `User location is not supported for the API use. ${SENSITIVE_MARKER}`
					}
				},
				400
			),
			expectedCode: "region_unavailable",
			expectedFailureKind: "region_unavailable",
			expectedHttpStatus: 400,
			expectStopBatch: true
		},
		{
			name: "429 额度耗尽立即停发且无重试",
			response: makeHttpResponse(
				{
					error: {
						code: 429,
						status: "RESOURCE_EXHAUSTED",
						message: `You exceeded your current quota, limit: 0 RPD. ${SENSITIVE_MARKER}`
					}
				},
				429
			),
			expectedCode: "quota_exceeded",
			expectedFailureKind: "quota_exceeded",
			expectedHttpStatus: 429,
			expectStopBatch: true
		},
		{
			name: "429 速率限制立即停发且无重试",
			response: makeHttpResponse(
				{
					error: {
						code: 429,
						status: "RESOURCE_EXHAUSTED",
						message: `Too many requests per minute ${SENSITIVE_MARKER}`
					}
				},
				429
			),
			expectedCode: "rate_limited",
			expectedFailureKind: "http_429",
			expectedHttpStatus: 429,
			expectStopBatch: true
		},
		{
			name: "413 请求过大",
			response: makeHttpResponse({ error: { message: SENSITIVE_MARKER } }, 413),
			expectedCode: "file_too_large",
			expectedFailureKind: "http_413",
			expectedHttpStatus: 413,
			expectStopBatch: false
		},
		{
			name: "415 媒体类型不支持",
			response: makeHttpResponse({ error: { message: `Unsupported media type ${SENSITIVE_MARKER}` } }, 415),
			expectedCode: "unsupported_format",
			expectedFailureKind: "http_415",
			expectedHttpStatus: 415,
			expectStopBatch: false
		},
		{
			name: "404 无效模型",
			response: makeHttpResponse(
				{ error: { code: 404, status: "NOT_FOUND", message: `models/gemini-transcribe-1 is not found ${SENSITIVE_MARKER}` } },
				404
			),
			expectedCode: "invalid_model",
			expectedFailureKind: "invalid_model",
			expectedHttpStatus: 404,
			expectStopBatch: false
		},
		{
			name: "500 服务端内部错误",
			response: makeHttpResponse({ error: { code: 500, status: "INTERNAL", message: SENSITIVE_MARKER } }, 500),
			expectedCode: "api_error",
			expectedFailureKind: "http_500",
			expectedHttpStatus: 500,
			expectStopBatch: false
		},
		{
			name: "502 网关错误",
			response: makeHttpResponse({ error: { code: 502, message: SENSITIVE_MARKER } }, 502),
			expectedCode: "api_error",
			expectedFailureKind: "http_502",
			expectedHttpStatus: 502,
			expectStopBatch: false
		},
		{
			name: "503 服务端暂不可用（未同意重试不重发）",
			response: makeHttpResponse({ error: { code: 503, status: "UNAVAILABLE", message: SENSITIVE_MARKER } }, 503),
			expectedCode: "api_error",
			expectedFailureKind: "http_503",
			expectedHttpStatus: 503,
			expectStopBatch: false
		},
		{
			name: "504 网关超时",
			response: makeHttpResponse({ error: { code: 504, message: SENSITIVE_MARKER } }, 504),
			expectedCode: "api_error",
			expectedFailureKind: "http_504",
			expectedHttpStatus: 504,
			expectStopBatch: false
		},
		{
			name: "网络错误无敏感回显",
			response: new Error(`ECONNRESET ${SENSITIVE_MARKER} ${SYNTHETIC_API_KEY} ?key=leak`),
			expectedCode: "network_error",
			expectedFailureKind: "network",
			expectStopBatch: false
		}
	];

	for (const item of cases) {
		resetRequests();
		const events: unknown[] = [];
		queueResponse(item.response);
		let caught: unknown;
		try {
			await provider.transcribe({
				audioFile,
				assertGeminiCurrent: async () => undefined,
				diagnostics: { event: (...event) => events.push(event) }
			});
		} catch (error) {
			caught = error;
		}
		assert.ok(caught instanceof TranscriptionError, `${item.name}: 必须抛出 TranscriptionError`);
		assert.equal(caught.code, item.expectedCode, item.name);
		assert.equal(caught.httpStatus, item.expectedHttpStatus, `${item.name}: httpStatus`);
		assert.equal(caught.googleDetails?.failureKind, item.expectedFailureKind, `${item.name}: failureKind`);
		assert.equal(caught.googleDetails?.completedSegments, 0, `${item.name}: 无已完成段时必须为 0`);
		assert.equal(caught.googleDetails?.retryAttempts, 0, `${item.name}: 未重试时 retryAttempts 为 0`);
		assert.equal(caught.message.includes("已保留已完成"), false, `${item.name}: completedSegments=0 绝不可误报保留已完成`);
		assert.equal(
			isControlledGoogleTranscribeErrorMessage(caught.message),
			true,
			`${item.name}: 必须严格使用受控错误文案，实际为: ${caught.message}`
		);
		assert.equal(caught.stopBatch === true, item.expectStopBatch, `${item.name}: stopBatch 标记核对`);
		assert.equal(
			shouldStopBatchOnTranscriptionError("google-transcribe", caught),
			item.expectStopBatch,
			`${item.name}: shouldStopBatchOnTranscriptionError 对 google-transcribe`
		);
		assert.equal(
			shouldStopBatchOnTranscriptionError("aliyun-bailian", caught),
			false,
			`${item.name}: 绝不影响其他 Provider 的批量策略`
		);
		assert.equal(requests.length, 1, `${item.name}: 未授权或非 503 场景禁止自动重试，仅允许 1 次请求`);
		assertNoLeak([caught.message, caught.googleDetails, caught.traceId, events]);
	}

	// 200 和 502 返回损坏非 JSON 时不泄漏底层 SyntaxError 原文，且 200 精确归类 response_json_invalid 并带确认 HTTP 状态
	for (const [status, expectedCode, expectedFailureKind] of [
		[200, "invalid_response", "response_json_invalid"],
		[502, "api_error", "http_502"]
	] as const) {
		resetRequests();
		const malformed = makeHttpResponse(undefined, status, { "x-request-id": "req-bad-json" }, SENSITIVE_MARKER);
		Object.defineProperty(malformed, "json", {
			get() {
				throw new Error(`Unexpected token ${SENSITIVE_MARKER} ${SYNTHETIC_API_KEY}`);
			}
		});
		queueResponse(malformed);
		await assert.rejects(
			provider.transcribe({ audioFile, assertGeminiCurrent: async () => undefined }),
			(error: unknown) => {
				assert.ok(error instanceof TranscriptionError);
				assert.equal(error.code, expectedCode);
				assert.equal(error.httpStatus, status);
				assert.equal(error.googleDetails?.httpStatus, status);
				assert.equal(error.googleDetails?.failureKind, expectedFailureKind);
				assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true);
				assertNoLeak([error.message, error.googleDetails]);
				return true;
			}
		);
	}

	// 验证纯协议分类函数直接测试 403 普通权限 vs 403 FREE_TIER_VERIFICATION_REQUIRED，以及 400 API_KEY_INVALID 不捏造 401/403、415 专路径隔离
	const plain403 = classifyGoogleTranscribeHttpError(403, { error: { status: "PERMISSION_DENIED", message: SENSITIVE_MARKER } }, "");
	assert.equal(plain403.code, "authentication_failed");
	assert.equal(plain403.googleDetails?.failureKind, "http_403");
	assert.equal(plain403.stopBatch, undefined);
	assertNoLeak(plain403.message);

	const apiKey400 = classifyGoogleTranscribeHttpError(
		400,
		{ error: { code: 400, status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } },
		""
	);
	assert.equal(apiKey400.code, "authentication_failed");
	assert.equal(apiKey400.httpStatus, 400);
	assert.equal(apiKey400.googleDetails?.failureKind, "authentication_failed");
	assert.equal(apiKey400.message.includes("HTTP 401"), false, "无 401 依据时绝不可凭空生成 HTTP 401");
	assert.equal(apiKey400.message.includes("HTTP 403"), false, "无 403 依据时绝不可凭空生成 HTTP 403");

	// Google HTTP 415 严格走 Google 专用分类，不依赖共享 classifyHttpTranscriptionError
	const google415 = classifyGoogleTranscribeHttpError(415, { error: { message: SENSITIVE_MARKER } }, "");
	assert.equal(google415.code, "unsupported_format");
	assert.equal(google415.httpStatus, 415);
	assert.equal(google415.googleDetails?.failureKind, "http_415");
	assert.equal(classifyHttpTranscriptionError(415, "Unsupported Media Type"), "api_error");
});

test("G2/Timeout & Cancel: 超时与取消立即丢弃迟到响应，不再发送后续分段", async () => {
	const m4aBytes = createSyntheticM4a(15);
	const audioFile = createAudioFile({ extension: "m4a", size: m4aBytes.byteLength });

	// 1. 超时后迟到响应彻底丢弃
	const timeoutProvider = new GeminiTranscribeProvider(
		createMockApp(m4aBytes),
		createConfig(),
		SYNTHETIC_API_KEY,
		{ requestTimeoutMs: 25 }
	);
	let settleLate: ((value: RequestUrlResponse) => void) | undefined;
	queueResponse(() => new Promise<RequestUrlResponse>((resolve) => { settleLate = resolve; }));
	const timeoutEvents: unknown[][] = [];
	await assert.rejects(
		timeoutProvider.transcribe({
			audioFile,
			assertGeminiCurrent: async () => undefined,
			diagnostics: { event: (...event) => timeoutEvents.push(event) }
		}),
		(error: unknown) =>
			error instanceof TranscriptionError &&
			error.code === "network_error" &&
			error.googleDetails?.failureKind === "timeout" &&
			error.message.includes("超时") &&
			error.message.includes("不保证可撤销")
	);
	assert.ok(settleLate);
	settleLate!(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{ audioTranscription: { text: "迟到正文不应写入", speakerLabel: "spk:0" } }
			])
		)
	);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(
		timeoutEvents.some((event) => event[1] === "google-transcribe-request-finished"),
		false,
		"超时后的迟到响应不得触发 finished 事件"
	);

	// 2. 多段任务中第 1 段等待时被取消：立即中止，迟到响应丢弃，第 2 段 0 次请求
	resetRequests();
	const controller = new AbortController();
	const chunk1: WavAudioSegment = {
		index: 1,
		total: 2,
		startSeconds: 0,
		endSeconds: 300,
		audioBuffer: createSyntheticPcmWav(1),
		mimeType: "audio/wav"
	};
	const chunk2: WavAudioSegment = {
		index: 2,
		total: 2,
		startSeconds: 300,
		endSeconds: 600,
		audioBuffer: createSyntheticPcmWav(1),
		mimeType: "audio/wav"
	};
	const cancelProvider = new GeminiTranscribeProvider(
		createMockApp(createSyntheticM4a(1500)),
		createConfig(),
		SYNTHETIC_API_KEY,
		{ createSegments: async () => [chunk1, chunk2] }
	);
	let settleCancelled: ((value: RequestUrlResponse) => void) | undefined;
	queueResponse(() => {
		const promise = new Promise<RequestUrlResponse>((resolve) => { settleCancelled = resolve; });
		queueMicrotask(() => controller.abort());
		return promise;
	});
	const cancelEvents: unknown[][] = [];
	await assert.rejects(
		cancelProvider.transcribe({
			audioFile: createAudioFile({ extension: "m4a", size: 2048 }),
			signal: controller.signal,
			assertGeminiCurrent: async () => undefined,
			diagnostics: { event: (...event) => cancelEvents.push(event) }
		}),
		(error: unknown) => error instanceof TranscriptionError && error.code === "cancelled"
	);
	assert.equal(requests.length, 1, "取消后绝不再发送第 2 段");
	assert.equal(chunk1.audioBuffer.byteLength, 0, "取消后应立即释放分段缓存");
	assert.equal(chunk2.audioBuffer.byteLength, 0, "取消后应立即释放未发送分段缓存");
	settleCancelled?.(makeHttpResponse(makeGeminiSuccessJson([{ text: "迟到取消响应" }])));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(
		cancelEvents.some((event) => event[1] === "google-transcribe-request-finished"),
		false
	);
});

test("G3/Parsing: 双字段去重、多 part 普通话与英文标点、spk:0..7、无标记与混合标签不漏句不丢有效时间", () => {
	// 1. 双字段去重 + 回落 part.text + 普通话/英文标点/中英混排
	const bilingual = parseGeminiGenerateContentResponse(
		makeGeminiSuccessJson([
			{
				text: "大家好，今天核对 Gemini Transcribe 1 接入方案。",
				audioTranscription: {
					text: "大家好，今天核对 Gemini Transcribe 1 接入方案。",
					speakerLabel: "spk:0",
					words: [
						{ word: "大家好，", startOffset: "0.100s", endOffset: "0.700s" },
						{ word: "今天核对", startOffset: "0.750s", endOffset: "1.400s" }
					]
				}
			},
			{
				// audioTranscription 缺 text，回落同 part.text 一次
				text: "Hello, let's check API latency.",
				audioTranscription: {
					speakerLabel: "spk:1",
					words: [
						{ word: "Hello,", startOffset: "1.8s", endOffset: "2.2s" },
						{ word: "latency.", startOffset: "2.3s", endOffset: "3.1s" }
					]
				}
			},
			{
				text: "Sounds good!",
				audioTranscription: {
					text: "Sounds good!",
					speakerLabel: "spk:2",
					words: [
						{ word: "Sounds", startOffset: "3.5s", endOffset: "3.9s" },
						{ word: "good!", startOffset: "4.0s", endOffset: "4.5s" }
					]
				}
			}
		]),
		{ segmentDurationSeconds: 10 }
	);
	assert.equal(
		bilingual.text,
		"大家好，今天核对 Gemini Transcribe 1 接入方案。Hello, let's check API latency. Sounds good!"
	);
	assert.equal(bilingual.utterances?.length, 3);
	assert.equal(bilingual.qualityWarnings.length, 0);
	assert.equal(bilingual.utterances?.[0].startSeconds, 0.1);
	assert.equal(bilingual.utterances?.[0].endSeconds, 1.4);

	// 2. 覆盖全部 8 位匿名发言人 spk:0 ~ spk:7
	const eightSpeakerParts = Array.from({ length: 8 }, (_, idx) => ({
		text: `发言内容 ${idx + 1}。`,
		audioTranscription: {
			text: `发言内容 ${idx + 1}。`,
			speakerLabel: `spk:${idx}`,
			words: [{ word: `发言内容${idx + 1}`, startOffset: `${idx * 2}s`, endOffset: `${idx * 2 + 1.5}s` }]
		}
	}));
	const eightResult = parseGeminiGenerateContentResponse(makeGeminiSuccessJson(eightSpeakerParts), {
		segmentDurationSeconds: 30
	});
	assert.deepEqual(
		eightResult.utterances?.map((u) => u.speakerId),
		["spk:0", "spk:1", "spk:2", "spk:3", "spk:4", "spk:5", "spk:6", "spk:7"]
	);
	assert.equal(eightResult.qualityWarnings.length, 0);

	// 3. 完全无标记片段 -> 保留全文，不杜撰发言人和时间，附带提示
	const plainOnly = parseGeminiGenerateContentResponse(
		makeGeminiSuccessJson([{ text: "第一句无标记。" }, { text: "第二句也无标记。" }]),
		{ segmentDurationSeconds: 20 }
	);
	assert.equal(plainOnly.text, "第一句无标记。第二句也无标记。");
	assert.equal(plainOnly.utterances, undefined);
	assert.ok(plainOnly.qualityWarnings.length >= 1);

	// 4. 混合标签 / 半结构化：同时存在 (有标签+有时间)、(缺标签+有时间)、(缺标签+缺时间)、(有标签+缺时间)、(超范围 spk:8 + 有时间)
	//    必须 100% 保留所有句子与全部有效时间，且不杜撰发言人编号！
	const mixed = parseGeminiGenerateContentResponse(
		makeGeminiSuccessJson([
			{
				audioTranscription: {
					text: "第一句有标签有时间。",
					speakerLabel: "spk:0",
					words: [{ word: "第一句有标签有时间。", startOffset: "0.5s", endOffset: "2.0s" }]
				}
			},
			{
				audioTranscription: {
					text: "第二句缺标签但有时间。",
					words: [{ word: "第二句缺标签但有时间。", startOffset: "2.5s", endOffset: "5.0s" }]
				}
			},
			{
				text: "第三句无标签无时间。"
			},
			{
				audioTranscription: {
					text: "第四句有标签缺时间。",
					speakerLabel: "spk:1"
				}
			},
			{
				audioTranscription: {
					text: "第五句超范围标签但有时间。",
					speakerLabel: "spk:8",
					words: [{ word: "第五句超范围标签但有时间。", startOffset: "6.0s", endOffset: "8.5s" }]
				}
			}
		]),
		{ segmentOffsetSeconds: 100, segmentDurationSeconds: 20 }
	);
	assert.equal(mixed.utterances?.length, 5, "混合标签场景必须 100% 保留全部 5 句");
	assert.equal(mixed.utterances?.[0].speakerId, "spk:0");
	assert.equal(mixed.utterances?.[0].startSeconds, 100.5);
	assert.equal(mixed.utterances?.[0].endSeconds, 102);

	assert.equal(mixed.utterances?.[1].speakerId, "", "缺标签句不得杜撰说话人编号");
	assert.equal(mixed.utterances?.[1].text, "第二句缺标签但有时间。");
	assert.equal(mixed.utterances?.[1].startSeconds, 102.5, "缺标签句的有效时间必须保留且偏移一次");
	assert.equal(mixed.utterances?.[1].endSeconds, 105);

	assert.equal(mixed.utterances?.[2].speakerId, "");
	assert.equal(mixed.utterances?.[2].text, "第三句无标签无时间。");
	assert.equal(mixed.utterances?.[2].startSeconds, undefined, "缺时间句不得杜撰时间");
	assert.equal(mixed.utterances?.[2].endSeconds, undefined);

	assert.equal(mixed.utterances?.[3].speakerId, "spk:1");
	assert.equal(mixed.utterances?.[3].startSeconds, undefined);

	assert.equal(mixed.utterances?.[4].speakerId, "", "超范围 spk:8 不得放行或杜撰");
	assert.equal(mixed.utterances?.[4].startSeconds, 106);
	assert.equal(mixed.utterances?.[4].endSeconds, 108.5);
	assert.ok(mixed.qualityWarnings.length >= 3, "同段混合非法说话人、缺失说话人与缺时间时均须完整上报");
	assert.deepEqual(
		mixed.googleQuality?.warnings,
		["word_timestamps_missing", "speaker_labels_missing", "speaker_labels_invalid"]
	);

	// 端到端核验模板渲染 + 校验 + 检查点持久化：所有文字与有效时间 100% 保留，未杜撰发言人编号
	const renderedZh = renderTranscriptionUtterances(
		mixed.utterances!,
		"zh",
		"speaker-with-time",
		GOOGLE_TRANSCRIBE_PROVIDER_ID
	);
	assert.equal(renderedZh.includes("第一句有标签有时间。"), true);
	assert.equal(renderedZh.includes("第二句缺标签但有时间。"), true);
	assert.equal(renderedZh.includes("第三句无标签无时间。"), true);
	assert.equal(renderedZh.includes("第四句有标签缺时间。"), true);
	assert.equal(renderedZh.includes("第五句超范围标签但有时间。"), true);
	assert.equal(renderedZh.includes("说话人未识别（01:43-01:45）"), true, "缺标签句必须保留其全局有效时间");
	assert.equal(renderedZh.includes("说话人未识别（01:46-01:49）"), true, "超范围标签句必须保留有效时间且不编造编号");
	assert.equal(renderedZh.includes("发言人 3"), false, "仅 spk:0/spk:1 两名有效发言人，严禁把未识别项杜撰为发言人 3");

	const renderedEn = renderTranscriptionUtterances(
		mixed.utterances!,
		"en",
		"speaker-with-time",
		GOOGLE_TRANSCRIBE_PROVIDER_ID
	);
	assert.equal(renderedEn.includes("Unidentified speaker (01:43-01:45)"), true);
	assert.equal(renderedEn.includes("Speaker 3"), false);

	// 校验多段混合标签与检查点往返：不扁平化、按段重置发言人、不丢无标签正文与时间
	const mixedAudioFile = createAudioFile({ extension: "m4a", size: 2048 });
	const mixedSegment: TranscriptionSegment = {
		index: 1,
		total: 2,
		startSeconds: 0,
		endSeconds: 120,
		text: mixed.text,
		utterances: mixed.utterances
	};
	const identity = createTranscriptionCheckpointIdentity(mixedAudioFile, createConfig());
	const checkpointContent = renderTranscriptionCheckpoint(createTranscriptionCheckpoint(identity, [mixedSegment]));
	const restored = readResumableTranscriptionSegments(checkpointContent, identity);
	assert.equal(restored.length, 1);
	assert.equal(restored[0].utterances?.length, 5);
	assert.equal(restored[0].utterances?.[1].speakerId, "");
	assert.equal(restored[0].utterances?.[1].startSeconds, 102.5);

	const segmentMarkdown = renderTranscriptionSegments(
		[
			mixedSegment,
			{
				index: 2,
				total: 2,
				startSeconds: 120,
				endSeconds: 240,
				text: "第二段独立编号。",
				utterances: [{ speakerId: "spk:0", text: "第二段独立编号。", startSeconds: 121, endSeconds: 125 }]
			}
		],
		"zh",
		"speaker-with-time",
		GOOGLE_TRANSCRIBE_PROVIDER_ID
	);
	assert.equal(segmentMarkdown.includes("说话人未识别（01:43-01:45）"), true);
	assert.equal(segmentMarkdown.includes("第二段独立编号。"), true);
});

test("G3/Validation: 安全红线严格精确拦截且不臆造 HTTP 状态，STOP 有效正文遇局部词级时间异常保全正文并剥离不可信时间", () => {
	// 1. 不可接纳响应仍必须严格拦截，并精确校验受控子码、白名单原因与无 httpStatus 臆造
	const rejectedPayloads: Array<{
		name: string;
		payload: unknown;
		duration?: number;
		expectedFailureKind: string;
		expectedFinishReason?: string;
		expectedBlockReason?: string;
		expectedCandidateCount?: number;
	}> = [
		{ name: "null 响应", payload: null, expectedFailureKind: "response_structure_invalid" },
		{ name: "顶层含 error", payload: { error: { message: SENSITIVE_MARKER } }, expectedFailureKind: "response_structure_invalid" },
		{
			name: "promptFeedback 屏蔽",
			payload: { promptFeedback: { blockReason: "SAFETY" }, candidates: [] },
			expectedFailureKind: "response_blocked",
			expectedBlockReason: "SAFETY"
		},
		{
			name: "空候选数组",
			payload: { candidates: [] },
			expectedFailureKind: "response_structure_invalid",
			expectedCandidateCount: 0
		},
		{
			name: "多候选异常",
			payload: {
				candidates: [
					{ finishReason: "STOP", content: { parts: [{ text: SENSITIVE_MARKER }] } },
					{ finishReason: "STOP", content: { parts: [{ text: "候选二" }] } }
				]
			},
			expectedFailureKind: "response_structure_invalid",
			expectedCandidateCount: 2
		},
		{
			name: "截断 MAX_TOKENS",
			payload: {
				candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: SENSITIVE_MARKER }] } }]
			},
			expectedFailureKind: "response_truncated",
			expectedFinishReason: "MAX_TOKENS"
		},
		{
			name: "被屏蔽 SAFETY",
			payload: {
				candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: SENSITIVE_MARKER }] } }]
			},
			expectedFailureKind: "response_blocked",
			expectedFinishReason: "SAFETY"
		},
		{
			name: "缺失 finishReason",
			payload: {
				candidates: [{ content: { parts: [{ text: SENSITIVE_MARKER }] } }]
			},
			expectedFailureKind: "response_incomplete",
			expectedFinishReason: "MISSING"
		},
		{
			name: "空正文",
			payload: makeGeminiSuccessJson([{ text: "   \n  " }]),
			expectedFailureKind: "response_empty"
		}
	];

	for (const item of rejectedPayloads) {
		assert.throws(
			() => parseGeminiGenerateContentResponse(item.payload, { segmentDurationSeconds: item.duration }),
			(error: unknown) => {
				assert.ok(error instanceof TranscriptionError, item.name);
				assert.equal(error.code, "invalid_response", item.name);
				assert.equal(error.httpStatus, undefined, `${item.name}: 未传 httpStatus 时绝不臆造 HTTP 状态`);
				assert.equal(error.googleDetails?.httpStatus, undefined, item.name);
				assert.equal(error.googleDetails?.failureKind, item.expectedFailureKind, `${item.name}: failureKind`);
				if (item.expectedFinishReason !== undefined) {
					assert.equal(error.googleDetails?.finishReason, item.expectedFinishReason, `${item.name}: finishReason`);
				}
				if (item.expectedBlockReason !== undefined) {
					assert.equal(error.googleDetails?.blockReason, item.expectedBlockReason, `${item.name}: blockReason`);
				}
				if (item.expectedCandidateCount !== undefined) {
					assert.equal(error.googleDetails?.candidateCount, item.expectedCandidateCount, `${item.name}: candidateCount`);
				}
				assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true, item.name);
				assertNoLeak([error.message, error.googleDetails]);
				return true;
			},
			item.name
		);
	}

	// 2. 原先误拒的 STOP 有效正文 + 局部词级/跨 part 时间异常：升级为更强断言（正文保全 + 说话人保全 + 不可信时间剥离 + 受控告警 + 脱敏 + 校验通过）
	const degradedTimingPayloads: Array<{
		name: string;
		payload: unknown;
		duration?: number;
		expectedText: string;
		expectedUtteranceCount: number;
		expectedKeptStartAtZero?: number;
		expectedDegradedIndex: number;
	}> = [
		{
			name: "词级乱序/前移（同 part 内）",
			payload: makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: SENSITIVE_MARKER,
						speakerLabel: "spk:0",
						words: [
							{ word: "前", startOffset: "5.0s", endOffset: "5.5s" },
							{ word: "后", startOffset: "4.0s", endOffset: "4.5s" }
						]
					}
				}
			]),
			duration: 20,
			expectedText: SENSITIVE_MARKER,
			expectedUtteranceCount: 1,
			expectedDegradedIndex: 0
		},
		{
			name: "词级乱序/前移（跨 part 句起点回退）",
			payload: makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "第一句",
						speakerLabel: "spk:0",
						words: [{ word: "第一句", startOffset: "8.0s", endOffset: "9.0s" }]
					}
				},
				{
					audioTranscription: {
						text: "第二句",
						speakerLabel: "spk:1",
						words: [{ word: "第二句", startOffset: "6.0s", endOffset: "7.0s" }]
					}
				}
			]),
			duration: 20,
			expectedText: "第一句第二句",
			expectedUtteranceCount: 2,
			expectedKeptStartAtZero: 8.0,
			expectedDegradedIndex: 1
		},
		{
			name: "endOffset < startOffset",
			payload: makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "反转时间",
						speakerLabel: "spk:0",
						words: [{ word: "反转", startOffset: "3.0s", endOffset: "2.0s" }]
					}
				}
			]),
			duration: 20,
			expectedText: "反转时间",
			expectedUtteranceCount: 1,
			expectedDegradedIndex: 0
		},
		{
			name: "负值时间",
			payload: makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "负时间",
						speakerLabel: "spk:0",
						words: [{ word: "负", startOffset: "-1.0s", endOffset: "1.0s" }]
					}
				}
			]),
			duration: 20,
			expectedText: "负时间",
			expectedUtteranceCount: 1,
			expectedDegradedIndex: 0
		},
		{
			name: "NaN 时间",
			payload: makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "NaN",
						speakerLabel: "spk:0",
						words: [{ word: "x", startOffset: "NaNs", endOffset: "1.0s" }]
					}
				}
			]),
			duration: 20,
			expectedText: "NaN",
			expectedUtteranceCount: 1,
			expectedDegradedIndex: 0
		},
		{
			name: "Infinity 时间",
			payload: makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "Inf",
						speakerLabel: "spk:0",
						words: [{ word: "x", startOffset: "0s", endOffset: "Infinitys" }]
					}
				}
			]),
			duration: 20,
			expectedText: "Inf",
			expectedUtteranceCount: 1,
			expectedDegradedIndex: 0
		},
		{
			name: "半残时间（仅 startOffset 缺 endOffset）",
			payload: makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "缺结束",
						speakerLabel: "spk:0",
						words: [{ word: "x", startOffset: "1.0s" }]
					}
				}
			]),
			duration: 20,
			expectedText: "缺结束",
			expectedUtteranceCount: 1,
			expectedDegradedIndex: 0
		},
		{
			name: "超出本段时长上限",
			payload: makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "越界时间",
						speakerLabel: "spk:0",
						words: [{ word: "越界", startOffset: "0s", endOffset: "15.0s" }]
					}
				}
			]),
			duration: 10,
			expectedText: "越界时间",
			expectedUtteranceCount: 1,
			expectedDegradedIndex: 0
		},
		{
			name: "超出 900s 硬限",
			payload: makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "超 15 分钟",
						speakerLabel: "spk:0",
						words: [{ word: "超限", startOffset: "899s", endOffset: "905s" }]
					}
				}
			]),
			expectedText: "超 15 分钟",
			expectedUtteranceCount: 1,
			expectedDegradedIndex: 0
		}
	];

	for (const item of degradedTimingPayloads) {
		const parsed = parseGeminiGenerateContentResponse(item.payload, { segmentDurationSeconds: item.duration });
		assert.equal(parsed.text, item.expectedText, `${item.name}: 正文与原文顺序必须完整保全`);
		assert.equal(parsed.utterances?.length, item.expectedUtteranceCount, `${item.name}: 句子数量不变`);
		assert.equal(parsed.utterances?.[0].speakerId, "spk:0", `${item.name}: 合规匿名说话人保留`);
		if (item.expectedKeptStartAtZero !== undefined) {
			assert.equal(parsed.utterances?.[0].startSeconds, item.expectedKeptStartAtZero, `${item.name}: 合规句时间保留`);
		}
		const degraded = parsed.utterances?.[item.expectedDegradedIndex];
		assert.equal(degraded?.startSeconds, undefined, `${item.name}: 异常句不可信 startSeconds 必须剥离`);
		assert.equal(degraded?.endSeconds, undefined, `${item.name}: 异常句不可信 endSeconds 必须剥离`);
		assert.equal(degraded?.words, undefined, `${item.name}: 异常句不可信 words 必须剥离`);
		assert.ok(parsed.googleQuality?.warnings.includes("word_timestamps_degraded"), `${item.name}: 产出受控枚举告警`);
		assert.ok(parsed.qualityWarnings.length >= 1, `${item.name}: 产出受控质量警告`);
		// 即便正文含敏感标记，质量警告与结构化摘要也绝不可回显正文或服务端字符串
		assertNoLeak([parsed.qualityWarnings, parsed.googleQuality]);
		assert.deepEqual(
			validateResult(
				{
					provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
					model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
					text: parsed.text,
					utterances: parsed.utterances,
					qualityWarnings: parsed.qualityWarnings
				},
				item.duration
			),
			parsed.qualityWarnings,
			`${item.name}: 剥离不可信时间后必须通过校验层`
		);
	}
});

test("G4/Segmentation: 900s 临界直传一次、超 900s 分段、尾段合并强拆 <= 900s、未知时长与解码失败", async () => {
	// 1. 恰好 900 秒临界短音频 -> 仅直传 1 次
	const m4a900 = createSyntheticM4a(900);
	const audio900 = createAudioFile({ extension: "m4a", size: m4a900.byteLength });
	const provider900 = createTranscriptionProvider(createMockApp(m4a900), createConfig(), SYNTHETIC_API_KEY);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "临界 900 秒直传成功。",
						speakerLabel: "spk:0",
						words: [{ word: "临界900秒", startOffset: "0s", endOffset: "899.5s" }]
					}
				}
			])
		)
	);
	const res900 = await provider900.transcribe({
		audioFile: audio900,
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(requests.length, 1, "900 秒临界应直传 1 次");
	assert.equal(res900.segments, undefined);
	assert.equal(res900.utterances?.length, 1);

	// 2. 尾段合并超 360s（模拟 audio-segmenter 合并出 420s 尾段）-> 必须强制二次切分，任何分段 <= 360s 且 JSON < 16 MB
	const seg1Wav = createSyntheticPcmWav(10);
	const oversizedTailChunk: WavAudioSegment = {
		index: 2,
		total: 2,
		startSeconds: 300,
		endSeconds: 720,
		audioBuffer: createSyntheticPcmWav(10),
		mimeType: "audio/wav"
	};
	const enforced = enforceGeminiChunkLimits(
		[
			{ index: 1, total: 2, startSeconds: 0, endSeconds: 300, audioBuffer: seg1Wav, mimeType: "audio/wav" },
			oversizedTailChunk
		],
		{ language: "zh" }
	);
	assert.equal(enforced.length, 3, "420s 合并尾段必须被二次拆分为两段，总计 3 段");
	assert.equal(oversizedTailChunk.audioBuffer.byteLength, 0, "被二次拆分的原超限尾段缓存必须立即释放");
	let expectedStart = 0;
	for (const [i, chunk] of enforced.entries()) {
		assert.equal(chunk.index, i + 1);
		assert.equal(chunk.total, 3);
		assert.ok(Math.abs(chunk.startSeconds - expectedStart) <= 0.001, "分段必须连续无缺口");
		assert.ok(
			chunk.endSeconds - chunk.startSeconds <= GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
			"本地切段每段严格 <= 360s"
		);
		assert.ok(
			estimateGeminiRequestJsonBytes(chunk.audioBuffer.byteLength, chunk.mimeType, "zh") <
				GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
			"本地切段每段 JSON 严格 < 16 MB"
		);
		expectedStart = chunk.endSeconds;
	}
	assert.equal(expectedStart, 720);

	// 3. 未知时长 -> 强制进入本地解码；若解码后仅 1 段（<= 360s），仅发 1 次 audio/wav 请求
	resetRequests();
	const unknownAudio = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
	let receivedSegmentOptions: { targetSegmentSeconds?: number; minSegmentSeconds?: number } | undefined;
	const unknownProvider = new GeminiTranscribeProvider(
		createMockApp(unknownAudio),
		createConfig(),
		SYNTHETIC_API_KEY,
		{
			probeDuration: async () => undefined,
			createSegments: async (_buf, opts) => {
				receivedSegmentOptions = opts;
				return [
					{
						index: 1,
						total: 1,
						startSeconds: 0,
						endSeconds: 120,
						audioBuffer: createSyntheticPcmWav(1),
						mimeType: "audio/wav"
					}
				];
			}
		}
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "未知时长经本地转 WAV 完成。",
						speakerLabel: "spk:0",
						words: [{ word: "完成", startOffset: "0s", endOffset: "2s" }]
					}
				}
			])
		)
	);
	const unknownRes = await unknownProvider.transcribe({
		audioFile: createAudioFile({ extension: "mp3", size: unknownAudio.byteLength }),
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(receivedSegmentOptions?.targetSegmentSeconds, GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS);
	assert.equal(receivedSegmentOptions?.targetSegmentSeconds, 300);
	assert.equal(requests.length, 1);
	assert.equal(JSON.parse(String(requests[0].body)).contents[0].parts[0].inlineData.mimeType, "audio/wav");
	assert.equal(unknownRes.segments, undefined);

	// 4. 本地解码失败 -> 提示转换后再试，0 次请求
	resetRequests();
	const brokenProvider = new GeminiTranscribeProvider(
		createMockApp(unknownAudio),
		createConfig(),
		SYNTHETIC_API_KEY,
		{
			probeDuration: async () => undefined,
			createSegments: async () => {
				throw new Error(`decodeAudioData failed: ${SENSITIVE_MARKER}`);
			}
		}
	);
	await assert.rejects(
		brokenProvider.transcribe({
			audioFile: createAudioFile({ extension: "mp3", size: unknownAudio.byteLength }),
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) => {
			assert.ok(error instanceof TranscriptionError);
			assert.equal(error.code, "audio_decode_error");
			assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true);
			assertNoLeak(error.message);
			return true;
		}
	);
	assert.equal(requests.length, 0);
});

test("G4/100MB: JSON 编码体积严格低于 100 MB 硬限，超限直传回落分段或拒发", async () => {
	// 75,000,000 字节经 Base64 后为 100,000,000 字节，含 JSON 必 >= 100,000,000 字节
	const over100MbEstimate = estimateGeminiRequestJsonBytes(75_000_000, "audio/wav", "zh");
	assert.ok(over100MbEstimate >= GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES);

	// 直接请求构造遇超限立即拒绝
	assert.throws(
		() =>
			buildGeminiGenerateContentRequest({
				apiKey: SYNTHETIC_API_KEY,
				audioBuffer: new ArrayBuffer(1024),
				mimeType: "audio/wav",
				language: "auto",
				maxRequestJsonBytes: 512
			}),
		(error: unknown) => error instanceof TranscriptionError && error.code === "file_too_large"
	);

	// 无法继续拆分的超限分段（非 WAV / 拆分失败）必须拒绝且 0 次 POST
	const nonWavOverLimit = new ArrayBuffer(2048);
	const provider = new GeminiTranscribeProvider(
		createMockApp(nonWavOverLimit),
		createConfig(),
		SYNTHETIC_API_KEY,
		{
			probeDuration: async () => 60,
			maxRequestJsonBytes: 1000,
			createSegments: async () => [
				{
					index: 1,
					total: 1,
					startSeconds: 0,
					endSeconds: 60,
					audioBuffer: new ArrayBuffer(2048), // 非 PCM WAV，无法 splitWavAudioSegment
					mimeType: "audio/wav"
				}
			]
		}
	);
	await assert.rejects(
		provider.transcribe({
			audioFile: createAudioFile({ extension: "wav", size: 2048 }),
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) => error instanceof TranscriptionError && error.code === "file_too_large"
	);
	assert.equal(requests.length, 0);
});

test("G4/Multi-segment & Resume: 分段不扁平化、时间只偏移一次、释放缓存、第 2 段 429 保留前缀与身份校验", async () => {
	const audioFile = createAudioFile({ extension: "m4a", size: 4096, mtime: 1_700_000_123_000 });
	const makeChunks = (): WavAudioSegment[] => [
		{
			index: 1,
			total: 2,
			startSeconds: 0,
			endSeconds: 300,
			audioBuffer: createSyntheticPcmWav(1),
			mimeType: "audio/wav"
		},
		{
			index: 2,
			total: 2,
			startSeconds: 300,
			endSeconds: 600,
			audioBuffer: createSyntheticPcmWav(1),
			mimeType: "audio/wav"
		}
	];

	// 1. 首次运行：第 1 段成功，第 2 段触发 429 -> 立即停止，保留第 1 段前缀并释放全部 chunk buffer
	const firstRunChunks = makeChunks();
	const provider1 = new GeminiTranscribeProvider(
		createMockApp(createSyntheticM4a(600)),
		createConfig({ language: "zh" }),
		SYNTHETIC_API_KEY,
		{
			probeDuration: async () => 1200,
			createSegments: async () => firstRunChunks
		}
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "第一段甲说。",
						speakerLabel: "spk:0",
						words: [{ word: "第一段甲说。", startOffset: "1.5s", endOffset: "4.0s" }]
					}
				}
			]),
			200,
			{ "x-request-id": "req-seg-1" }
		)
	);
	queueResponse(
		makeHttpResponse(
			{ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: `rate limit ${SENSITIVE_MARKER}` } },
			429
		)
	);

	const progressEvents: TranscriptionProgress[] = [];
	let savedSegments: TranscriptionSegment[] = [];
	await assert.rejects(
		provider1.transcribe({
			audioFile,
			language: "zh",
			assertGeminiCurrent: async () => undefined,
			onProgress: (p) => {
				progressEvents.push(p);
				if (p.type === "segment-completed") {
					savedSegments = p.segments;
				}
			}
		}),
		(error: unknown) => {
			assert.ok(error instanceof TranscriptionError);
			assert.equal(error.code, "rate_limited");
			assert.equal(error.stopBatch, true);
			assert.equal(error.googleDetails?.completedSegments, 1);
			assert.equal(error.googleDetails?.segmentIndex, 2);
			assert.equal(error.googleDetails?.totalSegments, 2);
			assert.equal(error.message.includes("已保留已完成分段（1/2）"), true);
			assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true, "分段包装错误必须通过受控消息校验");
			assertNoLeak(error.message);
			return true;
		}
	);
	assert.equal(requests.length, 2, "第 2 段 429 应立即停止，无重试");
	assert.equal(savedSegments.length, 1, "第 1 段成功前缀必须保留");
	assert.equal(firstRunChunks[0].audioBuffer.byteLength, 0, "第 1 段完成后缓存已释放");
	assert.equal(firstRunChunks[1].audioBuffer.byteLength, 0, "第 2 段失败后缓存已释放");
	assert.ok(progressEvents.some((p) => p.type === "long-audio-started" && p.totalSegments === 2));

	// 2. 检查点持久化与身份校验：相同身份可恢复，源文件/语言/模型/地址任一变化均不复用
	const zhConfig = createConfig({ language: "zh" });
	const zhIdentity = createTranscriptionCheckpointIdentity(audioFile, zhConfig);
	const checkpointDoc = renderTranscriptionCheckpoint(createTranscriptionCheckpoint(zhIdentity, savedSegments));

	const matchedResume = readResumableTranscriptionSegments(checkpointDoc, zhIdentity);
	assert.equal(matchedResume.length, 1);

	const changedLanguageIdentity = createTranscriptionCheckpointIdentity(audioFile, createConfig({ language: "en" }));
	assert.deepEqual(readResumableTranscriptionSegments(checkpointDoc, changedLanguageIdentity), []);

	const changedFileIdentity = createTranscriptionCheckpointIdentity(
		createAudioFile({ extension: "m4a", size: 9999, mtime: audioFile.stat.mtime }),
		zhConfig
	);
	assert.deepEqual(readResumableTranscriptionSegments(checkpointDoc, changedFileIdentity), []);

	const changedModelIdentity = createTranscriptionCheckpointIdentity(
		audioFile,
		createConfig({ language: "zh", model: GOOGLE_TRANSCRIBE_35_MODEL_ID })
	);
	assert.deepEqual(readResumableTranscriptionSegments(checkpointDoc, changedModelIdentity), []);

	const changedUrlIdentity = createTranscriptionCheckpointIdentity(
		audioFile,
		createConfig({ language: "zh", baseUrl: "https://other.invalid" })
	);
	assert.deepEqual(readResumableTranscriptionSegments(checkpointDoc, changedUrlIdentity), []);

	// 3. 传入匹配断点续转：跳过第 1 段，仅发送第 2 段；时间仅偏移一次（300 + 1.5 = 301.5），不扁平化顶层 utterances
	resetRequests();
	const secondRunChunks = makeChunks();
	const provider2 = new GeminiTranscribeProvider(
		createMockApp(createSyntheticM4a(600)),
		zhConfig,
		SYNTHETIC_API_KEY,
		{
			probeDuration: async () => 1200,
			createSegments: async () => secondRunChunks
		}
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "第二段重新从 spk:0 编号。",
						speakerLabel: "spk:0",
						words: [{ word: "第二段", startOffset: "1.5s", endOffset: "4.0s" }]
					}
				}
			]),
			200,
			{ "x-request-id": "req-seg-2" }
		)
	);

	const resumedResult = await provider2.transcribe({
		audioFile,
		language: "zh",
		resumeSegments: matchedResume,
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(requests.length, 1, "匹配前缀不得重传第 1 段，仅发第 2 段");
	assert.equal(secondRunChunks[0].audioBuffer.byteLength, 0, "被跳过的第 1 段缓存立即释放");
	assert.equal(secondRunChunks[1].audioBuffer.byteLength, 0, "第 2 段完成后缓存立即释放");

	// 分段不扁平化：顶层 utterances 必须为 undefined
	assert.equal(resumedResult.utterances, undefined, "多段结果严禁把各段 utterances 扁平化到顶层");
	assert.equal(resumedResult.segments?.length, 2);
	assert.equal(resumedResult.segments?.[0].utterances?.[0].startSeconds, 1.5);
	assert.equal(resumedResult.segments?.[0].utterances?.[0].endSeconds, 4.0);
	assert.equal(resumedResult.segments?.[1].utterances?.[0].startSeconds, 301.5, "全局时间必须准确偏移一次");
	assert.equal(resumedResult.segments?.[1].utterances?.[0].endSeconds, 304.0, "全局时间必须准确偏移一次");
	assert.equal(resumedResult.segments?.[1].utterances?.[0].words?.[0].startSeconds, 301.5, "词级时间也仅偏移一次");
	assert.equal(resumedResult.traceId, "req-seg-1, req-seg-2");
	// 验证最终多段结果完整通过 TranscriptValidation
	assert.deepEqual(validateResult(resumedResult, 600), []);
});

test("G4/Regression 1213.637s: 真实诊断样本按 300s/360s/<16MB 切段、首段 503 携带受控元数据且不误报保留已完成", async () => {
	// 1. 核验真实 360s 16kHz mono PCM WAV 内联 JSON 严格小于 16 MB（16,000,000 B）
	const wav360Bytes = 44 + 360 * 16000 * 2; // 11,520,044 B
	const json360Bytes = estimateGeminiRequestJsonBytes(wav360Bytes, "audio/wav", "auto");
	assert.ok(
		json360Bytes < GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
		`360s 16k mono WAV 内联 JSON (${json360Bytes} B) 必须严格低于 16 MB`
	);

	// 2. 即使上游切段返回了类似 0.6.4 的 848.6s 超大首段（WAV 27.15 MB -> JSON 36.2 MB），强拆也必须压回 <=360s & <16 MB
	const oversizedSampleChunks: WavAudioSegment[] = [
		{
			index: 1,
			total: 2,
			startSeconds: 0,
			endSeconds: 848.6,
			audioBuffer: createSyntheticPcmWav(16), // 16s 合法 PCM 用于验证时长维度的多级强拆
			mimeType: "audio/wav"
		},
		{
			index: 2,
			total: 2,
			startSeconds: 848.6,
			endSeconds: 1213.637,
			audioBuffer: createSyntheticPcmWav(16),
			mimeType: "audio/wav"
		}
	];
	const forcedSplit = enforceGeminiChunkLimits(oversizedSampleChunks, { language: "auto" });
	assert.ok(forcedSplit.length >= 6, "848.6s 首段与 365.037s 尾段均须被强拆至 <= 360s");
	let cursor = 0;
	for (const chunk of forcedSplit) {
		assert.ok(Math.abs(chunk.startSeconds - cursor) <= 0.001);
		assert.ok(chunk.endSeconds - chunk.startSeconds <= GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS);
		assert.ok(
			estimateGeminiRequestJsonBytes(chunk.audioBuffer.byteLength, chunk.mimeType, "auto") <
				GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES
		);
		cursor = chunk.endSeconds;
	}
	assert.ok(Math.abs(cursor - 1213.637) <= 0.001);

	// 3. 按体积维度显式强拆：即使时长仅 100s，若单段内联 JSON >= 16 MB（或注入的更小体积上限），也必须强拆
	const sizeConstrained = enforceGeminiChunkLimits(
		[
			{
				index: 1,
				total: 1,
				startSeconds: 0,
				endSeconds: 100,
				audioBuffer: createSyntheticPcmWav(2), // 64,044 B -> JSON ~85,550 B
				mimeType: "audio/wav"
			}
		],
		{ language: "auto", maxRequestJsonBytes: 50_000 }
	);
	assert.equal(sizeConstrained.length, 2, "超单段 JSON 体积上限必须强制二分拆分");
	for (const chunk of sizeConstrained) {
		assert.ok(estimateGeminiRequestJsonBytes(chunk.audioBuffer.byteLength, chunk.mimeType, "auto") < 50_000);
	}

	// 4. 完整复现 1213.637s + auto + 首段 HTTP 503（未同意重试）：传参 300s 软目标，首段 503 立即失败且不误报“保留已完成”
	const sampleM4a = createSyntheticM4a(1213.637);
	let requestedTargetSeconds: number | undefined;
	const fourChunks: WavAudioSegment[] = [
		{ index: 1, total: 4, startSeconds: 0, endSeconds: 300, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
		{ index: 2, total: 4, startSeconds: 300, endSeconds: 600, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
		{ index: 3, total: 4, startSeconds: 600, endSeconds: 900, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
		{ index: 4, total: 4, startSeconds: 900, endSeconds: 1213.637, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }
	];
	const provider = new GeminiTranscribeProvider(
		createMockApp(sampleM4a),
		createConfig({ language: "auto" }),
		SYNTHETIC_API_KEY,
		{
			createSegments: async (_buf, opts) => {
				requestedTargetSeconds = opts?.targetSegmentSeconds;
				return fourChunks;
			}
		}
	);
	queueResponse(
		makeHttpResponse(
			{ error: { code: 503, status: "UNAVAILABLE", message: `backend overloaded ${SENSITIVE_MARKER}` } },
			503,
			{ "x-request-id": "req-503-real-sample", "Retry-After": "15" }
		)
	);
	let caught: unknown;
	try {
		await provider.transcribe({
			audioFile: createAudioFile({ extension: "m4a", size: sampleM4a.byteLength }),
			language: "auto",
			assertGeminiCurrent: async () => undefined
		});
	} catch (error) {
		caught = error;
	}
	assert.equal(requestedTargetSeconds, 300);
	assert.equal(requests.length, 1, "未勾选 503 重试时仅允许 1 次请求");
	assert.ok(caught instanceof TranscriptionError);
	assert.equal(caught.code, "api_error");
	assert.equal(caught.httpStatus, 503);
	assert.equal(caught.traceId, "req-503-real-sample");
	assert.equal(caught.googleDetails?.failureKind, "http_503");
	assert.equal(caught.googleDetails?.model, GOOGLE_TRANSCRIBE_DEFAULT_MODEL);
	assert.equal(caught.googleDetails?.audioDurationSeconds, 1213.637);
	assert.equal(caught.googleDetails?.segmentDurationSeconds, 300);
	assert.equal(caught.googleDetails?.segmentIndex, 1);
	assert.equal(caught.googleDetails?.totalSegments, 4);
	assert.equal(caught.googleDetails?.completedSegments, 0);
	assert.equal(caught.googleDetails?.retryAttempts, 0);
	assert.equal(caught.googleDetails?.maxRetryAttempts, GOOGLE_TRANSCRIBE_503_MAX_RETRIES);
	assert.equal(caught.googleDetails?.retryConsentGranted, false);
	assert.equal(caught.googleDetails?.retryAfterSeconds, 15);
	assert.equal(caught.googleDetails?.suggestedWaitSeconds, 15);
	assert.equal(caught.message.includes("HTTP 503"), true);
	assert.equal(caught.message.includes("分段 1/4"), true);
	assert.equal(caught.message.includes("无已完成分段（0/4）"), true);
	assert.equal(caught.message.includes("已保留已完成"), false, "无成功段时严禁误报保留已完成");
	assert.equal(isControlledGoogleTranscribeErrorMessage(caught.message), true);
	assertNoLeak([caught.message, caught.googleDetails]);

	// 5. 合规短文件对两款模型（890s 均在各模型直传上限内）均保持直传不切段
	for (const model of GOOGLE_TRANSCRIBE_MODELS) {
		resetRequests();
		const m4a890 = createSyntheticM4a(890);
		let segmented = false;
		const shortProvider = new GeminiTranscribeProvider(
			createMockApp(m4a890),
			createConfig({ model }),
			SYNTHETIC_API_KEY,
			{
				createSegments: async () => {
					segmented = true;
					return [];
				}
			}
		);
		queueResponse(
			makeHttpResponse(
				makeGeminiSuccessJson([
					{ audioTranscription: { text: "短音频单传成功。", speakerLabel: "spk:0", words: [{ word: "短音频", startOffset: "0s", endOffset: "2s" }] } }
				])
			)
		);
		const shortRes = await shortProvider.transcribe({
			audioFile: createAudioFile({ extension: "m4a", size: m4a890.byteLength }),
			assertGeminiCurrent: async () => undefined
		});
		assert.equal(segmented, false, `${model}: 890s 合规短音频必须直传不切段`);
		assert.equal(requests.length, 1);
		assert.equal(requests[0].url, buildGoogleTranscribeEndpoint(model));
		assert.equal(shortRes.model, model);
	}
});

test("G2/DualModel: gemini-3.5-transcribe 独立端点与多段全链路，遇 404/503 绝不自动回退或切换模型", async () => {
	const model35 = GOOGLE_TRANSCRIBE_35_MODEL_ID;
	const endpoint35 = buildGoogleTranscribeEndpoint(model35);
	const m4aBytes = createSyntheticM4a(60);
	const audioFile = createAudioFile({ extension: "m4a", size: m4aBytes.byteLength });

	// 1. 404 不可用：绝不回退 gemini-transcribe-1，仅 1 次请求
	const provider404 = createTranscriptionProvider(
		createMockApp(m4aBytes),
		createConfig({ model: model35 }),
		SYNTHETIC_API_KEY
	);
	queueResponse(
		makeHttpResponse({ error: { code: 404, status: "NOT_FOUND", message: `models/${model35} not found ${SENSITIVE_MARKER}` } }, 404)
	);
	await assert.rejects(
		provider404.transcribe({
			audioFile,
			allowGoogle503Retry: true,
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) => {
			assert.ok(error instanceof TranscriptionError);
			assert.equal(error.code, "invalid_model");
			assert.equal(error.googleDetails?.model, model35);
			assert.equal(error.message.includes(model35), true);
			assertNoLeak(error.message);
			return true;
		}
	);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].url, endpoint35);

	// 2. 503 同意重试 2 次仍失败：3 次请求全部打向 gemini-3.5-transcribe，绝不切换模型
	resetRequests();
	const sleeps: number[] = [];
	const provider503 = new GeminiTranscribeProvider(
		createMockApp(m4aBytes),
		createConfig({ model: model35 }),
		SYNTHETIC_API_KEY,
		{
			sleep: async (ms) => { sleeps.push(ms); },
			random: () => 0.5
		}
	);
	queueResponse(makeHttpResponse({ error: { code: 503, message: SENSITIVE_MARKER } }, 503));
	queueResponse(makeHttpResponse({ error: { code: 503, message: SENSITIVE_MARKER } }, 503));
	queueResponse(makeHttpResponse({ error: { code: 503, message: SENSITIVE_MARKER } }, 503));
	await assert.rejects(
		provider503.transcribe({
			audioFile,
			allowGoogle503Retry: true,
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) => {
			assert.ok(error instanceof TranscriptionError);
			assert.equal(error.httpStatus, 503);
			assert.equal(error.googleDetails?.model, model35);
			assert.equal(error.googleDetails?.retryAttempts, 2);
			return true;
		}
	);
	assert.equal(requests.length, 3);
	assert.equal(sleeps.length, 2);
	assert.equal(requests.every((req) => req.url === endpoint35), true, "重试全程绝不可切换或回退到另一模型");
});

test("G2/503Retry: 仅同意后退避重试（上限 2 次、抖动、Retry-After 秒数与 HTTP-date、超长转手动、不重发成功段）", async () => {
	// 1. 纯函数校验 Retry-After（秒数、HTTP-date、非法值）与抖动/上限计算
	const fixedNow = Date.UTC(2026, 11, 29, 9, 0, 0);
	assert.deepEqual(parseRetryAfterHeader({ "Retry-After": "7" }, fixedNow), { delayMs: 7_000, seconds: 7 });
	assert.deepEqual(
		parseRetryAfterHeader({ "retry-after": "Tue, 29 Dec 2026 09:00:12 GMT" }, fixedNow),
		{ delayMs: 12_000, seconds: 12 }
	);
	assert.equal(parseRetryAfterHeader({ "Retry-After": "-5" }, fixedNow), undefined);
	assert.equal(parseRetryAfterHeader({ "Retry-After": `bad-header-${SENSITIVE_MARKER}` }, fixedNow), undefined);

	const lowJitter = computeGemini503RetryDelay({ attemptIndex: 0, random: () => 0 });
	const highJitter = computeGemini503RetryDelay({ attemptIndex: 0, random: () => 1 });
	assert.equal(lowJitter.shouldAbortDueToLongWait, false);
	assert.equal(highJitter.shouldAbortDueToLongWait, false);
	assert.ok(highJitter.delayMs > lowJitter.delayMs, "抖动源不同时退避延迟必须体现抖动差异");

	const tooLong = computeGemini503RetryDelay({
		attemptIndex: 0,
		retryAfterMs: GOOGLE_TRANSCRIBE_503_MAX_RETRY_WAIT_MS + 10_000,
		random: () => 0.5
	});
	assert.equal(tooLong.shouldAbortDueToLongWait, true);
	assert.equal(tooLong.suggestedWaitSeconds, Math.ceil((GOOGLE_TRANSCRIBE_503_MAX_RETRY_WAIT_MS + 10_000) / 1000));

	// 2. 同意重试 + Retry-After 秒数与 HTTP-date + 第 1 段成功不重发、第 2 段连遇 2 次 503 后第 3 次成功
	const audioFile = createAudioFile({ extension: "m4a", size: 2048 });
	const sleeps: number[] = [];
	const progress: TranscriptionProgress[] = [];
	const chunks: WavAudioSegment[] = [
		{ index: 1, total: 2, startSeconds: 0, endSeconds: 300, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
		{ index: 2, total: 2, startSeconds: 300, endSeconds: 560, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }
	];
	const retryProvider = new GeminiTranscribeProvider(
		createMockApp(createSyntheticM4a(560)),
		createConfig({ language: "zh" }),
		SYNTHETIC_API_KEY,
		{
			probeDuration: async () => 1000,
			createSegments: async () => chunks,
			sleep: async (ms) => { sleeps.push(ms); },
			random: () => 0,
			now: () => fixedNow
		}
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{ audioTranscription: { text: "第一段一次成功。", speakerLabel: "spk:0", words: [{ word: "第一段", startOffset: "1s", endOffset: "3s" }] } }
			]),
			200,
			{ "x-request-id": "req-ok-1" }
		)
	);
	// 第 2 段首次 503 带 Retry-After: 7（秒数）
	queueResponse(
		makeHttpResponse({ error: { code: 503, status: "UNAVAILABLE", message: SENSITIVE_MARKER } }, 503, { "Retry-After": "7" })
	);
	// 第 2 段第 1 次重试 503 带 HTTP-date（+12s）
	queueResponse(
		makeHttpResponse(
			{ error: { code: 503, status: "UNAVAILABLE", message: SENSITIVE_MARKER } },
			503,
			{ "retry-after": "Tue, 29 Dec 2026 09:00:12 GMT" }
		)
	);
	// 第 2 段第 2 次重试成功
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{ audioTranscription: { text: "第二段重试后成功。", speakerLabel: "spk:0", words: [{ word: "第二段", startOffset: "2s", endOffset: "5s" }] } }
			]),
			200,
			{ "x-request-id": "req-ok-2" }
		)
	);

	const res = await retryProvider.transcribe({
		audioFile,
		language: "zh",
		allowGoogle503Retry: true,
		assertGeminiCurrent: async () => undefined,
		onProgress: (p) => { progress.push(p); }
	});
	assert.equal(requests.length, 4, "第 1 段仅发 1 次（绝不重发），第 2 段 1 首发 + 2 重试 = 3 次");
	assert.equal(sleeps.length, 2);
	assert.ok(sleeps[0] >= 7_000, `第 1 次退避应尊重 Retry-After: 7s，实际 ${sleeps[0]}ms`);
	assert.ok(sleeps[1] >= 12_000, `第 2 次退避应尊重 HTTP-date 12s，实际 ${sleeps[1]}ms`);
	const retryingEvents = progress.filter((p) => p.type === "segment-retrying");
	assert.equal(retryingEvents.length, 2);
	assert.equal(retryingEvents[0].type === "segment-retrying" && retryingEvents[0].httpStatus, 503);
	assert.equal(retryingEvents[0].type === "segment-retrying" && retryingEvents[0].retryAfterSeconds, 7);
	assert.equal(retryingEvents[1].type === "segment-retrying" && retryingEvents[1].retryAfterSeconds, 12);
	assert.equal(res.segments?.length, 2);
	assert.equal(res.segments?.[1].utterances?.[0].startSeconds, 302);

	// 3. Retry-After 要求等待过长（120s > 30s 上限）：不死等、不重发，直接中止并给手动重试结构化建议
	resetRequests();
	const longWaitSleeps: number[] = [];
	const longWaitProvider = new GeminiTranscribeProvider(
		createMockApp(createSyntheticM4a(30)),
		createConfig(),
		SYNTHETIC_API_KEY,
		{
			sleep: async (ms) => { longWaitSleeps.push(ms); },
			random: () => 0.5,
			now: () => fixedNow
		}
	);
	queueResponse(
		makeHttpResponse({ error: { code: 503, message: SENSITIVE_MARKER } }, 503, { "Retry-After": "120" })
	);
	await assert.rejects(
		longWaitProvider.transcribe({
			audioFile: createAudioFile({ extension: "m4a", size: 1024 }),
			allowGoogle503Retry: true,
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) => {
			assert.ok(error instanceof TranscriptionError);
			assert.equal(error.httpStatus, 503);
			assert.equal(error.googleDetails?.failureKind, "http_503");
			assert.equal(error.googleDetails?.retryWaitExceeded, true);
			assert.equal(error.googleDetails?.retryAfterSeconds, 120);
			assert.equal(error.googleDetails?.suggestedWaitSeconds, 120);
			assert.equal(error.googleDetails?.retryAttempts, 0);
			assert.equal(error.googleDetails?.retryConsentGranted, true);
			assert.equal(error.message.includes("120"), true);
			assert.equal(error.message.includes("手动重试"), true);
			assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true);
			assertNoLeak([error.message, error.googleDetails]);
			return true;
		}
	);
	assert.equal(requests.length, 1, "Retry-After 过长必须立即中止，绝不发起重试");
	assert.equal(longWaitSleeps.length, 0, "Retry-After 过长不得进入睡眠等待");
});

test("G2/503RetryGate: 退避期间取消立即中止，且每次重试发前与收响后均强制重验 assertGeminiCurrent", async () => {
	const m4aBytes = createSyntheticM4a(20);
	const audioFile = createAudioFile({ extension: "m4a", size: m4aBytes.byteLength });

	// 1. 退避等待期间取消 -> 立即中断等待，绝不发第 2 次请求
	const controller = new AbortController();
	const cancelDuringBackoffProvider = new GeminiTranscribeProvider(
		createMockApp(m4aBytes),
		createConfig(),
		SYNTHETIC_API_KEY,
		{
			retry503BaseDelaysMs: [10_000, 10_000],
			random: () => 0.5
		}
	);
	queueResponse(makeHttpResponse({ error: { code: 503, message: SENSITIVE_MARKER } }, 503));
	const startedAt = Date.now();
	await assert.rejects(
		cancelDuringBackoffProvider.transcribe({
			audioFile,
			allowGoogle503Retry: true,
			signal: controller.signal,
			assertGeminiCurrent: async () => undefined,
			onProgress: (p) => {
				if (p.type === "segment-retrying") {
					queueMicrotask(() => controller.abort());
				}
			}
		}),
		(error: unknown) => error instanceof TranscriptionError && error.code === "cancelled"
	);
	assert.equal(requests.length, 1, "退避期间取消后绝不再发重试请求");
	assert.ok(Date.now() - startedAt < 2_000, "退避期间取消必须立即唤醒，不得死等 10s");

	// 2. 退避完成后、第 2 次重试请求发前配置变化 -> assertGeminiCurrent 拒绝，绝不发第 2 次请求
	resetRequests();
	let mutateBeforeSecondAttempt = false;
	const beforeRetryProvider = new GeminiTranscribeProvider(
		createMockApp(m4aBytes),
		createConfig(),
		SYNTHETIC_API_KEY,
		{
			sleep: async () => { mutateBeforeSecondAttempt = true; },
			random: () => 0.5
		}
	);
	queueResponse(makeHttpResponse({ error: { code: 503, message: SENSITIVE_MARKER } }, 503));
	await assert.rejects(
		beforeRetryProvider.transcribe({
			audioFile,
			allowGoogle503Retry: true,
			assertGeminiCurrent: async () => {
				if (mutateBeforeSecondAttempt) {
					throw new TranscriptionError(
						"local_configuration_changed",
						GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.local_configuration_changed
					);
				}
			}
		}),
		(error: unknown) => error instanceof TranscriptionError && error.code === "local_configuration_changed"
	);
	assert.equal(requests.length, 1, "重试发前重验失败必须阻断第 2 次 POST");

	// 3. 第 2 次重试收响后配置变化 -> 立即丢弃重试响应，且验证发前/收响后均触发 assertGeminiCurrent
	resetRequests();
	const trace: string[] = [];
	let mutateAfterSecondPost = false;
	const afterRetryProvider = new GeminiTranscribeProvider(
		createMockApp(m4aBytes),
		createConfig(),
		SYNTHETIC_API_KEY,
		{
			sleep: async () => { trace.push("backoff-sleep"); },
			random: () => 0.5
		}
	);
	queueResponse(async () => {
		trace.push("post-1");
		return makeHttpResponse({ error: { code: 503, message: SENSITIVE_MARKER } }, 503);
	});
	queueResponse(async () => {
		trace.push("post-2");
		mutateAfterSecondPost = true;
		return makeHttpResponse(
			makeGeminiSuccessJson([
				{ audioTranscription: { text: "不应落盘的过期重试响应", speakerLabel: "spk:0" } }
			])
		);
	});
	await assert.rejects(
		afterRetryProvider.transcribe({
			audioFile,
			allowGoogle503Retry: true,
			assertGeminiCurrent: async () => {
				trace.push("assert-current");
				if (mutateAfterSecondPost) {
					throw new TranscriptionError("source_changed", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.source_changed);
				}
			}
		}),
		(error: unknown) => error instanceof TranscriptionError && error.code === "source_changed"
	);
	assert.equal(requests.length, 2);
	const post1Idx = trace.indexOf("post-1");
	const sleepIdx = trace.indexOf("backoff-sleep");
	const post2Idx = trace.indexOf("post-2");
	assert.ok(post1Idx > 0 && trace.slice(post1Idx + 1, sleepIdx).includes("assert-current"), "第 1 次收响后必须先重验");
	assert.ok(trace.slice(sleepIdx + 1, post2Idx).includes("assert-current"), "第 2 次重试发前必须再重验");
	assert.ok(trace.slice(post2Idx + 1).includes("assert-current"), "第 2 次重试收响后必须再重验");
});

test("G2/NeverRetry: 即使显式同意 503 重试，429/401/403/400/413/415/500/502/504/额度/验证/地区/超时/网络/取消也绝不重试", async () => {
	const m4aBytes = createSyntheticM4a(15);
	const audioFile = createAudioFile({ extension: "m4a", size: m4aBytes.byteLength });
	let sleepCount = 0;

	const neverRetryCases: Array<{ name: string; response: RequestUrlResponse | Error; expectedCode: string }> = [
		{ name: "429 速率限制", response: makeHttpResponse({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } }, 429), expectedCode: "rate_limited" },
		{ name: "429 额度耗尽", response: makeHttpResponse({ error: { code: 429, message: "exceeded your current quota" } }, 429), expectedCode: "quota_exceeded" },
		{ name: "401 认证失败", response: makeHttpResponse({ error: { code: 401, status: "UNAUTHENTICATED" } }, 401), expectedCode: "authentication_failed" },
		{ name: "403 权限拒绝", response: makeHttpResponse({ error: { code: 403, status: "PERMISSION_DENIED" } }, 403), expectedCode: "authentication_failed" },
		{
			name: "403 FREE_TIER_VERIFICATION_REQUIRED",
			response: makeHttpResponse({ error: { code: 403, details: [{ reason: "FREE_TIER_VERIFICATION_REQUIRED" }] } }, 403),
			expectedCode: "free_tier_verification_required"
		},
		{
			name: "400 地区不可用",
			response: makeHttpResponse({ error: { code: 400, message: "User location is not supported" } }, 400),
			expectedCode: "region_unavailable"
		},
		{ name: "400 参数错误", response: makeHttpResponse({ error: { code: 400, status: "INVALID_ARGUMENT" } }, 400), expectedCode: "api_error" },
		{ name: "413 请求过大", response: makeHttpResponse({ error: { code: 413 } }, 413), expectedCode: "file_too_large" },
		{ name: "415 媒体类型不支持", response: makeHttpResponse({ error: { code: 415 } }, 415), expectedCode: "unsupported_format" },
		{ name: "500 内部错误", response: makeHttpResponse({ error: { code: 500 } }, 500), expectedCode: "api_error" },
		{ name: "502 网关错误", response: makeHttpResponse({ error: { code: 502 } }, 502), expectedCode: "api_error" },
		{ name: "504 网关超时", response: makeHttpResponse({ error: { code: 504 } }, 504), expectedCode: "api_error" },
		{
			name: "503 携带 FREE_TIER_VERIFICATION_REQUIRED 绝不重试",
			response: makeHttpResponse({ error: { code: 503, details: [{ reason: "FREE_TIER_VERIFICATION_REQUIRED" }] } }, 503),
			expectedCode: "free_tier_verification_required"
		},
		{
			name: "503 携带 QUOTA_EXCEEDED 绝不重试",
			response: makeHttpResponse({ error: { code: 503, details: [{ reason: "QUOTA_EXCEEDED" }] } }, 503),
			expectedCode: "quota_exceeded"
		},
		{ name: "网络中断不确定状态", response: new Error(`ECONNRESET ${SENSITIVE_MARKER}`), expectedCode: "network_error" }
	];

	for (const item of neverRetryCases) {
		resetRequests();
		sleepCount = 0;
		const provider = new GeminiTranscribeProvider(
			createMockApp(m4aBytes),
			createConfig(),
			SYNTHETIC_API_KEY,
			{
				sleep: async () => { sleepCount += 1; },
				random: () => 0.5
			}
		);
		queueResponse(item.response);
		await assert.rejects(
			provider.transcribe({
				audioFile,
				allowGoogle503Retry: true,
				assertGeminiCurrent: async () => undefined
			}),
			(error: unknown) => error instanceof TranscriptionError && error.code === item.expectedCode,
			item.name
		);
		assert.equal(requests.length, 1, `${item.name}: 即使勾选 503 重试也绝不允许重试`);
		assert.equal(sleepCount, 0, `${item.name}: 不得进入退避等待`);
	}

	// 超时不确定状态即使勾选 503 重试也绝不重试
	resetRequests();
	sleepCount = 0;
	const timeoutProvider = new GeminiTranscribeProvider(
		createMockApp(m4aBytes),
		createConfig(),
		SYNTHETIC_API_KEY,
		{
			requestTimeoutMs: 20,
			sleep: async () => { sleepCount += 1; }
		}
	);
	queueResponse(() => new Promise<RequestUrlResponse>(() => undefined));
	await assert.rejects(
		timeoutProvider.transcribe({
			audioFile,
			allowGoogle503Retry: true,
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) =>
			error instanceof TranscriptionError &&
			error.code === "network_error" &&
			error.googleDetails?.failureKind === "timeout"
	);
	assert.equal(requests.length, 1, "非确定性超时绝不允许重试");
	assert.equal(sleepCount, 0);
});

test("G4/LegacyResumeBridge: 同音频同模型 0.6.4 旧 840s 有效成功前缀无缝衔接 300s/360s 新策略，异常断点拒绝静默错拼", async () => {
	// 使用真实采样率 16000 Hz 连续 PCM WAV 模拟 1213.6s（分段精确匹配真实 PCM 样本数）
	const newChunks: WavAudioSegment[] = [
		{ index: 1, total: 4, startSeconds: 0, endSeconds: 300, audioBuffer: createSyntheticPcmWav(300), mimeType: "audio/wav" },
		{ index: 2, total: 4, startSeconds: 300, endSeconds: 600, audioBuffer: createSyntheticPcmWav(300), mimeType: "audio/wav" },
		{ index: 3, total: 4, startSeconds: 600, endSeconds: 900, audioBuffer: createSyntheticPcmWav(300), mimeType: "audio/wav" },
		{ index: 4, total: 4, startSeconds: 900, endSeconds: 1213.6, audioBuffer: createSyntheticPcmWav(313.6), mimeType: "audio/wav" }
	];
	const legacy064Prefix: TranscriptionSegment[] = [
		{
			index: 1,
			total: 2,
			startSeconds: 0,
			endSeconds: 848.6,
			text: "0.6.4 第一段已成功内容。",
			traceId: "req-legacy-064-seg1",
			utterances: [
				{
					speakerId: "spk:0",
					text: "0.6.4 第一段已成功内容。",
					startSeconds: 2.5,
					endSeconds: 6.0
				}
			]
		}
	];

	// 1. 纯函数校验无缝衔接：保留 [0, 848.6] 占位跳过，从 848.6s 起按 300s/360s/<16MB 重切剩余 365s 为 2 段
	const rebased = rebaseGeminiChunksAfterResumePrefix(newChunks, legacy064Prefix, {
		language: "auto"
	});
	assert.equal(rebased.length, 3, "旧前缀 1 段 + 剩余 365s 按 300s/360s 强拆 2 段 = 总计 3 段");
	assert.equal(rebased[0].startSeconds, 0);
	assert.equal(rebased[0].endSeconds, 848.6);
	assert.equal(rebased[0].audioBuffer.byteLength, 0, "旧成功段仅占位跳过，不重传不占缓存");
	assert.ok(Math.abs(rebased[1].startSeconds - 848.6) <= 0.001, "新首尾段必须严丝合缝承接 848.6s");
	assert.ok(rebased[1].endSeconds - rebased[1].startSeconds <= GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS);
	assert.ok(rebased[2].endSeconds - rebased[2].startSeconds <= GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS);
	assert.ok(Math.abs(rebased[1].endSeconds - rebased[2].startSeconds) <= 0.001, "新尾段之间零缺口零重叠");
	assert.ok(Math.abs(rebased[2].endSeconds - 1213.6) <= 0.001, "最后一段精准覆盖至 1213.6s");
	for (const tail of rebased.slice(1)) {
		assert.ok(
			estimateGeminiRequestJsonBytes(tail.audioBuffer.byteLength, tail.mimeType, "auto") <
				GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
			"衔接新尾段 JSON 必须严格 < 16 MB"
		);
	}

	// 2. 经 Provider 端到端续转：仅上传新切出的 2 个尾段（旧 848.6s 0 次重发），全局时间轴零重叠零遗漏
	const providerChunks: WavAudioSegment[] = [
		{ index: 1, total: 4, startSeconds: 0, endSeconds: 300, audioBuffer: createSyntheticPcmWav(300), mimeType: "audio/wav" },
		{ index: 2, total: 4, startSeconds: 300, endSeconds: 600, audioBuffer: createSyntheticPcmWav(300), mimeType: "audio/wav" },
		{ index: 3, total: 4, startSeconds: 600, endSeconds: 900, audioBuffer: createSyntheticPcmWav(300), mimeType: "audio/wav" },
		{ index: 4, total: 4, startSeconds: 900, endSeconds: 1213.6, audioBuffer: createSyntheticPcmWav(313.6), mimeType: "audio/wav" }
	];
	const provider = new GeminiTranscribeProvider(
		createMockApp(createSyntheticM4a(1213.6)),
		createConfig({ model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL, language: "auto" }),
		SYNTHETIC_API_KEY,
		{ createSegments: async () => providerChunks }
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{ audioTranscription: { text: "续转尾段一。", speakerLabel: "spk:0", words: [{ word: "续转尾段一。", startOffset: "1.0s", endOffset: "4.0s" }] } }
			]),
			200,
			{ "x-request-id": "req-tail-1" }
		)
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{ audioTranscription: { text: "续转尾段二。", speakerLabel: "spk:1", words: [{ word: "续转尾段二。", startOffset: "2.0s", endOffset: "5.0s" }] } }
			]),
			200,
			{ "x-request-id": "req-tail-2" }
		)
	);
	const merged = await provider.transcribe({
		audioFile: createAudioFile({ extension: "m4a", size: 4096 }),
		language: "auto",
		resumeSegments: legacy064Prefix,
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(requests.length, 2, "0.6.4 已完成首段绝不重传，仅发后续 2 个新切尾段");
	assert.equal(merged.segments?.length, 3);
	assert.deepEqual(
		merged.segments?.map((segment) => [segment.index, segment.total]),
		[[1, 3], [2, 3], [3, 3]],
		"跨策略衔接后所有分段（含旧前缀）必须重排为一致的 1/3..3/3"
	);
	assert.equal(merged.segments?.[0].text, "0.6.4 第一段已成功内容。");
	assert.equal(merged.segments?.[0].endSeconds, 848.6);
	assert.ok(Math.abs((merged.segments?.[1].startSeconds ?? 0) - 848.6) <= 0.001);
	assert.ok(Math.abs((merged.segments?.[1].utterances?.[0].startSeconds ?? 0) - 849.6) <= 0.001, "新尾段时间戳必须从 848.6s 精确偏移一次");
	assert.deepEqual(validateResult(merged, 1213.6), []);

	// 3. 异常断点（不连续、越界、或 PCM 与逻辑时长不符）必须明确拒绝，严禁静默错拼或丢弃前缀
	resetRequests();
	const invalidResumeCases: Array<{ name: string; chunks: WavAudioSegment[]; resume: TranscriptionSegment[] }> = [
		{
			name: "断点起始不为 0（不连续）",
			chunks: [{ index: 1, total: 1, startSeconds: 0, endSeconds: 300, audioBuffer: createSyntheticPcmWav(300), mimeType: "audio/wav" }],
			resume: [{ index: 1, total: 2, startSeconds: 50, endSeconds: 200, text: "缺头" }]
		},
		{
			name: "断点终点超出音频总长",
			chunks: [{ index: 1, total: 1, startSeconds: 0, endSeconds: 300, audioBuffer: createSyntheticPcmWav(300), mimeType: "audio/wav" }],
			resume: [{ index: 1, total: 2, startSeconds: 0, endSeconds: 450, text: "越界" }]
		},
		{
			name: "断点与新切段边界不同但 PCM 时长无法安全对齐",
			chunks: [
				{ index: 1, total: 2, startSeconds: 0, endSeconds: 300, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
				{ index: 2, total: 2, startSeconds: 300, endSeconds: 600, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }
			],
			resume: [{ index: 1, total: 2, startSeconds: 0, endSeconds: 400, text: "无法对齐假 PCM" }]
		}
	];
	for (const item of invalidResumeCases) {
		resetRequests();
		const badResumeProvider = new GeminiTranscribeProvider(
			createMockApp(createSyntheticM4a(1000)),
			createConfig(),
			SYNTHETIC_API_KEY,
			{ createSegments: async () => item.chunks }
		);
		await assert.rejects(
			badResumeProvider.transcribe({
				audioFile: createAudioFile({ extension: "m4a", size: 2048 }),
				resumeSegments: item.resume,
				assertGeminiCurrent: async () => undefined
			}),
			(error: unknown) => {
				assert.ok(error instanceof TranscriptionError, item.name);
				assert.equal(error.code, "local_configuration_changed", item.name);
				assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true, item.name);
				return true;
			},
			item.name
		);
		assert.equal(requests.length, 0, `${item.name}: 拒绝错拼前 0 次网络请求`);
	}
});

test("G2/ErrorContext: 解码/切段/断点/多段门禁取消与非受控门禁异常均完整透传 model、时长、completedSegments 与重试同意", async () => {
	const model35 = GOOGLE_TRANSCRIBE_35_MODEL_ID;
	const longM4a = createSyntheticM4a(1900);
	const audioFile = createAudioFile({ extension: "m4a", size: longM4a.byteLength });

	// 1. 本地解码失败（gemini-3.5-transcribe）保留 model、audioDurationSeconds 与 retryConsentGranted
	const decodeFailProvider = new GeminiTranscribeProvider(
		createMockApp(longM4a),
		createConfig({ model: model35 }),
		SYNTHETIC_API_KEY,
		{
			createSegments: async () => {
				throw new Error(`decode failed ${SENSITIVE_MARKER}`);
			}
		}
	);
	await assert.rejects(
		decodeFailProvider.transcribe({
			audioFile,
			allowGoogle503Retry: true,
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) => {
			assert.ok(error instanceof TranscriptionError);
			assert.equal(error.code, "audio_decode_error");
			assert.equal(error.googleDetails?.model, model35);
			assert.equal(error.googleDetails?.audioDurationSeconds, 1900);
			assert.equal(error.googleDetails?.completedSegments, 0);
			assert.equal(error.googleDetails?.retryConsentGranted, true);
			assertNoLeak([error.message, error.googleDetails]);
			return true;
		}
	);

	// 2. 本地切段强拆超限（file_too_large）保留 model、audioDurationSeconds 与 retryConsentGranted
	const overLimitProvider = new GeminiTranscribeProvider(
		createMockApp(longM4a),
		createConfig({ model: model35 }),
		SYNTHETIC_API_KEY,
		{
			maxRequestJsonBytes: 1000,
			createSegments: async () => [
				{ index: 1, total: 1, startSeconds: 0, endSeconds: 1900, audioBuffer: new ArrayBuffer(2048), mimeType: "audio/wav" }
			]
		}
	);
	await assert.rejects(
		overLimitProvider.transcribe({
			audioFile,
			allowGoogle503Retry: true,
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) => {
			assert.ok(error instanceof TranscriptionError);
			assert.equal(error.code, "file_too_large");
			assert.equal(error.googleDetails?.model, model35);
			assert.equal(error.googleDetails?.audioDurationSeconds, 1900);
			assert.equal(error.googleDetails?.retryConsentGranted, true);
			return true;
		}
	);

	// 3. 断点异常拒绝（rebaseGeminiChunksAfterResumePrefix）保留 model、audioDurationSeconds 与 retryConsentGranted
	const badResumeProvider = new GeminiTranscribeProvider(
		createMockApp(longM4a),
		createConfig({ model: model35 }),
		SYNTHETIC_API_KEY,
		{
			createSegments: async () => [
				{ index: 1, total: 1, startSeconds: 0, endSeconds: 600, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }
			]
		}
	);
	await assert.rejects(
		badResumeProvider.transcribe({
			audioFile,
			allowGoogle503Retry: true,
			resumeSegments: [{ index: 1, total: 2, startSeconds: 50, endSeconds: 200, text: "不连续" }],
			assertGeminiCurrent: async () => undefined
		}),
		(error: unknown) => {
			assert.ok(error instanceof TranscriptionError);
			assert.equal(error.code, "local_configuration_changed");
			assert.equal(error.googleDetails?.model, model35);
			assert.equal(error.googleDetails?.audioDurationSeconds, 1900);
			assert.equal(error.googleDetails?.retryConsentGranted, true);
			return true;
		}
	);

	// 4. 多段第 1 段完成后，第 2 段发前/收响后发生取消或门禁抛普通异常 -> 必须携带准确 model、completedSegments=1、segmentIndex=2/2
	const segChunks = (): WavAudioSegment[] => [
		{ index: 1, total: 2, startSeconds: 0, endSeconds: 600, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
		{ index: 2, total: 2, startSeconds: 600, endSeconds: 1900, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }
	];

	// 4a. 第 2 段收响后门禁抛普通 Error -> 归一化为 source_changed 且携带完整多段上下文
	resetRequests();
	let postCount = 0;
	const gateNonTypedProvider = new GeminiTranscribeProvider(
		createMockApp(longM4a),
		createConfig({ model: model35 }),
		SYNTHETIC_API_KEY,
		{
			createSegments: async () => [
				{ index: 1, total: 3, startSeconds: 0, endSeconds: 600, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
				{ index: 2, total: 3, startSeconds: 600, endSeconds: 1200, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
				{ index: 3, total: 3, startSeconds: 1200, endSeconds: 1900, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }
			]
		}
	);
	queueResponse(async () => {
		postCount += 1;
		return makeHttpResponse(
			makeGeminiSuccessJson([{ audioTranscription: { text: "第1段", speakerLabel: "spk:0", words: [{ word: "第1段", startOffset: "0s", endOffset: "1s" }] } }])
		);
	});
	queueResponse(async () => {
		postCount += 1;
		return makeHttpResponse(
			makeGeminiSuccessJson([{ audioTranscription: { text: "第2段应丢弃", speakerLabel: "spk:0", words: [{ word: "第2段", startOffset: "0s", endOffset: "1s" }] } }])
		);
	});
	await assert.rejects(
		gateNonTypedProvider.transcribe({
			audioFile,
			allowGoogle503Retry: true,
			assertGeminiCurrent: async () => {
				if (postCount >= 2) {
					throw new Error(`unexpected raw gate failure ${SENSITIVE_MARKER}`);
				}
			}
		}),
		(error: unknown) => {
			assert.ok(error instanceof TranscriptionError);
			assert.equal(error.code, "source_changed");
			assert.equal(error.googleDetails?.model, model35);
			assert.equal(error.googleDetails?.audioDurationSeconds, 1900);
			assert.equal(error.googleDetails?.completedSegments, 1);
			assert.equal(error.googleDetails?.segmentIndex, 2);
			assert.equal(error.googleDetails?.totalSegments, 3);
			assert.equal(error.googleDetails?.retryConsentGranted, true);
			assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true);
			assertNoLeak([error.message, error.googleDetails]);
			return true;
		}
	);

	// 4b. 第 1 段完成后第 2 段发前触发取消 -> cancelled 同样携带完整 model 与 completedSegments=1
	resetRequests();
	const cancelController = new AbortController();
	const gateCancelProvider = new GeminiTranscribeProvider(
		createMockApp(longM4a),
		createConfig({ model: model35 }),
		SYNTHETIC_API_KEY,
		{
			createSegments: async () => [
				{ index: 1, total: 3, startSeconds: 0, endSeconds: 600, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
				{ index: 2, total: 3, startSeconds: 600, endSeconds: 1200, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
				{ index: 3, total: 3, startSeconds: 1200, endSeconds: 1900, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }
			]
		}
	);
	void segChunks;
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([{ audioTranscription: { text: "第1段成功", speakerLabel: "spk:0", words: [{ word: "第1段", startOffset: "0s", endOffset: "1s" }] } }])
		)
	);
	await assert.rejects(
		gateCancelProvider.transcribe({
			audioFile,
			allowGoogle503Retry: true,
			signal: cancelController.signal,
			assertGeminiCurrent: async () => undefined,
			onProgress: (p) => {
				if (p.type === "segment-completed") {
					cancelController.abort();
				}
			}
		}),
		(error: unknown) => {
			assert.ok(error instanceof TranscriptionError);
			assert.equal(error.code, "cancelled");
			assert.equal(error.googleDetails?.model, model35);
			assert.equal(error.googleDetails?.audioDurationSeconds, 1900);
			assert.equal(error.googleDetails?.completedSegments, 1);
			assert.equal(error.googleDetails?.segmentIndex, 2);
			assert.equal(error.googleDetails?.totalSegments, 3);
			assert.equal(error.googleDetails?.retryConsentGranted, true);
			assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true);
			return true;
		}
	);
	assert.equal(requests.length, 1, "第 2 段发前取消不得发出第 2 次请求");
});

test("G3/Regression-200-Metadata: STOP 有效正文遇局部词级时间异常、跨说话人重叠与空 part 不整段失败且剥离不可信时间", async () => {
	const readQualityWarnings = (value: unknown): string[] => {
		const summary = (value as { googleQuality?: { warnings?: unknown } } | undefined)?.googleQuality;
		return Array.isArray(summary?.warnings) ? summary.warnings.filter((item): item is string => typeof item === "string") : [];
	};

	const badMiddleCases: Array<{ name: string; words: unknown[] }> = [
		{
			name: "同 part 词级倒退",
			words: [
				{ word: "前词", startOffset: "5.0s", endOffset: "5.5s" },
				{ word: "后词", startOffset: "4.0s", endOffset: "4.5s" }
			]
		},
		{
			name: "单侧缺失（缺 endOffset）",
			words: [{ word: "单侧", startOffset: "4.0s" }]
		},
		{
			name: "单侧缺失（缺 startOffset）",
			words: [{ word: "单侧", endOffset: "5.0s" }]
		},
		{
			name: "词级时间不全（部分词缺时间）",
			words: [
				{ word: "无时间词" },
				{ word: "有时间词", startOffset: "4.0s", endOffset: "5.0s" }
			]
		},
		{
			name: "格式错误",
			words: [{ word: "错格式", startOffset: "bad-ts", endOffset: "5.0s" }]
		},
		{
			name: "负数时间",
			words: [{ word: "负值", startOffset: "-1.0s", endOffset: "5.0s" }]
		},
		{
			name: "NaN/Infinity 时间",
			words: [{ word: "非有限", startOffset: "NaNs", endOffset: "Infinitys" }]
		},
		{
			name: "endOffset < startOffset",
			words: [{ word: "倒挂", startOffset: "6.0s", endOffset: "4.0s" }]
		},
		{
			name: "超出本段局部时长上限（模拟误返全局或超界秒数）",
			words: [{ word: "越界", startOffset: "450.0s", endOffset: "455.0s" }]
		}
	];

	for (const item of badMiddleCases) {
		const parsed = parseGeminiGenerateContentResponse(
			makeGeminiSuccessJson([
				{
					text: "第一句合规。",
					audioTranscription: {
						text: "第一句合规。",
						speakerLabel: "spk:0",
						words: [{ word: "第一句合规。", startOffset: "0.5s", endOffset: "2.0s" }]
					}
				},
				{
					text: "第二句局部时间异常。",
					audioTranscription: {
						text: "第二句局部时间异常。",
						speakerLabel: "spk:1",
						words: item.words
					}
				},
				{
					text: "第三句恢复正常。",
					audioTranscription: {
						text: "第三句恢复正常。",
						speakerLabel: "spk:0",
						words: [{ word: "第三句恢复正常。", startOffset: "10.0s", endOffset: "12.0s" }]
					}
				}
			]),
			{ segmentOffsetSeconds: 292.9, segmentDurationSeconds: 308.3 }
		);

		assert.equal(parsed.text, "第一句合规。第二句局部时间异常。第三句恢复正常。", `${item.name}: 必须保全全部正文与原文顺序`);
		assert.equal(parsed.utterances?.length, 3, `${item.name}: 不得丢句或复制正文`);
		assert.equal(parsed.utterances?.[0].speakerId, "spk:0", item.name);
		assert.equal(parsed.utterances?.[0].startSeconds, 293.4, `${item.name}: 合法前句时间仅偏移一次`);
		assert.equal(parsed.utterances?.[0].endSeconds, 294.9, item.name);
		assert.equal(parsed.utterances?.[1].speakerId, "spk:1", `${item.name}: 异常时间句必须保留合规说话人`);
		assert.equal(parsed.utterances?.[1].startSeconds, undefined, `${item.name}: 必须剥离不可信 startSeconds，不补造假时间`);
		assert.equal(parsed.utterances?.[1].endSeconds, undefined, `${item.name}: 必须剥离不可信 endSeconds，不补造假时间`);
		assert.equal(parsed.utterances?.[1].words, undefined, `${item.name}: 必须剥离不可信 words`);
		assert.equal(parsed.utterances?.[2].startSeconds, 302.9, `${item.name}: 合法后句时间仅偏移一次`);
		assert.equal(parsed.utterances?.[2].endSeconds, 304.9, item.name);
		assert.ok(parsed.qualityWarnings.length >= 1, `${item.name}: 必须产出受控质量警告`);
		assert.ok(readQualityWarnings(parsed).includes("word_timestamps_degraded"), `${item.name}: 必须带受控枚举 word_timestamps_degraded`);
		assertNoLeak([parsed.qualityWarnings, (parsed as { googleQuality?: unknown }).googleQuality]);

		const rendered = renderTranscriptionUtterances(parsed.utterances!, "zh", "speaker-with-time", GOOGLE_TRANSCRIBE_PROVIDER_ID);
		assert.equal(rendered.includes("第二句局部时间异常。"), true, item.name);
		assert.equal(rendered.includes("00:00-00:00"), false, `${item.name}: 严禁渲染假时间`);
		assert.deepEqual(
			validateResult(
				{
					provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
					model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
					text: parsed.text,
					segments: [
						{ index: 1, total: 2, startSeconds: 0, endSeconds: 292.9, text: "首段正文。" },
						{ index: 2, total: 2, startSeconds: 292.9, endSeconds: 601.2, text: parsed.text, utterances: parsed.utterances }
					],
					qualityWarnings: parsed.qualityWarnings
				},
				601.2
			),
			parsed.qualityWarnings,
			`${item.name}: 剥离不可信元数据后不得在校验层触发二次失败`
		);
	}

	// 跨说话人插话重叠（句起点有序且各句内部合法）+ 空 part 不污染下一句：
	// 乙的句起点 3.0s 晚于甲起点 1.0s（仅早于甲末词 3.5s），必须保留甲、乙双方的合法全局时刻，不得错杀降级！
	const overlapParsed = parseGeminiGenerateContentResponse(
		makeGeminiSuccessJson([
			{
				audioTranscription: {
					text: "甲先发言。",
					speakerLabel: "spk:0",
					words: [
						{ word: "甲先", startOffset: "1.0s", endOffset: "3.0s" },
						{ word: "发言。", startOffset: "3.5s", endOffset: "5.0s" }
					]
				}
			},
			{
				audioTranscription: {
					text: "乙重叠插话。",
					speakerLabel: "spk:1",
					words: [{ word: "乙重叠插话。", startOffset: "3.0s", endOffset: "6.0s" }]
				}
			},
			{
				// 空 part 即使带有极大或错误时间，也绝不能污染下一句
				text: "   ",
				audioTranscription: {
					text: "",
					words: [{ word: "", startOffset: "280.0s", endOffset: "285.0s" }]
				}
			},
			{
				audioTranscription: {
					text: "甲继续说完。",
					speakerLabel: "spk:0",
					words: [{ word: "甲继续说完。", startOffset: "6.5s", endOffset: "8.0s" }]
				}
			}
		]),
		{ segmentOffsetSeconds: 292.9, segmentDurationSeconds: 308.3 }
	);
	assert.equal(overlapParsed.text, "甲先发言。乙重叠插话。甲继续说完。");
	assert.equal(overlapParsed.utterances?.length, 3, "空 part 跳过且不得丢失或打乱其余 3 句");
	assert.equal(overlapParsed.utterances?.[0].startSeconds, 293.9);
	assert.equal(overlapParsed.utterances?.[0].endSeconds, 297.9);
	assert.equal(overlapParsed.utterances?.[1].speakerId, "spk:1");
	assert.equal(overlapParsed.utterances?.[1].startSeconds, 295.9, "跨说话人合法插话重叠必须保留乙的合法起点 (292.9 + 3.0)");
	assert.equal(overlapParsed.utterances?.[1].endSeconds, 298.9, "跨说话人合法插话重叠必须保留乙的合法终点 (292.9 + 6.0)");
	assert.equal(overlapParsed.utterances?.[2].startSeconds, 299.4, "空 part 与插话重叠不得污染下一句合法时间");
	assert.equal(overlapParsed.utterances?.[2].endSeconds, 300.9);
	assert.equal(overlapParsed.qualityWarnings.length, 0, "合法跨说话人插话重叠不应误报时间降级告警");
	assert.deepEqual(
		validateResult(
			{
				provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
				model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
				text: overlapParsed.text,
				segments: [
					{ index: 1, total: 2, startSeconds: 0, endSeconds: 292.9, text: "首段正文。" },
					{ index: 2, total: 2, startSeconds: 292.9, endSeconds: 601.2, text: overlapParsed.text, utterances: overlapParsed.utterances }
				]
			},
			601.2
		),
		[],
		"合法跨说话人插话重叠必须通过校验层"
	);

	// 真正的跨 part 句起点回退：保留原文顺序与说话人，仅剥离回退句的不可信时间并发出受控质量警告
	const backwardStartParsed = parseGeminiGenerateContentResponse(
		makeGeminiSuccessJson([
			{ audioTranscription: { text: "先说八秒。", speakerLabel: "spk:0", words: [{ word: "先说八秒。", startOffset: "8.0s", endOffset: "9.0s" }] } },
			{ audioTranscription: { text: "回退六秒。", speakerLabel: "spk:1", words: [{ word: "回退六秒。", startOffset: "6.0s", endOffset: "7.0s" }] } },
			{ audioTranscription: { text: "恢复九秒半。", speakerLabel: "spk:0", words: [{ word: "恢复九秒半。", startOffset: "9.5s", endOffset: "11.0s" }] } }
		]),
		{ segmentOffsetSeconds: 292.9, segmentDurationSeconds: 308.3 }
	);
	assert.equal(backwardStartParsed.text, "先说八秒。回退六秒。恢复九秒半。", "句起点回退必须保留原文顺序，绝不排序改文");
	assert.equal(backwardStartParsed.utterances?.length, 3);
	assert.equal(backwardStartParsed.utterances?.[0].startSeconds, 300.9);
	assert.equal(backwardStartParsed.utterances?.[0].endSeconds, 301.9);
	assert.equal(backwardStartParsed.utterances?.[1].speakerId, "spk:1");
	assert.equal(backwardStartParsed.utterances?.[1].startSeconds, undefined, "真正句起点回退的句子时间必须被剥离");
	assert.equal(backwardStartParsed.utterances?.[1].endSeconds, undefined);
	assert.equal(backwardStartParsed.utterances?.[1].words, undefined);
	assert.equal(backwardStartParsed.utterances?.[2].startSeconds, 302.4);
	assert.equal(backwardStartParsed.utterances?.[2].endSeconds, 303.9);
	assert.ok(readQualityWarnings(backwardStartParsed).includes("word_timestamps_degraded"));
	assert.deepEqual(
		validateResult(
			{
				provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
				model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
				text: backwardStartParsed.text,
				segments: [
					{ index: 1, total: 2, startSeconds: 0, endSeconds: 292.9, text: "首段正文。" },
					{ index: 2, total: 2, startSeconds: 292.9, endSeconds: 601.2, text: backwardStartParsed.text, utterances: backwardStartParsed.utterances }
				],
				qualityWarnings: backwardStartParsed.qualityWarnings
			},
			601.2
		),
		backwardStartParsed.qualityWarnings
	);

	// 单点跳高错位：不得误杀后续合规句时间
	const spikeParsed = parseGeminiGenerateContentResponse(
		makeGeminiSuccessJson([
			{ audioTranscription: { text: "句一。", speakerLabel: "spk:0", words: [{ word: "句一。", startOffset: "1.0s", endOffset: "3.0s" }] } },
			{ audioTranscription: { text: "句二跳高。", speakerLabel: "spk:1", words: [{ word: "句二跳高。", startOffset: "250.0s", endOffset: "255.0s" }] } },
			{ audioTranscription: { text: "句三正常。", speakerLabel: "spk:0", words: [{ word: "句三正常。", startOffset: "4.0s", endOffset: "6.0s" }] } },
			{ audioTranscription: { text: "句四正常。", speakerLabel: "spk:1", words: [{ word: "句四正常。", startOffset: "7.0s", endOffset: "9.0s" }] } }
		]),
		{ segmentDurationSeconds: 300 }
	);
	assert.equal(spikeParsed.text, "句一。句二跳高。句三正常。句四正常。");
	assert.equal(spikeParsed.utterances?.[0].startSeconds, 1);
	assert.equal(spikeParsed.utterances?.[1].startSeconds, undefined, "孤立跳高句时间应剥离");
	assert.equal(spikeParsed.utterances?.[2].startSeconds, 4, "跳高句后正常句时间应完整保留");
	assert.equal(spikeParsed.utterances?.[3].startSeconds, 7);
	assert.ok(readQualityWarnings(spikeParsed).includes("word_timestamps_degraded"));

	// 亚毫秒段起点（如 createWavAudioSegments 产出的 292.9004375）遇合法 startOffset="0s" 绝不得因下舍入误杀降级
	const subMillisecondParsed = parseGeminiGenerateContentResponse(
		makeGeminiSuccessJson([
			{
				audioTranscription: {
					text: "亚毫秒段首句。",
					speakerLabel: "spk:0",
					words: [{ word: "亚毫秒段首句。", startOffset: "0s", endOffset: "1.5s" }]
				}
			}
		]),
		{ segmentOffsetSeconds: 292.9004375, segmentDurationSeconds: 308.2995625 }
	);
	assert.equal(subMillisecondParsed.qualityWarnings.length, 0, "亚毫秒段起点合法 0s 时间戳绝不得误杀降级");
	assert.equal(subMillisecondParsed.googleQuality, undefined);
	assert.equal(subMillisecondParsed.utterances?.[0].startSeconds, 292.901, "应上齐至不小于段起点的最小毫秒值");
	assert.equal(subMillisecondParsed.utterances?.[0].endSeconds, 294.4);
	assert.equal(subMillisecondParsed.utterances?.[0].words?.[0].startSeconds, 292.901);
	assert.deepEqual(
		validateResult(
			{
				provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
				model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
				text: subMillisecondParsed.text,
				segments: [
					{ index: 1, total: 2, startSeconds: 0, endSeconds: 292.9004375, text: "首段正文。" },
					{
						index: 2,
						total: 2,
						startSeconds: 292.9004375,
						endSeconds: 601.2,
						text: subMillisecondParsed.text,
						utterances: subMillisecondParsed.utterances
					}
				]
			},
			601.2
		),
		[]
	);

	// 断点清理严格非递减（无容差链漂移）：缓慢递减序列 [10.000, 9.9992, 9.9984, 9.9976] 仅保留首句时间并剥离后续倒退句
	const driftingSanitized = sanitizeGeminiResumeSegments([
		{
			index: 1,
			total: 2,
			startSeconds: 0,
			endSeconds: 292.9,
			text: "一二三四",
			utterances: [
				{ speakerId: "spk:0", text: "一", startSeconds: 10.0, endSeconds: 10.5 },
				{ speakerId: "spk:1", text: "二", startSeconds: 9.9992, endSeconds: 10.4 },
				{ speakerId: "spk:0", text: "三", startSeconds: 9.9984, endSeconds: 10.3 },
				{ speakerId: "spk:1", text: "四", startSeconds: 9.9976, endSeconds: 10.2 }
			]
		}
	]);
	assert.equal(driftingSanitized.length, 1);
	assert.equal(driftingSanitized[0].utterances?.[0].startSeconds, 10.0);
	assert.equal(driftingSanitized[0].utterances?.[1].startSeconds, undefined, "缓慢递减序列不得借容差链漂移通过");
	assert.equal(driftingSanitized[0].utterances?.[2].startSeconds, undefined);
	assert.equal(driftingSanitized[0].utterances?.[3].startSeconds, undefined);
	assert.ok(driftingSanitized[0].googleQuality?.warnings.includes("word_timestamps_degraded"));

	// 断点安全防漏字：空白 segment.text 绝不放行复用；utterances 缺句时回退纯文本以保全完整 segment.text 并补受控告警
	assert.deepEqual(
		sanitizeGeminiResumeSegments([
			{
				index: 1,
				total: 2,
				startSeconds: 0,
				endSeconds: 292.9,
				text: "   \n  ",
				utterances: [{ speakerId: "spk:0", text: "幽灵句" }]
			}
		]),
		[],
		"空白 segment.text 的损坏断点绝不能当作成功段复用"
	);
	const truncatedUtterancesSanitized = sanitizeGeminiResumeSegments([
		{
			index: 1,
			total: 2,
			startSeconds: 0,
			endSeconds: 292.9,
			text: "第一句完整。第二句绝不能漏掉。",
			utterances: [
				{ speakerId: "spk:0", text: "第一句完整。", startSeconds: 1.0, endSeconds: 3.0 }
			]
		}
	]);
	assert.equal(truncatedUtterancesSanitized.length, 1);
	assert.equal(truncatedUtterancesSanitized[0].text, "第一句完整。第二句绝不能漏掉。");
	assert.equal(
		truncatedUtterancesSanitized[0].utterances,
		undefined,
		"utterances 缺句时必须回退纯文本，避免模板仅渲染残缺 utterances 造成漏字"
	);
	assert.ok(truncatedUtterancesSanitized[0].googleQuality?.warnings.includes("metadata_absent_plain_text"));
	// 合法旧断点（含段落间换行差异）不得被误伤
	const legacyNewlineResume = sanitizeGeminiResumeSegments([
		{
			index: 1,
			total: 2,
			startSeconds: 0,
			endSeconds: 292.9,
			text: "第一句完整。\n第二句也完整。",
			utterances: [
				{ speakerId: "spk:0", text: "第一句完整。", startSeconds: 1.0, endSeconds: 3.0 },
				{ speakerId: "spk:1", text: "第二句也完整。", startSeconds: 4.0, endSeconds: 6.0 }
			]
		}
	]);
	assert.equal(legacyNewlineResume.length, 1);
	assert.equal(legacyNewlineResume[0].utterances?.length, 2, "合法旧断点换行差异绝不得被误降级");
	assert.equal(legacyNewlineResume[0].googleQuality, undefined);

	// 双模型经真实工厂处理 HTTP 200 局部时间异常响应：均成功保全正文且仅发 1 次请求
	for (const model of GOOGLE_TRANSCRIBE_MODELS) {
		resetRequests();
		const m4a = createSyntheticM4a(60);
		const provider = createTranscriptionProvider(createMockApp(m4a), createConfig({ model }), SYNTHETIC_API_KEY);
		queueResponse(
			makeHttpResponse(
				makeGeminiSuccessJson([
					{
						audioTranscription: {
							text: "模型正常前句。",
							speakerLabel: "spk:0",
							words: [{ word: "模型正常前句。", startOffset: "1.0s", endOffset: "2.5s" }]
						}
					},
					{
						audioTranscription: {
							text: "模型异常时间句。",
							speakerLabel: "spk:1",
							words: [{ word: "模型异常时间句。", startOffset: "2.0s", endOffset: "1.5s" }]
						}
					}
				]),
				200
			)
		);
		const result = await provider.transcribe({
			audioFile: createAudioFile({ extension: "m4a", size: m4a.byteLength }),
			assertGeminiCurrent: async () => undefined
		});
		assert.equal(requests.length, 1, `${model}: 仅发 1 次请求，无额外请求`);
		assert.equal(result.model, model);
		assert.equal(result.text, "模型正常前句。模型异常时间句。");
		assert.equal(result.utterances?.length, 2);
		assert.equal(result.utterances?.[1].startSeconds, undefined);
		assert.ok(readQualityWarnings(result).includes("word_timestamps_degraded"));
	}
});

test("G3/Regression-200-Classification: 不可接纳响应严格拦截、精确受控子码、HTTP 状态仅经确认附带、绝不自动重试或泄露", async () => {
	// 1. 直接调用协议解析器（无 httpStatus 上下文）：绝不臆造 HTTP 200，精准区分 5 类结构/截断/阻断/非 STOP/空正文
	const directCases: Array<{
		name: string;
		payload: unknown;
		expectedFailureKind: string;
		expectedFinishReason?: string;
		expectedBlockReason?: string;
		expectedCandidateCount?: number;
	}> = [
		{
			name: "截断 MAX_TOKENS",
			payload: { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: SENSITIVE_MARKER }] } }] },
			expectedFailureKind: "response_truncated",
			expectedFinishReason: "MAX_TOKENS"
		},
		{
			name: "promptFeedback SAFETY 阻断",
			payload: { promptFeedback: { blockReason: "SAFETY" }, candidates: [] },
			expectedFailureKind: "response_blocked",
			expectedBlockReason: "SAFETY"
		},
		{
			name: "未知 blockReason 归一 UNKNOWN 且不泄露原文",
			payload: { promptFeedback: { blockReason: `RAW_BLOCK_${SENSITIVE_MARKER}` }, candidates: [] },
			expectedFailureKind: "response_blocked",
			expectedBlockReason: "UNKNOWN"
		},
		{
			name: "候选 finishReason SAFETY 阻断",
			payload: { candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: SENSITIVE_MARKER }] } }] },
			expectedFailureKind: "response_blocked",
			expectedFinishReason: "SAFETY"
		},
		{
			name: "候选 finishReason RECITATION 阻断",
			payload: { candidates: [{ finishReason: "RECITATION", content: { parts: [{ text: SENSITIVE_MARKER }] } }] },
			expectedFailureKind: "response_blocked",
			expectedFinishReason: "RECITATION"
		},
		{
			name: "promptFeedback.safetyRatings 明示 blocked=true 即使带 STOP 正文仍必须阻断",
			payload: {
				promptFeedback: {
					safetyRatings: [
						{ category: "HARM_CATEGORY_HARASSMENT", probability: "HIGH", blocked: true }
					]
				},
				candidates: [
					{
						finishReason: "STOP",
						content: {
							parts: [{ text: `严禁放行的被阻断正文 ${SENSITIVE_MARKER}` }]
						}
					}
				]
			},
			expectedFailureKind: "response_blocked",
			expectedBlockReason: "SAFETY"
		},
		{
			name: "candidate.safetyRatings 明示 blocked=true 即使带 STOP 正文仍必须阻断",
			payload: {
				candidates: [
					{
						finishReason: "STOP",
						safetyRatings: [
							{ category: "HARM_CATEGORY_HATE_SPEECH", probability: "HIGH", blocked: true }
						],
						content: {
							parts: [{ text: `严禁放行的候选阻断正文 ${SENSITIVE_MARKER}` }]
						}
					}
				]
			},
			expectedFailureKind: "response_blocked",
			expectedFinishReason: "SAFETY"
		},
		{
			name: "缺失 finishReason 归为未完成",
			payload: { candidates: [{ content: { parts: [{ text: SENSITIVE_MARKER }] } }] },
			expectedFailureKind: "response_incomplete",
			expectedFinishReason: "MISSING"
		},
		{
			name: "未知非 STOP finishReason 归一 UNKNOWN 且不泄露原文",
			payload: { candidates: [{ finishReason: `CUSTOM_${SENSITIVE_MARKER}`, content: { parts: [{ text: SENSITIVE_MARKER }] } }] },
			expectedFailureKind: "response_incomplete",
			expectedFinishReason: "UNKNOWN"
		},
		{
			name: "明确 STOP 但无可靠正文（全空 part）",
			payload: makeGeminiSuccessJson([{ text: "   \n " }]),
			expectedFailureKind: "response_empty"
		},
		{
			name: "明确 STOP 但 parts 为空数组",
			payload: makeGeminiSuccessJson([]),
			expectedFailureKind: "response_empty"
		},
		{
			name: "多候选异常",
			payload: {
				candidates: [
					{ finishReason: "STOP", content: { parts: [{ text: SENSITIVE_MARKER }] } },
					{ finishReason: "STOP", content: { parts: [{ text: "第二候选" }] } }
				]
			},
			expectedFailureKind: "response_structure_invalid",
			expectedCandidateCount: 2
		},
		{
			name: "空候选数组",
			payload: { candidates: [] },
			expectedFailureKind: "response_structure_invalid",
			expectedCandidateCount: 0
		},
		{
			name: "含文字但无法解析的 part（缺 text 仅 words 含词，绝不拼接猜测正文）",
			payload: makeGeminiSuccessJson([
				{ text: "正常第一句。" },
				{
					audioTranscription: {
						speakerLabel: "spk:1",
						words: [{ word: `漏句${SENSITIVE_MARKER}`, startOffset: "2.0s", endOffset: "3.0s" }]
					}
				}
			]),
			expectedFailureKind: "response_structure_invalid"
		},
		{
			name: "含文字但无法解析的 part（未知载荷字段携带文本）",
			payload: makeGeminiSuccessJson([
				{ text: "正常第一句。" },
				{ transcript: `隐藏文本${SENSITIVE_MARKER}` }
			]),
			expectedFailureKind: "response_structure_invalid"
		},
		{
			name: "思考块 thought=true 不得当作转写正文放行",
			payload: makeGeminiSuccessJson([
				{ thought: true, text: `思考内容${SENSITIVE_MARKER}` }
			]),
			expectedFailureKind: "response_structure_invalid"
		}
	];

	for (const item of directCases) {
		assert.throws(
			() => parseGeminiGenerateContentResponse(item.payload, { segmentDurationSeconds: 60 }),
			(error: unknown) => {
				assert.ok(error instanceof TranscriptionError, item.name);
				assert.equal(error.code, "invalid_response", item.name);
				assert.equal(error.httpStatus, undefined, `${item.name}: 未传 httpStatus 时绝不可臆造 HTTP 200`);
				assert.equal(error.googleDetails?.httpStatus, undefined, `${item.name}: googleDetails 不得臆造 httpStatus`);
				assert.equal(error.googleDetails?.failureKind, item.expectedFailureKind, `${item.name}: failureKind`);
				const detailsRecord = error.googleDetails as unknown as Record<string, unknown>;
				if (item.expectedFinishReason !== undefined) {
					assert.equal(detailsRecord.finishReason, item.expectedFinishReason, `${item.name}: finishReason`);
				}
				if (item.expectedBlockReason !== undefined) {
					assert.equal(detailsRecord.blockReason, item.expectedBlockReason, `${item.name}: blockReason`);
				}
				if (item.expectedCandidateCount !== undefined) {
					assert.equal(detailsRecord.candidateCount, item.expectedCandidateCount, `${item.name}: candidateCount`);
				}
				assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true, `${item.name}: 受控文案`);
				assertNoLeak([error.message, error.googleDetails]);
				return true;
			},
			item.name
		);
	}

	// 正向对照：safetyRatings 仅包含 blocked=false / 未阻断评级时，合法 STOP 响应正常放行
	const safeRatingsParsed = parseGeminiGenerateContentResponse(
		{
			promptFeedback: {
				safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT", probability: "NEGLIGIBLE", blocked: false }]
			},
			candidates: [
				{
					finishReason: "STOP",
					safetyRatings: [{ category: "HARM_CATEGORY_HATE_SPEECH", probability: "NEGLIGIBLE", blocked: false }],
					content: {
						parts: [
							{
								audioTranscription: {
									text: "安全评级未阻断时正常通过。",
									speakerLabel: "spk:0",
									words: [{ word: "安全评级未阻断时正常通过。", startOffset: "0.5s", endOffset: "2.0s" }]
								}
							}
						]
					}
				}
			]
		},
		{ segmentDurationSeconds: 10 }
	);
	assert.equal(safeRatingsParsed.text, "安全评级未阻断时正常通过。");
	assert.equal(safeRatingsParsed.qualityWarnings.length, 0);

	// 2. 经真实工厂 Provider 收到确认 HTTP 200 不可接纳响应：附带 httpStatus=200、细分 failureKind、脱敏诊断、绝不重试
	const m4a = createSyntheticM4a(30);
	const audioFile = createAudioFile({ extension: "m4a", size: m4a.byteLength });
	const provider = createTranscriptionProvider(createMockApp(m4a), createConfig(), SYNTHETIC_API_KEY);
	const provider200Cases: Array<{ name: string; response: RequestUrlResponse; expectedFailureKind: string }> = [
		{
			name: "HTTP 200 JSON 解码失败",
			response: (() => {
				const malformed = makeHttpResponse(undefined, 200, { "x-request-id": "req-200-bad-json" }, SENSITIVE_MARKER);
				Object.defineProperty(malformed, "json", {
					get() {
						throw new SyntaxError(`Unexpected token ${SENSITIVE_MARKER} ${SYNTHETIC_API_KEY}`);
					}
				});
				return malformed;
			})(),
			expectedFailureKind: "response_json_invalid"
		},
		{
			name: "HTTP 200 MAX_TOKENS 截断",
			response: makeHttpResponse({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: SENSITIVE_MARKER }] } }] }, 200),
			expectedFailureKind: "response_truncated"
		},
		{
			name: "HTTP 200 SAFETY 阻断",
			response: makeHttpResponse({ promptFeedback: { blockReason: "SAFETY" }, candidates: [] }, 200),
			expectedFailureKind: "response_blocked"
		},
		{
			name: "HTTP 200 candidate.safetyRatings blocked=true 阻断（含 STOP 正文不放行且零泄露）",
			response: makeHttpResponse(
				{
					candidates: [
						{
							finishReason: "STOP",
							safetyRatings: [{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "HIGH", blocked: true }],
							content: { parts: [{ text: `敏感阻断原文 ${SENSITIVE_MARKER}` }] }
						}
					]
				},
				200
			),
			expectedFailureKind: "response_blocked"
		},
		{
			name: "HTTP 200 空正文",
			response: makeHttpResponse(makeGeminiSuccessJson([{ text: "   " }]), 200),
			expectedFailureKind: "response_empty"
		},
		{
			name: "HTTP 200 多候选",
			response: makeHttpResponse(
				{
					candidates: [
						{ finishReason: "STOP", content: { parts: [{ text: "A" }] } },
						{ finishReason: "STOP", content: { parts: [{ text: "B" }] } }
					]
				},
				200
			),
			expectedFailureKind: "response_structure_invalid"
		}
	];

	for (const item of provider200Cases) {
		resetRequests();
		const events: Array<[string, string, Record<string, unknown> | undefined]> = [];
		queueResponse(item.response);
		await assert.rejects(
			provider.transcribe({
				audioFile,
				allowGoogle503Retry: true,
				assertGeminiCurrent: async () => undefined,
				diagnostics: {
					event: (category, name, data) => {
						events.push([category, name, data as Record<string, unknown> | undefined]);
					}
				}
			}),
			(error: unknown) => {
				assert.ok(error instanceof TranscriptionError, item.name);
				assert.equal(error.code, "invalid_response", item.name);
				assert.equal(error.httpStatus, 200, `${item.name}: 确认 HTTP 200 后必须附带 httpStatus`);
				assert.equal(error.googleDetails?.httpStatus, 200, `${item.name}: googleDetails.httpStatus=200`);
				assert.equal(error.googleDetails?.failureKind, item.expectedFailureKind, `${item.name}: failureKind`);
				assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true, item.name);
				assertNoLeak([error.message, error.googleDetails, events]);
				return true;
			},
			item.name
		);
		assert.equal(requests.length, 1, `${item.name}: 绝不自动重试或发额外请求`);
		const failEvent = events.find((entry) => entry[1] === "google-transcribe-request-failed");
		assert.ok(failEvent, `${item.name}: 必须记录脱敏 google-transcribe-request-failed 诊断事件`);
		assert.equal(failEvent?.[2]?.failureKind, item.expectedFailureKind, `${item.name}: 诊断事件含受控 failureKind`);
		assert.equal(failEvent?.[2]?.httpStatus, 200, `${item.name}: 诊断事件含已确认 httpStatus=200`);
	}
});

test("G4/Regression-066-FourSegments-Resume: 合成 1213.637s 四段第二段 HTTP 200 局部异常与 1/4 断点续传保留首段告警且首段零重传", async () => {
	const readQualitySummary = (value: unknown): { warnings?: string[]; affectedSegments?: number; totalSegments?: number } | undefined =>
		(value as { googleQuality?: { warnings?: string[]; affectedSegments?: number; totalSegments?: number } } | undefined)?.googleQuality;

	const make066Chunks = (): WavAudioSegment[] => [
		{ index: 1, total: 4, startSeconds: 0, endSeconds: 292.9, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
		{ index: 2, total: 4, startSeconds: 292.9, endSeconds: 601.2, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
		{ index: 3, total: 4, startSeconds: 601.2, endSeconds: 900.0, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
		{ index: 4, total: 4, startSeconds: 900.0, endSeconds: 1213.637, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }
	];

	// 1. 双模型：按各自直传上限构造超限四段（Transcribe 1 用 1213.637s，3.5 用 2413.637s），第 2 段 HTTP 200 含局部词级倒退/单侧缺失/越界 -> 全段成功且仅偏移一次
	for (const model of GOOGLE_TRANSCRIBE_MODELS) {
		resetRequests();
		const is35 = model === GOOGLE_TRANSCRIBE_35_MODEL_ID;
		const totalDuration = is35 ? 2413.637 : 1213.637;
		const chunks: WavAudioSegment[] = is35
			? [
				{ index: 1, total: 4, startSeconds: 0, endSeconds: 592.9, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
				{ index: 2, total: 4, startSeconds: 592.9, endSeconds: 1201.2, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
				{ index: 3, total: 4, startSeconds: 1201.2, endSeconds: 1800.0, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
				{ index: 4, total: 4, startSeconds: 1800.0, endSeconds: 2413.637, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }
			]
			: make066Chunks();
		const seg2Start = chunks[1].startSeconds;
		const seg3Start = chunks[2].startSeconds;
		const seg4Start = chunks[3].startSeconds;
		const provider = new GeminiTranscribeProvider(
			createMockApp(createSyntheticM4a(totalDuration)),
			createConfig({ model, language: "auto" }),
			SYNTHETIC_API_KEY,
			{ createSegments: async () => chunks }
		);
		queueResponse(
			makeHttpResponse(
				makeGeminiSuccessJson([
					{ audioTranscription: { text: "第一段正常。", speakerLabel: "spk:0", words: [{ word: "第一段正常。", startOffset: "1.0s", endOffset: "4.0s" }] } }
				]),
				200,
				{ "x-request-id": "req-066-seg1" }
			)
		);
		queueResponse(
			makeHttpResponse(
				makeGeminiSuccessJson([
					{ audioTranscription: { text: "第二段首句正常。", speakerLabel: "spk:0", words: [{ word: "第二段首句正常。", startOffset: "2.0s", endOffset: "5.0s" }] } },
					{
						audioTranscription: {
							text: "第二段局部词时间异常。",
							speakerLabel: "spk:1",
							words: [
								{ word: "第二段", startOffset: is35 ? "750.0s" : "450.0s", endOffset: is35 ? "755.0s" : "455.0s" },
								{ word: "异常", startOffset: "3.0s" }
							]
						}
					},
					{ audioTranscription: { text: "第二段尾句正常。", speakerLabel: "spk:0", words: [{ word: "第二段尾句正常。", startOffset: "12.0s", endOffset: "15.0s" }] } }
				]),
				200,
				{ "x-request-id": "req-066-seg2" }
			)
		);
		queueResponse(
			makeHttpResponse(
				makeGeminiSuccessJson([
					{ audioTranscription: { text: "第三段正常。", speakerLabel: "spk:0", words: [{ word: "第三段正常。", startOffset: "3.0s", endOffset: "6.0s" }] } }
				]),
				200,
				{ "x-request-id": "req-066-seg3" }
			)
		);
		queueResponse(
			makeHttpResponse(
				makeGeminiSuccessJson([
					{ audioTranscription: { text: "第四段正常。", speakerLabel: "spk:1", words: [{ word: "第四段正常。", startOffset: "5.0s", endOffset: "8.0s" }] } }
				]),
				200,
				{ "x-request-id": "req-066-seg4" }
			)
		);

		const result = await provider.transcribe({
			audioFile: createAudioFile({ extension: "m4a", size: 4096 }),
			language: "auto",
			assertGeminiCurrent: async () => undefined
		});
		assert.equal(requests.length, 4, `${model}: 四段各自仅发 1 次请求`);
		assert.equal(result.segments?.length, 4);
		assert.equal(result.segments?.[1].text, "第二段首句正常。第二段局部词时间异常。第二段尾句正常。");
		assert.equal(result.segments?.[1].utterances?.[0].startSeconds, seg2Start + 2.0, `${model}: 第二段偏移一次`);
		assert.equal(result.segments?.[1].utterances?.[1].startSeconds, undefined, `${model}: 第二段异常句剥离时间`);
		assert.equal(result.segments?.[1].utterances?.[2].startSeconds, seg2Start + 12.0, `${model}: 第二段尾句偏移一次`);
		assert.equal(result.segments?.[2].utterances?.[0].startSeconds, seg3Start + 3.0);
		assert.equal(result.segments?.[3].utterances?.[0].startSeconds, seg4Start + 5.0);
		const summary = readQualitySummary(result);
		assert.ok(summary?.warnings?.includes("word_timestamps_degraded"), `${model}: 顶层 googleQuality 必须包含 word_timestamps_degraded`);
		assert.equal(summary?.affectedSegments, 1);
		assert.equal(summary?.totalSegments, 4);
		assert.deepEqual(validateResult(result, totalDuration), result.qualityWarnings ?? []);
	}

	// 2. 从 1/4 断点恢复（第 1 段携带质量告警；第 2/3/4 段均完全合规）：首段 0 重传，仅发 2/3/4 段，且续传后仍保留第 1 段质量告警
	resetRequests();
	const resumeChunks = make066Chunks();
	const resumedSegment1: TranscriptionSegment & { googleQuality?: unknown } = {
		index: 1,
		total: 4,
		startSeconds: 0,
		endSeconds: 292.9,
		text: "第一段已保存正文。",
		traceId: "req-prev-seg1",
		utterances: [{ speakerId: "spk:0", text: "第一段已保存正文。" }],
		googleQuality: {
			warnings: ["word_timestamps_degraded"],
			affectedSegments: 1,
			totalSegments: 1,
			degradedTimestampCount: 1
		}
	};
	const resumeProvider = new GeminiTranscribeProvider(
		createMockApp(createSyntheticM4a(1213.637)),
		createConfig({ model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL, language: "auto" }),
		SYNTHETIC_API_KEY,
		{ createSegments: async () => resumeChunks }
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([{ audioTranscription: { text: "续传第二段。", speakerLabel: "spk:0", words: [{ word: "续传第二段。", startOffset: "1.0s", endOffset: "3.0s" }] } }]),
			200,
			{ "x-request-id": "req-resume-seg2" }
		)
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([{ audioTranscription: { text: "续传第三段。", speakerLabel: "spk:0", words: [{ word: "续传第三段。", startOffset: "1.0s", endOffset: "3.0s" }] } }]),
			200,
			{ "x-request-id": "req-resume-seg3" }
		)
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([{ audioTranscription: { text: "续传第四段。", speakerLabel: "spk:0", words: [{ word: "续传第四段。", startOffset: "1.0s", endOffset: "3.0s" }] } }]),
			200,
			{ "x-request-id": "req-resume-seg4" }
		)
	);
	const resumed = await resumeProvider.transcribe({
		audioFile: createAudioFile({ extension: "m4a", size: 4096 }),
		language: "auto",
		resumeSegments: [resumedSegment1],
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(requests.length, 3, "1/4 断点恢复必须仅请求第 2、3、4 段，首段绝对不重发");
	assert.equal(resumeChunks[0].audioBuffer.byteLength, 0, "跳过首段后应释放首段缓存");
	assert.equal(resumed.segments?.length, 4);
	assert.equal(resumed.segments?.[0].text, "第一段已保存正文。");
	const resumedSummary = readQualitySummary(resumed);
	assert.ok(
		resumedSummary?.warnings?.includes("word_timestamps_degraded"),
		"断点续传后必须保留已完成首段产生的受控质量告警"
	);
	assert.equal(resumedSummary?.affectedSegments, 1);
	assert.equal(resumedSummary?.totalSegments, 4);
	assert.ok((resumed.qualityWarnings?.length ?? 0) >= 1, "顶层 qualityWarnings 也必须保留首段告警");
	assert.deepEqual(validateResult(resumed, 1213.637), resumed.qualityWarnings ?? []);

	// 3. 旧断点第 1 段携带异常元数据（越界/单侧时间/坏 words）：续传不得二次失败或重发首段，安全剥离坏时间并补齐受控告警
	resetRequests();
	const dirtyResumeChunks = make066Chunks();
	const dirtySegment1: TranscriptionSegment = {
		index: 1,
		total: 4,
		startSeconds: 0,
		endSeconds: 292.9,
		text: "旧断点首句。旧断点坏时间句。",
		traceId: "req-dirty-seg1",
		utterances: [
			{ speakerId: "spk:0", text: "旧断点首句。", startSeconds: 1.0, endSeconds: 3.0 },
			{
				speakerId: "spk:1",
				text: "旧断点坏时间句。",
				startSeconds: 500.0,
				words: [{ text: "坏词", startSeconds: -5, endSeconds: 999 }]
			}
		]
	};
	const dirtyResumeProvider = new GeminiTranscribeProvider(
		createMockApp(createSyntheticM4a(1213.637)),
		createConfig({ model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL, language: "auto" }),
		SYNTHETIC_API_KEY,
		{ createSegments: async () => dirtyResumeChunks }
	);
	queueResponse(makeHttpResponse(makeGeminiSuccessJson([{ audioTranscription: { text: "续传二。", speakerLabel: "spk:0", words: [{ word: "续传二。", startOffset: "1s", endOffset: "2s" }] } }])));
	queueResponse(makeHttpResponse(makeGeminiSuccessJson([{ audioTranscription: { text: "续传三。", speakerLabel: "spk:0", words: [{ word: "续传三。", startOffset: "1s", endOffset: "2s" }] } }])));
	queueResponse(makeHttpResponse(makeGeminiSuccessJson([{ audioTranscription: { text: "续传四。", speakerLabel: "spk:0", words: [{ word: "续传四。", startOffset: "1s", endOffset: "2s" }] } }])));
	const dirtyResumed = await dirtyResumeProvider.transcribe({
		audioFile: createAudioFile({ extension: "m4a", size: 4096 }),
		language: "auto",
		resumeSegments: [dirtySegment1],
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(requests.length, 3, "旧断点含坏元数据时仍须复用首段且仅发 2/3/4 段");
	assert.equal(dirtyResumed.segments?.[0].utterances?.[0].startSeconds, 1.0);
	assert.equal(dirtyResumed.segments?.[0].utterances?.[1].startSeconds, undefined, "断点坏时间必须剥离，不引发二次校验失败");
	assert.equal(dirtyResumed.segments?.[0].utterances?.[1].endSeconds, undefined);
	assert.equal(dirtyResumed.segments?.[0].utterances?.[1].words, undefined);
	assert.ok(readQualitySummary(dirtyResumed)?.warnings?.includes("word_timestamps_degraded"));
	assert.deepEqual(validateResult(dirtyResumed, 1213.637), dirtyResumed.qualityWarnings ?? []);
});

test("0.6.8/ModelPolicy: 双模型分模型策略解析、3.5 直传上限 1800s 与非 Google 策略不变", () => {
	// 单一模型目录策略解析器严格白名单校验
	const catPolicy1 = getGoogleTranscribeModelPolicy(GOOGLE_TRANSCRIBE_DEFAULT_MODEL);
	assert.ok(catPolicy1);
	assert.equal(catPolicy1.directMaxDurationSeconds, 900);
	assert.equal(catPolicy1.directMaxDurationMinutes, 15);
	assert.equal(catPolicy1.targetSegmentSeconds, 300);
	assert.equal(catPolicy1.targetSegmentMinutes, 5);
	assert.equal(catPolicy1.maxSegmentSeconds, 360);
	assert.equal(catPolicy1.maxSegmentMinutes, 6);
	assert.equal(catPolicy1.maxLocalSegmentJsonBytes, 16_000_000);
	assert.equal(catPolicy1.maxLocalSegmentJsonMegabytes, 16);
	assert.equal(catPolicy1.minSegmentSeconds, 30);
	assert.equal(catPolicy1.maxInlineRequestBytes, 100_000_000);
	assert.equal(catPolicy1.maxSpeakers, 8);

	const catPolicy35 = getGoogleTranscribeModelPolicy(GOOGLE_TRANSCRIBE_35_MODEL_ID);
	assert.ok(catPolicy35);
	assert.equal(catPolicy35.directMaxDurationSeconds, 1800);
	assert.equal(catPolicy35.directMaxDurationMinutes, 30);
	assert.equal(catPolicy35.targetSegmentSeconds, 600);
	assert.equal(catPolicy35.targetSegmentMinutes, 10);
	assert.equal(catPolicy35.maxSegmentSeconds, 720);
	assert.equal(catPolicy35.maxSegmentMinutes, 12);
	assert.equal(catPolicy35.maxLocalSegmentJsonBytes, 32_000_000);
	assert.equal(catPolicy35.maxLocalSegmentJsonMegabytes, 32);
	assert.equal(catPolicy35.minSegmentSeconds, 30);
	assert.equal(catPolicy35.maxInlineRequestBytes, 100_000_000);
	assert.equal(catPolicy35.maxSpeakers, 8);

	// 严格白名单拒绝未知模型/空白包裹，UI 兜底解析器回退默认模型
	assert.equal(getGoogleTranscribeModelPolicy("gemini-2.5-flash"), undefined);
	assert.equal(getGoogleTranscribeModelPolicy(" gemini-3.5-transcribe "), undefined);
	assert.equal(getGoogleTranscribeModelPolicy(undefined), undefined);
	assert.equal(resolveGoogleTranscribeModelPolicy("gemini-2.5-flash").modelId, GOOGLE_TRANSCRIBE_DEFAULT_MODEL);
	assert.equal(resolveGoogleTranscribeModelPolicy(GOOGLE_TRANSCRIBE_35_MODEL_ID).modelId, GOOGLE_TRANSCRIBE_35_MODEL_ID);

	const policy1 = resolveProviderTranscriptionPolicy({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL
	});
	assert.equal(policy1.supportsChunking, true);
	assert.equal(policy1.maxSourceDurationSeconds, 900);
	assert.equal(policy1.targetSegmentSeconds, 300);
	assert.equal(policy1.maxLocalSegmentSeconds, 360);
	assert.equal(policy1.maxLocalRequestJsonBytes, 16_000_000);
	assert.equal(policy1.minSegmentSeconds, 30);

	const policy35 = resolveProviderTranscriptionPolicy({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_35_MODEL_ID
	});
	assert.equal(policy35.supportsChunking, true);
	assert.equal(policy35.maxSourceDurationSeconds, 1800, "gemini-3.5-transcribe 可直传上限必须为 30 分钟（1800s）");
	assert.equal(policy35.targetSegmentSeconds, 600, "gemini-3.5-transcribe 本地切段目标必须为 10 分钟（600s）");
	assert.equal(policy35.maxLocalSegmentSeconds, 720, "gemini-3.5-transcribe 本地最长分段必须为 12 分钟（720s）");
	assert.equal(policy35.maxLocalRequestJsonBytes, 32_000_000, "gemini-3.5-transcribe 本地单段 JSON 上限必须为 32 MB");
	assert.equal(policy35.minSegmentSeconds, 30);

	// enforceGeminiChunkLimits 严格拒绝未知模型，且 3.5 默认使用 720s/<32MB
	assert.throws(
		() =>
			enforceGeminiChunkLimits(
				[{ index: 1, total: 1, startSeconds: 0, endSeconds: 60, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }],
				{ model: "gemini-unknown" as never, language: "auto" }
			),
		(error: unknown) => error instanceof TranscriptionError && error.code === "invalid_model"
	);
	const kept680 = enforceGeminiChunkLimits(
		[{ index: 1, total: 1, startSeconds: 0, endSeconds: 680, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }],
		{ model: GOOGLE_TRANSCRIBE_35_MODEL_ID, language: "auto" }
	);
	assert.equal(kept680.length, 1, "3.5 下 680s (<=720s) 本地分段不得被旧 360s 拆开");

	// 确认非 Google 服务商既有策略完全不受影响
	const gsrPolicy = resolveProviderTranscriptionPolicy({
		provider: "siliconflow",
		model: "XingChenAGI/XingChenGSR-V1.0"
	});
	assert.equal(gsrPolicy.targetSegmentSeconds, 180);
	const senseVoicePolicy = resolveProviderTranscriptionPolicy({
		provider: "siliconflow",
		model: "FunAudioLLM/SenseVoiceSmall"
	});
	assert.equal(senseVoicePolicy.targetSegmentSeconds, 600);
	const mosiPolicy = resolveProviderTranscriptionPolicy({
		provider: "mosi",
		model: "moss-transcribe-diarize"
	});
	assert.equal(mosiPolicy.targetSegmentSeconds, 180);
});

test("0.6.8/DirectAndChunkBounds: 双模型直传临界与刚超限、>900s 词级时间、未知时长/超大体积、长尾 720s/32MB 与短尾兼容", async () => {
	// 1. gemini-transcribe-1: 900s 临界直传 vs 901s 刚超限走 300s/360s/<16MB 本地分段
	const m4a901 = createSyntheticM4a(901);
	let t1SegmentOptions: { targetSegmentSeconds?: number; minSegmentSeconds?: number } | undefined;
	const t1OverProvider = new GeminiTranscribeProvider(
		createMockApp(m4a901),
		createConfig({ model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL }),
		SYNTHETIC_API_KEY,
		{
			createSegments: async (_buf, opts) => {
				t1SegmentOptions = opts;
				return [
					{ index: 1, total: 3, startSeconds: 0, endSeconds: 300, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
					{ index: 2, total: 3, startSeconds: 300, endSeconds: 600, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" },
					{ index: 3, total: 3, startSeconds: 600, endSeconds: 901, audioBuffer: createSyntheticPcmWav(1), mimeType: "audio/wav" }
				];
			}
		}
	);
	queueResponse(makeHttpResponse(makeGeminiSuccessJson([{ audioTranscription: { text: "t1段1。", speakerLabel: "spk:0", words: [{ word: "t1段1。", startOffset: "1s", endOffset: "2s" }] } }])));
	queueResponse(makeHttpResponse(makeGeminiSuccessJson([{ audioTranscription: { text: "t1段2。", speakerLabel: "spk:0", words: [{ word: "t1段2。", startOffset: "1s", endOffset: "2s" }] } }])));
	queueResponse(makeHttpResponse(makeGeminiSuccessJson([{ audioTranscription: { text: "t1段3。", speakerLabel: "spk:0", words: [{ word: "t1段3。", startOffset: "1s", endOffset: "2s" }] } }])));
	const t1OverRes = await t1OverProvider.transcribe({
		audioFile: createAudioFile({ extension: "m4a", size: m4a901.byteLength }),
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(requests.length, 3, "gemini-transcribe-1 901s 刚超 15 分钟必须走本地分段");
	assert.equal(t1SegmentOptions?.targetSegmentSeconds, 300);
	assert.equal(t1SegmentOptions?.minSegmentSeconds, 30);
	assert.equal(t1OverRes.segments?.length, 3);

	// 2. gemini-3.5-transcribe: 恰好 1800s 临界合法 m4a (<100MB, 无断点) -> 原格式直传 1 次且 >900s 词级时间正常通过
	resetRequests();
	const m4a1800 = createSyntheticM4a(1800);
	let t35DirectCalledSegments = false;
	const t35DirectProvider = new GeminiTranscribeProvider(
		createMockApp(m4a1800),
		createConfig({ model: GOOGLE_TRANSCRIBE_35_MODEL_ID }),
		SYNTHETIC_API_KEY,
		{
			createSegments: async () => {
				t35DirectCalledSegments = true;
				throw new Error("1800s 合规 3.5 m4a 不应走本地分段");
			}
		}
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{
					audioTranscription: {
						text: "前半场发言。",
						speakerLabel: "spk:0",
						words: [{ word: "前半场发言。", startOffset: "12.5s", endOffset: "18.0s" }]
					}
				},
				{
					audioTranscription: {
						text: "超过十五分钟后的发言。",
						speakerLabel: "spk:1",
						words: [
							{ word: "超过十五分钟后的", startOffset: "950.2s", endOffset: "1210.4s" },
							{ word: "发言。", startOffset: "1795.0s", endOffset: "1799.5s" }
						]
					}
				}
			])
		)
	);
	const t35DirectRes = await t35DirectProvider.transcribe({
		audioFile: createAudioFile({ extension: "m4a", size: m4a1800.byteLength }),
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(t35DirectCalledSegments, false, "gemini-3.5-transcribe 1800s 临界不得走本地切段");
	assert.equal(requests.length, 1, "gemini-3.5-transcribe 1800s 临界必须原格式直传 1 次");
	assert.equal(requests[0].url, buildGoogleTranscribeEndpoint(GOOGLE_TRANSCRIBE_35_MODEL_ID));
	assert.equal(JSON.parse(String(requests[0].body)).contents[0].parts[0].inlineData.mimeType, "audio/m4a");
	assert.equal(t35DirectRes.segments, undefined);
	assert.equal(t35DirectRes.utterances?.length, 2);
	assert.equal(t35DirectRes.utterances?.[1].startSeconds, 950.2, "3.5 直传必须保留 >900s 词级起始时间");
	assert.equal(t35DirectRes.utterances?.[1].endSeconds, 1799.5, "3.5 直传必须保留近 1800s 词级结束时间");
	assert.equal(t35DirectRes.qualityWarnings, undefined, "合法 >900s 词级时间不得被 900s 硬限误杀降级");
	assert.deepEqual(validateResult(t35DirectRes, 1800), []);

	// 3. 响应解析纯函数校验：3.5 放行 <=1800s 且拒绝 >1800s 越界；Transcribe 1 仍严格在 900s 拦截
	const parsed35Over900 = parseGeminiGenerateContentResponse(
		makeGeminiSuccessJson([
			{
				audioTranscription: {
					text: "三点五长直传词级时间。",
					speakerLabel: "spk:0",
					words: [{ word: "长直传", startOffset: "1200.5s", endOffset: "1212.8s" }]
				}
			}
		]),
		{
			segmentOffsetSeconds: 0,
			segmentDurationSeconds: 1213.637,
			errorDetails: { model: GOOGLE_TRANSCRIBE_35_MODEL_ID }
		}
	);
	assert.equal(parsed35Over900.utterances?.[0].startSeconds, 1200.5);
	assert.equal(parsed35Over900.utterances?.[0].endSeconds, 1212.8);
	assert.deepEqual(parsed35Over900.qualityWarnings, []);

	const parsed35Over1800 = parseGeminiGenerateContentResponse(
		makeGeminiSuccessJson([
			{
				audioTranscription: {
					text: "超过1800s的异常时间。",
					speakerLabel: "spk:0",
					words: [{ word: "异常", startOffset: "1850.0s", endOffset: "1855.0s" }]
				}
			}
		]),
		{
			segmentOffsetSeconds: 0,
			segmentDurationSeconds: 1800,
			errorDetails: { model: GOOGLE_TRANSCRIBE_35_MODEL_ID }
		}
	);
	assert.equal(parsed35Over1800.utterances?.[0].startSeconds, undefined, "3.5 超过 1800s 容差的时间仍须剥离");
	assert.ok(parsed35Over1800.googleQuality?.warnings.includes("word_timestamps_degraded"));

	const parsed1Over900 = parseGeminiGenerateContentResponse(
		makeGeminiSuccessJson([
			{
				audioTranscription: {
					text: "Transcribe1超过900s异常时间。",
					speakerLabel: "spk:0",
					words: [{ word: "异常", startOffset: "950.0s", endOffset: "955.0s" }]
				}
			}
		]),
		{
			segmentOffsetSeconds: 0,
			segmentDurationSeconds: 900,
			errorDetails: { model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL }
		}
	);
	assert.equal(parsed1Over900.utterances?.[0].startSeconds, undefined, "Transcribe 1 超过 900s 仍须剥离");
	assert.ok(parsed1Over900.googleQuality?.warnings.includes("word_timestamps_degraded"));

	// 4. gemini-3.5-transcribe: 1801s 刚超 30 分钟 -> 必须走本地分段，目标 600s、最长 720s、单段 JSON < 32MB，
	//    680s 合法段不误拆，780s 过长尾段必须强制重切且每段 <= 720s
	resetRequests();
	const m4a1801 = createSyntheticM4a(1801);
	let t35SegmentOptions: { targetSegmentSeconds?: number; minSegmentSeconds?: number } | undefined;
	const t35OverProvider = new GeminiTranscribeProvider(
		createMockApp(m4a1801),
		createConfig({ model: GOOGLE_TRANSCRIBE_35_MODEL_ID }),
		SYNTHETIC_API_KEY,
		{
			createSegments: async (_buf, opts) => {
				t35SegmentOptions = opts;
				// 段 1: 680s（<=720s 合法不拆），段 2: 341s，段 3: 780s（超 720s 长尾 -> 必须被强拆为 2 段各 390s）
				return [
					{ index: 1, total: 3, startSeconds: 0, endSeconds: 680, audioBuffer: createSyntheticPcmWav(10), mimeType: "audio/wav" },
					{ index: 2, total: 3, startSeconds: 680, endSeconds: 1021, audioBuffer: createSyntheticPcmWav(10), mimeType: "audio/wav" },
					{ index: 3, total: 3, startSeconds: 1021, endSeconds: 1801, audioBuffer: createSyntheticPcmWav(10), mimeType: "audio/wav" }
				];
			}
		}
	);
	for (let i = 1; i <= 4; i += 1) {
		queueResponse(makeHttpResponse(makeGeminiSuccessJson([{ audioTranscription: { text: `t35段${i}。`, speakerLabel: "spk:0", words: [{ word: `t35段${i}。`, startOffset: "1s", endOffset: "2s" }] } }])));
	}
	const t35OverRes = await t35OverProvider.transcribe({
		audioFile: createAudioFile({ extension: "m4a", size: m4a1801.byteLength }),
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(t35SegmentOptions?.targetSegmentSeconds, 600, "3.5 本地切段软目标必须为 600s");
	assert.equal(t35SegmentOptions?.minSegmentSeconds, 30, "3.5 本地切段最短目标保持 30s");
	assert.equal(requests.length, 4, "680s 合法段保持 1 段 + 341s 段 + 780s 超限长尾强拆 2 段 = 4 段");
	assert.equal(t35OverRes.segments?.length, 4);
	assert.equal(t35OverRes.segments?.[0].endSeconds, 680, "3.5 下 680s（<=720s）本地分段不得被旧 360s 误拆");
	for (const seg of t35OverRes.segments ?? []) {
		assert.ok(seg.endSeconds - seg.startSeconds <= 720, "3.5 每段本地切分必须严格 <= 720s");
	}
	assert.equal(t35OverRes.segments?.[3].endSeconds, 1801, "总时长必须完整覆盖至 1801s");

	// 5. gemini-3.5-transcribe 未知时长与合规时长但整文件 JSON >= 100MB：均强制回落本地分段（目标 600s），并兼容短尾（15s < 30s）
	resetRequests();
	let unknown35Opts: { targetSegmentSeconds?: number; minSegmentSeconds?: number } | undefined;
	const unknown35Provider = new GeminiTranscribeProvider(
		createMockApp(new Uint8Array([1, 2, 3, 4]).buffer),
		createConfig({ model: GOOGLE_TRANSCRIBE_35_MODEL_ID }),
		SYNTHETIC_API_KEY,
		{
			probeDuration: async () => undefined,
			createSegments: async (_buf, opts) => {
				unknown35Opts = opts;
				return [{ index: 1, total: 1, startSeconds: 0, endSeconds: 15, audioBuffer: createSyntheticPcmWav(15), mimeType: "audio/wav" }];
			}
		}
	);
	queueResponse(makeHttpResponse(makeGeminiSuccessJson([{ audioTranscription: { text: "短尾15秒完成。", speakerLabel: "spk:0", words: [{ word: "短尾15秒", startOffset: "0s", endOffset: "14s" }] } }])));
	const shortTailRes = await unknown35Provider.transcribe({
		audioFile: createAudioFile({ extension: "m4a", size: 4 }),
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(unknown35Opts?.targetSegmentSeconds, 600);
	assert.equal(unknown35Opts?.minSegmentSeconds, 30);
	assert.equal(requests.length, 1);
	assert.equal(JSON.parse(String(requests[0].body)).contents[0].parts[0].inlineData.mimeType, "audio/wav");
	assert.equal(shortTailRes.text, "短尾15秒完成。");

	// 6. 3.5 时长 1200s（<=1800s）但原始文件直传估算 JSON 超出上限 -> 拒绝原格式直传，走 600s 本地分段
	resetRequests();
	let oversized35Opts: { targetSegmentSeconds?: number; minSegmentSeconds?: number } | undefined;
	const bigM4a = new ArrayBuffer(2048);
	const oversized35Provider = new GeminiTranscribeProvider(
		createMockApp(bigM4a),
		createConfig({ model: GOOGLE_TRANSCRIBE_35_MODEL_ID }),
		SYNTHETIC_API_KEY,
		{
			probeDuration: async () => 1200,
			maxRequestJsonBytes: 1500,
			createSegments: async (_buf, opts) => {
				oversized35Opts = opts;
				return [
					{ index: 1, total: 2, startSeconds: 0, endSeconds: 600, audioBuffer: createSyntheticPcmWav(0.01), mimeType: "audio/wav" },
					{ index: 2, total: 2, startSeconds: 600, endSeconds: 1200, audioBuffer: createSyntheticPcmWav(0.01), mimeType: "audio/wav" }
				];
			}
		}
	);
	queueResponse(makeHttpResponse(makeGeminiSuccessJson([{ audioTranscription: { text: "大文件段1。", speakerLabel: "spk:0", words: [{ word: "段1", startOffset: "0s", endOffset: "1s" }] } }])));
	queueResponse(makeHttpResponse(makeGeminiSuccessJson([{ audioTranscription: { text: "大文件段2。", speakerLabel: "spk:0", words: [{ word: "段2", startOffset: "0s", endOffset: "1s" }] } }])));
	const oversized35Res = await oversized35Provider.transcribe({
		audioFile: createAudioFile({ extension: "m4a", size: bigM4a.byteLength }),
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(oversized35Opts?.targetSegmentSeconds, 600);
	assert.equal(requests.length, 2);
	assert.equal(JSON.parse(String(requests[0].body)).contents[0].parts[0].inlineData.mimeType, "audio/wav");
	assert.equal(oversized35Res.segments?.length, 2);
});

test("0.6.8/Legacy067Resume35: 3.5 指纹独立、0.6.7 旧首段断点重启禁止直传并按 600s/720s/<32MB 仅传余段、跨模型拒绝", async () => {
	// 1. 指纹区分：Transcribe 1 与 3.5 各自携带自身策略指纹；3.5 新策略指纹不得与 0.6.7 旧策略（900/300/360/16MB）混同
	const config1 = createConfig({ model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL, language: "auto" });
	const config35 = createConfig({ model: GOOGLE_TRANSCRIBE_35_MODEL_ID, language: "auto" });
	const fp1 = createTranscriptionConfigurationFingerprint(config1);
	const fp35 = createTranscriptionConfigurationFingerprint(config35);
	assert.notEqual(fp1, fp35);

	// 用同一 0.6.7 规则手工比对：0.6.8 升级后，Transcribe 1 保持 0.6.7 原指纹不变；3.5 升级为 1800/600/720/32MB 新指纹
	const legacy067Config35Fingerprint = (() => {
		const serialized = JSON.stringify({
			segmentationVersion: 1,
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			language: "auto",
			credentialRevision: undefined,
			aliyunFiletrans: undefined,
			localEnhancement: undefined,
			googleTranscribe: {
				maxSegmentSeconds: 900,
				softTargetSegmentSeconds: 300,
				localChunkMaxSegmentSeconds: 360,
				localChunkMaxRequestJsonBytes: 16_000_000,
				maxSpeakers: 8,
				mode: "VERBATIM",
				diarization: true,
				wordTimestamp: true
			}
		});
		const hash32 = (value: string, seed: number): string => {
			let hash = seed >>> 0;
			for (let i = 0; i < value.length; i += 1) {
				hash ^= value.charCodeAt(i);
				hash = Math.imul(hash, 0x01000193) >>> 0;
			}
			return hash.toString(16).padStart(8, "0");
		};
		return `${hash32(serialized, 0x811c9dc5)}${hash32(serialized, 0x9e3779b9)}${serialized.length.toString(16).padStart(8, "0")}`;
	})();
	assert.notEqual(fp35, legacy067Config35Fingerprint, "3.5 0.6.8 新策略（1800/600/720/32MB）指纹必须区别于 0.6.7 旧策略指纹");

	// 精确校验各模型历史指纹解析器：1 保持 0.6.4 兼容且无 0.6.7 迁移；3.5 仅识别 0.6.7 旧策略且不匹配 0.6.4；未知模型返回空
	assert.equal(createLegacyGoogle067ConfigurationFingerprint(config1), null);
	assert.equal(createLegacyGoogle067ConfigurationFingerprint(config35), legacy067Config35Fingerprint);
	assert.equal(createLegacyGoogle064ConfigurationFingerprint(config35), null);
	assert.deepEqual(
		createLegacyGoogleConfigurationFingerprints(config1),
		[createLegacyGoogle064ConfigurationFingerprint(config1)!]
	);
	assert.deepEqual(
		createLegacyGoogleConfigurationFingerprints(config35),
		[legacy067Config35Fingerprint]
	);
	assert.deepEqual(
		createLegacyGoogleConfigurationFingerprints(createConfig({ model: "gemini-unknown" })),
		[]
	);

	// 2. 跨模型拒绝 + 同模型 0.6.7 断点准确读入：3.5 的断点切到 gemini-transcribe-1（或反向）绝不可复用
	const audioFile = createAudioFile({ extension: "m4a", size: 4096, mtime: 1_700_000_999_000 });
	const legacy067Seg1: TranscriptionSegment = {
		index: 1,
		total: 4,
		startSeconds: 0,
		endSeconds: 292.9,
		text: "0.6.7 3.5 已完成首段。",
		traceId: "req-067-35-seg1",
		utterances: [
			{ speakerId: "spk:0", text: "0.6.7 3.5 已完成首段。", startSeconds: 1.0, endSeconds: 5.0 }
		],
		googleQuality: {
			warnings: ["word_timestamps_degraded"],
			affectedSegments: 1,
			degradedTimestampCount: 1
		}
	};
	const checkpoint35Doc = renderTranscriptionCheckpoint(
		createTranscriptionCheckpoint(
			{
				...createTranscriptionCheckpointIdentity(audioFile, config35),
				configurationFingerprint: legacy067Config35Fingerprint
			},
			[legacy067Seg1]
		)
	);
	const loadedLegacy35 = readResumableTranscriptionSegments(
		checkpoint35Doc,
		createTranscriptionCheckpointIdentity(audioFile, config35),
		createLegacyGoogleConfigurationFingerprints(config35)
	);
	assert.equal(loadedLegacy35.length, 1, "同模型 3.5 必须通过 createLegacyGoogleConfigurationFingerprints 精准读出 0.6.7 有效首段");
	assert.equal(loadedLegacy35[0].endSeconds, 292.9);
	assert.deepEqual(
		readResumableTranscriptionSegments(
			checkpoint35Doc,
			createTranscriptionCheckpointIdentity(audioFile, config1),
			createLegacyGoogleConfigurationFingerprints(config1)
		),
		[],
		"切到 gemini-transcribe-1 时绝不可复用 gemini-3.5-transcribe 历史断点"
	);
	assert.deepEqual(
		readResumableTranscriptionSegments(
			checkpoint35Doc,
			createTranscriptionCheckpointIdentity(audioFile, config1),
			[legacy067Config35Fingerprint]
		),
		[],
		"即使显式传入 3.5 旧指纹，切换模型仍必须被 base identity 拒绝"
	);

	// 3. 同模型 3.5 携带 0.6.7 已完成首段（0~292.9s），整文件 1213.637s 在新版虽可直传但因存在断点必须禁止直传，
	//    保留首段（零重传）、以 3.5 新策略（600s/720s/<32MB）仅处理余段 920.737s 为 2 段、不合并跨段发言人且保留首段质量告警
	resetRequests();
	const decodedFor35: WavAudioSegment[] = [
		{ index: 1, total: 2, startSeconds: 0, endSeconds: 600, audioBuffer: createSyntheticPcmWav(600), mimeType: "audio/wav" },
		{ index: 2, total: 2, startSeconds: 600, endSeconds: 1213.637, audioBuffer: createSyntheticPcmWav(613.637), mimeType: "audio/wav" }
	];
	let decodeTargetSeconds: number | undefined;
	const resume35Provider = new GeminiTranscribeProvider(
		createMockApp(createSyntheticM4a(1213.637)),
		config35,
		SYNTHETIC_API_KEY,
		{
			createSegments: async (_buf, opts) => {
				decodeTargetSeconds = opts?.targetSegmentSeconds;
				return decodedFor35;
			}
		}
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{ audioTranscription: { text: "3.5新策略余段一。", speakerLabel: "spk:0", words: [{ word: "余段一", startOffset: "2.0s", endOffset: "5.0s" }] } }
			]),
			200,
			{ "x-request-id": "req-35-tail-1" }
		)
	);
	queueResponse(
		makeHttpResponse(
			makeGeminiSuccessJson([
				{ audioTranscription: { text: "3.5新策略余段二。", speakerLabel: "spk:0", words: [{ word: "余段二", startOffset: "1.0s", endOffset: "4.0s" }] } }
			]),
			200,
			{ "x-request-id": "req-35-tail-2" }
		)
	);
	const resumed35 = await resume35Provider.transcribe({
		audioFile,
		language: "auto",
		resumeSegments: [legacy067Seg1],
		assertGeminiCurrent: async () => undefined
	});
	assert.equal(decodeTargetSeconds, 600, "3.5 续传解码目标必须为 600s");
	assert.equal(requests.length, 2, "0.6.7 3.5 首段 0~292.9s 绝不重发；余段 920.737s 按 600s/720s 新策略应只发 2 段（非旧 300s 的 3 段）");
	assert.equal(resumed35.segments?.length, 3, "旧首段 + 新余段 2 段 = 总计 3 段");
	assert.equal(resumed35.utterances, undefined, "多段结果严禁扁平化合并跨段发言人");
	assert.equal(resumed35.segments?.[0].text, "0.6.7 3.5 已完成首段。");
	assert.equal(resumed35.segments?.[0].endSeconds, 292.9);
	assert.ok(Math.abs((resumed35.segments?.[1].startSeconds ?? 0) - 292.9) <= 0.001);
	assert.ok((resumed35.segments?.[1].endSeconds ?? 0) - (resumed35.segments?.[1].startSeconds ?? 0) <= 720);
	assert.ok((resumed35.segments?.[2].endSeconds ?? 0) - (resumed35.segments?.[2].startSeconds ?? 0) <= 720);
	assert.ok(Math.abs((resumed35.segments?.[2].endSeconds ?? 0) - 1213.637) <= 0.001);
	assert.ok(resumed35.googleQuality?.warnings?.includes("word_timestamps_degraded"), "续传后必须保留旧首段质量告警");
	assert.ok((resumed35.qualityWarnings?.length ?? 0) >= 1);
	assert.deepEqual(validateResult(resumed35, 1213.637), resumed35.qualityWarnings ?? []);
});
