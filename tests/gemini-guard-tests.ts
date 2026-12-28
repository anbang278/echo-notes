import assert from "node:assert/strict";
import { test } from "node:test";
import { unzipSync, strFromU8 } from "fflate";
import { Platform, type RequestUrlResponse } from "obsidian";
import {
	TFile,
	notices as guardNotices,
	queueResponse as queueGuardResponse,
	requests as guardRequests,
	resetGuardRuntime
} from "./fixtures/gemini-guard-obsidian";
import EchoNotesPlugin from "../src/main";
import { AnalysisService } from "../src/analysis/analysis-service";
import { createDiagnosticArchive } from "../src/diagnostics/diagnostic-export";
import { sanitizeDiagnosticData, sanitizeDiagnosticText, sanitizeDiagnosticUrl } from "../src/diagnostics/diagnostic-store";
import {
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	TranscriptionError,
	getGoogleTranscribeControlledErrorMessage,
	isControlledGoogleTranscribeErrorMessage,
	shouldStopBatchOnTranscriptionError,
	type TranscriptionResult
} from "../src/providers/transcription-provider";
import {
	canRetryWithGoogleGuard,
	captureGeminiTranscribeRequest,
	getGoogleTranscribeAutoSkipMessage,
	isValidGoogleTranscribeConfig,
	requiresPerFileUploadConfirmation
} from "../src/security/gemini-transcribe-guard";
import { getRemovedAnalysisApiKeySecretId, getTranscriptionApiKeySecretId } from "../src/security/provider-secrets";
import { sanitizeSensitiveText } from "../src/security/redaction";
import { buildTranscriptionUploadPreview, getTranscriptionUploadConfirmCopy } from "../src/security/upload-preview";
import {
	DEFAULT_SETTINGS,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	normalizeEchoNotesSettings
} from "../src/settings/settings";
import { readableFailure } from "../src/task-center/recording-completion";
import { scanRecordings } from "../src/task-center/recording-scan";
import { createTaskId, markInterruptedTasks, normalizeTaskCenterState } from "../src/task-center/task-center-store";
import { createTranscriptionCheckpointIdentity } from "../src/transcript/transcript-checkpoint";
import { TranscriptService } from "../src/transcript/transcript-service";
import { renderTranscriptTemplate } from "../src/transcript/transcript-template";
import { formalBody, qualityWarnings, sealGeneratedBlock, validateResult } from "../src/transcript/transcript-validation";

const bridge = {
	requests: guardRequests,
	notices: guardNotices,
	reset: resetGuardRuntime,
	queueResponse: queueGuardResponse
};

function getBridge() {
	return bridge;
}

function createMinimalWavBuffer(durationSeconds = 1): ArrayBuffer {
	const sampleRate = 16000;
	const numSamples = Math.max(1600, Math.floor(sampleRate * durationSeconds));
	const dataSize = numSamples * 2;
	const buffer = new ArrayBuffer(44 + dataSize);
	const view = new DataView(buffer);
	const writeAscii = (offset: number, value: string) => {
		for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
	};
	writeAscii(0, "RIFF");
	view.setUint32(4, 36 + dataSize, true);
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
	view.setUint32(40, dataSize, true);
	return buffer;
}

function createGoogleSuccessResponse(text: string, speakerLabel = "spk:0"): RequestUrlResponse {
	const json = {
		candidates: [
			{
				finishReason: "STOP",
				content: {
					parts: [
						{
							text,
							audioTranscription: {
								text,
								speakerLabel,
								words: [
									{ word: text, startOffset: "0s", endOffset: "1.0s" }
								]
							}
						}
					]
				}
			}
		]
	};
	return {
		status: 200,
		headers: { "x-request-id": "req-google-ok" },
		arrayBuffer: new ArrayBuffer(0),
		json,
		text: JSON.stringify(json)
	};
}

function createHttpResponse(status: number, body: unknown): RequestUrlResponse {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	return {
		status,
		headers: {},
		arrayBuffer: new ArrayBuffer(0),
		json: typeof body === "string" ? undefined : body,
		text
	};
}

interface HarnessOptions {
	provider?: "google-transcribe" | "siliconflow" | "aliyun-bailian";
	confirmBeforeTranscription?: boolean;
	apiKey?: string;
	language?: string;
	skipExistingTranscript?: boolean;
	analysisEnabled?: boolean;
	confirmHandler?: (audioFile: TFile, settings: unknown) => Promise<boolean> | boolean;
}

