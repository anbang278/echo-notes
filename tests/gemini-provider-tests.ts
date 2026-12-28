import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { App, RequestUrlResponse, TFile } from "obsidian";
import { getAudioMimeType } from "../src/audio/audio-detector";
import type { WavAudioSegment } from "../src/audio/audio-segmenter";
import {
	buildGeminiGenerateContentRequest,
	classifyGoogleTranscribeHttpError,
	enforceGeminiChunkLimits,
	estimateGeminiRequestJsonBytes,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_ENDPOINT,
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
	parseGeminiGenerateContentResponse,
	resolveGoogleDirectAudioMimeType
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
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	isControlledGoogleTranscribeErrorMessage,
	shouldStopBatchOnTranscriptionError,
	TranscriptionError,
	type TranscriptionProgress,
	type TranscriptionSegment
} from "../src/providers/transcription-provider";
import {
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES as SETTINGS_GOOGLE_MAX_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS as SETTINGS_GOOGLE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS as SETTINGS_GOOGLE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS as SETTINGS_GOOGLE_TARGET_SEGMENT_SECONDS,
	type OfflineTranscriptionProviderId,
	type TranscriptionConfig
} from "../src/settings/settings";
import {
	createTranscriptionCheckpoint,
	createTranscriptionCheckpointIdentity,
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

test("G2/Registry: 工厂路由 google-transcribe、拒绝 google-gemini、策略与 m4a 专路径隔离", () => {
	const app = createMockApp(createSyntheticM4a(10));
	const provider = createTranscriptionProvider(app, createConfig(), SYNTHETIC_API_KEY);
	assert.ok(provider instanceof GeminiTranscribeProvider);
	assert.equal(provider.id, "google-transcribe");
	assert.equal(provider.name, "Google Gemini Transcribe 1");

	assert.throws(
		() => createTranscriptionProvider(app, createConfig({ provider: "google-gemini" as never }), SYNTHETIC_API_KEY),
		(error: unknown) => error instanceof TranscriptionError && error.code === "api_error"
	);

	const policy = resolveProviderTranscriptionPolicy({
		provider: "google-transcribe",
		model: GOOGLE_TRANSCRIBE_MODEL
	});
	assert.equal(policy.supportsChunking, true);
	assert.equal(policy.maxSourceDurationSeconds, 900);
	assert.equal(policy.targetSegmentSeconds, 840);
	assert.deepEqual(policy.retryableHttpStatuses, []);
	assert.deepEqual(policy.retryDelaysMs, []);
	assert.equal(policy.maxSplitDepth, 0);

	// 严禁全局改动 audio-detector.ts：m4a 全局仍保持 audio/mp4，仅 Google 专路径为 audio/m4a。
	assert.equal(getAudioMimeType({ extension: "m4a" }), "audio/mp4");
	assert.equal(resolveGoogleDirectAudioMimeType("m4a"), "audio/m4a");
	assert.equal(resolveGoogleDirectAudioMimeType("wav"), "audio/wav");
	assert.equal(resolveGoogleDirectAudioMimeType("mp4"), undefined);

	// 跨层常量一致性：settings.ts / provider-capabilities.ts / transcription-policy.ts / gemini-transcribe-protocol.ts
	assert.equal(GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES, 100_000_000);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES, SETTINGS_GOOGLE_MAX_JSON_BYTES);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS, 900);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS, SETTINGS_GOOGLE_MAX_SEGMENT_SECONDS);
	assert.equal(GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS, 840);
	assert.equal(GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS, SETTINGS_GOOGLE_TARGET_SEGMENT_SECONDS);
	assert.equal(GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS, 30);
	assert.equal(GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS, SETTINGS_GOOGLE_MIN_SEGMENT_SECONDS);

	const capability = getTranscriptionProviderCapability("google-transcribe", "offline", GOOGLE_TRANSCRIBE_MODEL);
	assert.equal(capability.maxInlineRequestBytes, GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES);
	assert.equal(capability.maxAudioDurationSeconds, GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS);
	assert.equal(capability.transcriptionPolicy?.targetSegmentSeconds, GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS);
	assert.equal(capability.transcriptionPolicy?.minSegmentSeconds, GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS);
	assert.equal(policy.minSegmentSeconds, GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS);
	const summaryText = getProviderCapabilitySummary(capability).join("\n");
	assert.equal(summaryText.includes("100 MB"), true, "Google 上限必须按十进制展示为 100 MB");
	assert.equal(summaryText.includes("95"), false, "不得将 100_000_000 按二进制格式化为 95 MB");
	// 确认其他服务原有二进制单位未受影响
	const siliconflowSummary = getProviderCapabilitySummary(
		getTranscriptionProviderCapability("siliconflow", "offline")
	).join("\n");
	assert.equal(siliconflowSummary.includes("50 MB"), true);
});