function createPluginHarness(options: HarnessOptions = {}) {
	const bridge = getBridge();
	bridge.reset();

	const tree = new Map<string, TFile>();
	const textFiles = new Map<string, string>();
	const binaryFiles = new Map<string, ArrayBuffer>();
	const hiddenFiles = new Map<string, string>();
	const folders = new Set<string>();
	const secrets = new Map<string, string>();
	const resolvedLinks: Record<string, Record<string, number>> = {};
	const leaves: unknown[] = [];

	const addAudio = (path: string, durationSeconds = 1, mtime = 1000): TFile => {
		const buf = createMinimalWavBuffer(durationSeconds);
		const file = new TFile(path, { size: buf.byteLength, mtime, ctime: mtime });
		tree.set(path, file);
		binaryFiles.set(path, buf);
		return file;
	};

	const addMarkdown = (path: string, content: string, mtime = 2000): TFile => {
		const file = new TFile(path, { size: content.length, mtime, ctime: mtime });
		tree.set(path, file);
		textFiles.set(path, content);
		return file;
	};

	const removeFile = (path: string): void => {
		tree.delete(path);
		textFiles.delete(path);
		binaryFiles.delete(path);
	};

	const adapter = {
		exists: async (path: string) => hiddenFiles.has(path) || folders.has(path),
		mkdir: async (path: string) => { folders.add(path); },
		list: async (path: string) => ({
			files: [...hiddenFiles.keys()].filter((file) => file.startsWith(path + "/") && !file.slice(path.length + 1).includes("/")),
			folders: []
		}),
		read: async (path: string) => hiddenFiles.get(path)!,
		write: async (path: string, data: string) => { hiddenFiles.set(path, data); },
		remove: async (path: string) => { hiddenFiles.delete(path); },
		rename: async (from: string, to: string) => {
			hiddenFiles.set(to, hiddenFiles.get(from)!);
			hiddenFiles.delete(from);
		}
	};

	const vault = {
		configDir: ".obsidian",
		adapter,
		getAbstractFileByPath: (path: string) => tree.get(path) ?? null,
		getMarkdownFiles: () => [...tree.values()].filter((file) => file.extension === "md"),
		read: async (file: TFile) => {
			const value = textFiles.get(file.path);
			if (value === undefined) throw new Error(`Missing markdown file: ${file.path}`);
			return value;
		},
		cachedRead: async (file: TFile) => {
			const value = textFiles.get(file.path);
			if (value === undefined) throw new Error(`Missing markdown file: ${file.path}`);
			return value;
		},
		readBinary: async (file: TFile) => {
			const value = binaryFiles.get(file.path);
			if (!value) throw new Error(`Missing binary file: ${file.path}`);
			return value;
		},
		createFolder: async (path: string) => {
			folders.add(path);
		},
		create: async (path: string, content: string) => {
			if (tree.has(path)) throw new Error(`File already exists: ${path}`);
			const file = new TFile(path, { size: content.length, mtime: Date.now(), ctime: Date.now() });
			tree.set(path, file);
			textFiles.set(path, content);
			return file;
		},
		createBinary: async (path: string, data: ArrayBuffer) => {
			const file = new TFile(path, { size: data.byteLength, mtime: Date.now(), ctime: Date.now() });
			tree.set(path, file);
			binaryFiles.set(path, data);
			return file;
		},
		process: async (file: TFile, updater: (current: string) => string) => {
			const current = textFiles.get(file.path);
			if (current === undefined) throw new Error(`Missing markdown file: ${file.path}`);
			const next = updater(current);
			textFiles.set(file.path, next);
			file.stat.size = next.length;
			file.stat.mtime += 1;
			return next;
		},
		on: () => ({})
	};

	const app = {
		vault,
		secretStorage: {
			getSecret: (id: string) => secrets.get(id) ?? null,
			setSecret: (id: string, value: string) => {
				secrets.set(id, value);
			}
		},
		metadataCache: {
			resolvedLinks,
			getFirstLinkpathDest: (linkPath: string, _fromPath: string) => {
				const normalized = linkPath.replace(/^\.\//, "");
				return tree.get(normalized) ?? tree.get(`${normalized}.md`) ?? null;
			}
		},
		workspace: {
			getLeavesOfType: () => leaves,
			on: () => ({}),
			onLayoutReady: (callback: () => void) => callback()
		},
		fileManager: {
			generateMarkdownLink: (file: TFile) => `[[${file.path}]]`
		}
	};

	const plugin = new EchoNotesPlugin(app as never, { id: "echo-notes", version: "0.6.3" } as never);
	const provider = options.provider ?? GOOGLE_TRANSCRIBE_PROVIDER_ID;
	const settings = normalizeEchoNotesSettings({
		outputStrategy: "same-folder",
		confirmBeforeTranscription: options.confirmBeforeTranscription ?? false,
		skipExistingTranscript: options.skipExistingTranscript ?? true,
		analysisEnabled: options.analysisEnabled ?? false,
		offlineTranscription: {
			provider,
			baseUrl: provider === GOOGLE_TRANSCRIBE_PROVIDER_ID
				? GOOGLE_TRANSCRIBE_BASE_URL
				: provider === "siliconflow"
					? "https://api.siliconflow.cn/v1"
					: DEFAULT_SETTINGS.offlineTranscription.baseUrl,
			model: provider === GOOGLE_TRANSCRIBE_PROVIDER_ID
				? GOOGLE_TRANSCRIBE_MODEL
				: provider === "siliconflow"
					? "TeleAI/TeleSpeechASR"
					: DEFAULT_SETTINGS.offlineTranscription.model,
			language: options.language ?? "auto"
		}
	});
	plugin.settings = settings;
	let persistedData: Record<string, unknown> | null = null;
	plugin.loadData = async () => persistedData;
	plugin.saveData = async (value: unknown) => {
		persistedData = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
	};
	(plugin as unknown as { refreshServices(): void }).refreshServices();
	(plugin as unknown as { meetingWorkspace: unknown }).meetingWorkspace = {
		ensureAudio: async () => undefined,
		registerTranscript: async () => undefined,
		reconfigure: async () => undefined,
		dispose: () => undefined
	};
	(plugin as unknown as { diagnosticFiles: { ensureFolder: (path: string) => Promise<void> } }).diagnosticFiles = {
		ensureFolder: async () => undefined
	};

	if (options.apiKey !== undefined) {
		secrets.set(getTranscriptionApiKeySecretId(provider), options.apiKey);
	} else {
		secrets.set(getTranscriptionApiKeySecretId(provider), "fixture-google-secret-key-001");
	}

	const confirmCalls: string[] = [];
	const confirmHandler = options.confirmHandler ?? (() => true);
	(plugin as unknown as { confirmTranscriptionUpload: (file: TFile, s: unknown) => Promise<boolean> }).confirmTranscriptionUpload =
		async (audioFile: TFile, currentSettings: unknown) => {
			confirmCalls.push(audioFile.path);
			return await confirmHandler(audioFile, currentSettings);
		};

	return {
		app,
		plugin,
		bridge,
		secrets,
		tree,
		textFiles,
		binaryFiles,
		hiddenFiles,
		resolvedLinks,
		leaves,
		confirmCalls,
		addAudio,
		addMarkdown,
		removeFile,
		getPersistedData: () => persistedData,
		setPersistedData: (data: Record<string, unknown>) => { persistedData = data; }
	};
}

test("G1/G2 凭据隔离：独立 SecretStorage ID，禁止旧全局 Key 兜底或迁入，不复用 google-gemini", async () => {
	assert.equal(
		getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID),
		"echo-notes-transcription-api-key-google-transcribe"
	);
	assert.notEqual(
		getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID),
		getRemovedAnalysisApiKeySecretId("google-gemini")
	);

	const h = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID, apiKey: "" });
	h.secrets.delete(getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID));
	h.secrets.set(getRemovedAnalysisApiKeySecretId("google-gemini"), "removed-analysis-key");
	h.secrets.set(getTranscriptionApiKeySecretId("siliconflow"), "siliconflow-key");
	h.secrets.set("echo-notes-api-key", "legacy-global-secret");
	h.plugin.settings.apiKey = "legacy-settings-key";

	// Never fallback to global settings.apiKey, legacy slot, or removed google-gemini slot.
	assert.equal(h.plugin.getApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID), "");

	// Migration must never pull unknown legacy key into google-transcribe.
	await (h.plugin as unknown as { migrateApiKeyToSecretStorage(): Promise<void> }).migrateApiKeyToSecretStorage();
	assert.equal(h.plugin.getApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID), "");
	assert.equal(h.secrets.get(getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID)), undefined);
	assert.equal(h.plugin.settings.apiKey, undefined);
	assert.match(h.secrets.get("echo-notes-unbound-transcription-history") ?? "", /legacy-settings-key/);

	// Saving any non-empty key format works without prefix whitelist and never leaks into settings/data.json.
	await h.plugin.saveApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID, "custom-non-aiza-google-token-2026");
	assert.equal(h.plugin.getApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID), "custom-non-aiza-google-token-2026");
	assert.equal(h.plugin.settings.apiKey, undefined);
	assert.doesNotMatch(JSON.stringify(h.getPersistedData() ?? {}), /custom-non-aiza-google-token-2026/);
});

test("G2/G3 脱敏与受控错误：覆盖 x-goog-api-key、query key、AIza 模式，且 readableFailure 严禁凭 Google 字样透传未受控错误", () => {
	const raw = [
		'header x-goog-api-key: raw-google-header-key-999',
		'json {"x-goog-api-key":"json-google-key-888"}',
		'url https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent?key=query-secret-777&alt=json',
		'key2 https://example.com?foo=1&api_key=query-secret-666',
		'token AIzaSyDummyGoogleKey1234567890ABCDEF',
		'bearer Authorization: Bearer sk-legacy1234567890'
	].join("\n");
	const sanitized = sanitizeSensitiveText(raw, 2000);
	assert.doesNotMatch(sanitized, /raw-google-header-key-999|json-google-key-888|query-secret-777|query-secret-666|DummyGoogleKey1234567890ABCDEF|sk-legacy1234567890/);
	assert.match(sanitized, /x-goog-api-key: \[REDACTED\]/);
	assert.match(sanitized, /"x-goog-api-key":"\[REDACTED\]"/);
	assert.match(sanitized, /\?key=\[REDACTED\]&alt=json/);
	assert.match(sanitized, /&api_key=\[REDACTED\]/);
	assert.match(sanitized, /AIza\[REDACTED\]/);

	assert.equal(
		sanitizeDiagnosticUrl("https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent?key=secret-123"),
		"https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent"
	);
	const diagData = sanitizeDiagnosticData({
		"x-goog-api-key": "should-drop",
		inlineData: "should-drop",
		rawResponse: "should-drop",
		responseText: "should-drop",
		httpStatus: 429
	});
	assert.deepEqual(diagData, { httpStatus: 429 });

	// Controlled errors pass through verbatim; arbitrary uncontrolled strings mentioning "Google" MUST NOT pass through raw.
	assert.equal(isControlledGoogleTranscribeErrorMessage(GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.free_tier_verification_required), true);
	assert.equal(readableFailure(GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.free_tier_verification_required), GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.free_tier_verification_required);
	assert.equal(readableFailure(GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.region_unavailable), GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.region_unavailable);
	assert.equal(readableFailure(GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.file_too_large), GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.file_too_large);

	const uncontrolled403 = "HTTP 403 Google raw response body: secret-leak-details";
	assert.equal(isControlledGoogleTranscribeErrorMessage(uncontrolled403), false);
	assert.doesNotMatch(readableFailure(uncontrolled403), /secret-leak-details/);
	assert.match(readableFailure(uncontrolled403), /身份验证/);

	const uncontrolled413 = "HTTP 413 Google Gemini Transcribe 1 raw payload dump";
	assert.equal(isControlledGoogleTranscribeErrorMessage(uncontrolled413), false);
	assert.doesNotMatch(readableFailure(uncontrolled413), /raw payload dump/);
	assert.match(readableFailure(uncontrolled413), /自动分段/);
	const controlledSegment413 = `分段 2/4（15:00-30:00）转写失败：${GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.file_too_large}`;
	assert.equal(isControlledGoogleTranscribeErrorMessage(controlledSegment413), true);
	assert.equal(readableFailure(controlledSegment413), controlledSegment413);
	const uncontrolledSegment413 = "分段 2/4（15:00-30:00）转写失败：HTTP 413 Google raw leak";
	assert.equal(isControlledGoogleTranscribeErrorMessage(uncontrolledSegment413), false);
	assert.doesNotMatch(readableFailure(uncontrolledSegment413), /raw leak/);
	assert.equal(getGoogleTranscribeControlledErrorMessage("free_tier_verification_required"), GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.free_tier_verification_required);
});

test("G1/G2 上传预览与强制确认策略：中英双语一致、关闭全局确认不可绕过、切回旧服务恢复原行为", () => {
	assert.equal(requiresPerFileUploadConfirmation(GOOGLE_TRANSCRIBE_PROVIDER_ID, false), true);
	assert.equal(requiresPerFileUploadConfirmation(GOOGLE_TRANSCRIBE_PROVIDER_ID, true), true);
	assert.equal(requiresPerFileUploadConfirmation("siliconflow", false), false);
	assert.equal(requiresPerFileUploadConfirmation("siliconflow", true), true);
	assert.equal(requiresPerFileUploadConfirmation("aliyun-bailian", false), false);
	assert.equal(requiresPerFileUploadConfirmation("local-openai-compatible", false), false);

	const zhPreview = buildTranscriptionUploadPreview(
		{
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: GOOGLE_TRANSCRIBE_MODEL,
			language: "zh",
			copyLanguage: "zh",
			analysisEnabled: true,
			analysisProvider: "openai-official",
			analysisBaseUrl: "https://api.openai.com/v1",
			analysisModel: "gpt-5.4-mini"
		},
		{ name: "board.m4a", path: "Meetings/board.m4a", stat: { size: 4096 } }
	);
	const zhBlob = JSON.stringify(zhPreview);
	for (const expected of [
		GOOGLE_TRANSCRIBE_DISPLAY_NAME,
		GOOGLE_TRANSCRIBE_BASE_URL,
		GOOGLE_TRANSCRIBE_MODEL,
		"board.m4a",
		"美国可用，中国大陆地区暂未开放",
		"产品改进",
		"人工审阅",
		"敏感",
		"机密",
		"付费",
		"openai-official",
		"gpt-5.4-mini",
		"另计"
	]) {
		assert.ok(zhBlob.includes(expected), `zh preview missing: ${expected}`);
	}
	assert.doesNotMatch(zhBlob, /仅符合条件的专用 Google Free Tier 项目免费/);

	const enPreview = buildTranscriptionUploadPreview(
		{
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: GOOGLE_TRANSCRIBE_MODEL,
			language: "en",
			copyLanguage: "en",
			analysisEnabled: false,
			analysisProvider: "siliconflow",
			analysisBaseUrl: "https://api.siliconflow.cn/v1",
			analysisModel: "deepseek"
		},
		{ name: "talk.m4a", path: "Talks/talk.m4a", stat: { size: 2048 } }
	);
	const enBlob = JSON.stringify(enPreview);
	for (const expected of [
		GOOGLE_TRANSCRIBE_DISPLAY_NAME,
		GOOGLE_TRANSCRIBE_BASE_URL,
		GOOGLE_TRANSCRIBE_MODEL,
		"Available in the US; not available in mainland China",
		"human reviewers",
		"confidential",
		"paid",
		"15 minutes",
		"8 speakers"
	]) {
		assert.ok(enBlob.includes(expected), `en preview missing: ${expected}`);
	}
	assert.doesNotMatch(enBlob, /deepseek/);

	assert.equal(isValidGoogleTranscribeConfig({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		baseUrl: "https://evil.example.com",
		model: GOOGLE_TRANSCRIBE_MODEL,
		language: "auto"
	}), false);
	assert.equal(isValidGoogleTranscribeConfig({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: "gemini-2.5-pro",
		language: "auto"
	}), false);

	// #28 Dialog chrome localization & above-the-fold risk copy for Google only; other providers stay untouched.
	const zhDialog = getTranscriptionUploadConfirmCopy(GOOGLE_TRANSCRIBE_PROVIDER_ID, "zh");
	assert.equal(zhDialog.title, "确认上传音频至 Google");
	assert.equal(zhDialog.warningsTitle, "完整风险与限制");
	assert.equal(zhDialog.cancelLabel, "取消");
	assert.equal(zhDialog.confirmLabel, "确认上传");
	assert.match(zhDialog.lead, /Google[\s\S]*付费[\s\S]*产品改进[\s\S]*人工审阅[\s\S]*敏感/);

	const enDialog = getTranscriptionUploadConfirmCopy(GOOGLE_TRANSCRIBE_PROVIDER_ID, "en");
	assert.equal(enDialog.title, "Confirm audio upload to Google");
	assert.equal(enDialog.warningsTitle, "Risk and limit details");
	assert.equal(enDialog.cancelLabel, "Cancel");
	assert.equal(enDialog.confirmLabel, "Confirm upload");
	assert.match(enDialog.lead, /Google[\s\S]*Paid[\s\S]*product improvement[\s\S]*human review[\s\S]*confidential/i);
	assert.doesNotMatch(JSON.stringify(enDialog), /[\u4e00-\u9fff]/);

	for (const other of ["siliconflow", "aliyun-bailian", "meetingsense", "local-openai-compatible"]) {
		const otherCopy = getTranscriptionUploadConfirmCopy(other, "en");
		assert.equal(otherCopy.title, "确认上传音频", other);
		assert.equal(otherCopy.warningsTitle, "风险提示", other);
		assert.equal(otherCopy.cancelLabel, "取消", other);
		assert.equal(otherCopy.confirmLabel, "确认上传", other);
	}
});

test("G1/G2 手动确认（开启与关闭全局开关均逐文件确认）、取消阻断 0 POST、切回旧服务恢复原行为", async () => {
	// 1. confirmBeforeTranscription=false still forces confirmation; cancelling issues 0 POST.
	const cancelled = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		confirmBeforeTranscription: false,
		confirmHandler: () => false
	});
	const audio1 = cancelled.addAudio("audio/sample1.wav");
	const note1 = cancelled.addMarkdown("notes/note1.md", "![[audio/sample1.wav]]");
	const resCancelled = await (cancelled.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(audio1, note1, { audioLinkPath: "audio/sample1.wav" });
	assert.equal(resCancelled, null);
	assert.deepEqual(cancelled.confirmCalls, ["audio/sample1.wav"]);
	assert.equal(cancelled.bridge.requests.length, 0);

	// 2. confirmBeforeTranscription=false accepted -> 1 confirmation, 1 official POST.
	const accepted = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		confirmBeforeTranscription: false,
		confirmHandler: () => true
	});
	const audio2 = accepted.addAudio("audio/sample2.wav");
	const note2 = accepted.addMarkdown("notes/note2.md", "![[audio/sample2.wav]]");
	accepted.bridge.queueResponse(createGoogleSuccessResponse("这是 Google 测试正文。"));
	const resOk = await (accepted.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile; analysisEligible: boolean; analysisBlockedByConfirmation?: boolean } | null>;
	}).processAudioToTranscript(audio2, note2, { audioLinkPath: "audio/sample2.wav" });
	assert.ok(resOk?.transcriptFile);
	assert.equal(resOk.analysisEligible, false);
	assert.equal(resOk.analysisBlockedByConfirmation, true);
	assert.deepEqual(accepted.confirmCalls, ["audio/sample2.wav"]);
	assert.equal(accepted.bridge.requests.length, 1);
	assert.equal(
		accepted.bridge.requests[0].url,
		`${GOOGLE_TRANSCRIBE_BASE_URL}/v1beta/models/${GOOGLE_TRANSCRIBE_MODEL}:generateContent`
	);
	assert.match(accepted.textFiles.get(resOk.transcriptFile.path) ?? "", /这是 Google 测试正文。/);

	// 3. Switching away to siliconflow with confirmBeforeTranscription=false restores non-forced behavior (no modal called).
	const switched = createPluginHarness({
		provider: "siliconflow",
		confirmBeforeTranscription: false,
		confirmHandler: () => {
			assert.fail("SiliconFlow with confirmBeforeTranscription=false must not force Google modal");
		}
	});
	const audio3 = switched.addAudio("audio/sf.wav");
	switched.bridge.queueResponse(createHttpResponse(200, { text: "硅基回归正文" }));
	const resSf = await (switched.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(audio3, undefined, {});
	assert.ok(resSf?.transcriptFile);
	assert.equal(switched.confirmCalls.length, 0);
	assert.equal(switched.bridge.requests.length, 1);
});