test("G2/Request: 经真实工厂发出纯净 JSON、头带 Key、URL 无 Key、m4a->audio/m4a 与 auto/zh/en 映射", async () => {
	const m4aBytes = createSyntheticM4a(120);
	assert.equal(readInlineAudioContainerDurationSeconds(m4aBytes, "m4a"), 120);
	const expectedBase64 = Buffer.from(m4aBytes).toString("base64");

	const languageCases: Array<{ language: string; expectedCodes?: string[] }> = [
		{ language: "auto", expectedCodes: undefined },
		{ language: "zh", expectedCodes: ["cmn-Hans-CN"] },
		{ language: "en", expectedCodes: ["en-US"] }
	];

	for (const item of languageCases) {
		resetRequests();
		const audioFile = createAudioFile({ extension: "m4a", size: m4aBytes.byteLength });
		const provider = createTranscriptionProvider(
			createMockApp(m4aBytes),
			createConfig({ language: item.language }),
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
			assertGeminiCurrent: async () => undefined
		});

		assert.equal(requests.length, 1);
		const req = requests[0];
		assert.equal(req.url, GOOGLE_TRANSCRIBE_ENDPOINT);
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
		assert.equal(result.model, GOOGLE_TRANSCRIBE_MODEL);
	}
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

	// 3. 错误模型、错误语言、空 Key/含换行 Key、非音频、跨服务恢复
	for (const model of ["", "gemini-2.5-flash", "gemini-transcribe-2"]) {
		const provider = createTranscriptionProvider(app, createConfig({ model }), SYNTHETIC_API_KEY);
		await assert.rejects(
			provider.transcribe({ audioFile, assertGeminiCurrent: async () => undefined }),
			(error: unknown) => error instanceof TranscriptionError && error.code === "invalid_model"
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
		expectStopBatch: boolean;
	}> = [
		{
			name: "401 认证失败",
			response: makeHttpResponse(
				{ error: { code: 401, status: "UNAUTHENTICATED", message: `${SENSITIVE_MARKER} ${SYNTHETIC_API_KEY} ?key=abc` } },
				401,
				{ "x-request-id": SYNTHETIC_API_KEY }
			),
			expectedCode: "authentication_failed",
			expectStopBatch: false
		},
		{
			name: "400 API_KEY_INVALID 归类认证失败",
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
			expectStopBatch: true
		},
		{
			name: "413 请求过大",
			response: makeHttpResponse({ error: { message: SENSITIVE_MARKER } }, 413),
			expectedCode: "file_too_large",
			expectStopBatch: false
		},
		{
			name: "404 无效模型",
			response: makeHttpResponse(
				{ error: { code: 404, status: "NOT_FOUND", message: `models/gemini-transcribe-1 is not found ${SENSITIVE_MARKER}` } },
				404
			),
			expectedCode: "invalid_model",
			expectStopBatch: false
		},
		{
			name: "503 服务端错误无重试风暴",
			response: makeHttpResponse({ error: { code: 503, status: "UNAVAILABLE", message: SENSITIVE_MARKER } }, 503),
			expectedCode: "api_error",
			expectStopBatch: false
		},
		{
			name: "网络错误无敏感回显",
			response: new Error(`ECONNRESET ${SENSITIVE_MARKER} ${SYNTHETIC_API_KEY} ?key=leak`),
			expectedCode: "network_error",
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
		assert.equal(
			isControlledGoogleTranscribeErrorMessage(caught.message),
			true,
			`${item.name}: 必须严格使用受控错误常量`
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
		assert.equal(requests.length, 1, `${item.name}: 禁止自动重试风暴，仅允许 1 次请求`);
		assertNoLeak([caught.message, caught.traceId, events]);
	}

	// 200 和 502 返回损坏非 JSON 时不泄漏底层 SyntaxError 原文
	for (const [status, expectedCode] of [[200, "invalid_response"], [502, "api_error"]] as const) {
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
				assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true);
				assertNoLeak(error.message);
				return true;
			}
		);
	}

	// 验证纯协议分类函数直接测试 403 普通权限 vs 403 FREE_TIER_VERIFICATION_REQUIRED
	const plain403 = classifyGoogleTranscribeHttpError(403, { error: { status: "PERMISSION_DENIED", message: SENSITIVE_MARKER } }, "");
	assert.equal(plain403.code, "authentication_failed");
	assert.equal(plain403.stopBatch, undefined);
	assertNoLeak(plain403.message);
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
		endSeconds: 840,
		audioBuffer: createSyntheticPcmWav(1),
		mimeType: "audio/wav"
	};
	const chunk2: WavAudioSegment = {
		index: 2,
		total: 2,
		startSeconds: 840,
		endSeconds: 1500,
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
	assert.ok(mixed.qualityWarnings.length >= 2, "应同时给出缺发言人与缺时间提示");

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

test("G3/Validation: 严格拒绝乱序、超限、负值、NaN/Infinity、空/非 STOP/被屏蔽/截断/多候选响应且不泄漏正文", () => {
	const invalidPayloads: Array<{ name: string; payload: unknown; duration?: number }> = [
		{ name: "null 响应", payload: null },
		{ name: "顶层含 error", payload: { error: { message: SENSITIVE_MARKER } } },
		{ name: "promptFeedback 屏蔽", payload: { promptFeedback: { blockReason: "SAFETY" }, candidates: [] } },
		{ name: "空候选数组", payload: { candidates: [] } },
		{
			name: "多候选异常",
			payload: {
				candidates: [
					{ finishReason: "STOP", content: { parts: [{ text: SENSITIVE_MARKER }] } },
					{ finishReason: "STOP", content: { parts: [{ text: "候选二" }] } }
				]
			}
		},
		{
			name: "截断 MAX_TOKENS",
			payload: {
				candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: SENSITIVE_MARKER }] } }]
			}
		},
		{
			name: "被屏蔽 SAFETY",
			payload: {
				candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: SENSITIVE_MARKER }] } }]
			}
		},
		{
			name: "缺失 finishReason",
			payload: {
				candidates: [{ content: { parts: [{ text: SENSITIVE_MARKER }] } }]
			}
		},
		{
			name: "空正文",
			payload: makeGeminiSuccessJson([{ text: "   \n  " }])
		},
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
			duration: 20
		},
		{
			name: "词级乱序/前移（跨 part）",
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
			duration: 20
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
			duration: 20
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
			duration: 20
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
			duration: 20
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
			duration: 20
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
			duration: 20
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
			duration: 10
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
			])
		}
	];

	for (const item of invalidPayloads) {
		assert.throws(
			() => parseGeminiGenerateContentResponse(item.payload, { segmentDurationSeconds: item.duration }),
			(error: unknown) => {
				assert.ok(error instanceof TranscriptionError, item.name);
				assert.equal(error.code, "invalid_response", item.name);
				assert.equal(isControlledGoogleTranscribeErrorMessage(error.message), true, item.name);
				assertNoLeak(error.message);
				return true;
			},
			item.name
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

	// 2. 尾段合并超 900s（模拟 audio-segmenter 合并出 920s 尾段）-> 必须强制二次切分，任何分段 <= 900s
	const seg1Wav = createSyntheticPcmWav(10); // 仅用轻量合法 WAV 数据承载 830s 逻辑区间，测试 enforceGeminiChunkLimits 拆分
	const oversizedTailChunk: WavAudioSegment = {
		index: 2,
		total: 2,
		startSeconds: 830,
		endSeconds: 1750,
		audioBuffer: createSyntheticPcmWav(10),
		mimeType: "audio/wav"
	};
	const enforced = enforceGeminiChunkLimits(
		[
			{ index: 1, total: 2, startSeconds: 0, endSeconds: 830, audioBuffer: seg1Wav, mimeType: "audio/wav" },
			oversizedTailChunk
		],
		{ language: "zh" }
	);
	assert.equal(enforced.length, 3, "920s 合并尾段必须被二次拆分为两段，总计 3 段");
	assert.equal(oversizedTailChunk.audioBuffer.byteLength, 0, "被二次拆分的原超限尾段缓存必须立即释放");
	let expectedStart = 0;
	for (const [i, chunk] of enforced.entries()) {
		assert.equal(chunk.index, i + 1);
		assert.equal(chunk.total, 3);
		assert.ok(Math.abs(chunk.startSeconds - expectedStart) <= 0.001, "分段必须连续无缺口");
		assert.ok(chunk.endSeconds - chunk.startSeconds <= GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS, "每段严格 <= 900s");
		expectedStart = chunk.endSeconds;
	}
	assert.equal(expectedStart, 1750);

	// 3. 未知时长 -> 强制进入本地解码；若解码后仅 1 段（<= 900s），仅发 1 次 audio/wav 请求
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
	assert.ok((receivedSegmentOptions?.targetSegmentSeconds ?? 999) <= 840);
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
			endSeconds: 840,
			audioBuffer: createSyntheticPcmWav(1),
			mimeType: "audio/wav"
		},
		{
			index: 2,
			total: 2,
			startSeconds: 840,
			endSeconds: 1500,
			audioBuffer: createSyntheticPcmWav(1),
			mimeType: "audio/wav"
		}
	];

	// 1. 首次运行：第 1 段成功，第 2 段触发 429 -> 立即停止，保留第 1 段前缀并释放全部 chunk buffer
	const firstRunChunks = makeChunks();
	const provider1 = new GeminiTranscribeProvider(
		createMockApp(createSyntheticM4a(1500)),
		createConfig({ language: "zh" }),
		SYNTHETIC_API_KEY,
		{ createSegments: async () => firstRunChunks }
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
		createConfig({ language: "zh", model: "other-model" })
	);
	assert.deepEqual(readResumableTranscriptionSegments(checkpointDoc, changedModelIdentity), []);

	const changedUrlIdentity = createTranscriptionCheckpointIdentity(
		audioFile,
		createConfig({ language: "zh", baseUrl: "https://other.invalid" })
	);
	assert.deepEqual(readResumableTranscriptionSegments(checkpointDoc, changedUrlIdentity), []);

	// 3. 传入匹配断点续转：跳过第 1 段，仅发送第 2 段；时间仅偏移一次（840 + 1.5 = 841.5），不扁平化顶层 utterances
	resetRequests();
	const secondRunChunks = makeChunks();
	const provider2 = new GeminiTranscribeProvider(
		createMockApp(createSyntheticM4a(1500)),
		zhConfig,
		SYNTHETIC_API_KEY,
		{ createSegments: async () => secondRunChunks }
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
	assert.equal(resumedResult.segments?.[1].utterances?.[0].startSeconds, 841.5, "全局时间必须准确偏移一次");
	assert.equal(resumedResult.segments?.[1].utterances?.[0].endSeconds, 844.0, "全局时间必须准确偏移一次");
	assert.equal(resumedResult.segments?.[1].utterances?.[0].words?.[0].startSeconds, 841.5, "词级时间也仅偏移一次");
	assert.equal(resumedResult.traceId, "req-seg-1, req-seg-2");
	// 验证最终多段结果完整通过 TranscriptValidation
	assert.deepEqual(validateResult(resumedResult, 1500), []);
});