test("G2 自动转写、私密来源、缺密钥、篡改配置全部阻断且真实 POST=0", async () => {
	// 1. Background automation (handleAutoMarkdownFile & allowUploadConfirmation: false) -> 0 POST & clear notice.
	const hAuto = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID, confirmBeforeTranscription: false });
	hAuto.plugin.settings.autoTranscribeOnAudioLink = true;
	const a1 = hAuto.addAudio("audio/auto.wav");
	const n1 = hAuto.addMarkdown("notes/auto.md", "![[audio/auto.wav]]");
	await (hAuto.plugin as unknown as { handleAutoMarkdownFile(file: TFile): Promise<void> }).handleAutoMarkdownFile(n1);
	const directAuto = await (hAuto.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(a1, n1, { allowUploadConfirmation: false, audioLinkPath: "audio/auto.wav" });
	assert.equal(directAuto, null);
	assert.equal(hAuto.confirmCalls.length, 0);
	assert.equal(hAuto.bridge.requests.length, 0);
	assert.ok(hAuto.bridge.notices.some((msg) => msg.includes("手动") || msg === getGoogleTranscribeAutoSkipMessage("zh")));

	// 2. Private note (frontmatter & tag) -> 0 confirm, 0 POST.
	const hPriv = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID });
	const aPriv = hPriv.addAudio("audio/priv.wav");
	const nPriv = hPriv.addMarkdown("notes/priv.md", "---\necho_notes_private: true\n---\n![[audio/priv.wav]]");
	const resPriv = await (hPriv.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aPriv, nPriv, { audioLinkPath: "audio/priv.wav" });
	assert.equal(resPriv, null);
	assert.equal(hPriv.confirmCalls.length, 0);
	assert.equal(hPriv.bridge.requests.length, 0);

	// 3. Missing API key -> 0 confirm, 0 POST.
	const hNoKey = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID, apiKey: "" });
	const aKey = hNoKey.addAudio("audio/nokey.wav");
	const resNoKey = await (hNoKey.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aKey, undefined, {});
	assert.equal(resNoKey, null);
	assert.equal(hNoKey.confirmCalls.length, 0);
	assert.equal(hNoKey.bridge.requests.length, 0);

	// 4. Tampered baseUrl / model -> 0 confirm, 0 POST.
	const hTamper = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID });
	hTamper.plugin.settings.offlineTranscription.baseUrl = "https://malicious.example.com";
	const aTamper = hTamper.addAudio("audio/tamper.wav");
	const resTamper = await (hTamper.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aTamper, undefined, {});
	assert.equal(resTamper, null);
	assert.equal(hTamper.confirmCalls.length, 0);
	assert.equal(hTamper.bridge.requests.length, 0);
});

test("G2 (#10 红线) 无 note 路径：既有稿件声明的来源笔记已删除 -> 阻断；确认后移除原引用 -> 阻断；真正无来源手动转写 -> 放行", async () => {
	// Case A: Existing transcript declares source_note that no longer exists in Vault -> MUST BLOCK (0 confirm, 0 POST).
	const hDeletedSource = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID });
	const audioA = hDeletedSource.addAudio("audio/orphan.wav");
	hDeletedSource.addMarkdown(
		"audio/orphan.transcript.md",
		[
			"---",
			"type: audio-transcript",
			'source_audio: "[[audio/orphan.wav]]"',
			'source_audio_path: "audio/orphan.wav"',
			`source_audio_size: ${audioA.stat.size}`,
			`source_audio_mtime: ${audioA.stat.mtime}`,
			'source_note: "[[notes/deleted-private-note]]"',
			'provider: "google-transcribe"',
			'model: "gemini-transcribe-1"',
			"status: failed",
			"---",
			"<!-- echo-notes-transcript:start -->",
			"# failed",
			"<!-- echo-notes-transcript:end -->"
		].join("\n")
	);
	const resA = await (hDeletedSource.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(audioA, undefined, { forceTranscription: true });
	assert.equal(resA, null);
	assert.equal(hDeletedSource.confirmCalls.length, 0);
	assert.equal(hDeletedSource.bridge.requests.length, 0);

	// Case B: Confirmed with sourceNote, then audio link is removed from sourceNote during/after confirmation -> MUST BLOCK (0 POST / no writeback).
	const hRemovedLink = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		confirmHandler: () => {
			// User removes the audio reference from source note right after confirming.
			hRemovedLink.textFiles.set("notes/live.md", "会议记录已清空，移除录音引用。");
			return true;
		}
	});
	const audioB = hRemovedLink.addAudio("audio/live.wav");
	const noteB = hRemovedLink.addMarkdown("notes/live.md", "![[audio/live.wav]]");
	const resB = await (hRemovedLink.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(audioB, noteB, {});
	assert.equal(resB, null);
	assert.equal(hRemovedLink.confirmCalls.length, 1);
	assert.equal(hRemovedLink.bridge.requests.length, 0);

	// Case B2: Source note removed mid-flight (after POST sent, before writeback) -> assertGeminiCurrent rejects writeback & preserves existing safe transcript.
	const hMidFlightRemove = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID, skipExistingTranscript: false });
	const audioB2 = hMidFlightRemove.addAudio("audio/mid.wav");
	const noteB2 = hMidFlightRemove.addMarkdown("notes/mid.md", "![[audio/mid.wav]]");
	const svcB2 = new TranscriptService(hMidFlightRemove.app as never, hMidFlightRemove.plugin.settings);
	await svcB2.writeSuccessTranscript(audioB2, noteB2, {
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_MODEL,
		text: "旧安全稿正文"
	});
	const safeOriginal = hMidFlightRemove.textFiles.get("audio/mid.transcript.md")!;
	hMidFlightRemove.bridge.queueResponse(() => {
		// Remove the link while HTTP response is in flight.
		hMidFlightRemove.textFiles.set("notes/mid.md", "已移除链接");
		return createGoogleSuccessResponse("迟到响应不应覆盖安全稿");
	});
	const resB2 = await (hMidFlightRemove.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(audioB2, noteB2, { forceTranscription: true });
	assert.equal(resB2, null);
	assert.equal(hMidFlightRemove.textFiles.get("audio/mid.transcript.md"), safeOriginal);

	// Case C: Truly source-less manual audio (no note, no referencing private note, no existing source_note) -> allowed after per-file confirmation.
	const hDirect = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID });
	const audioC = hDirect.addAudio("audio/direct-only.wav");
	hDirect.bridge.queueResponse(createGoogleSuccessResponse("无来源手动转写成功。"));
	const resC = await (hDirect.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(audioC, undefined, {});
	assert.ok(resC?.transcriptFile);
	assert.deepEqual(hDirect.confirmCalls, ["audio/direct-only.wav"]);
	assert.equal(hDirect.bridge.requests.length, 1);
	assert.match(hDirect.textFiles.get(resC.transcriptFile.path) ?? "", /无来源手动转写成功。/);
});

test("G2 确认后切换语言、修改 Key、文件变动或停用插件立即中止（0 POST 且不写回）", async () => {
	const mutations: Array<{ name: string; mutate: (h: ReturnType<typeof createPluginHarness>, audio: TFile) => void }> = [
		{ name: "switch-language", mutate: (h) => { h.plugin.settings.offlineTranscription.language = "en"; } },
		{ name: "change-api-key", mutate: (h) => { h.secrets.set(getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID), "rotated-key-999"); } },
		{ name: "clear-api-key", mutate: (h) => { h.secrets.set(getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID), ""); } },
		{ name: "modify-audio-mtime", mutate: (_h, audio) => { audio.stat.mtime += 500; } },
		{ name: "delete-audio", mutate: (h, audio) => { h.removeFile(audio.path); } },
		{ name: "unload-plugin", mutate: (h) => { h.plugin.onunload(); } }
	];

	for (const scenario of mutations) {
		const h = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			language: "zh",
			confirmHandler: (audioFile) => {
				scenario.mutate(h, audioFile);
				return true;
			}
		});
		const targetAudio = h.addAudio(`audio/${scenario.name}.wav`);
		const result = await (h.plugin as unknown as {
			processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
		}).processAudioToTranscript(targetAudio, undefined, {});
		assert.equal(result, null, `expected null for ${scenario.name}`);
		assert.equal(h.bridge.requests.length, 0, `expected 0 POST for ${scenario.name}`);
	}

	// Unit-level assertGeminiCurrent check for unconfirmed request & aborted signal.
	const hGuard = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID });
	const audio = hGuard.addAudio("audio/guard.wav");
	const guard = captureGeminiTranscribeRequest({
		app: hGuard.app as never,
		audio,
		config: { ...hGuard.plugin.settings.offlineTranscription },
		getCurrentConfig: () => hGuard.plugin.settings.offlineTranscription,
		getCurrentApiKey: () => hGuard.plugin.getApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID),
		isUnloading: () => false,
		checkSource: async () => true
	});
	await assert.rejects(guard.assertCurrent(), (err: unknown) => err instanceof TranscriptionError && err.code === "local_configuration_changed");
	guard.markConfirmed();
	await guard.assertCurrent();
	const controller = new AbortController();
	guard.bindSignal(controller.signal);
	controller.abort();
	await assert.rejects(guard.assertCurrent(), (err: unknown) => err instanceof TranscriptionError && err.code === "cancelled");
});

test("G2 并发在途与跨 Provider 重试隔离：不借用其他服务/未确认请求，不将旧任务重定向给 Google", async () => {
	// 1. Cross-provider in-flight request must not be reused by Google.
	const hInFlight = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID });
	const audio = hInFlight.addAudio("audio/concurrent.wav");
	let resolveOther!: () => void;
	const otherInFlight = new Promise<null>((resolve) => { resolveOther = () => resolve(null); });
	(hInFlight.plugin as unknown as { processingAudio: Map<string, Promise<unknown>> }).processingAudio.set(audio.path, otherInFlight);
	const joined = await (hInFlight.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(audio, undefined, {});
	assert.equal(joined, null);
	assert.equal(hInFlight.confirmCalls.length, 0);
	assert.equal(hInFlight.bridge.requests.length, 0);
	resolveOther();

	// 2. Concurrent call while first Google confirmation is still pending must not piggyback on unconfirmed request.
	let releaseConfirm!: (confirmed: boolean) => void;
	let firstConfirmSeen!: () => void;
	const confirmReady = new Promise<void>((resolve) => { firstConfirmSeen = resolve; });
	const hPending = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		confirmHandler: () => {
			firstConfirmSeen();
			return new Promise<boolean>((resolve) => { releaseConfirm = resolve; });
		}
	});
	const pendingAudio = hPending.addAudio("audio/pending.wav");
	const firstRun = (hPending.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(pendingAudio, undefined, {});
	await confirmReady;
	const secondRun = await (hPending.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(pendingAudio, undefined, {});
	assert.equal(secondRun, null);
	releaseConfirm(false);
	assert.equal(await firstRun, null);
	assert.equal(hPending.bridge.requests.length, 0);

	// 2b. Confirmed in-flight Google task (analysisEnabled=false): concurrent waiter shares 1 confirm + 1 POST AND receives onTranscriptFileReady backlink callback.
	let releaseHttp!: () => void;
	let httpStarted!: () => void;
	const httpReady = new Promise<void>((resolve) => { httpStarted = resolve; });
	const hConfirmedConcurrent = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		analysisEnabled: false
	});
	const sharedAudio = hConfirmedConcurrent.addAudio("audio/shared-confirmed.wav");
	const sharedNote = hConfirmedConcurrent.addMarkdown("notes/shared-confirmed.md", "![[audio/shared-confirmed.wav]]");
	hConfirmedConcurrent.bridge.queueResponse(() => {
		httpStarted();
		return new Promise<RequestUrlResponse>((resolve) => {
			releaseHttp = () => resolve(createGoogleSuccessResponse("并发共享已确认转写正文。"));
		});
	});
	const waiterCallbacks: string[] = [];
	const primaryPromise = (hConfirmedConcurrent.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(sharedAudio, sharedNote, { audioLinkPath: "audio/shared-confirmed.wav" });
	await httpReady;
	const waiterPromise = (hConfirmedConcurrent.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(sharedAudio, sharedNote, {
		audioLinkPath: "audio/shared-confirmed.wav",
		onTranscriptFileReady: async (file: TFile) => {
			waiterCallbacks.push(file.path);
		}
	});
	releaseHttp();
	const [primaryRes, waiterRes] = await Promise.all([primaryPromise, waiterPromise]);
	assert.ok(primaryRes?.transcriptFile);
	assert.equal(waiterRes?.transcriptFile.path, primaryRes.transcriptFile.path);
	assert.deepEqual(waiterCallbacks, [primaryRes.transcriptFile.path]);
	assert.equal(hConfirmedConcurrent.confirmCalls.length, 1);
	assert.equal(hConfirmedConcurrent.bridge.requests.length, 1);

	// 3. Cross-provider retry guard (including realtime volcengine-agentplan task -> Google blocked).
	const hRetry = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID });
	const retryAudio = hRetry.addAudio("audio/retry-other.wav");
	const taskId = createTaskId("transcription", retryAudio.path);
	(hRetry.plugin as unknown as { taskCenter: { upsertTask(t: unknown): void } }).taskCenter.upsertTask({
		id: taskId,
		kind: "transcription",
		title: retryAudio.name,
		status: "failed",
		stage: "实时识别中断",
		provider: "volcengine-agentplan",
		model: "bigmodel",
		targetPath: retryAudio.path
	});
	await (hRetry.plugin as unknown as {
		retryTranscriptionTask(a: string, s?: string, l?: string): Promise<void>;
	}).retryTranscriptionTask(retryAudio.path, undefined, undefined);
	assert.equal(hRetry.confirmCalls.length, 0);
	assert.equal(hRetry.bridge.requests.length, 0);

	// 4. Reverse direction: Google task cannot be silently redirected to SiliconFlow.
	assert.equal(canRetryWithGoogleGuard({
		previousTaskProvider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		hasPreviousTask: true,
		previousTaskCurrent: true,
		currentConfig: { provider: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1", model: "TeleAI/TeleSpeechASR", language: "auto" }
	}), false);

	// 5. Interrupted running Google task on restart becomes failed with no auto-resume.
	const interrupted = markInterruptedTasks(normalizeTaskCenterState({
		schemaVersion: 2,
		tasks: [{
			id: "transcription:audio/a.wav:",
			kind: "transcription",
			title: "a.wav",
			status: "running",
			stage: "正在转写分段 1/3",
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_MODEL,
			targetPath: "audio/a.wav",
			createdAt: 100,
			updatedAt: 100
		}]
	}).tasks);
	assert.equal(interrupted[0].status, "failed");
	assert.match(interrupted[0].error ?? "", /不保证可撤销/);
});

test("G2 (#8/#10 红线) 批量与补转遇限额立即停止后续上传并保留已完成结果，且绝不改变其他服务批量行为", async () => {
	// Positive/negative contract assertions for shouldStopBatchOnTranscriptionError
	const err429 = new TranscriptionError("rate_limited", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.rate_limited);
	const errQuota = new TranscriptionError("quota_exceeded", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.quota_exceeded);
	const errVerify = new TranscriptionError("free_tier_verification_required", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.free_tier_verification_required);
	const errRegion = new TranscriptionError("region_unavailable", GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.region_unavailable);
	assert.equal(shouldStopBatchOnTranscriptionError(GOOGLE_TRANSCRIBE_PROVIDER_ID, err429), true);
	assert.equal(shouldStopBatchOnTranscriptionError(GOOGLE_TRANSCRIBE_PROVIDER_ID, errQuota), true);
	assert.equal(shouldStopBatchOnTranscriptionError(GOOGLE_TRANSCRIBE_PROVIDER_ID, errVerify), true);
	assert.equal(shouldStopBatchOnTranscriptionError(GOOGLE_TRANSCRIBE_PROVIDER_ID, errRegion), true);
	// Other providers MUST NOT be affected.
	for (const other of ["aliyun-bailian", "siliconflow", "mosi", "meetingsense", "local-openai-compatible"]) {
		assert.equal(shouldStopBatchOnTranscriptionError(other, err429), false, other);
		assert.equal(shouldStopBatchOnTranscriptionError(other, errQuota), false, other);
		assert.equal(shouldStopBatchOnTranscriptionError(other, errVerify), false, other);
	}

	// 1. Batch note transcription with Google: file 1 succeeds, file 2 gets FREE_TIER_VERIFICATION_REQUIRED -> file 3 never confirmed or posted.
	for (const limitScenario of [
		{ name: "429", response: createHttpResponse(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "rate limit" } }) },
		{ name: "403-verify", response: createHttpResponse(403, { error: { code: 403, status: "PERMISSION_DENIED", message: "FREE_TIER_VERIFICATION_REQUIRED" } }) }
	]) {
		const h = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID, confirmBeforeTranscription: false });
		const f1 = h.addAudio(`audio/${limitScenario.name}-1.wav`);
		const f2 = h.addAudio(`audio/${limitScenario.name}-2.wav`);
		const f3 = h.addAudio(`audio/${limitScenario.name}-3.wav`);
		const noteContent = `![[${f1.path}]]\n![[${f2.path}]]\n![[${f3.path}]]\n`;
		const note = h.addMarkdown(`notes/batch-${limitScenario.name}.md`, noteContent);
		// Pre-seed safe transcript for f2? Keep f2 missing so f1 succeeds, f2 hits limit, f3 skipped.
		// Note: handleTranscribeAllAudioInCurrentNote iterates unique in reverse-dedup order, so unique order is [f3, f2, f1] or [f1, f2, f3] depending on Map.
		// Queue: 1st POST succeeds, 2nd POST fails with limit, 3rd POST must NEVER happen.
		h.bridge.queueResponse(createGoogleSuccessResponse("第一个音频完成正文。"));
		h.bridge.queueResponse(limitScenario.response);
		const editor = {
			getValue: () => h.textFiles.get(note.path) ?? noteContent
		};
		await (h.plugin as unknown as {
			handleTranscribeAllAudioInCurrentNote(e: unknown, v: unknown): Promise<string>;
		}).handleTranscribeAllAudioInCurrentNote(editor, { file: note });

		assert.equal(h.confirmCalls.length, 2, `${limitScenario.name}: 3rd file must not prompt`);
		assert.equal(h.bridge.requests.length, 2, `${limitScenario.name}: 3rd file must not POST`);
		const completedTranscripts = [...h.textFiles.entries()].filter(([path, text]) =>
			path.endsWith(".transcript.md") && text.includes("第一个音频完成正文。")
		);
		assert.equal(completedTranscripts.length, 1, `${limitScenario.name}: 1st completed transcript must remain`);
	}

	// 2. Non-Google provider (SiliconFlow) batch on 429 MUST continue to 3rd file (unchanged behavior).
	const hSf = createPluginHarness({ provider: "siliconflow", confirmBeforeTranscription: false });
	const sf1 = hSf.addAudio("audio/sf-1.wav");
	const sf2 = hSf.addAudio("audio/sf-2.wav");
	const sf3 = hSf.addAudio("audio/sf-3.wav");
	const sfNoteContent = `![[${sf1.path}]]\n![[${sf2.path}]]\n![[${sf3.path}]]\n`;
	const sfNote = hSf.addMarkdown("notes/sf-batch.md", sfNoteContent);
	hSf.bridge.queueResponse(createHttpResponse(200, { text: "硅基第1条" }));
	hSf.bridge.queueResponse(createHttpResponse(429, { message: "rate limited" }));
	hSf.bridge.queueResponse(createHttpResponse(200, { text: "硅基第3条" }));
	await (hSf.plugin as unknown as {
		handleTranscribeAllAudioInCurrentNote(e: unknown, v: unknown): Promise<string>;
	}).handleTranscribeAllAudioInCurrentNote({ getValue: () => hSf.textFiles.get(sfNote.path) ?? sfNoteContent }, { file: sfNote });
	assert.equal(hSf.bridge.requests.length, 3, "SiliconFlow batch must keep original behavior and proceed to file 3");

	// 3. runCompletion (补转入口) with Google stops after limit error & preserves existing transcripts.
	const hComp = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID, confirmBeforeTranscription: false });
	const c1 = hComp.addAudio("audio/c1.wav");
	const c2 = hComp.addAudio("audio/c2.wav");
	const c3 = hComp.addAudio("audio/c3.wav");
	const cNote = hComp.addMarkdown("notes/comp.md", `![[${c1.path}]]\n![[${c2.path}]]\n![[${c3.path}]]\n`);
	const scan = await scanRecordings(
		(hComp.plugin as unknown as { scanServices(): Parameters<typeof scanRecordings>[0] }).scanServices(),
		cNote as never,
		{ kind: "note", start: "", end: "" }
	);
	assert.equal(scan.rows.length, 3);
	const snapshot = (hComp.plugin as unknown as { completionConfig(): string }).completionConfig();
	hComp.bridge.queueResponse(createGoogleSuccessResponse("补转第一场完成。"));
	hComp.bridge.queueResponse(createHttpResponse(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota exceeded" } }));
	const summary = await (hComp.plugin as unknown as {
		runCompletion(r: unknown[], m: string, s: string): Promise<string>;
	}).runCompletion(scan.rows, "transcript", snapshot);
	assert.equal(hComp.confirmCalls.length, 2);
	assert.equal(hComp.bridge.requests.length, 2);
	assert.match(summary, /停止后续上传/);
	assert.match(hComp.textFiles.get("audio/c1.transcript.md") ?? "", /补转第一场完成。/);
	assert.equal(hComp.textFiles.has("audio/c3.transcript.md"), false);
});

test("G3/G4/G5 原稿保护、混合标签保留文字与时间、多段不扁平化、回链失败不逆转成功、诊断包无敏感泄漏", async () => {
	const h = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID, skipExistingTranscript: false });
	const audio = h.addAudio("audio/protected.wav");
	const note = h.addMarkdown("notes/protected.md", "![[audio/protected.wav]]");
	const service = new TranscriptService(h.app as never, h.plugin.settings);
	const analysis = new AnalysisService(h.app as never);
	const template = { id: "minutes", name: "会议纪要", version: "1" };

	// Create existing transcript with manual edits + AI analysis + custom nested frontmatter.
	const initialFile = await service.writeSuccessTranscript(audio, note, {
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_MODEL,
		text: "初始正式稿"
	});
	await analysis.readTranscriptText(initialFile, template.id);
	await analysis.writeAnalysisToTranscript(initialFile, template as never, {
		provider: "openai-official",
		model: "gpt-5.4-mini",
		text: "重要会议纪要内容"
	}, "zh");
	const editedDoc = (h.textFiles.get(initialFile.path) ?? "")
		.replace("---\n", "---\ncustom_meta:\n  owner: 产品组\n  keep: true\n")
		.replace("初始正式稿", "用户手工修订后的正式稿") + "\n\n## 人工批注\n保留这条批注。\n";
	h.textFiles.set(initialFile.path, editedDoc);

	// 1. On 429 / empty / non-STOP / cancel -> existing hand-edited transcript + AI + custom frontmatter remain untouched.
	h.bridge.queueResponse(createHttpResponse(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota" } }));
	const failRes = await (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ analysisEligible: boolean } | null>;
	}).processAudioToTranscript(audio, note, { forceTranscription: true, audioLinkPath: "audio/protected.wav" });
	assert.equal(failRes?.analysisEligible ?? false, false);
	assert.equal(h.textFiles.get(initialFile.path), editedDoc);

	// 2. Empty/blocked non-STOP response -> rejected, safe transcript untouched.
	h.bridge.queueResponse(createHttpResponse(200, { candidates: [{ finishReason: "SAFETY", content: { parts: [] } }] }));
	const blockedRes = await (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ analysisEligible: boolean } | null>;
	}).processAudioToTranscript(audio, note, { forceTranscription: true, audioLinkPath: "audio/protected.wav" });
	assert.equal(blockedRes?.analysisEligible ?? false, false);
	assert.equal(h.textFiles.get(initialFile.path), editedDoc);

	// 3. Hand-edited transcript conflict on new success -> old transcript preserved, new output saved as candidate.
	h.bridge.queueResponse(createGoogleSuccessResponse("新转写候选正文"));
	await (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(audio, note, { forceTranscription: true, audioLinkPath: "audio/protected.wav" });
	assert.equal(h.textFiles.get(initialFile.path), editedDoc);
	const inspected = await service.inspect(audio);
	assert.ok(inspected.history.some((v) => v.kind === "candidate" && v.content.includes("新转写候选正文")));

	// 4. Backlink failure must NOT reverse transcription success.
	const hBacklink = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID, analysisEnabled: true });
	const audioBl = hBacklink.addAudio("audio/backlink.wav");
	const noteBl = hBacklink.addMarkdown("notes/backlink.md", "![[audio/backlink.wav]]");
	hBacklink.bridge.queueResponse(createGoogleSuccessResponse("回链失败但转写成功正文。"));
	const resBl = await (hBacklink.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile; analysisEligible: boolean } | null>;
	}).processAudioToTranscript(audioBl, noteBl, {
		audioLinkPath: "audio/backlink.wav",
		onTranscriptFileReady: async () => {
			throw new Error("simulated backlink write error");
		}
	});
	assert.ok(resBl?.transcriptFile);
	assert.equal(resBl.analysisEligible, true);
	assert.match(hBacklink.textFiles.get(resBl.transcriptFile.path) ?? "", /回链失败但转写成功正文。/);
	const blTask = hBacklink.plugin.getTaskCenterTasks().find((t) => t.targetPath === audioBl.path);
	assert.equal(blTask?.status, "success");

	// 5. Mixed-label & multi-segment rendering: preserve ALL text + valid timestamps, no invented speakers, per-segment speaker reset.
	const mixedMultiSegment: TranscriptionResult = {
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_MODEL,
		text: "第一句。无标签带时间句。无标签无时间句。第二段第一句。",
		// Even if top-level utterances were mistakenly present, multi-segment Google must stay scoped per segment.
		utterances: [{ speakerId: "spk:0", text: "不应扁平化", startSeconds: 0, endSeconds: 1 }],
		segments: [
			{
				index: 1,
				total: 2,
				startSeconds: 0,
				endSeconds: 900,
				text: "第一句。无标签带时间句。无标签无时间句。",
				utterances: [
					{ speakerId: "spk:0", text: "第一句。", startSeconds: 0, endSeconds: 3 },
					{ speakerId: "", text: "无标签带时间句。", startSeconds: 3, endSeconds: 6 },
					{ speakerId: "", text: "无标签无时间句。" },
					{ speakerId: "spk:1", text: "第二位发言。", startSeconds: 8, endSeconds: 10 }
				]
			},
			{
				index: 2,
				total: 2,
				startSeconds: 900,
				endSeconds: 1200,
				text: "第二段第一句。",
				utterances: [
					{ speakerId: "spk:5", text: "第二段第一句。", startSeconds: 902, endSeconds: 905 }
				]
			}
		]
	};
	assert.deepEqual(validateResult(mixedMultiSegment, 1200), []);
	const rendered = renderTranscriptTemplate({
		app: h.app as never,
		audioFile: audio,
		transcriptPath: "audio/protected.transcript.md",
		result: mixedMultiSegment,
		copyLanguage: "zh",
		speakerLabelStyle: "speaker-with-time"
	});
	assert.doesNotMatch(rendered, /不应扁平化/);
	assert.match(rendered, /## 分段 01（00:00-15:00）/);
	assert.match(rendered, /## 分段 02（15:00-20:00）/);
	assert.match(rendered, /\*\*说话人 1（00:00-00:03）\*\*\n\n第一句。/);
	assert.match(rendered, /\*\*说话人未识别（00:03-00:06）\*\*\n\n无标签带时间句。/);
	assert.match(rendered, /\*\*说话人未识别\*\*\n\n无标签无时间句。/);
	assert.match(rendered, /\*\*说话人 2（00:08-00:10）\*\*\n\n第二位发言。/);
	// Segment 2 resets speaker numbering back to 说话人 1 with global timestamp 15:02-15:05 (offset once).
	assert.match(rendered, /## 分段 02[\s\S]*\*\*说话人 1（15:02-15:05）\*\*\n\n第二段第一句。/);
	const sealed = await sealGeneratedBlock(rendered, ["部分片段缺少说话人标记，已保留全部原文"]);
	assert.equal(qualityWarnings(sealed).length, 1);
	assert.match(formalBody(sealed), /无标签带时间句/);
	assert.match(formalBody(sealed), /无标签无时间句/);

	// 6. Segment timestamp tolerance aligns with protocol (Math.max(1, duration * 0.001)): +0.8s on 30s tail passes, +1.5s rejects.
	assert.deepEqual(validateResult({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_MODEL,
		text: "短尾合理容差",
		segments: [{
			index: 1,
			total: 1,
			startSeconds: 0,
			endSeconds: 30,
			text: "短尾合理容差",
			utterances: [{ speakerId: "spk:0", text: "短尾合理容差", startSeconds: 28, endSeconds: 30.8 }]
		}]
	}, 30), []);
	assert.throws(() => validateResult({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_MODEL,
		text: "越界",
		segments: [{
			index: 1,
			total: 1,
			startSeconds: 0,
			endSeconds: 30,
			text: "越界",
			utterances: [{ speakerId: "spk:0", text: "越界", startSeconds: 28, endSeconds: 31.5 }]
		}]
	}, 30), /时间戳/);

	// 7. Checkpoint identity binds language and segmentation contract; language change invalidates resume.
	const idZh = createTranscriptionCheckpointIdentity(audio, {
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: GOOGLE_TRANSCRIBE_MODEL,
		language: "zh"
	});
	const idEn = createTranscriptionCheckpointIdentity(audio, {
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: GOOGLE_TRANSCRIBE_MODEL,
		language: "en"
	});
	assert.notEqual(idZh.configurationFingerprint, idEn.configurationFingerprint);

	// 8. Diagnostic archive for Google task excludes API key, raw response, transcript text, and audio filename/path.
	const archive = createDiagnosticArchive({
		pluginVersion: "0.6.3",
		platform: Platform.isMobile ? "mobile" : "desktop",
		applicationLanguage: "zh-CN",
		sessions: [],
		tasks: [{
			id: "session-google-1",
			kind: "transcription",
			status: "failed",
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_MODEL,
			diagnosticSessionId: "session-google-1",
			error: sanitizeDiagnosticText(GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS.rate_limited)
		}]
	});
	const files = unzipSync(archive.bytes);
	const manifestText = strFromU8(files["manifest.json"]);
	assert.doesNotMatch(manifestText, /fixture-google-secret-key|protected\.wav|初始正式稿|AIza/);
	assert.match(manifestText, /session-google-1/);
});

test("G5 (#17 竞态 1) writeSuccessTranscript 提交前竞态中止写入保护旧稿且收敛非 running 终态，写成功后终态与分析一致", async () => {
	// 1. After provider + initial assertGeminiCurrent pass, mutate config/key/source right inside vault.process (pre-commit critical section).
	for (const raceCase of [
		{ name: "language-changed-pre-commit", mutate: (h: ReturnType<typeof createPluginHarness>) => { h.plugin.settings.offlineTranscription.language = "en"; } },
		{ name: "key-rotated-pre-commit", mutate: (h: ReturnType<typeof createPluginHarness>) => { h.secrets.set(getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID), "rotated-pre-commit"); } },
		{ name: "source-became-private-pre-commit", mutate: (h: ReturnType<typeof createPluginHarness>) => { h.textFiles.set("notes/race.md", "---\necho_notes_private: true\n---\n![[audio/race.wav]]"); } }
	]) {
		const h = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			language: "zh",
			skipExistingTranscript: false,
			analysisEnabled: true
		});
		const audio = h.addAudio("audio/race.wav");
		const note = h.addMarkdown("notes/race.md", "![[audio/race.wav]]");
		const svc = new TranscriptService(h.app as never, h.plugin.settings);
		await svc.writeSuccessTranscript(audio, note, {
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_MODEL,
			text: "受保护的原有安全稿"
		});
		const originalDoc = h.textFiles.get("audio/race.transcript.md")!;

		// Inject the race right before TranscriptService commits (during hidden journal write / before vault.process).
		let mutated = false;
		const origWrite = h.app.vault.adapter.write;
		h.app.vault.adapter.write = async (path: string, data: string) => {
			if (!mutated && path.includes("candidate-")) {
				mutated = true;
				raceCase.mutate(h);
			}
			return origWrite(path, data);
		};
		// Also test mutation right before candidate creation (inside renderSuccess / commit entry) by wrapping vault.read on transcript check:
		if (raceCase.name === "source-became-private-pre-commit") {
			const origRead = h.app.vault.read;
			let readCount = 0;
			h.app.vault.read = async (file: TFile) => {
				const out = await origRead(file);
				readCount += 1;
				// Mutate source note right after provider finishes and writeSuccessTranscript starts committing.
				if (!mutated && file.path === "audio/race.transcript.md" && readCount >= 2) {
					mutated = true;
					raceCase.mutate(h);
				}
				return out;
			};
		}

		h.bridge.queueResponse(createGoogleSuccessResponse("竞态新稿不应覆写旧稿"));
		const res = await (h.plugin as unknown as {
			processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
		}).processAudioToTranscript(audio, note, { forceTranscription: true, audioLinkPath: "audio/race.wav" });
		assert.equal(res, null, raceCase.name);
		assert.equal(h.textFiles.get("audio/race.transcript.md"), originalDoc, `${raceCase.name}: existing transcript must stay untouched`);
		const task = h.plugin.getTaskCenterTasks().find((t) => t.targetPath === audio.path);
		assert.ok(task, `${raceCase.name}: task must exist`);
		assert.notEqual(task.status, "running", `${raceCase.name}: task must converge to non-running terminal state`);
	}

	// 2. Once writeSuccessTranscript actually commits, task converges to "success" (never stuck in "running") even if config changes afterward.
	const hCommitted = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		language: "zh",
		analysisEnabled: true
	});
	const audioOk = hCommitted.addAudio("audio/committed.wav");
	const noteOk = hCommitted.addMarkdown("notes/committed.md", "![[audio/committed.wav]]");
	const origProcess = hCommitted.app.vault.process;
	hCommitted.app.vault.process = async (file: TFile, updater: (current: string) => string) => {
		const next = await origProcess(file, updater);
		if (file.path.endsWith(".transcript.md") && next.includes("status: done")) {
			// Change language AFTER disk commit of the final done transcript succeeded.
			hCommitted.plugin.settings.offlineTranscription.language = "en";
		}
		return next;
	};
	hCommitted.bridge.queueResponse(createGoogleSuccessResponse("已落盘的正式转写稿"));
	const committedRes = await (hCommitted.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile; analysisEligible: boolean } | null>;
	}).processAudioToTranscript(audioOk, noteOk, { audioLinkPath: "audio/committed.wav" });
	assert.ok(committedRes?.transcriptFile);
	assert.equal(committedRes.analysisEligible, true);
	assert.match(hCommitted.textFiles.get(committedRes.transcriptFile.path) ?? "", /已落盘的正式转写稿/);
	const committedTask = hCommitted.plugin.getTaskCenterTasks().find((t) => t.targetPath === audioOk.path);
	assert.equal(committedTask?.status, "success");
});

test("G2/G5 (#17 竞态 2) 上传确认后中途开启 AI 分析或切换分析目标时阻止越权外发，保留转写稿并收敛成功终态，不影响非 Google 服务", async () => {
	// Case 1: Confirmed with analysisEnabled=false -> toggled to true mid-flight -> transcript saved, task=success, analysis blocked with notice.
	const hOffToOn = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		analysisEnabled: false
	});
	const audio1 = hOffToOn.addAudio("audio/ai-off-to-on.wav");
	const note1 = hOffToOn.addMarkdown("notes/ai-off-to-on.md", "![[audio/ai-off-to-on.wav]]");
	hOffToOn.bridge.queueResponse(() => {
		hOffToOn.plugin.settings.analysisEnabled = true;
		hOffToOn.plugin.settings.analysisProvider = "openai-official";
		hOffToOn.plugin.settings.analysisBaseUrl = "https://api.openai.com/v1";
		hOffToOn.plugin.settings.analysisModel = "gpt-5.4-mini";
		return createGoogleSuccessResponse("确认时关闭分析，中途开启分析的正文。");
	});
	const res1 = await (hOffToOn.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile; analysisEligible: boolean; analysisBlockedByConfirmation?: boolean } | null>;
	}).processAudioToTranscript(audio1, note1, { audioLinkPath: "audio/ai-off-to-on.wav" });
	assert.ok(res1?.transcriptFile);
	assert.equal(res1.analysisEligible, false);
	assert.equal(res1.analysisBlockedByConfirmation, true);
	assert.match(hOffToOn.textFiles.get(res1.transcriptFile.path) ?? "", /确认时关闭分析，中途开启分析的正文。/);
	assert.equal(hOffToOn.plugin.getTaskCenterTasks().find((t) => t.targetPath === audio1.path)?.status, "success");
	assert.ok(hOffToOn.bridge.notices.some((msg) => msg.includes("手动触发") && msg.includes("开启了 AI 分析")));

	// Case 2: Confirmed with target A -> switched to target B mid-flight -> transcript saved, task=success, no auto analysis to B, notice shown.
	const hSwitchTarget = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		analysisEnabled: true
	});
	hSwitchTarget.plugin.settings.analysisProvider = "ollama";
	hSwitchTarget.plugin.settings.analysisBaseUrl = "http://localhost:11434/v1";
	hSwitchTarget.plugin.settings.analysisModel = "qwen3:8b";
	const audio2 = hSwitchTarget.addAudio("audio/ai-switch.wav");
	const note2 = hSwitchTarget.addMarkdown("notes/ai-switch.md", "![[audio/ai-switch.wav]]");
	const startedAnalysis: string[] = [];
	(hSwitchTarget.plugin as unknown as { startAnalysisTasks: (file: TFile) => void }).startAnalysisTasks = (file: TFile) => {
		startedAnalysis.push(file.path);
	};
	hSwitchTarget.bridge.queueResponse(() => {
		hSwitchTarget.plugin.settings.analysisProvider = "openai-official";
		hSwitchTarget.plugin.settings.analysisBaseUrl = "https://api.openai.com/v1";
		hSwitchTarget.plugin.settings.analysisModel = "gpt-5.4";
		return createGoogleSuccessResponse("确认时为目标 A，中途切换目标 B 的正文。");
	});
	await (hSwitchTarget.plugin as unknown as {
		handleTranscribeAllAudioInCurrentNote(e: unknown, v: unknown): Promise<string>;
	}).handleTranscribeAllAudioInCurrentNote({ getValue: () => "![[audio/ai-switch.wav]]" }, { file: note2 });
	assert.equal(startedAnalysis.length, 0, "Must not auto-send transcript to unconfirmed target B");
	assert.match(hSwitchTarget.textFiles.get("audio/ai-switch.transcript.md") ?? "", /确认时为目标 A，中途切换目标 B 的正文。/);
	assert.equal(hSwitchTarget.plugin.getTaskCenterTasks().find((t) => t.targetPath === audio2.path)?.status, "success");
	assert.ok(hSwitchTarget.bridge.notices.some((msg) => msg.includes("手动触发") && msg.includes("不一致")));

	// Case 3: Confirmed with target A and unchanged -> auto analysis proceeds normally.
	const hUnchanged = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		analysisEnabled: true
	});
	hUnchanged.plugin.settings.analysisProvider = "ollama";
	hUnchanged.plugin.settings.analysisBaseUrl = "http://localhost:11434/v1";
	hUnchanged.plugin.settings.analysisModel = "qwen3:8b";
	hUnchanged.addAudio("audio/ai-same.wav");
	const note3 = hUnchanged.addMarkdown("notes/ai-same.md", "![[audio/ai-same.wav]]");
	const startedSame: string[] = [];
	(hUnchanged.plugin as unknown as { startAnalysisTasks: (file: TFile) => void }).startAnalysisTasks = (file: TFile) => {
		startedSame.push(file.path);
	};
	hUnchanged.bridge.queueResponse(createGoogleSuccessResponse("目标一致可正常衔接分析的正文。"));
	await (hUnchanged.plugin as unknown as {
		handleTranscribeAllAudioInCurrentNote(e: unknown, v: unknown): Promise<string>;
	}).handleTranscribeAllAudioInCurrentNote({ getValue: () => "![[audio/ai-same.wav]]" }, { file: note3 });
	assert.deepEqual(startedSame, ["audio/ai-same.transcript.md"]);

	// Case 4: Non-Google provider (SiliconFlow) keeps original behavior unchanged even if analysisEnabled flips mid-flight.
	const hSf = createPluginHarness({
		provider: "siliconflow",
		confirmBeforeTranscription: false,
		analysisEnabled: false
	});
	const audioSf = hSf.addAudio("audio/sf-ai.wav");
	hSf.bridge.queueResponse(() => {
		hSf.plugin.settings.analysisEnabled = true;
		return createHttpResponse(200, { text: "硅基保持原行为正文" });
	});
	const resSf = await (hSf.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile; analysisEligible: boolean } | null>;
	}).processAudioToTranscript(audioSf, undefined, {});
	assert.ok(resSf?.transcriptFile);
	assert.equal(resSf.analysisEligible, true);
});
