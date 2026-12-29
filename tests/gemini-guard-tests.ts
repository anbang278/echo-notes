import assert from "node:assert/strict";
import { test } from "node:test";
import { unzipSync, strFromU8 } from "fflate";
import { Platform, type RequestUrlResponse } from "obsidian";
import {
	MockDomElement,
	TFile,
	notices as guardNotices,
	openedModals as guardOpenedModals,
	queueResponse as queueGuardResponse,
	requests as guardRequests,
	resetGuardRuntime
} from "./fixtures/gemini-guard-obsidian";
import EchoNotesPlugin from "../src/main";
import { AnalysisService } from "../src/analysis/analysis-service";
import { createDiagnosticArchive } from "../src/diagnostics/diagnostic-export";
import { sanitizeDiagnosticData, sanitizeDiagnosticText, sanitizeDiagnosticUrl } from "../src/diagnostics/diagnostic-store";
import type { DiagnosticSession } from "../src/diagnostics/diagnostic-types";
import {
	GOOGLE_TRANSCRIBE_35_MODEL_ID,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	formatGoogleTranscribeModelDisplayLabel
} from "../src/providers/gemini-model-catalog";
import {
	GOOGLE_TRANSCRIBE_CONTROLLED_ERRORS,
	GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
	TranscriptionError,
	formatGoogleTranscribeControlledErrorMessage,
	getGoogleTranscribeControlledErrorMessage,
	inferGoogleFailureKindFromCode,
	isControlledGoogleTranscribeErrorMessage,
	sanitizeGoogleTranscribeErrorDetails,
	shouldStopBatchOnTranscriptionError,
	type GoogleTranscribeErrorDetails,
	type GoogleTranscribeFailureKind,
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
	normalizeEchoNotesSettings
} from "../src/settings/settings";
import { readableFailure, savedProgress } from "../src/task-center/recording-completion";
import { scanRecordings } from "../src/task-center/recording-scan";
import {
	formatTaskDetailsForClipboard,
	getTaskFailureGuidance,
	getTaskNextStep,
	resolveGoogleTaskFailureDetails
} from "../src/task-center/task-center-copy";
import {
	createTaskId,
	markInterruptedTasks,
	normalizeTaskCenterState,
	type EchoNotesTask
} from "../src/task-center/task-center-store";
import { EchoNotesTaskCenterView } from "../src/task-center/task-center-view";
import { runAudioChunkPipeline } from "../src/audio/audio-chunk-pipeline";
import { WAV_SEGMENT_SAMPLE_RATE } from "../src/audio/audio-segmenter";
import {
	createLegacyGoogle064ConfigurationFingerprint,
	createTranscriptionCheckpoint,
	createTranscriptionCheckpointIdentity,
	parseTranscriptionCheckpoint,
	readResumableTranscriptionSegments,
	renderTranscriptionCheckpoint
} from "../src/transcript/transcript-checkpoint";
import { TranscriptService } from "../src/transcript/transcript-service";
import { renderTranscriptTemplate, renderTranscriptionUtterances } from "../src/transcript/transcript-template";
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
	model?: string;
	confirmBeforeTranscription?: boolean;
	apiKey?: string;
	language?: string;
	copyLanguage?: "zh" | "en";
	skipExistingTranscript?: boolean;
	analysisEnabled?: boolean;
	useRealConfirmModal?: boolean;
	sharedSecrets?: Map<string, string>;
	sharedLocalStorage?: Map<string, unknown>;
	localStorageLoad?: (key: string, backing: Map<string, unknown>) => unknown;
	localStorageSave?: (key: string, data: unknown | null, backing: Map<string, unknown>) => void;
	confirmHandler?: (
		audioFile: TFile,
		settings: unknown
	) =>
		| Promise<boolean | { confirmed: boolean; allowGoogle503Retry?: boolean; rememberChoice?: boolean }>
		| boolean
		| { confirmed: boolean; allowGoogle503Retry?: boolean; rememberChoice?: boolean };
}

function createPluginHarness(options: HarnessOptions = {}) {
	const bridge = getBridge();
	bridge.reset();

	const tree = new Map<string, TFile>();
	const textFiles = new Map<string, string>();
	const binaryFiles = new Map<string, ArrayBuffer>();
	const hiddenFiles = new Map<string, string>();
	const folders = new Set<string>();
	const secrets = options.sharedSecrets ?? new Map<string, string>();
	const localStorageMap = options.sharedLocalStorage ?? new Map<string, unknown>();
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
		loadLocalStorage: (key: string) => {
			if (options.localStorageLoad) {
				return options.localStorageLoad(key, localStorageMap);
			}
			return localStorageMap.has(key) ? localStorageMap.get(key) : null;
		},
		saveLocalStorage: (key: string, data: unknown | null) => {
			if (options.localStorageSave) {
				options.localStorageSave(key, data, localStorageMap);
				return;
			}
			if (data === null || data === undefined) {
				localStorageMap.delete(key);
			} else {
				localStorageMap.set(key, data);
			}
		},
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
		copyLanguage: options.copyLanguage ?? "zh",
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
			model: options.model ?? (provider === GOOGLE_TRANSCRIBE_PROVIDER_ID
				? GOOGLE_TRANSCRIBE_MODEL
				: provider === "siliconflow"
					? "TeleAI/TeleSpeechASR"
					: DEFAULT_SETTINGS.offlineTranscription.model),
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
	} else if (!secrets.has(getTranscriptionApiKeySecretId(provider))) {
		secrets.set(getTranscriptionApiKeySecretId(provider), "fixture-google-secret-key-001");
	}

	const confirmCalls: string[] = [];
	if (!options.useRealConfirmModal) {
		const confirmHandler = options.confirmHandler ?? (() => true);
		(plugin as unknown as {
			confirmTranscriptionUpload: (
				file: TFile,
				s: unknown
			) => Promise<boolean | { confirmed: boolean; allowGoogle503Retry?: boolean; rememberChoice?: boolean }>;
		}).confirmTranscriptionUpload = async (audioFile: TFile, currentSettings: unknown) => {
			confirmCalls.push(audioFile.path);
			return await confirmHandler(audioFile, currentSettings);
		};
	}

	return {
		app,
		plugin,
		bridge,
		secrets,
		localStorageMap,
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
		"15 min",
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

test("0.6.5 验收 A：全量中英文受控错误格式化、0 已完成分段防误报、无依据绝不推断 401/403、恶意拼接严格拒绝", () => {
	const allKinds: readonly GoogleTranscribeFailureKind[] = [
		"http_400",
		"http_401",
		"http_403",
		"http_413",
		"http_415",
		"http_429",
		"http_500",
		"http_502",
		"http_503",
		"http_504",
		"http_other",
		"authentication_failed",
		"free_tier_verification_required",
		"region_unavailable",
		"quota_exceeded",
		"invalid_model",
		"invalid_response",
		"response_truncated",
		"response_blocked",
		"response_incomplete",
		"response_empty",
		"response_structure_invalid",
		"response_json_invalid",
		"audio_decode_error",
		"missing_api_key",
		"unsupported_format",
		"unsupported_audio",
		"timeout",
		"network",
		"cancelled",
		"source_changed",
		"local_configuration_changed"
	];

	const statusForKind = (kind: GoogleTranscribeFailureKind): number | undefined => {
		const match = /^http_(\d{3})$/.exec(kind);
		if (match) return Number(match[1]);
		if (kind === "http_other") return 520;
		return undefined;
	};

	for (const kind of allKinds) {
		const detailsZero: GoogleTranscribeErrorDetails = {
			failureKind: kind,
			httpStatus: statusForKind(kind),
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			segmentIndex: 1,
			totalSegments: 4,
			segmentStartSeconds: 0,
			segmentEndSeconds: 300,
			completedSegments: 0,
			retryAttempts: 0,
			maxRetryAttempts: GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
			retryConsentGranted: false,
			...(kind === "http_503" ? { suggestedWaitSeconds: 10 } : {})
		};
		const zh = formatGoogleTranscribeControlledErrorMessage("api_error", detailsZero, "zh");
		const en = formatGoogleTranscribeControlledErrorMessage("api_error", detailsZero, "en");
		assert.equal(isControlledGoogleTranscribeErrorMessage(zh), true, `zh must be controlled for ${kind}: ${zh}`);
		assert.equal(isControlledGoogleTranscribeErrorMessage(en), true, `en must be controlled for ${kind}: ${en}`);
		assert.doesNotMatch(zh, /保留已完成/, `zh completedSegments=0 must never claim preserved for ${kind}: ${zh}`);
		assert.doesNotMatch(en, /preserved completed/i, `en completedSegments=0 must never claim preserved for ${kind}: ${en}`);

		// With completedSegments > 0, preserved completed segments IS reported.
		const detailsPartial: GoogleTranscribeErrorDetails = {
			...detailsZero,
			segmentIndex: 3,
			completedSegments: 2
		};
		const zhPartial = formatGoogleTranscribeControlledErrorMessage("api_error", detailsPartial, "zh");
		const enPartial = formatGoogleTranscribeControlledErrorMessage("api_error", detailsPartial, "en");
		assert.equal(isControlledGoogleTranscribeErrorMessage(zhPartial), true, `zh partial controlled for ${kind}`);
		assert.equal(isControlledGoogleTranscribeErrorMessage(enPartial), true, `en partial controlled for ${kind}`);
		assert.match(zhPartial, /已保留已完成分段（2\/4）/);
		assert.match(enPartial, /preserved completed segments \(2\/4\)/);
	}

	// Never invent HTTP 401/403 when authentication_failed lacks status evidence.
	assert.equal(inferGoogleFailureKindFromCode("authentication_failed"), "authentication_failed");
	assert.equal(inferGoogleFailureKindFromCode("authentication_failed", 401), "http_401");
	assert.equal(inferGoogleFailureKindFromCode("authentication_failed", 403), "http_403");
	assert.equal(inferGoogleFailureKindFromCode("api_error"), "http_other");
	const authNoStatusZh = formatGoogleTranscribeControlledErrorMessage("authentication_failed", {
		failureKind: inferGoogleFailureKindFromCode("authentication_failed"),
		completedSegments: 0,
		retryAttempts: 0,
		maxRetryAttempts: 2,
		retryConsentGranted: false
	}, "zh");
	assert.doesNotMatch(authNoStatusZh, /401|403/);
	assert.equal(isControlledGoogleTranscribeErrorMessage(authNoStatusZh), true);

	// Sanitizer drops unknown/injected models and invalid session IDs.
	const sanitized = sanitizeGoogleTranscribeErrorDetails({
		failureKind: "http_503",
		httpStatus: 503,
		model: "gemini-evil-injected",
		diagnosticSessionId: "../../secret/path",
		completedSegments: 0,
		retryAttempts: 0,
		maxRetryAttempts: 2,
		retryConsentGranted: false
	});
	assert.equal(sanitized?.model, undefined);
	assert.equal(sanitized?.diagnosticSessionId, undefined);

	// Malicious appended raw text / secrets / forged 0-completed preserved claim MUST be rejected.
	const valid503Zh = formatGoogleTranscribeControlledErrorMessage("api_error", {
		failureKind: "http_503",
		httpStatus: 503,
		segmentIndex: 1,
		totalSegments: 2,
		segmentStartSeconds: 0,
		segmentEndSeconds: 300,
		completedSegments: 0,
		retryAttempts: 0,
		maxRetryAttempts: 2,
		retryConsentGranted: false,
		suggestedWaitSeconds: 10
	}, "zh");
	const valid503En = formatGoogleTranscribeControlledErrorMessage("api_error", {
		failureKind: "http_503",
		httpStatus: 503,
		segmentIndex: 1,
		totalSegments: 2,
		segmentStartSeconds: 0,
		segmentEndSeconds: 300,
		completedSegments: 0,
		retryAttempts: 0,
		maxRetryAttempts: 2,
		retryConsentGranted: false,
		suggestedWaitSeconds: 10
	}, "en");
	const maliciousInputs = [
		`${valid503Zh} raw-body-secret-AIzaSyLeak12345678901234`,
		`${valid503Zh.slice(0, -1)}；raw-body-leak。`,
		`${valid503En} leaked-transcript-text`,
		`${valid503En.slice(0, -1)}; raw-response-leak.`,
		"分段 1/2（00:00-05:00）转写失败：Google 转写服务暂不可用（HTTP 503，无法仅凭此状态码判断具体原因）；已保留已完成分段（0/2）。",
		"分段 1/2（00:00-05:00）转写失败：HTTP 503 secret-body",
		".",
		"。"
	];
	for (const payload of maliciousInputs) {
		assert.equal(isControlledGoogleTranscribeErrorMessage(payload), false, `must reject malicious payload: ${payload}`);
	}
	assert.doesNotMatch(readableFailure("HTTP 403 Google raw secret-token-abc"), /secret-token-abc/);
});

test("0.6.5 验收 B：上传确认复用与原生 503 重试 checkbox（默认关、双模型展示、不持久化、不影响他厂）", async () => {
	// 1. Preview copy: Google AI Studio (no duplicate "(Google)"), both models with exact price prefixes, accurate 15/30 min official vs plugin ≤15 min conservative limit.
	for (const modelId of [GOOGLE_TRANSCRIBE_DEFAULT_MODEL, GOOGLE_TRANSCRIBE_35_MODEL_ID] as const) {
		const zhPreview = buildTranscriptionUploadPreview(
			{
				provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
				baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
				model: modelId,
				language: "auto",
				copyLanguage: "zh",
				analysisEnabled: false,
				analysisProvider: "openai-official",
				analysisBaseUrl: "https://api.openai.com/v1",
				analysisModel: "gpt-5.4-mini"
			},
			{ name: "meeting.wav", path: "Audio/meeting.wav", stat: { size: 4096 } }
		);
		const zhServiceRow = zhPreview.rows.find((row) => row.label === "转写服务商");
		const zhModelRow = zhPreview.rows.find((row) => row.label === "转写模型");
		assert.equal(zhServiceRow?.value, "Google AI Studio");
		assert.doesNotMatch(zhServiceRow?.value ?? "", /\(Google\)|（Google）/);
		assert.ok(zhModelRow?.value.includes(formatGoogleTranscribeModelDisplayLabel(modelId, "zh")));
		assert.ok(zhModelRow?.value.includes(modelId));
		const zhBlob = JSON.stringify(zhPreview);
		if (modelId === GOOGLE_TRANSCRIBE_35_MODEL_ID) {
			assert.match(zhBlob, /30 分钟/);
			assert.match(zhBlob, /10 分钟/);
			assert.match(zhBlob, /12 分钟/);
		} else {
			assert.match(zhBlob, /15 分钟/);
			assert.match(zhBlob, /5 分钟/);
			assert.match(zhBlob, /6 分钟/);
		}
		assert.doesNotMatch(zhBlob, /保守直传|统一按不超过 15 分钟/);

		const enPreview = buildTranscriptionUploadPreview(
			{
				provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
				baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
				model: modelId,
				language: "en",
				copyLanguage: "en",
				analysisEnabled: false,
				analysisProvider: "openai-official",
				analysisBaseUrl: "https://api.openai.com/v1",
				analysisModel: "gpt-5.4-mini"
			},
			{ name: "meeting.wav", path: "Audio/meeting.wav", stat: { size: 4096 } }
		);
		const enServiceRow = enPreview.rows.find((row) => row.label === "Transcription service");
		const enModelRow = enPreview.rows.find((row) => row.label === "Model");
		assert.equal(enServiceRow?.value, "Google AI Studio");
		assert.doesNotMatch(enServiceRow?.value ?? "", /\(Google\)/);
		assert.ok(enModelRow?.value.includes(formatGoogleTranscribeModelDisplayLabel(modelId, "en")));
		assert.ok(enModelRow?.value.includes(modelId));
		const enBlob = JSON.stringify(enPreview);
		if (modelId === GOOGLE_TRANSCRIBE_35_MODEL_ID) {
			assert.match(enBlob, /30 min/);
			assert.match(enBlob, /10[- ]min/i);
			assert.match(enBlob, /12[- ]min/i);
		} else {
			assert.match(enBlob, /15 min/);
			assert.match(enBlob, /5[- ]min/i);
			assert.match(enBlob, /6[- ]min/i);
		}
		assert.doesNotMatch(enBlob, /conservatively uploads audio up to 15 minutes/i);
		assert.doesNotMatch(enBlob, /[\u4e00-\u9fff]/);
	}

	// Non-Google providers must NOT have retryOn503Option.
	for (const other of ["siliconflow", "aliyun-bailian", "meetingsense", "local-openai-compatible"]) {
		assert.equal(getTranscriptionUploadConfirmCopy(other, "zh").retryOn503Option, undefined, other);
		assert.equal(getTranscriptionUploadConfirmCopy(other, "en").retryOn503Option, undefined, other);
	}

	// Google confirm dialog copy includes clear 503 per-file retry option in zh & en.
	const zhCopy = getTranscriptionUploadConfirmCopy(GOOGLE_TRANSCRIBE_PROVIDER_ID, "zh");
	const enCopy = getTranscriptionUploadConfirmCopy(GOOGLE_TRANSCRIBE_PROVIDER_ID, "en");
	assert.ok(zhCopy.retryOn503Option);
	assert.match(zhCopy.retryOn503Option.label, /503[\s\S]*2 次/);
	assert.match(zhCopy.retryOn503Option.description, /默认关闭[\s\S]*不保存[\s\S]*配额[\s\S]*付费/);
	assert.ok(enCopy.retryOn503Option);
	assert.match(enCopy.retryOn503Option.label, /503[\s\S]*2/);
	assert.match(enCopy.retryOn503Option.description, /Off by default[\s\S]*never saved[\s\S]*quota[\s\S]*paid/i);
	assert.doesNotMatch(JSON.stringify(enCopy.retryOn503Option), /[\u4e00-\u9fff]/);

	// 2. Real TranscriptionUploadConfirmModal DOM test: default unchecked, checked applies ONLY to current file, never persisted, reset for next file.
	const h = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
		useRealConfirmModal: true
	});
	const audio1 = h.addAudio("audio/modal-1.wav");
	const audio2 = h.addAudio("audio/modal-2.wav");

	const confirmUpload = (h.plugin as unknown as {
		confirmTranscriptionUpload(file: TFile, settings: unknown): Promise<boolean | { confirmed: boolean; allowGoogle503Retry?: boolean }>;
	}).confirmTranscriptionUpload.bind(h.plugin);

	// First file: verify default unchecked -> toggle ON -> confirm.
	const firstPromise = confirmUpload(audio1, h.plugin.settings);
	const modal1 = guardOpenedModals.at(-1);
	assert.ok(modal1, "first upload confirm modal must open");
	const checkbox1 = modal1.contentEl.findFirst(
		(el) => el.tagName === "input" && el.getAttribute("data-google-503-retry-checkbox") === "true"
	);
	assert.ok(checkbox1, "native 503 retry checkbox must be rendered for Google");
	assert.equal(checkbox1.type, "checkbox");
	assert.equal(checkbox1.checked, false, "503 retry checkbox MUST default to unchecked");
	checkbox1.click();
	assert.equal(checkbox1.checked, true);
	const confirmBtn1 = modal1.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === zhCopy.confirmLabel);
	assert.ok(confirmBtn1);
	confirmBtn1.click();
	const decision1 = await firstPromise;
	assert.deepEqual(decision1, { confirmed: true, allowGoogle503Retry: true });

	// Settings and persisted data MUST NOT store the per-file checkbox state.
	assert.doesNotMatch(JSON.stringify(h.plugin.settings), /allowGoogle503Retry|retryOn503/i);
	assert.doesNotMatch(JSON.stringify(h.getPersistedData() ?? {}), /allowGoogle503Retry|retryOn503/i);

	// Second file: opens with checkbox reset to unchecked; cancel returns { confirmed: false, allowGoogle503Retry: false }.
	const secondPromise = confirmUpload(audio2, h.plugin.settings);
	const modal2 = guardOpenedModals.at(-1);
	assert.ok(modal2 && modal2 !== modal1);
	const checkbox2 = modal2.contentEl.findFirst(
		(el) => el.tagName === "input" && el.getAttribute("data-google-503-retry-checkbox") === "true"
	);
	assert.ok(checkbox2);
	assert.equal(checkbox2.checked, false, "second file modal MUST reset checkbox to unchecked");
	checkbox2.click();
	const cancelBtn2 = modal2.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === zhCopy.cancelLabel);
	assert.ok(cancelBtn2);
	cancelBtn2.click();
	const decision2 = await secondPromise;
	assert.deepEqual(decision2, { confirmed: false, allowGoogle503Retry: false });

	// Non-Google provider modal does NOT render 503 checkbox.
	const hSf = createPluginHarness({ provider: "siliconflow", confirmBeforeTranscription: true, useRealConfirmModal: true });
	const audioSf = hSf.addAudio("audio/modal-sf.wav");
	const sfPromise = (hSf.plugin as unknown as {
		confirmTranscriptionUpload(file: TFile, settings: unknown): Promise<boolean | { confirmed: boolean; allowGoogle503Retry?: boolean }>;
	}).confirmTranscriptionUpload(audioSf, hSf.plugin.settings);
	const sfModal = guardOpenedModals.at(-1);
	assert.ok(sfModal);
	assert.equal(
		sfModal.contentEl.findFirst((el) => el.getAttribute("data-google-503-retry-checkbox") === "true"),
		undefined,
		"non-Google confirm modal must not render Google 503 checkbox"
	);
	sfModal.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "确认上传")?.click();
	assert.equal(await sfPromise, true);
});

test("0.6.5 验收 C：任务中心精细状态码分类、双语 503 任务卡、0.6.4 旧失败唯一绑定归因与零误报零泄露", async () => {
	// 1. 503 failure task with completedSegments=0 (matching real desensitized 1213.637s sample).
	const details503Zero: GoogleTranscribeErrorDetails = {
		failureKind: "http_503",
		httpStatus: 503,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		audioDurationSeconds: 1213.637,
		segmentDurationSeconds: 300,
		segmentStartSeconds: 0,
		segmentEndSeconds: 300,
		segmentIndex: 1,
		totalSegments: 4,
		completedSegments: 0,
		retryAttempts: 0,
		maxRetryAttempts: 2,
		retryConsentGranted: false,
		retryAfterSeconds: 15,
		diagnosticSessionId: "session-503-bound-1"
	};
	const task503: EchoNotesTask = {
		id: createTaskId("transcription", "audio/long-sample.m4a"),
		kind: "transcription",
		title: "long-sample.m4a",
		status: "failed",
		stage: "转写失败",
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		targetPath: "audio/long-sample.m4a",
		currentSegment: 1,
		totalSegments: 4,
		completedSegments: 0,
		totalSeconds: 1213.637,
		error: formatGoogleTranscribeControlledErrorMessage("api_error", details503Zero, "zh"),
		googleFailure: details503Zero,
		diagnosticSessionId: "session-503-bound-1",
		retry: { label: "重试转写", run: () => undefined },
		createdAt: 1000,
		updatedAt: 2000,
		completedAt: 2000
	};

	// savedProgress must NOT falsely report "已完成 1/4 段" when completedSegments === 0!
	const progressText = savedProgress(task503);
	assert.doesNotMatch(progressText, /已完成 1\/4/);

	// Zh & En guidance & next step & clipboard (top next step must be concise & NOT duplicate red-box advice).
	for (const lang of ["zh", "en"] as const) {
		const guidance = getTaskFailureGuidance("transcription", task503.error!, {
			task: task503,
			copyLanguage: lang
		});
		const nextStep = getTaskNextStep(task503, { copyLanguage: lang });
		assert.notEqual(nextStep, guidance.nextStep, `top next step must not duplicate red-box advice (${lang})`);
		assert.match(guidance.causedBy, /503/);
		assert.match(guidance.causedBy, /1\/4/);
		assert.match(guidance.causedBy, /00:00-05:00/);
		assert.match(guidance.causedBy, /0\/2/);
		assert.match(guidance.causedBy, /0\/4/);
		assert.doesNotMatch(guidance.causedBy, /保留已完成|preserved completed/i);
		assert.doesNotMatch(guidance.nextStep, /保留已完成|preserved completed/i);
		assert.match(nextStep, lang === "zh" ? /15[\s\S]*点击重试/ : /Click Retry[\s\S]*15s/);
		// Must NOT blame payload size, region, quota, or API key for 503.
		assert.doesNotMatch(guidance.causedBy, /地区|中国大陆|额度不足|API Key 无效|体积超限|region|quota|API key/i);
		if (lang === "en") {
			assert.doesNotMatch(`${guidance.causedBy} ${guidance.nextStep} ${nextStep}`, /[\u4e00-\u9fff]/);
		}

		// When task has NO recovery/retry action, MUST NOT tell user to click a non-existent Retry button;
		// guide returning to the source note instead.
		const taskNoRetry: EchoNotesTask = { ...task503, retry: undefined, recovery: undefined };
		const noRetryTop = getTaskNextStep(taskNoRetry, { copyLanguage: lang });
		const noRetryGuidance = getTaskFailureGuidance("transcription", taskNoRetry.error!, {
			task: taskNoRetry,
			copyLanguage: lang
		});
		assert.notEqual(noRetryTop, noRetryGuidance.nextStep);
		if (lang === "zh") {
			assert.match(noRetryTop, /回到原笔记重新发起转写/);
			assert.doesNotMatch(noRetryTop, /点击重试/);
			assert.match(noRetryGuidance.nextStep, /回到原笔记重新发起转写/);
			assert.doesNotMatch(noRetryGuidance.nextStep, /点击重试/);
		} else {
			assert.match(noRetryTop, /source note/i);
			assert.doesNotMatch(noRetryTop, /click Retry/i);
			assert.match(noRetryGuidance.nextStep, /source note/i);
			assert.doesNotMatch(noRetryGuidance.nextStep, /click Retry/i);
			assert.doesNotMatch(`${noRetryTop} ${noRetryGuidance.nextStep}`, /[\u4e00-\u9fff]/);
		}
	}

	// Render EchoNotesTaskCenterView DOM in zh and en and check card contents.
	for (const lang of ["zh", "en"] as const) {
		const hView = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID, copyLanguage: lang });
		(hView.plugin as unknown as { taskCenter: { upsertTask(t: EchoNotesTask): void } }).taskCenter.upsertTask(task503);
		const view = new EchoNotesTaskCenterView({} as never, hView.plugin);
		(view as unknown as { contentEl: MockDomElement }).contentEl = new MockDomElement("div");
		(view as unknown as { render(): void }).render();
		const cardText = (view as unknown as { contentEl: MockDomElement }).contentEl.getAllText();
		assert.match(cardText, /503/);
		assert.match(cardText, /1\/4/);
		assert.match(cardText, /0\/2/);
		assert.match(cardText, /Retry-After/);
		assert.doesNotMatch(cardText, /保留已完成|preserved completed/i);
	}

	// Retry-After too long -> explicit manual retry hint in top action & red-box advice, full Retry-After in technical details.
	const taskTooLong: EchoNotesTask = {
		...task503,
		googleFailure: {
			...details503Zero,
			retryConsentGranted: true,
			retryAttempts: 1,
			retryAfterSeconds: 120,
			retryWaitExceeded: true
		}
	};
	const tooLongTopZh = getTaskNextStep(taskTooLong, { copyLanguage: "zh" });
	const tooLongZh = getTaskFailureGuidance("transcription", taskTooLong.error!, { task: taskTooLong, copyLanguage: "zh" });
	assert.notEqual(tooLongTopZh, tooLongZh.nextStep);
	assert.match(tooLongTopZh, /120[\s\S]*手动/);
	assert.match(tooLongZh.nextStep, /超过自动上限[\s\S]*停止自动重试/);
	assert.match(tooLongZh.causedBy, /1\/2/);
	const clipTooLong = formatTaskDetailsForClipboard(taskTooLong);
	assert.match(clipTooLong, /Retry-After 120/);
	assert.match(clipTooLong, /上游繁忙还是网关/);

	// Distinct classification across 400/401/403/413/415/429/500/502/504/timeout/network/cancelled/free_tier/region/quota.
	const distinctCases: Array<{ kind: GoogleTranscribeFailureKind; status?: number; zhPattern: RegExp; enPattern: RegExp }> = [
		{ kind: "http_400", status: 400, zhPattern: /HTTP 400/, enPattern: /HTTP 400/ },
		{ kind: "http_401", status: 401, zhPattern: /HTTP 401/, enPattern: /HTTP 401/ },
		{ kind: "http_403", status: 403, zhPattern: /HTTP 403/, enPattern: /HTTP 403/ },
		{ kind: "http_413", status: 413, zhPattern: /HTTP 413/, enPattern: /HTTP 413/ },
		{ kind: "http_415", status: 415, zhPattern: /HTTP 415/, enPattern: /HTTP 415/ },
		{ kind: "http_429", status: 429, zhPattern: /HTTP 429/, enPattern: /HTTP 429/ },
		{ kind: "http_500", status: 500, zhPattern: /HTTP 500/, enPattern: /HTTP 500/ },
		{ kind: "http_502", status: 502, zhPattern: /HTTP 502/, enPattern: /HTTP 502/ },
		{ kind: "http_504", status: 504, zhPattern: /HTTP 504/, enPattern: /HTTP 504/ },
		{ kind: "timeout", zhPattern: /超时/, enPattern: /timed out/i },
		{ kind: "network", zhPattern: /网络/, enPattern: /network/i },
		{ kind: "cancelled", zhPattern: /取消/, enPattern: /cancelled/i },
		{ kind: "free_tier_verification_required", status: 403, zhPattern: /FREE_TIER_VERIFICATION_REQUIRED/, enPattern: /FREE_TIER_VERIFICATION_REQUIRED/ },
		{ kind: "region_unavailable", status: 400, zhPattern: /中国大陆地区暂未开放/, enPattern: /mainland China/i },
		{ kind: "quota_exceeded", status: 429, zhPattern: /额度|计费/, enPattern: /quota|billing/i }
	];
	for (const c of distinctCases) {
		const d: GoogleTranscribeErrorDetails = {
			failureKind: c.kind,
			httpStatus: c.status,
			completedSegments: 0,
			retryAttempts: 0,
			maxRetryAttempts: 2,
			retryConsentGranted: false
		};
		const t: EchoNotesTask = {
			...task503,
			googleFailure: d,
			error: formatGoogleTranscribeControlledErrorMessage("api_error", d, "zh")
		};
		const gZh = getTaskFailureGuidance("transcription", t.error!, { task: t, copyLanguage: "zh" });
		const gEn = getTaskFailureGuidance("transcription", t.error!, { task: t, copyLanguage: "en" });
		assert.match(gZh.causedBy, c.zhPattern, `zh cause mismatch for ${c.kind}`);
		assert.match(gEn.causedBy, c.enPattern, `en cause mismatch for ${c.kind}`);
		assert.doesNotMatch(gZh.causedBy, /保留已完成/);
		assert.doesNotMatch(gEn.causedBy, /preserved completed/i);
	}

	// Clipboard export carries sanitized structured info and never leaks key/raw.
	const clip = formatTaskDetailsForClipboard(task503);
	assert.match(clip, /HTTP 503/);
	assert.doesNotMatch(clip, /AIza|x-goog-api-key/);

	// 2. Pure synthetic 0.6.4 legacy failed task coverage + strict unique bound HTTP 503 attribution.
	const legacy064Task: EchoNotesTask = {
		id: createTaskId("transcription", "audio/legacy-064.m4a"),
		kind: "transcription",
		title: "legacy-064.m4a",
		status: "failed",
		stage: "转写失败",
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		targetPath: "audio/legacy-064.m4a",
		currentSegment: 1,
		totalSegments: 2,
		totalSeconds: 1213.637,
		diagnosticSessionId: "session-064-unique",
		// Legacy 0.6.4 error string had NO "503" and falsely claimed "已保留已完成分段"
		error: "分段 1/2（00:00-14:08）转写失败：Google 转写服务暂时不可用或返回异常，已保留已完成分段，请稍后手动重试。",
		retry: { label: "重试转写", run: () => undefined },
		createdAt: 1000,
		updatedAt: 31000,
		completedAt: 31000
	};
	const boundSession503: DiagnosticSession = {
		id: "session-064-unique",
		chainId: "chain-064",
		kind: "transcription",
		status: "failed",
		startedAt: 1000,
		updatedAt: 31000,
		completedAt: 31000,
		events: [
			{
				id: "e1",
				timestamp: 1001,
				category: "configuration",
				name: "google-transcribe-configuration",
				data: { model: "gemini-transcribe-1", durationSeconds: 1213.637 }
			},
			{
				id: "e2",
				timestamp: 1002,
				category: "progress",
				name: "google-transcribe-segment-started",
				data: { segmentIndex: 1, totalSegments: 2, startSeconds: 0, endSeconds: 848.6 }
			},
			{
				id: "e3",
				timestamp: 30605,
				category: "result",
				name: "google-transcribe-request-failed",
				data: { code: "api_error", httpStatus: 503 }
			}
		]
	};
	const unrelatedSession503: DiagnosticSession = {
		...boundSession503,
		id: "session-other-task-503"
	};

	// (a) Uniquely bound diagnostic session -> resolves 503 with completedSegments=0 (correcting 0.6.4 false positive),
	// and describes legacy 0.6.4 objectively ("本次未启用重试" / "was not enabled", NOT "未勾选" / "not checked").
	const resolvedBound = resolveGoogleTaskFailureDetails(legacy064Task, boundSession503);
	assert.equal(resolvedBound?.failureKind, "http_503");
	assert.equal(resolvedBound?.httpStatus, 503);
	assert.equal(resolvedBound?.completedSegments, 0);
	assert.equal(resolvedBound?.legacyNoRetryOption, true);
	assert.equal(resolvedBound?.segmentIndex, 1);
	assert.equal(resolvedBound?.totalSegments, 2);
	const boundGuidance = getTaskFailureGuidance("transcription", legacy064Task.error!, {
		task: legacy064Task,
		boundDiagnosticSession: boundSession503,
		copyLanguage: "zh"
	});
	const boundTopZh = getTaskNextStep(legacy064Task, {
		boundDiagnosticSession: boundSession503,
		copyLanguage: "zh"
	});
	assert.notEqual(boundTopZh, boundGuidance.nextStep);
	assert.match(boundTopZh, /点击重试/);
	assert.match(boundGuidance.causedBy, /HTTP 503/);
	assert.match(boundGuidance.causedBy, /第 1\/2 段（00:00-14:09）/);
	assert.match(boundGuidance.causedBy, /本次未启用重试/);
	assert.match(boundGuidance.causedBy, /完成 0\/2 段/);
	assert.match(boundGuidance.nextStep, /本次未启用重试/);
	assert.doesNotMatch(boundGuidance.nextStep, /本次未勾选/);
	assert.doesNotMatch(boundGuidance.causedBy, /保留已完成/);
	const boundGuidanceEn = getTaskFailureGuidance("transcription", legacy064Task.error!, {
		task: legacy064Task,
		boundDiagnosticSession: boundSession503,
		copyLanguage: "en"
	});
	assert.match(boundGuidanceEn.causedBy, /Segment 1\/2 \(00:00-14:09\)/);
	assert.match(boundGuidanceEn.causedBy, /retry was not enabled/i);
	assert.match(boundGuidanceEn.nextStep, /Retry was not enabled/i);
	assert.doesNotMatch(boundGuidanceEn.nextStep, /was not checked/);

	// Legacy 0.6.4 card WITHOUT recovery/retry: guides returning to source note, never "点击重试" / "click Retry".
	const legacyNoRetry: EchoNotesTask = { ...legacy064Task, retry: undefined, recovery: undefined };
	assert.match(getTaskNextStep(legacyNoRetry, { boundDiagnosticSession: boundSession503, copyLanguage: "zh" }), /回到原笔记重新发起转写/);
	assert.doesNotMatch(getTaskNextStep(legacyNoRetry, { boundDiagnosticSession: boundSession503, copyLanguage: "zh" }), /点击重试/);
	assert.match(
		getTaskFailureGuidance("transcription", legacyNoRetry.error!, { task: legacyNoRetry, boundDiagnosticSession: boundSession503, copyLanguage: "zh" }).nextStep,
		/回到原笔记重新发起转写/
	);
	assert.doesNotMatch(
		getTaskFailureGuidance("transcription", legacyNoRetry.error!, { task: legacyNoRetry, boundDiagnosticSession: boundSession503, copyLanguage: "zh" }).nextStep,
		/点击重试/
	);
	assert.match(getTaskNextStep(legacyNoRetry, { boundDiagnosticSession: boundSession503, copyLanguage: "en" }), /source note/i);
	assert.doesNotMatch(getTaskNextStep(legacyNoRetry, { boundDiagnosticSession: boundSession503, copyLanguage: "en" }), /click Retry/i);
	assert.match(
		getTaskFailureGuidance("transcription", legacyNoRetry.error!, { task: legacyNoRetry, boundDiagnosticSession: unrelatedSession503, copyLanguage: "zh" }).nextStep,
		/回到原笔记重新发起转写/
	);

	// Strict uniqueness & zero-overhead lookup: duplicate session IDs return undefined; cards with googleFailure or non-failed status skip lookup.
	const hLookup = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID });
	const diagStore = (hLookup.plugin as unknown as { diagnostics: { state: { sessions: DiagnosticSession[] } } }).diagnostics;
	diagStore.state.sessions = [boundSession503];
	assert.equal(hLookup.plugin.getDiagnosticSessionById("session-064-unique")?.id, "session-064-unique");
	diagStore.state.sessions = [boundSession503, { ...boundSession503 }];
	assert.equal(hLookup.plugin.getDiagnosticSessionById("session-064-unique"), undefined, "duplicate session IDs must not be trusted");

	let lookupCalls = 0;
	hLookup.plugin.getDiagnosticSessionById = (id) => {
		lookupCalls += 1;
		return id === "session-064-unique" ? boundSession503 : undefined;
	};
	(hLookup.plugin as unknown as { taskCenter: { upsertTask(t: EchoNotesTask): void } }).taskCenter.upsertTask(task503);
	(hLookup.plugin as unknown as { taskCenter: { upsertTask(t: EchoNotesTask): void } }).taskCenter.upsertTask({
		...legacy064Task,
		id: createTaskId("transcription", "audio/running-google.wav"),
		status: "running",
		error: undefined
	});
	const viewLookup = new EchoNotesTaskCenterView({} as never, hLookup.plugin);
	(viewLookup as unknown as { contentEl: MockDomElement }).contentEl = new MockDomElement("div");
	(viewLookup as unknown as { render(): void }).render();
	assert.equal(lookupCalls, 0, "cards with googleFailure or running status must not query diagnostic store");

	// (b) Unrelated session or missing session -> MUST NOT guess/infer HTTP 503!
	assert.equal(resolveGoogleTaskFailureDetails(legacy064Task, unrelatedSession503), undefined);
	assert.equal(resolveGoogleTaskFailureDetails({ ...legacy064Task, diagnosticSessionId: undefined }, boundSession503), undefined);
	const unboundGuidance = getTaskFailureGuidance("transcription", legacy064Task.error!, {
		task: legacy064Task,
		boundDiagnosticSession: unrelatedSession503,
		copyLanguage: "zh"
	});
	assert.doesNotMatch(unboundGuidance.causedBy, /503/);
	assert.doesNotMatch(unboundGuidance.nextStep, /503/);
	assert.doesNotMatch(unboundGuidance.causedBy, /保留已完成/);

	// (c) 0.6.4 failed task with gemini-transcribe-1 (or undefined legacy model) can ONLY be retried under gemini-transcribe-1,
	// NEVER silently switched to gemini-3.5-transcribe!
	assert.equal(canRetryWithGoogleGuard({
		previousTaskProvider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		previousTaskModel: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		hasPreviousTask: true,
		previousTaskCurrent: true,
		currentConfig: {
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			language: "auto"
		}
	}), true);
	assert.equal(canRetryWithGoogleGuard({
		previousTaskProvider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		previousTaskModel: undefined,
		hasPreviousTask: true,
		previousTaskCurrent: true,
		currentConfig: {
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			language: "auto"
		}
	}), true, "legacy 0.6.4 task with missing model defaults to gemini-transcribe-1");
	assert.equal(canRetryWithGoogleGuard({
		previousTaskProvider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		previousTaskModel: undefined,
		hasPreviousTask: true,
		previousTaskCurrent: true,
		currentConfig: {
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			language: "auto"
		}
	}), false, "legacy 0.6.4 task with undefined model MUST NOT silently switch to gemini-3.5-transcribe");
	assert.equal(canRetryWithGoogleGuard({
		previousTaskProvider: undefined,
		existingTranscriptProvider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		existingTranscriptModel: undefined,
		hasPreviousTask: false,
		previousTaskCurrent: false,
		currentConfig: {
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			language: "auto"
		}
	}), false, "legacy 0.6.4 transcript with undefined model MUST NOT silently switch to gemini-3.5-transcribe");
	assert.equal(canRetryWithGoogleGuard({
		previousTaskProvider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		previousTaskModel: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		hasPreviousTask: true,
		previousTaskCurrent: true,
		currentConfig: {
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			language: "auto"
		}
	}), false);

	// Persisting & normalizing TaskCenterState keeps sanitized googleFailure and drops invalid values.
	const persisted = normalizeTaskCenterState({
		schemaVersion: 2,
		tasks: [
			{
				...task503,
				googleFailure: {
					...details503Zero,
					model: "evil-injected-model" as never
				}
			}
		]
	});
	assert.equal(persisted.tasks.length, 1);
	assert.equal(persisted.tasks[0].googleFailure?.httpStatus, 503);
	assert.equal(persisted.tasks[0].googleFailure?.model, undefined);
});

test("0.6.5 验收 D：双模型切换独立性、确认后切模型中止、0.6.4 旧 840s 断点仅同模型可读且绝不跨模型复用", async () => {
	// 1. Both models pass config validation; unknown/injected rejected.
	assert.equal(isValidGoogleTranscribeConfig({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		language: "auto"
	}), true);
	assert.equal(isValidGoogleTranscribeConfig({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
		language: "zh"
	}), true);
	assert.equal(isValidGoogleTranscribeConfig({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: "gemini-3.5-transcribe/../other",
		language: "auto"
	}), false);

	// 2. Switching model after confirmation MUST abort immediately (0 POST).
	const hSwitchAfterConfirm = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		confirmHandler: () => {
			hSwitchAfterConfirm.plugin.settings.offlineTranscription.model = GOOGLE_TRANSCRIBE_35_MODEL_ID;
			return { confirmed: true, allowGoogle503Retry: true };
		}
	});
	const swAudio = hSwitchAfterConfirm.addAudio("audio/switch-model.wav");
	const swRes = await (hSwitchAfterConfirm.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(swAudio, undefined, {});
	assert.equal(swRes, null);
	assert.equal(hSwitchAfterConfirm.bridge.requests.length, 0);

	// 3. gemini-3.5-transcribe routes to its exact official endpoint and writes frontmatter model: gemini-3.5-transcribe.
	const h35 = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_35_MODEL_ID
	});
	const a35 = h35.addAudio("audio/model-35.wav");
	h35.bridge.queueResponse(createGoogleSuccessResponse("这是 3.5 模型转写结果。"));
	const res35 = await (h35.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(a35, undefined, {});
	assert.ok(res35?.transcriptFile);
	assert.equal(
		h35.bridge.requests[0].url,
		`${GOOGLE_TRANSCRIBE_BASE_URL}/v1beta/models/${GOOGLE_TRANSCRIBE_35_MODEL_ID}:generateContent`
	);
	assert.match(h35.textFiles.get(res35.transcriptFile.path) ?? "", /model: "gemini-3\.5-transcribe"/);

	// 4. Independent checkpoint fingerprints across models + 0.6.4 legacy 840s prefix ONLY readable for same gemini-transcribe-1, NEVER for gemini-3.5-transcribe.
	const audioLong = h35.addAudio("audio/long-checkpoint.wav", 10);
	const cfg1 = {
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		language: "auto"
	};
	const cfg35 = {
		...cfg1,
		model: GOOGLE_TRANSCRIBE_35_MODEL_ID
	};
	const id1 = createTranscriptionCheckpointIdentity(audioLong, cfg1);
	const id35 = createTranscriptionCheckpointIdentity(audioLong, cfg35);
	assert.notEqual(id1.configurationFingerprint, id35.configurationFingerprint);

	const legacyFp1 = createLegacyGoogle064ConfigurationFingerprint(cfg1);
	const legacyFp35 = createLegacyGoogle064ConfigurationFingerprint(cfg35);
	assert.ok(legacyFp1, "0.6.4 legacy fingerprint exists for gemini-transcribe-1");
	assert.equal(legacyFp35, null, "0.6.4 legacy fingerprint MUST NOT exist for gemini-3.5-transcribe");
	assert.notEqual(legacyFp1, id1.configurationFingerprint, "new 300/360 segmentation fingerprint differs from 0.6.4");

	// Seed a synthetic 0.6.4 checkpoint with 0..840s completed prefix for gemini-transcribe-1.
	const legacyIdentity = { ...id1, configurationFingerprint: legacyFp1 };
	const legacyCheckpoint = renderTranscriptionCheckpoint(
		createTranscriptionCheckpoint(legacyIdentity, [
			{
				index: 1,
				total: 2,
				startSeconds: 0,
				endSeconds: 840,
				text: "0.6.4 第一段已成功前缀。",
				utterances: [{ speakerId: "spk:0", text: "0.6.4 第一段已成功前缀。", startSeconds: 0, endSeconds: 10 }]
			}
		])
	);
	h35.addMarkdown("audio/long-checkpoint.transcript.md", `${legacyCheckpoint}\n`);
	const svc = new TranscriptService(h35.app as never, h35.plugin.settings);
	// Same model (gemini-transcribe-1) with legacy fingerprint opt-in recovers the valid continuous prefix.
	const resumedSameModel = await svc.getResumableTranscriptionSegments(audioLong, id1, [legacyFp1]);
	assert.equal(resumedSameModel.length, 1);
	assert.equal(resumedSameModel[0].endSeconds, 840);
	// Switched model (gemini-3.5-transcribe) NEVER reuses gemini-transcribe-1's checkpoint even if legacy fingerprints passed.
	const resumedCrossModel = await svc.getResumableTranscriptionSegments(audioLong, id35, [legacyFp1]);
	assert.deepEqual(resumedCrossModel, []);
});

test("0.6.5 验收 E：真实脱敏 1213.6s 首段 503 合成样本走真实工厂主流程（未勾选直败、勾选退避恢复、持续 503 中止、取消、429 停批）", async () => {
	// 1. Unchecked 503 retry -> single POST fails immediately, task card shows HTTP 503, 0/2 retries, no false preserved completed.
	const hNoRetry = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		confirmHandler: () => ({ confirmed: true, allowGoogle503Retry: false })
	});
	const a1 = hNoRetry.addAudio("audio/sample-503-noretry.wav", 12);
	const n1 = hNoRetry.addMarkdown("notes/sample-503-noretry.md", "![[audio/sample-503-noretry.wav]]");
	hNoRetry.bridge.queueResponse({
		status: 503,
		headers: { "retry-after": "8", "x-request-id": "req-503-noretry" },
		arrayBuffer: new ArrayBuffer(0),
		json: { error: { code: 503, status: "UNAVAILABLE", message: "The service is currently unavailable. raw-secret-xyz" } },
		text: '{"error":{"code":503,"status":"UNAVAILABLE","message":"raw-secret-xyz"}}'
	});
	const resNoRetry = await (hNoRetry.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(a1, n1, { audioLinkPath: "audio/sample-503-noretry.wav" });
	assert.equal(hNoRetry.bridge.requests.length, 1, "unchecked 503 must NOT retry");
	const taskNoRetry = hNoRetry.plugin.getTaskCenterTasks().find((t) => t.targetPath === a1.path);
	assert.equal(taskNoRetry?.status, "failed");
	assert.equal(taskNoRetry?.googleFailure?.httpStatus, 503);
	assert.equal(taskNoRetry?.googleFailure?.completedSegments, 0);
	assert.equal(taskNoRetry?.googleFailure?.retryAttempts, 0);
	assert.equal(taskNoRetry?.googleFailure?.retryConsentGranted, false);
	assert.equal(taskNoRetry?.googleFailure?.diagnosticSessionId, taskNoRetry?.diagnosticSessionId);
	assert.match(taskNoRetry?.error ?? "", /HTTP 503/);
	assert.doesNotMatch(taskNoRetry?.error ?? "", /保留已完成|raw-secret-xyz/);
	assert.ok(resNoRetry === null || typeof resNoRetry === "object");

	// 2. Checked 503 retry -> 503 then 200 succeeds via real factory, writes transcript & backlink, never persists retry flag.
	const hRetryOk = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		confirmHandler: () => ({ confirmed: true, allowGoogle503Retry: true })
	});
	const a2 = hRetryOk.addAudio("audio/sample-503-recover.wav", 12);
	const n2 = hRetryOk.addMarkdown("notes/sample-503-recover.md", "![[audio/sample-503-recover.wav]]");
	hRetryOk.bridge.queueResponse({
		status: 503,
		headers: { "retry-after": "0" },
		arrayBuffer: new ArrayBuffer(0),
		json: { error: { code: 503, status: "UNAVAILABLE", message: "transient" } },
		text: '{"error":{"code":503}}'
	});
	hRetryOk.bridge.queueResponse(createGoogleSuccessResponse("503 重试恢复后的正式正文。"));
	const resRecover = await (hRetryOk.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(a2, n2, { audioLinkPath: "audio/sample-503-recover.wav" });
	assert.ok(resRecover?.transcriptFile, "503 retry should recover on 200");
	assert.equal(hRetryOk.bridge.requests.length, 2, "1 initial + 1 retry");
	assert.match(hRetryOk.textFiles.get(resRecover.transcriptFile.path) ?? "", /503 重试恢复后的正式正文。/);
	assert.equal(hRetryOk.plugin.getTaskCenterTasks().find((t) => t.targetPath === a2.path)?.status, "success");
	assert.doesNotMatch(JSON.stringify(hRetryOk.plugin.settings), /allowGoogle503Retry|retryOn503/i);

	// 3. Persistent 503 with retry checked -> max 2 extra retries (3 total POSTs) then fails cleanly with 2/2 recorded.
	const hRetryExhausted = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		confirmHandler: () => ({ confirmed: true, allowGoogle503Retry: true })
	});
	const a3 = hRetryExhausted.addAudio("audio/sample-503-exhausted.wav", 12);
	for (let attempt = 0; attempt < 4; attempt += 1) {
		hRetryExhausted.bridge.queueResponse({
			status: 503,
			headers: { "retry-after": "0" },
			arrayBuffer: new ArrayBuffer(0),
			json: { error: { code: 503, status: "UNAVAILABLE", message: "still unavailable" } },
			text: '{"error":{"code":503}}'
		});
	}
	await (hRetryExhausted.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(a3, undefined, {});
	assert.equal(hRetryExhausted.bridge.requests.length, 3, "1 initial + max 2 extra retries");
	const taskExhausted = hRetryExhausted.plugin.getTaskCenterTasks().find((t) => t.targetPath === a3.path);
	assert.equal(taskExhausted?.status, "failed");
	assert.equal(taskExhausted?.googleFailure?.httpStatus, 503);
	assert.equal(taskExhausted?.googleFailure?.retryAttempts, 2);
	assert.equal(taskExhausted?.googleFailure?.completedSegments, 0);
	assert.match(taskExhausted?.error ?? "", /2\/2/);
	assert.doesNotMatch(taskExhausted?.error ?? "", /保留已完成/);

	// 4. Retry-After too long -> stops immediately without waiting and reports manual guidance.
	const hRetryAfterLong = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		confirmHandler: () => ({ confirmed: true, allowGoogle503Retry: true })
	});
	const aLongWait = hRetryAfterLong.addAudio("audio/sample-503-longwait.wav", 12);
	hRetryAfterLong.bridge.queueResponse({
		status: 503,
		headers: { "retry-after": "180" },
		arrayBuffer: new ArrayBuffer(0),
		json: { error: { code: 503, status: "UNAVAILABLE", message: "overloaded" } },
		text: '{"error":{"code":503}}'
	});
	await (hRetryAfterLong.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aLongWait, undefined, {});
	assert.equal(hRetryAfterLong.bridge.requests.length, 1, "excessive Retry-After must stop immediately");
	const taskLongWait = hRetryAfterLong.plugin.getTaskCenterTasks().find((t) => t.targetPath === aLongWait.path);
	assert.equal(taskLongWait?.googleFailure?.retryWaitExceeded, true);
	assert.equal(taskLongWait?.googleFailure?.retryAfterSeconds, 180);
	assert.match(taskLongWait?.error ?? "", /Retry-After[\s\S]*180/);

	// 5. Cancel while waiting/in-flight -> stops immediately, task status=cancelled, preserves existing transcript.
	const hCancel = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		skipExistingTranscript: false,
		confirmHandler: () => ({ confirmed: true, allowGoogle503Retry: true })
	});
	const aCancel = hCancel.addAudio("audio/sample-503-cancel.wav", 12);
	const svcCancel = new TranscriptService(hCancel.app as never, hCancel.plugin.settings);
	await svcCancel.writeSuccessTranscript(aCancel, undefined, {
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		text: "取消前受保护的旧安全稿。"
	});
	const protectedBeforeCancel = hCancel.textFiles.get("audio/sample-503-cancel.transcript.md")!;
	const taskIdCancel = createTaskId("transcription", aCancel.path);
	hCancel.bridge.queueResponse(() => {
		// Return 503 with 5s Retry-After, then cancel shortly after entering backoff.
		setTimeout(() => hCancel.plugin.cancelGoogleTranscribeTask(taskIdCancel), 20);
		return {
			status: 503,
			headers: { "retry-after": "5" },
			arrayBuffer: new ArrayBuffer(0),
			json: { error: { code: 503, status: "UNAVAILABLE", message: "busy" } },
			text: '{"error":{"code":503}}'
		};
	});
	const resCancel = await (hCancel.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aCancel, undefined, { forceTranscription: true });
	assert.equal(resCancel, null);
	assert.equal(hCancel.bridge.requests.length, 1, "cancelled during 503 backoff must NOT send retry");
	assert.equal(hCancel.plugin.getTaskCenterTasks().find((t) => t.id === taskIdCancel)?.status, "cancelled");
	assert.equal(hCancel.textFiles.get("audio/sample-503-cancel.transcript.md"), protectedBeforeCancel);

	// 6. 429 MUST NEVER retry even when 503 retry consent is checked, AND stops subsequent batch files!
	const h429Batch = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		confirmHandler: () => ({ confirmed: true, allowGoogle503Retry: true })
	});
	const b1 = h429Batch.addAudio("audio/batch-429-1.wav", 6);
	const b2 = h429Batch.addAudio("audio/batch-429-2.wav", 6);
	const bNote = h429Batch.addMarkdown("notes/batch-429.md", `![[${b1.path}]]\n![[${b2.path}]]\n`);
	h429Batch.bridge.queueResponse({
		status: 429,
		headers: { "retry-after": "1" },
		arrayBuffer: new ArrayBuffer(0),
		json: { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "rate limit" } },
		text: '{"error":{"code":429}}'
	});
	await (h429Batch.plugin as unknown as {
		handleTranscribeAllAudioInCurrentNote(e: unknown, v: unknown): Promise<string>;
	}).handleTranscribeAllAudioInCurrentNote({ getValue: () => h429Batch.textFiles.get(bNote.path)! }, { file: bNote });
	assert.equal(h429Batch.confirmCalls.length, 1, "batch must stop after 429 on 1st file");
	assert.equal(h429Batch.bridge.requests.length, 1, "429 must NEVER retry even with 503 retry checked");
});

function createSyntheticM4aHeader(durationSeconds: number, timescale = 1000): ArrayBuffer {
	const mvhdSize = 32;
	const moovSize = 8 + mvhdSize;
	const ftypSize = 16;
	const buffer = new ArrayBuffer(ftypSize + moovSize);
	const view = new DataView(buffer);
	const writeTag = (offset: number, tag: string): void => {
		for (let i = 0; i < 4; i += 1) view.setUint8(offset + i, tag.charCodeAt(i));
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

test("0.6.6 验收修复 A：Google 成功态受控质量提示不得污染 task.error 或渲染红框失败原因，且不影响他厂", async () => {
	// 1. Google 成功返回有效正文但局部词级时间戳异常/缺失 -> task.status === "success", task.error === undefined, googleQuality 持久化且无红框
	const h = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID, copyLanguage: "zh" });
	const audio = h.addAudio("audio/google-quality-warn.wav");
	const note = h.addMarkdown("notes/google-quality-warn.md", "![[audio/google-quality-warn.wav]]");
	// 无标记纯文本（在旧代码 0eb0f27 上也会产生 qualityWarnings，精准复现旧代码将 qualityWarnings 误写入 task.error 的红框缺陷）
	h.bridge.queueResponse({
		status: 200,
		headers: { "x-request-id": "req-google-warn-ok" },
		arrayBuffer: new ArrayBuffer(0),
		json: {
			candidates: [
				{
					finishReason: "STOP",
					content: {
						parts: [{ text: "成功转写但缺少时间与发言人标记的完整正文。" }]
					}
				}
			]
		},
		text: '{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"成功转写但缺少时间与发言人标记的完整正文。"}]}}]}'
	});
	const res = await (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(audio, note, { audioLinkPath: "audio/google-quality-warn.wav" });
	assert.ok(res?.transcriptFile);
	const task = h.plugin.getTaskCenterTasks().find((t) => t.targetPath === audio.path);
	assert.ok(task);
	assert.equal(task.status, "success");
	assert.equal(task.error, undefined, "Google 成功态质量警告绝不能写入 task.error");
	const quality = (task as unknown as { googleQuality?: { warnings?: string[] } }).googleQuality;
	assert.ok((quality?.warnings?.length ?? 0) >= 1, "Google 成功态任务必须保存受控 googleQuality");

	// 渲染中/英文任务卡，断言不出现红框 .echo-notes-task-error 且绝不误报“未完成/did not complete”
	for (const lang of ["zh", "en"] as const) {
		h.plugin.settings.copyLanguage = lang;
		const view = new EchoNotesTaskCenterView({} as never, h.plugin);
		(view as unknown as { contentEl: MockDomElement }).contentEl = new MockDomElement("div");
		(view as unknown as { render(): void }).render();
		const root = (view as unknown as { contentEl: MockDomElement }).contentEl;
		const redErrorEl = root.findFirst((el) => el.className.split(/\s+/).includes("echo-notes-task-error"));
		assert.equal(redErrorEl, undefined, `成功态 Google 质量提醒不得渲染红框错误 (${lang})`);
		const qualityNoticeEl = root.findFirst((el) => el.className.split(/\s+/).includes("echo-notes-task-quality"));
		assert.ok(qualityNoticeEl, `成功态 Google 质量提醒应渲染非错误质量提示区 (${lang})`);
		const cardText = root.getAllText();
		assert.doesNotMatch(cardText, /发生原因|Google 转写未完成|did not complete/i, `不得误报失败原因 (${lang})`);
		if (lang === "zh") {
			assert.match(cardText, /正文|标记|质量/);
		} else {
			assert.match(cardText, /transcript|timestamp|speaker|quality/i);
		}
	}

	// Frontmatter echo_notes_quality 保留受控本地词条
	const doc = h.textFiles.get(res.transcriptFile.path) ?? "";
	assert.ok(qualityWarnings(doc).length >= 1);
	assert.match(doc, /成功转写但缺少时间与发言人标记的完整正文/);
});

test("0.6.6 验收修复 B：真实工厂主流程 1213.637s 四段 1/4 旧断点恢复（重确认同意、原指纹匹配、只发 2/3/4 段、续传不丢段 1 告警、旧稿手改 AI 与回链保护）", async () => {
	const duration = 1213.637;
	const sampleRate = WAV_SEGMENT_SAMPLE_RATE;
	const sampleCount = Math.round(duration * sampleRate);
	const channelData = new Float32Array(sampleCount);
	for (let i = 0; i < sampleCount; i += 1) channelData[i] = Math.sin(i * 0.08) * 0.12;
	for (const anchor of [292.9, 601.2, 900.0]) {
		const start = Math.max(0, Math.floor((anchor - 0.12) * sampleRate));
		const end = Math.min(sampleCount, Math.ceil((anchor + 0.12) * sampleRate));
		channelData.fill(0, start, end);
	}

	const originalWindow = (globalThis as { window?: unknown }).window;
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			setTimeout,
			clearTimeout,
			AudioContext: class {
				async decodeAudioData() {
					return {
						sampleRate,
						length: sampleCount,
						duration: sampleCount / sampleRate,
						numberOfChannels: 1,
						getChannelData: () => channelData
					};
				}
				async close() { return undefined; }
			}
		}
	});

	try {
		const h = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			language: "auto",
			skipExistingTranscript: false
		});
		const m4aBytes = createSyntheticM4aHeader(duration);
		const audioPath = "audio/meeting-1213s.m4a";
		const audio = new TFile(audioPath, { size: m4aBytes.byteLength, mtime: 1_700_000_001_000, ctime: 1_700_000_001_000 });
		h.tree.set(audioPath, audio);
		h.binaryFiles.set(audioPath, m4aBytes);
		const note = h.addMarkdown("notes/meeting-1213s.md", `会议录音\n![[${audioPath}]]\n`);

		// 先准备已有安全旧稿（含自定义属性 + AI 纪要 + 人工批注，保持托管区未篡改以便自动归档合并，同时再测试手改保护分支）
		const svc = new TranscriptService(h.app as never, h.plugin.settings);
		const analysis = new AnalysisService(h.app as never);
		const template = { id: "minutes", name: "会议纪要", version: "1" };
		const oldFile = await svc.writeSuccessTranscript(audio, note, {
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			text: "历史旧稿正文。"
		});
		await analysis.readTranscriptText(oldFile, template.id);
		await analysis.writeAnalysisToTranscript(oldFile, template as never, {
			provider: "openai-official",
			model: "gpt-5.4-mini",
			text: "需要保留的既有 AI 纪要。"
		}, "zh");
		h.textFiles.set(
			oldFile.path,
			(h.textFiles.get(oldFile.path) ?? "").replace("---\n", "---\ncustom_tag: keep-me\n") + "\n## 人工批注\n必须保留的人工笔记。\n"
		);

		// 第 1 轮：模拟段 1 成功（带局部词级时间戳异常告警），段 2 发生 HTTP 200 真实截断（MAX_TOKENS）导致中断保存 1/4 断点
		h.bridge.queueResponse({
			status: 200,
			headers: { "x-request-id": "req-round1-seg1" },
			arrayBuffer: new ArrayBuffer(0),
			json: {
				candidates: [
					{
						finishReason: "STOP",
						content: {
							parts: [
								{
									text: "第一段正常开头。",
									audioTranscription: {
										text: "第一段正常开头。",
										speakerLabel: "spk:0",
										words: [{ word: "第一段正常开头", startOffset: "2.0s", endOffset: "5.0s" }]
									}
								},
								{
									text: "第一段局部词时间倒退但正文完整。",
									audioTranscription: {
										text: "第一段局部词时间倒退但正文完整。",
										speakerLabel: "spk:1",
										words: [{ word: "倒退", startOffset: "1.0s", endOffset: "1.5s" }]
									}
								}
							]
						}
					}
				]
			},
			text: "{}"
		});
		h.bridge.queueResponse({
			status: 200,
			headers: { "x-request-id": "req-round1-seg2-trunc" },
			arrayBuffer: new ArrayBuffer(0),
			json: {
				candidates: [
					{
						finishReason: "MAX_TOKENS",
						content: { parts: [{ text: "被截断的部分内容不应写入" }] }
					}
				]
			},
			text: "{}"
		});

		const round1Res = await (h.plugin as unknown as {
			processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
		}).processAudioToTranscript(audio, note, { forceTranscription: true, audioLinkPath: audioPath });
		assert.equal(h.bridge.requests.length, 2, "第 1 轮应发 2 段后因截断中止，绝不自动重试");
		assert.equal((round1Res as { analysisEligible?: boolean } | null)?.analysisEligible ?? false, false);
		// 旧稿、AI 纪要与人工批注丝毫无损
		const afterRound1Doc = h.textFiles.get(oldFile.path) ?? "";
		assert.match(afterRound1Doc, /历史旧稿正文/);
		assert.match(afterRound1Doc, /需要保留的既有 AI 纪要/);
		assert.match(afterRound1Doc, /必须保留的人工笔记/);
		assert.doesNotMatch(afterRound1Doc, /被截断的部分内容不应写入/);
		const failedTask = h.plugin.getTaskCenterTasks().find((t) => t.targetPath === audioPath);
		assert.equal(failedTask?.status, "failed");
		assert.equal(failedTask?.completedSegments, 1);
		assert.equal(failedTask?.googleFailure?.failureKind, "response_truncated");
		assert.equal(failedTask?.googleFailure?.httpStatus, 200);
		assert.equal(failedTask?.googleFailure?.segmentIndex, 2);
		assert.equal(failedTask?.googleFailure?.totalSegments, 4);
		assert.ok(
			failedTask?.googleQuality?.warnings.includes("word_timestamps_degraded"),
			"失败态任务应保留已完成段 1 的受控质量提醒供技术详情展示"
		);

		// 核验隐藏草稿断点存在且与 0.6.6 原指纹一致
		const expectedIdentity = createTranscriptionCheckpointIdentity(audio, h.plugin.settings.offlineTranscription);
		const resumable = await svc.getResumableTranscriptionSegments(audio, expectedIdentity);
		assert.equal(resumable.length, 1, "第 1 轮中断后应可恢复 1/4 断点");
		assert.ok(Math.abs(resumable[0].endSeconds - 292.9) <= 0.2);

		// 第 2 轮：通过真实 retryTranscriptionTask 重试恢复（模拟重启后新请求）：必须重新确认、首段不重传只发 2/3/4 段、段 1 告警不丢失、旧 AI/批注/自定义属性/回链均保留
		h.confirmCalls.length = 0;
		h.bridge.requests.length = 0;
		for (const segNum of [2, 3, 4]) {
			h.bridge.queueResponse({
				status: 200,
				headers: { "x-request-id": `req-round2-seg${segNum}` },
				arrayBuffer: new ArrayBuffer(0),
				json: {
					candidates: [
						{
							finishReason: "STOP",
							content: {
								parts: [
									{
										text: `恢复后的第 ${segNum} 段完整正文。`,
										audioTranscription: {
											text: `恢复后的第 ${segNum} 段完整正文。`,
											speakerLabel: "spk:0",
											words: [{ word: `第${segNum}段`, startOffset: "1.0s", endOffset: "3.0s" }]
										}
									}
								]
							}
						}
					]
				},
				text: "{}"
			});
		}

		await (h.plugin as unknown as {
			retryTranscriptionTask(a: string, s?: string, l?: string): Promise<void>;
		}).retryTranscriptionTask(audioPath, note.path, audioPath);

		assert.deepEqual(h.confirmCalls, [audioPath], "手动重试必须先逐文件重新确认同意");
		assert.equal(h.bridge.requests.length, 3, "从 1/4 断点恢复后必须只发送第 2、3、4 段，首段绝不重传");

		const finalDoc = h.textFiles.get(oldFile.path) ?? "";
		assert.match(finalDoc, /第一段正常开头/);
		assert.match(finalDoc, /第一段局部词时间倒退但正文完整/);
		assert.match(finalDoc, /恢复后的第 2 段完整正文/);
		assert.match(finalDoc, /恢复后的第 3 段完整正文/);
		assert.match(finalDoc, /恢复后的第 4 段完整正文/);
		assert.match(finalDoc, /custom_tag: keep-me/, "自定义 frontmatter 必须保留");
		assert.match(finalDoc, /需要保留的既有 AI 纪要/, "既有 AI 纪要区块必须保留");
		assert.match(finalDoc, /必须保留的人工笔记/, "人工批注必须保留");
		assert.ok(qualityWarnings(finalDoc).length >= 1, "断点重启续传后 frontmatter echo_notes_quality 不得丢失段 1 告警");

		const finalTask = h.plugin.getTaskCenterTasks().find((t) => t.targetPath === audioPath);
		assert.equal(finalTask?.status, "success");
		assert.equal(finalTask?.error, undefined, "成功态带质量警告不得污染 task.error");
		const finalQuality = (finalTask as unknown as { googleQuality?: { warnings?: string[]; affectedSegments?: number; totalSegments?: number } }).googleQuality;
		assert.ok(finalQuality?.warnings?.includes("word_timestamps_degraded"), "续传完成后任务卡必须保留段 1 的受控质量警告");
		assert.equal(finalQuality?.totalSegments, 4);
		// 回链写回来源笔记
		assert.match(h.textFiles.get(note.path) ?? "", /meeting-1213s\.transcript\.md/);
	} finally {
		if (originalWindow === undefined) {
			Reflect.deleteProperty(globalThis, "window");
		} else {
			Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
		}
	}
});

test("0.6.6 验收修复 C：HTTP 200 不可接纳响应精确子码 + 模板/断点坏元数据不二次失败不生成假时间", async () => {
	// 1. 真实工厂主流程下 5 类 HTTP 200 不可接纳响应分别归入精确受控子码并附确认 httpStatus=200，且绝不自动重试
	const rejectCases: Array<{ name: string; response: RequestUrlResponse; expectedKind: string }> = [
		{
			name: "截断 MAX_TOKENS",
			response: createHttpResponse(200, { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "半截正文" }] } }] }),
			expectedKind: "response_truncated"
		},
		{
			name: "安全阻断 promptFeedback",
			response: createHttpResponse(200, { promptFeedback: { blockReason: "SAFETY" }, candidates: [] }),
			expectedKind: "response_blocked"
		},
		{
			name: "STOP 空正文",
			response: createHttpResponse(200, { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "   " }] } }] }),
			expectedKind: "response_empty"
		},
		{
			name: "多候选结构异常",
			response: createHttpResponse(200, {
				candidates: [
					{ finishReason: "STOP", content: { parts: [{ text: "一" }] } },
					{ finishReason: "STOP", content: { parts: [{ text: "二" }] } }
				]
			}),
			expectedKind: "response_structure_invalid"
		},
		{
			name: "HTTP 200 非 JSON",
			response: {
				status: 200,
				headers: { "x-request-id": "req-bad-json" },
				arrayBuffer: new ArrayBuffer(0),
				get json(): unknown {
					throw new SyntaxError("Unexpected token <");
				},
				text: "<html>bad gateway html</html>"
			},
			expectedKind: "response_json_invalid"
		}
	];

	for (const item of rejectCases) {
		const h = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID });
		const audio = h.addAudio(`audio/reject-${item.expectedKind}.wav`);
		h.bridge.queueResponse(item.response);
		await (h.plugin as unknown as {
			processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
		}).processAudioToTranscript(audio, undefined, {});
		assert.equal(h.bridge.requests.length, 1, `${item.name}: 绝不自动重试`);
		const task = h.plugin.getTaskCenterTasks().find((t) => t.targetPath === audio.path);
		assert.equal(task?.status, "failed", item.name);
		assert.equal(task?.googleFailure?.failureKind, item.expectedKind, item.name);
		assert.equal(task?.googleFailure?.httpStatus, 200, `${item.name}: 真实 HTTP 200 必须附带确认状态码`);
	}

	// 2. 模板层遇到坏元数据（负数时间、单侧缺失时间、连续同说话人回缩时间）不得生成假时间（如 00:00-00:03 或 00:10-00:14）或抛错
	const badMetaUtterances = [
		{ speakerId: "spk:0", text: "负数时间不应生成零点。", startSeconds: -5, endSeconds: 3 },
		{ speakerId: "spk:1", text: "单侧时间不应渲染残缺时间。", startSeconds: 10 },
		{ speakerId: "spk:2", text: "同人第一句。", startSeconds: 20, endSeconds: 28 },
		{ speakerId: "spk:2", text: "同人第二句时间回缩。", startSeconds: 22, endSeconds: 25 }
	];
	const renderedBad = renderTranscriptionUtterances(
		badMetaUtterances,
		"zh",
		"speaker-with-time",
		GOOGLE_TRANSCRIBE_PROVIDER_ID
	);
	assert.match(renderedBad, /负数时间不应生成零点/);
	assert.match(renderedBad, /单侧时间不应渲染残缺时间/);
	assert.match(renderedBad, /同人第一句/);
	assert.match(renderedBad, /同人第二句时间回缩/);
	assert.doesNotMatch(renderedBad, /00:00-00:03/, "负数时间绝不能被 clamp 渲染为假时间 00:00-00:03");
	assert.doesNotMatch(renderedBad, /（00:10）/, "单侧缺失时间绝不能渲染残缺单点时间");
	assert.doesNotMatch(renderedBad, /00:20-00:25/, "同人合并绝不能把结束时间 28s 回缩成假区间 25s");

	// 3. 断点层遇到某条 utterance 携带坏时间元数据（负数或单侧缺失），不能把合法 1/4 断点整段丢弃
	const hCp = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID });
	const cpAudio = hCp.addAudio("audio/bad-meta-cp.wav", 10);
	const cpIdentity = createTranscriptionCheckpointIdentity(cpAudio, hCp.plugin.settings.offlineTranscription);
	const rawCpDoc = renderTranscriptionCheckpoint(
		createTranscriptionCheckpoint(cpIdentity, [
			{
				index: 1,
				total: 4,
				startSeconds: 0,
				endSeconds: 292.9,
				text: "段一合法正文保留。",
				utterances: [
					{ speakerId: "spk:0", text: "正常句。", startSeconds: 1, endSeconds: 3 },
					{ speakerId: "spk:1", text: "坏时间句但正文合法。", startSeconds: -2, endSeconds: 5 }
				]
			}
		])
	);
	const parsedCp = parseTranscriptionCheckpoint(rawCpDoc);
	assert.ok(parsedCp, "合法段内仅局部 utterance 时间异常不得导致整个 checkpoint 判空丢失");
	const resumedCp = readResumableTranscriptionSegments(rawCpDoc, cpIdentity);
	assert.equal(resumedCp.length, 1);
	assert.equal(resumedCp[0].utterances?.length, 2);
	assert.equal(resumedCp[0].utterances?.[1].text, "坏时间句但正文合法。");
	assert.equal(resumedCp[0].utterances?.[1].startSeconds, undefined, "断点读取时应剥离非法负时间而非保留或丢段");
	assert.equal(resumedCp[0].utterances?.[1].endSeconds, undefined);
});

test("0.6.6 验收修复 D：跨版本 0.6.6 旧格式 1/4 断点（无 googleQuality、第 2 段旧 invalid_response）经全新插件实例重载后从任务列表重试恢复（仅发 2/3/4 段、顺序与单次偏移、原稿手改/AI/回链保护、质量提示无红框）", async () => {
	const duration = 1213.637;
	const sampleRate = WAV_SEGMENT_SAMPLE_RATE;
	const sampleCount = Math.round(duration * sampleRate);
	const channelData = new Float32Array(sampleCount);
	for (let i = 0; i < sampleCount; i += 1) channelData[i] = Math.sin(i * 0.08) * 0.12;
	for (const anchor of [292.9, 601.2, 900.0]) {
		const start = Math.max(0, Math.floor((anchor - 0.12) * sampleRate));
		const end = Math.min(sampleCount, Math.ceil((anchor + 0.12) * sampleRate));
		channelData.fill(0, start, end);
	}

	const originalWindow = (globalThis as { window?: unknown }).window;
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			setTimeout,
			clearTimeout,
			AudioContext: class {
				async decodeAudioData() {
					return {
						sampleRate,
						length: sampleCount,
						duration: sampleCount / sampleRate,
						numberOfChannels: 1,
						getChannelData: () => channelData
					};
				}
				async close() { return undefined; }
			}
		}
	});

	const SERVER_RAW_NOISE = "INTERNAL_SERVER_DEBUG_LEAK_TOKEN_987654";

	const queueSegments2To4 = (bridgeRef: ReturnType<typeof getBridge>) => {
		// 第 2 段：HTTP 200 有效 STOP 正文，包含一次局部词级时间异常 + 服务端噪声字符串（绝不可出现在任何质量提示中）
		bridgeRef.queueResponse({
			status: 200,
			headers: { "x-request-id": "req-066-resume-seg2" },
			arrayBuffer: new ArrayBuffer(0),
			json: {
				candidates: [
					{
						finishReason: "STOP",
						content: {
							parts: [
								{
									text: "第二段首句正常时间戳。",
									audioTranscription: {
										text: "第二段首句正常时间戳。",
										speakerLabel: "spk:0",
										words: [{ word: "第二段首句", startOffset: "10.0s", endOffset: "12.0s" }]
									}
								},
								{
									text: "第二段中句局部时间倒退但正文保全。",
									audioTranscription: {
										text: "第二段中句局部时间倒退但正文保全。",
										speakerLabel: "spk:1",
										words: [{ word: "倒退词", startOffset: "5.0s", endOffset: "6.0s" }]
									}
								},
								{
									text: "第二段尾句恢复正常时间。",
									audioTranscription: {
										text: "第二段尾句恢复正常时间。",
										speakerLabel: "spk:0",
										words: [{ word: "恢复正常", startOffset: "20.0s", endOffset: "24.0s" }]
									}
								}
							]
						}
					}
				],
				serverDebugMessage: SERVER_RAW_NOISE
			},
			text: "{}"
		});
		for (const segNum of [3, 4]) {
			bridgeRef.queueResponse({
				status: 200,
				headers: { "x-request-id": `req-066-resume-seg${segNum}` },
				arrayBuffer: new ArrayBuffer(0),
				json: {
					candidates: [
						{
							finishReason: "STOP",
							content: {
								parts: [
									{
										text: `第 ${segNum} 段完整恢复正文。`,
										audioTranscription: {
											text: `第 ${segNum} 段完整恢复正文。`,
											speakerLabel: "spk:0",
											words: [{ word: `第${segNum}段`, startOffset: "2.0s", endOffset: "4.0s" }]
										}
									}
								]
							}
						}
					]
				},
				text: "{}"
			});
		}
	};

	try {
		// ===== 子用例 D1：0.6.6 旧格式失败稿 + 1/4 断点（无 googleQuality）+ 全新插件实例重载 + 任务列表重试 =====
		const h1 = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			language: "auto",
			skipExistingTranscript: false
		});
		const m4aBytes = createSyntheticM4aHeader(duration);
		const audioPath = "audio/legacy-066-1213s.m4a";
		const audio = new TFile(audioPath, { size: m4aBytes.byteLength, mtime: 1_700_000_066_000, ctime: 1_700_000_066_000 });
		h1.tree.set(audioPath, audio);
		h1.binaryFiles.set(audioPath, m4aBytes);
		const note = h1.addMarkdown("notes/legacy-066-1213s.md", `项目复盘录音\n![[${audioPath}]]\n`);
		const identity066 = createTranscriptionCheckpointIdentity(audio, h1.plugin.settings.offlineTranscription);

		// 严格按 0eb0f27 旧格式手工构造 1/4 checkpoint JSON（无 googleQuality 字段）
		const legacy066CheckpointJson = JSON.stringify({
			schemaVersion: 1,
			segmentationVersion: 1,
			sourceAudio: identity066.sourceAudio,
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			configurationFingerprint: identity066.configurationFingerprint,
			updatedAt: "2026-12-29T02:30:00.000Z",
			segments: [
				{
					index: 1,
					total: 4,
					startSeconds: 0,
					endSeconds: 292.9,
					text: "0.6.6 首段已成功转写正文。",
					traceId: "req-066-seg1-ok",
					utterances: [
						{
							speakerId: "spk:0",
							text: "0.6.6 首段已成功转写正文。",
							startSeconds: 1.0,
							endSeconds: 4.5,
							words: [{ text: "0.6.6首段", startSeconds: 1.0, endSeconds: 4.5 }]
						}
					]
				}
			]
		}, null, 2);

		const legacyFailedTranscriptPath = "audio/legacy-066-1213s.transcript.md";
		const legacyFailedBody = [
			"<!-- echo-notes-transcript:start -->",
			`来源音频：![[${audioPath}]]`,
			`来源笔记：[[${note.path}]]`,
			"",
			"> 转写中断，已保留已完成分段。",
			"",
			"失败原因：",
			"",
			"分段 2/4（04:53-10:01）转写失败：Google 返回的转写结果为空、被屏蔽、截断或结构异常，已拒绝写入并保留原稿；已保留已完成分段（1/4）。",
			"",
			"# 转写稿 legacy-066-1213s",
			"",
			"## 分段 01（00:00-04:53）",
			"",
			"**说话人 1（00:01-00:05）**",
			"",
			"0.6.6 首段已成功转写正文。",
			"",
			"%% echo-notes-checkpoint:start",
			legacy066CheckpointJson,
			"echo-notes-checkpoint:end %%",
			"<!-- echo-notes-transcript:end -->"
		].join("\n");
		const legacyFailedDoc = await sealGeneratedBlock([
			"---",
			"type: audio-transcript",
			`source_audio: "[[${audioPath}]]"`,
			`source_audio_path: "${audioPath}"`,
			`source_audio_size: ${audio.stat.size}`,
			`source_audio_mtime: ${audio.stat.mtime}`,
			`source_note: "[[${note.path}]]"`,
			`provider: "${GOOGLE_TRANSCRIBE_PROVIDER_ID}"`,
			`model: "${GOOGLE_TRANSCRIBE_DEFAULT_MODEL}"`,
			"transcribed_at: 2026-12-29T02:30:20.000Z",
			"status: failed",
			'error: "分段 2/4（04:53-10:01）转写失败：Google 返回的转写结果为空、被屏蔽、截断或结构异常，已拒绝写入并保留原稿；已保留已完成分段（1/4）。"',
			'trace_id: "req-066-seg2-old"',
			"---",
			"",
			legacyFailedBody,
			""
		].join("\n"));
		h1.addMarkdown(legacyFailedTranscriptPath, legacyFailedDoc);

		// 构造 0.6.6 持久化 TaskCenterState（第 2 段旧 invalid_response、1/4、无 httpStatus、无 googleQuality），通过全新插件实例真实重载恢复
		const taskId = createTaskId("transcription", audioPath);
		h1.plugin.settings.taskCenterState = normalizeTaskCenterState({
			schemaVersion: 2,
			tasks: [
				{
					id: taskId,
					kind: "transcription",
					title: audio.name,
					status: "failed",
					stage: "转写失败",
					provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
					model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
					targetPath: audioPath,
					sourcePath: note.path,
					outputPath: legacyFailedTranscriptPath,
					bytes: audio.stat.size,
					currentSegment: 2,
					completedSegments: 1,
					totalSegments: 4,
					totalSeconds: duration,
					error: "分段 2/4（04:53-10:01）转写失败：Google 返回的转写结果为空、被屏蔽、截断或结构异常，已拒绝写入并保留原稿；已保留已完成分段（1/4）。",
					googleFailure: {
						failureKind: "invalid_response",
						model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
						audioDurationSeconds: duration,
						segmentDurationSeconds: 308.3,
						segmentStartSeconds: 292.9,
						segmentEndSeconds: 601.2,
						segmentRangeText: "04:53-10:01",
						segmentIndex: 2,
						totalSegments: 4,
						completedSegments: 1,
						retryAttempts: 0,
						maxRetryAttempts: 2,
						retryConsentGranted: false,
						diagnosticSessionId: "session-066-old-1"
					},
					traceId: "req-066-seg2-old",
					diagnosticSessionId: "session-066-old-1",
					recovery: {
						kind: "transcription",
						audioPath,
						sourcePath: note.path,
						audioLinkPath: audioPath
					},
					createdAt: 1_700_000_100_000,
					updatedAt: 1_700_000_140_000,
					completedAt: 1_700_000_140_000
				}
			]
		});
		(h1.plugin as unknown as { restoreTaskCenter(): void }).restoreTaskCenter();

		// 重载后从任务列表点击重试（retryTaskCenterTask）
		queueSegments2To4(h1.bridge);
		const retried = await h1.plugin.retryTaskCenterTask(taskId);
		assert.equal(retried, true, "全新实例重载后应成功从任务列表触发重试");
		assert.deepEqual(h1.confirmCalls, [audioPath], "跨版旧断点重试必须先重新确认同意");
		assert.equal(h1.bridge.requests.length, 3, "0.6.6 1/4 旧断点恢复只能发送第 2、3、4 段，首段绝不重传");

		const doc1 = h1.textFiles.get(legacyFailedTranscriptPath) ?? "";
		assert.match(doc1, /status: done/);
		// 四段正文完整且严格有序，全局时间只偏移一次（292.9 + 10.0 = 302.9 -> 05:03，292.9 + 20.0 = 312.9 -> 05:13），异常中句无假时间
		const pos1 = doc1.indexOf("0.6.6 首段已成功转写正文。");
		const pos2a = doc1.indexOf("第二段首句正常时间戳。");
		const pos2b = doc1.indexOf("第二段中句局部时间倒退但正文保全。");
		const pos2c = doc1.indexOf("第二段尾句恢复正常时间。");
		const pos3 = doc1.indexOf("第 3 段完整恢复正文。");
		const pos4 = doc1.indexOf("第 4 段完整恢复正文。");
		assert.ok(pos1 > 0 && pos1 < pos2a && pos2a < pos2b && pos2b < pos2c && pos2c < pos3 && pos3 < pos4, "四段正文必须完整且严格保持原文顺序");
		assert.match(doc1, /05:03-05:05/, "第 2 段首句全局时间仅偏移一次");
		assert.match(doc1, /05:13-05:17/, "第 2 段尾句全局时间仅偏移一次");
		assert.match(doc1, /\*\*说话人 2\*\*\n\n第二段中句局部时间倒退但正文保全。/, "第 2 段局部时间倒退句必须保留正文与说话人且不生成假时间");
		assert.doesNotMatch(doc1, new RegExp(SERVER_RAW_NOISE));
		assert.ok(qualityWarnings(doc1).length >= 1);
		assert.match(h1.textFiles.get(note.path) ?? "", /legacy-066-1213s\.transcript\.md/, "来源笔记回链应成功写回");

		const doneTask1 = h1.plugin.getTaskCenterTasks().find((t) => t.id === taskId);
		assert.equal(doneTask1?.status, "success");
		assert.equal(doneTask1?.error, undefined, "成功态带质量警告绝不污染 task.error");
		const doneQuality1 = (doneTask1 as unknown as { googleQuality?: { warnings?: string[]; affectedSegments?: number; totalSegments?: number } }).googleQuality;
		assert.ok(doneQuality1?.warnings?.includes("word_timestamps_degraded"));
		assert.equal(doneQuality1?.affectedSegments, 1);
		assert.equal(doneQuality1?.totalSegments, 4);

		// 核验中英文任务卡均展示受控质量提示、无红框错误且零服务端字符串泄露
		for (const lang of ["zh", "en"] as const) {
			h1.plugin.settings.copyLanguage = lang;
			const view = new EchoNotesTaskCenterView({} as never, h1.plugin);
			(view as unknown as { contentEl: MockDomElement }).contentEl = new MockDomElement("div");
			(view as unknown as { render(): void }).render();
			const root = (view as unknown as { contentEl: MockDomElement }).contentEl;
			assert.equal(root.findFirst((el) => el.className.split(/\s+/).includes("echo-notes-task-error")), undefined, `成功态不得渲染红框 (${lang})`);
			assert.ok(root.findFirst((el) => el.className.split(/\s+/).includes("echo-notes-task-quality")), `成功态应渲染非错误质量提示区 (${lang})`);
			const text = root.getAllText();
			assert.doesNotMatch(text, new RegExp(SERVER_RAW_NOISE));
			assert.doesNotMatch(text, /发生原因|Google 转写未完成|did not complete/i);
		}

		// ===== 子用例 D2：全新插件实例重载 + 既有手改原稿/AI 纪要/自定义属性严格保护，新 4/4 结果存为 candidate 不覆盖旧稿 =====
		const h2 = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			language: "auto",
			skipExistingTranscript: false
		});
		const audio2Path = "audio/legacy-066-protected.m4a";
		const audio2 = new TFile(audio2Path, { size: m4aBytes.byteLength, mtime: 1_700_000_066_000, ctime: 1_700_000_066_000 });
		h2.tree.set(audio2Path, audio2);
		h2.binaryFiles.set(audio2Path, m4aBytes);
		const note2 = h2.addMarkdown("notes/legacy-066-protected.md", `已手改原稿录音\n![[${audio2Path}]]\n`);
		const svc2 = new TranscriptService(h2.app as never, h2.plugin.settings);
		const analysis2 = new AnalysisService(h2.app as never);
		const tpl = { id: "minutes", name: "会议纪要", version: "1" };
		const safeFile2 = await svc2.writeSuccessTranscript(audio2, note2, {
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			text: "原始旧稿正文。"
		});
		await analysis2.readTranscriptText(safeFile2, tpl.id);
		await analysis2.writeAnalysisToTranscript(safeFile2, tpl as never, {
			provider: "openai-official",
			model: "gpt-5.4-mini",
			text: "受保护的既有 AI 纪要。"
		}, "zh");
		const handEditedDoc2 = (h2.textFiles.get(safeFile2.path) ?? "")
			.replace("---\n", "---\ncustom_owner: anbang\n")
			.replace("原始旧稿正文。", "用户手工改写后的受保护正文。") + "\n\n## 人工批注\n保留人工批注。\n";
		h2.textFiles.set(safeFile2.path, handEditedDoc2);

		// 通过隐藏草稿写入 0.6.6 旧格式 1/4 断点（无 googleQuality）
		const identity2 = createTranscriptionCheckpointIdentity(audio2, h2.plugin.settings.offlineTranscription);
		await svc2.beginAttempt(audio2);
		await svc2.writeFailedTranscript(
			audio2,
			note2,
			GOOGLE_TRANSCRIBE_PROVIDER_ID,
			GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			"分段 2/4（04:53-10:01）转写失败：Google 返回的转写结果为空、被屏蔽、截断或结构异常，已拒绝写入并保留原稿；已保留已完成分段（1/4）。",
			"req-066-d2-seg2",
			[
				{
					index: 1,
					total: 4,
					startSeconds: 0,
					endSeconds: 292.9,
					text: "0.6.6 保护分支首段正文。",
					utterances: [{ speakerId: "spk:0", text: "0.6.6 保护分支首段正文。", startSeconds: 1, endSeconds: 4 }]
				}
			],
			undefined,
			identity2
		);
		// 确认旧稿完全未被覆盖
		assert.equal(h2.textFiles.get(safeFile2.path), handEditedDoc2);

		// 重载任务中心并从任务列表触发重试
		const taskId2 = createTaskId("transcription", audio2Path);
		h2.plugin.settings.taskCenterState = normalizeTaskCenterState({
			schemaVersion: 2,
			tasks: [
				{
					id: taskId2,
					kind: "transcription",
					title: audio2.name,
					status: "failed",
					stage: "转写失败",
					provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
					model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
					targetPath: audio2Path,
					sourcePath: note2.path,
					outputPath: safeFile2.path,
					currentSegment: 2,
					completedSegments: 1,
					totalSegments: 4,
					googleFailure: {
						failureKind: "invalid_response",
						model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
						segmentIndex: 2,
						totalSegments: 4,
						completedSegments: 1,
						retryAttempts: 0,
						maxRetryAttempts: 2,
						retryConsentGranted: false
					},
					recovery: {
						kind: "transcription",
						audioPath: audio2Path,
						sourcePath: note2.path,
						audioLinkPath: audio2Path
					},
					createdAt: 1_700_000_200_000,
					updatedAt: 1_700_000_240_000,
					completedAt: 1_700_000_240_000
				}
			]
		});
		(h2.plugin as unknown as { restoreTaskCenter(): void }).restoreTaskCenter();
		queueSegments2To4(h2.bridge);
		await h2.plugin.retryTaskCenterTask(taskId2);

		assert.deepEqual(h2.confirmCalls, [audio2Path]);
		assert.equal(h2.bridge.requests.length, 3, "保护分支从 1/4 断点恢复也只能发第 2、3、4 段");
		// 手改原稿、AI 纪要、自定义属性完全无损
		assert.equal(h2.textFiles.get(safeFile2.path), handEditedDoc2);
		const inspected2 = await svc2.inspect(audio2);
		const candidate2 = inspected2.history.find((v) => v.kind === "candidate");
		assert.ok(candidate2, "手改冲突时完整 4/4 新稿应存为可核对的 candidate");
		assert.match(candidate2.content, /0\.6\.6 保护分支首段正文/);
		assert.match(candidate2.content, /第二段中句局部时间倒退但正文保全/);
		assert.match(candidate2.content, /第 4 段完整恢复正文/);
		assert.ok(qualityWarnings(candidate2.content).length >= 1, "candidate 应携带受控质量告警");
	} finally {
		if (originalWindow === undefined) {
			Reflect.deleteProperty(globalThis, "window");
		} else {
			Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
		}
	}
});

test("0.6.6 验收修复 E：非 Google 语义零回退、cloneSegment 彻底剥离非法 googleQuality、Google 断点剥离异常时间不丢告警与段起点边界校验", async () => {
	// 1. 非 Google provider 断点语义零回退：保留 words 与单侧合法时间，遇到负时间仍按原语义返回 null
	const hNonGoogle = createPluginHarness({ provider: "aliyun-bailian" });
	const nonGoogleAudio = hNonGoogle.addAudio("audio/non-google-cp.wav", 10);
	const nonGoogleIdentity = createTranscriptionCheckpointIdentity(nonGoogleAudio, hNonGoogle.plugin.settings.offlineTranscription);
	const nonGoogleCp = createTranscriptionCheckpoint(nonGoogleIdentity, [
		{
			index: 1,
			total: 2,
			startSeconds: 0,
			endSeconds: 60,
			text: "百炼第一段。",
			utterances: [
				{
					speakerId: "S1",
					text: "百炼第一段。",
					startSeconds: 1.5,
					words: [{ text: "百炼", startSeconds: 1.5, endSeconds: 2.0 }]
				}
			]
		}
	]);
	assert.equal(nonGoogleCp.segments[0].utterances?.[0].words?.length, 1, "非 Google cloneSegment 必须保留 words");
	assert.equal(nonGoogleCp.segments[0].utterances?.[0].startSeconds, 1.5, "非 Google cloneSegment 必须保留单侧合法 startSeconds");
	const nonGoogleParsed = parseTranscriptionCheckpoint(renderTranscriptionCheckpoint(nonGoogleCp));
	assert.equal(nonGoogleParsed?.segments[0].utterances?.[0].startSeconds, 1.5, "非 Google parseUtterance 必须保留单侧合法 startSeconds");

	const nonGoogleNegCpDoc = renderTranscriptionCheckpoint(
		createTranscriptionCheckpoint(nonGoogleIdentity, [
			{
				index: 1,
				total: 2,
				startSeconds: 0,
				endSeconds: 60,
				text: "负时间。",
				utterances: [{ speakerId: "S1", text: "负时间。", startSeconds: -1, endSeconds: 2 }]
			}
		])
	);
	assert.equal(parseTranscriptionCheckpoint(nonGoogleNegCpDoc), null, "非 Google 遇到负时间必须保持原有拒绝语义");

	// 2. 非 Google 模板与校验语义零回退
	const nonGoogleRendered = renderTranscriptionUtterances(
		[
			{ speakerId: "S1", text: "第一句。", startSeconds: 20, endSeconds: 28 },
			{ speakerId: "S1", text: "第二句。", startSeconds: 22, endSeconds: 25 }
		],
		"zh",
		"speaker-with-time",
		"aliyun-bailian"
	);
	assert.match(nonGoogleRendered, /00:20-00:25/, "非 Google 同人分组与时间渲染必须保持原有行为");
	assert.throws(
		() => validateResult({
			provider: "aliyun-bailian",
			model: "qwen3-asr-flash-filetrans",
			text: "微小倒序",
			utterances: [
				{ speakerId: "S1", text: "第一句", startSeconds: 5.0, endSeconds: 6.0 },
				{ speakerId: "S2", text: "倒序句", startSeconds: 4.9995, endSeconds: 7.0 }
			]
		}, 10),
		/时间戳/,
		"非 Google 顶层时间顺序严禁被放宽"
	);

	// 3. Google 写入断点前剥离异常时间必须同步补充 word_timestamps_degraded 告警，绝不丢失告警
	const hGoogleCp = createPluginHarness({ provider: GOOGLE_TRANSCRIBE_PROVIDER_ID });
	const googleAudio = hGoogleCp.addAudio("audio/google-cp-warn.wav", 10);
	const googleIdentity = createTranscriptionCheckpointIdentity(googleAudio, hGoogleCp.plugin.settings.offlineTranscription);
	const googleCp = createTranscriptionCheckpoint(googleIdentity, [
		{
			index: 1,
			total: 4,
			startSeconds: 0,
			endSeconds: 292.9,
			text: "第一段正文。",
			utterances: [
				{ speakerId: "spk:0", text: "异常时间句。", startSeconds: -2, endSeconds: 3 }
			]
		}
	]);
	assert.equal(googleCp.segments[0].utterances?.[0].startSeconds, undefined, "Google 写入断点时应剥离负时间");
	assert.equal(googleCp.segments[0].utterances?.[0].endSeconds, undefined);
	assert.ok(
		googleCp.segments[0].googleQuality?.warnings.includes("word_timestamps_degraded"),
		"Google 写入断点剥离异常时间时必须同步记录 word_timestamps_degraded，绝不丢告警"
	);
	const reParsedGoogle = parseTranscriptionCheckpoint(renderTranscriptionCheckpoint(googleCp));
	assert.ok(reParsedGoogle?.segments[0].googleQuality?.warnings.includes("word_timestamps_degraded"));
	assert.equal(reParsedGoogle?.segments[0].googleQuality?.affectedSegments, 1);

	// 3b. 同段原本已有 speaker_labels_missing (affectedSegments: 1) + 剥离坏时间后，单段 affectedSegments 仍为 1（绝不叠加成 2）
	const googleCpMultiWarn = createTranscriptionCheckpoint(googleIdentity, [
		{
			index: 1,
			total: 4,
			startSeconds: 0,
			endSeconds: 292.9,
			text: "第一段正文。",
			utterances: [
				{ speakerId: "", text: "无说话人且负时间。", startSeconds: -3, endSeconds: 2 }
			],
			googleQuality: {
				warnings: ["speaker_labels_missing"],
				affectedSegments: 1,
				totalSegments: 1,
				unidentifiedSpeakerParts: 1
			}
		}
	]);
	assert.deepEqual(
		googleCpMultiWarn.segments[0].googleQuality?.warnings.slice().sort(),
		["speaker_labels_missing", "word_timestamps_degraded"]
	);
	assert.equal(googleCpMultiWarn.segments[0].googleQuality?.affectedSegments, 1, "同段多告警合并不得叠加 affectedSegments");
	assert.equal(googleCpMultiWarn.segments[0].googleQuality?.totalSegments, 1);
	const rawMultiWarnDoc = renderTranscriptionCheckpoint(googleCpMultiWarn).replace(
		'"text": "无说话人且负时间。"',
		'"text": "无说话人且负时间。", "startSeconds": -4, "endSeconds": 1'
	);
	const parsedMultiWarn = parseTranscriptionCheckpoint(rawMultiWarnDoc);
	assert.equal(parsedMultiWarn?.segments[0].googleQuality?.affectedSegments, 1, "反序列化同段合并同样不得叠加 affectedSegments");

	// 4. Google 段内单句起点绝不能早于自身所属段落起点（即使在 1s 容差内）
	assert.throws(
		() => validateResult({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			text: "段一。段二。",
			segments: [
				{
					index: 1,
					total: 2,
					startSeconds: 0,
					endSeconds: 292.9,
					text: "段一。",
					utterances: [{ speakerId: "spk:0", text: "段一。", startSeconds: 1, endSeconds: 3 }]
				},
				{
					index: 2,
					total: 2,
					startSeconds: 292.9,
					endSeconds: 601.2,
					text: "段二。",
					utterances: [{ speakerId: "spk:0", text: "段二。", startSeconds: 292.2, endSeconds: 295.0 }]
				}
			]
		}, 601.2),
		/时间戳/,
		"Google 段内单句起点早于本段起点 292.9s 必须拒绝"
	);

	// 5. audio-chunk-pipeline cloneSegment 与段构建必须彻底剔除非法 googleQuality，绝不透传脏字段
	const observedProgressSegments: unknown[] = [];
	const pipelineOut = await runAudioChunkPipeline({
		initialSegments: [
			{
				index: 1,
				total: 2,
				startSeconds: 0,
				endSeconds: 10,
				text: "段一。",
				googleQuality: { warnings: ["evil_uncontrolled_server_string"], injected: "leak" } as never
			}
		],
		createChunks: async () => [
			{ index: 1, total: 2, startSeconds: 0, endSeconds: 10, audioBuffer: new ArrayBuffer(8), mimeType: "audio/wav" },
			{ index: 2, total: 2, startSeconds: 10, endSeconds: 20, audioBuffer: new ArrayBuffer(8), mimeType: "audio/wav" }
		],
		transcribeChunk: async () => ({
			text: "段二。",
			googleQuality: { warnings: ["raw_server_dump"] } as never,
			raw: undefined
		}),
		onProgress: (p) => {
			if ("segments" in p) {
				observedProgressSegments.push(...p.segments);
			}
		}
	});
	assert.equal(pipelineOut.segments[0].googleQuality, undefined, "initialSegments 中非法 googleQuality 必须被彻底剔除");
	assert.equal(pipelineOut.segments[1].googleQuality, undefined, "transcribeChunk 返回非法 googleQuality 必须被彻底剔除");
	assert.equal(Object.prototype.hasOwnProperty.call(pipelineOut.segments[0], "googleQuality"), false);
	assert.equal(Object.prototype.hasOwnProperty.call(pipelineOut.segments[1], "googleQuality"), false);
	assert.doesNotMatch(JSON.stringify(observedProgressSegments), /evil_uncontrolled_server_string|raw_server_dump|leak/);
});

interface ReminderStatusContract {
	status: "remind" | "suppressed" | "storage_unreadable";
	suppressed: boolean;
	hasStoredPreference: boolean;
	reason: string;
}

interface ReminderResetContract {
	ok: boolean;
	persisted?: boolean;
	hadStoredPreference: boolean;
	error?: string;
	message?: string;
}

interface PluginReminderApi {
	getGoogleUploadReminderStatus?: () => Promise<ReminderStatusContract>;
	resetGoogleUploadReminder?: () => ReminderResetContract;
}

async function waitForOpenedModal(previousCount: number): Promise<typeof guardOpenedModals[number]> {
	for (let i = 0; i < 400; i += 1) {
		if (guardOpenedModals.length > previousCount) {
			return guardOpenedModals.at(-1)!;
		}
		await new Promise((r) => setTimeout(r, 5));
	}
	throw new Error(`Expected a new upload confirmation modal to open (previous=${previousCount}, current=${guardOpenedModals.length})`);
}

function getPluginReminderApi(plugin: EchoNotesPlugin): {
	getStatus: () => Promise<ReminderStatusContract>;
	reset: () => ReminderResetContract;
} {
	const api = plugin as unknown as PluginReminderApi;
	assert.equal(typeof api.getGoogleUploadReminderStatus, "function", "plugin must expose getGoogleUploadReminderStatus()");
	assert.equal(typeof api.resetGoogleUploadReminder, "function", "plugin must expose resetGoogleUploadReminder()");
	return {
		getStatus: () => api.getGoogleUploadReminderStatus!(),
		reset: () => api.resetGoogleUploadReminder!()
	};
}

test("0.6.8 记住选择 A：弹窗复选框默认不勾选、独立于 503、中英文文案准确；取消/关闭/Esc/未勾选/确认期间变化绝不保存", async () => {
	// 1. 中英文真实弹窗 DOM：存在“我已知晓，不再提醒”复选框（默认不勾选），独立于 503 复选框；非 Google 不渲染。
	for (const lang of ["zh", "en"] as const) {
		const hModal = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			copyLanguage: lang,
			useRealConfirmModal: true
		});
		const audio = hModal.addAudio(`audio/remember-dom-${lang}.wav`);
		const confirmPromise = (hModal.plugin as unknown as {
			confirmTranscriptionUpload(
				file: TFile,
				settings: unknown
			): Promise<boolean | { confirmed: boolean; allowGoogle503Retry?: boolean; rememberChoice?: boolean }>;
		}).confirmTranscriptionUpload(audio, hModal.plugin.settings);

		const modal = guardOpenedModals.at(-1);
		assert.ok(modal, `Google modal must open (${lang})`);
		const rememberCheckbox = modal.contentEl.findFirst(
			(el) => el.tagName === "input" && el.getAttribute("data-google-remember-choice-checkbox") === "true"
		);
		const retryCheckbox = modal.contentEl.findFirst(
			(el) => el.tagName === "input" && el.getAttribute("data-google-503-retry-checkbox") === "true"
		);
		assert.ok(rememberCheckbox, `remember choice checkbox must exist (${lang})`);
		assert.ok(retryCheckbox, `503 retry checkbox must exist (${lang})`);
		assert.notEqual(rememberCheckbox, retryCheckbox, "remember choice checkbox must be completely separate from 503 retry checkbox");
		assert.equal(rememberCheckbox.type, "checkbox");
		assert.equal(rememberCheckbox.checked, false, "remember choice checkbox MUST default to unchecked");

		const allText = modal.contentEl.getAllText();
		if (lang === "zh") {
			assert.match(allText, /我已知晓，不再提醒/);
			assert.match(allText, /手动/);
			assert.match(allText, /自动/);
			assert.match(allText, /恢复/);
		} else {
			assert.match(allText, /I understand, don't remind me again/i);
			assert.match(allText, /manual/i);
			assert.match(allText, /auto/i);
			assert.match(allText, /restore/i);
		}

		// 点击取消即使已勾选也不应返回 confirmed / rememberChoice
		rememberCheckbox.click();
		assert.equal(rememberCheckbox.checked, true);
		const cancelLabel = getTranscriptionUploadConfirmCopy(GOOGLE_TRANSCRIBE_PROVIDER_ID, lang).cancelLabel;
		modal.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === cancelLabel)?.click();
		const cancelDecision = await confirmPromise;
		assert.deepEqual(cancelDecision, { confirmed: false, allowGoogle503Retry: false });
	}

	// 非 Google 弹窗绝不渲染 Google 记住选择复选框
	const hSf = createPluginHarness({
		provider: "siliconflow",
		confirmBeforeTranscription: true,
		useRealConfirmModal: true
	});
	const sfAudio = hSf.addAudio("audio/sf-no-remember.wav");
	const sfConfirm = (hSf.plugin as unknown as {
		confirmTranscriptionUpload(file: TFile, settings: unknown): Promise<unknown>;
	}).confirmTranscriptionUpload(sfAudio, hSf.plugin.settings);
	const sfModal = guardOpenedModals.at(-1);
	assert.ok(sfModal);
	assert.equal(
		sfModal.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true"),
		undefined
	);
	sfModal.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "取消")?.click();
	await sfConfirm;

	// 2. 端到端主流程：首次取消、首次直接关闭（Esc/X）、首次未勾选确认，均不保存偏好，下次同目标仍弹窗
	const hFlow = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		useRealConfirmModal: true,
		confirmBeforeTranscription: false
	});
	const api = getPluginReminderApi(hFlow.plugin);
	assert.equal((await api.getStatus()).suppressed, false, "新安装/升级默认提醒");
	assert.equal((await api.getStatus()).status, "remind");

	const a1 = hFlow.addAudio("audio/cancel-first.wav");
	const n1 = hFlow.addMarkdown("notes/cancel-first.md", "![[audio/cancel-first.wav]]");

	// 2a. 勾选后点取消 -> 0 POST、不保存
	const modalsBeforeCancel = guardOpenedModals.length;
	const pCancel = (hFlow.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(a1, n1, { audioLinkPath: a1.path });
	const mCancel = await waitForOpenedModal(modalsBeforeCancel);
	mCancel.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true")!.click();
	mCancel.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "取消")!.click();
	assert.equal(await pCancel, null);
	assert.equal(hFlow.bridge.requests.length, 0);
	assert.equal(hFlow.localStorageMap.size, 0);
	assert.equal((await api.getStatus()).suppressed, false);

	// 2b. 勾选后直接关闭（模拟 Esc / X）-> 0 POST、不保存
	const modalsBeforeClose = guardOpenedModals.length;
	const pClose = (hFlow.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(a1, n1, { audioLinkPath: a1.path });
	const mClose = await waitForOpenedModal(modalsBeforeClose);
	mClose.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true")!.click();
	mClose.close();
	assert.equal(await pClose, null);
	assert.equal(hFlow.bridge.requests.length, 0);
	assert.equal(hFlow.localStorageMap.size, 0);
	assert.equal((await api.getStatus()).suppressed, false);

	// 2c. 未勾选点确认 -> 1 POST 成功、不保存，下次同目标仍弹窗
	hFlow.bridge.queueResponse(createGoogleSuccessResponse("未勾选记住的正文。"));
	const modalsBeforeUnchecked = guardOpenedModals.length;
	const pUnchecked = (hFlow.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(a1, n1, { audioLinkPath: a1.path });
	const mUnchecked = await waitForOpenedModal(modalsBeforeUnchecked);
	assert.equal(
		mUnchecked.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true")!.checked,
		false
	);
	mUnchecked.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "确认上传")!.click();
	const resUnchecked = await pUnchecked;
	assert.ok(resUnchecked?.transcriptFile);
	assert.equal(hFlow.bridge.requests.length, 1);
	assert.equal(hFlow.localStorageMap.size, 0);
	assert.equal((await api.getStatus()).suppressed, false);

	// 3. 确认期间来源/配置/AI 目标/密钥变化：即便勾选了“我已知晓，不再提醒”并点确认，也绝不保存偏好！
	const confirmMutationCases: Array<{
		name: string;
		mutate: (h: ReturnType<typeof createPluginHarness>, note: TFile, audio: TFile) => void;
	}> = [
		{ name: "source-became-private", mutate: (h, note) => { h.textFiles.set(note.path, "---\necho_notes_private: true\n---\n![[audio/mut.wav]]"); } },
		{ name: "model-changed", mutate: (h) => { h.plugin.settings.offlineTranscription.model = GOOGLE_TRANSCRIBE_35_MODEL_ID; } },
		{ name: "api-key-changed", mutate: (h) => { h.secrets.set(getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID), "rotated-during-modal"); } },
		{ name: "analysis-target-changed", mutate: (h) => { h.plugin.settings.analysisEnabled = true; h.plugin.settings.analysisModel = "gpt-5.4"; } },
		{ name: "audio-modified", mutate: (_h, _note, audio) => { audio.stat.mtime += 999; } }
	];
	for (const scenario of confirmMutationCases) {
		const hMut = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			analysisEnabled: false,
			useRealConfirmModal: true
		});
		const mutApi = getPluginReminderApi(hMut.plugin);
		const aMut = hMut.addAudio("audio/mut.wav");
		const nMut = hMut.addMarkdown("notes/mut.md", "![[audio/mut.wav]]");
		const modalsBeforeMut = guardOpenedModals.length;
		const pMut = (hMut.plugin as unknown as {
			processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
		}).processAudioToTranscript(aMut, nMut, { audioLinkPath: aMut.path });
		const mMut = await waitForOpenedModal(modalsBeforeMut);
		mMut.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true")!.click();
		scenario.mutate(hMut, nMut, aMut);
		mMut.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "确认上传")!.click();
		await pMut;
		assert.equal((await mutApi.getStatus()).suppressed, false, `${scenario.name}: 确认期间变化绝不得保存免提醒偏好`);
		assert.equal(hMut.localStorageMap.size, 0, `${scenario.name}: localStorage 不得落盘`);
	}
});

test("0.6.8 记住选择 B：勾选确认后不同文件/手动批量/重试不再弹窗、503 授权绝不延续、重启保持、仅存本机 Vault 且零敏感泄露", async () => {
	const sharedVaultStorage = new Map<string, unknown>();
	const sharedVaultSecrets = new Map<string, string>();
	const secretKey = "fixture-google-secret-key-068-xyz";
	const sensitiveAnalysisUrl = "https://private-ai.corp.example:8443/v1?token=secret-query-999";

	const h1 = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		apiKey: secretKey,
		confirmBeforeTranscription: false,
		analysisEnabled: true,
		useRealConfirmModal: true,
		sharedSecrets: sharedVaultSecrets,
		sharedLocalStorage: sharedVaultStorage
	});
	h1.plugin.settings.analysisProvider = "custom-openai-compatible";
	h1.plugin.settings.analysisBaseUrl = sensitiveAnalysisUrl;
	h1.plugin.settings.analysisModel = "internal-summary-model";
	const api1 = getPluginReminderApi(h1.plugin);

	const audio1 = h1.addAudio("audio/session-secret-file-1.wav");
	const note1 = h1.addMarkdown("notes/board-meeting-1.md", "机密讨论正文不可入偏好\n![[audio/session-secret-file-1.wav]]");

	// 1. 首次手动转写：同时勾选 503 重发 + 我已知晓，不再提醒；验证 503 重发在本次生效
	h1.bridge.queueResponse(createHttpResponse(503, { error: { message: "unavailable" } }));
	h1.bridge.queueResponse(createGoogleSuccessResponse("第一次文件 503 重试成功正文。"));
	const modalsBeforeFirst = guardOpenedModals.length;
	const p1 = (h1.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile; analysisEligible: boolean } | null>;
	}).processAudioToTranscript(audio1, note1, { audioLinkPath: audio1.path });
	const modal1 = await waitForOpenedModal(modalsBeforeFirst);
	modal1.contentEl.findFirst((el) => el.getAttribute("data-google-503-retry-checkbox") === "true")!.click();
	modal1.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true")!.click();
	modal1.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "确认上传")!.click();
	const res1 = await p1;
	assert.ok(res1?.transcriptFile);
	assert.equal(res1.analysisEligible, true);
	assert.equal(h1.bridge.requests.length, 2, "首次勾选本次 503 重发后应重试 1 次并成功");
	assert.equal(guardOpenedModals.length, 1);

	// 2. 隐私与存储边界校验：仅存本机 localStorage，绝不写入 settings/data.json，不修改 confirmBeforeTranscription，无敏感明文与无全局布尔值
	assert.equal((await api1.getStatus()).suppressed, true);
	assert.equal((await api1.getStatus()).status, "suppressed");
	assert.equal(h1.plugin.settings.confirmBeforeTranscription, false, "绝不得修改全局 confirmBeforeTranscription");
	assert.doesNotMatch(JSON.stringify(h1.plugin.settings), /uploadReminder|dontRemind|rememberChoice/i);
	assert.doesNotMatch(JSON.stringify(h1.getPersistedData() ?? {}), /uploadReminder|dontRemind|rememberChoice/i);
	assert.ok(sharedVaultStorage.size >= 1, "必须写入本机当前 Vault localStorage");
	const storedBlob = JSON.stringify(Object.fromEntries(sharedVaultStorage.entries()));
	assert.doesNotMatch(
		storedBlob,
		/fixture-google-secret-key-068-xyz|session-secret-file-1|board-meeting-1|机密讨论|private-ai\.corp\.example|secret-query-999|internal-summary-model/i,
		"本机偏好严禁存入密钥、路径、正文、原始地址、查询参数或文件身份"
	);
	for (const val of sharedVaultStorage.values()) {
		assert.notEqual(val, true, "禁止仅用全局跳过布尔值");
		assert.notEqual(val, "true", "禁止仅用全局跳过字符串");
	}

	// 3. 第二次不同文件（相同目标）：不再弹窗，且 503 授权绝不延续（遇 503 只发 1 次 POST 即失败，不触发重发）
	const audio2 = h1.addAudio("audio/second-file-503.wav");
	const note2 = h1.addMarkdown("notes/board-meeting-2.md", "![[audio/second-file-503.wav]]");
	h1.bridge.queueResponse(createHttpResponse(503, { error: { message: "unavailable" } }));
	const res2 = await (h1.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile; analysisEligible: boolean } | null>;
	}).processAudioToTranscript(audio2, note2, { audioLinkPath: audio2.path });
	assert.equal(res2?.analysisEligible ?? false, false, "第二次 503 失败后不得进入分析");
	assert.equal(guardOpenedModals.length, 1, "第二次同目标不同文件不得再弹窗");
	assert.equal(h1.bridge.requests.length, 3, "跳过弹窗的第二次文件 503 授权必须为 false（仅发 1 次，绝不延续自动重发）");
	const task2 = h1.plugin.getTaskCenterTasks().find((t) => t.targetPath === audio2.path);
	assert.equal(task2?.status, "failed", "第二次文件遇 503 必须立即收敛失败");
	assert.equal(task2?.googleFailure?.failureKind, "http_503");
	assert.equal(task2?.googleFailure?.retryConsentGranted, false, "跳过弹窗时 503 授权必须严格为 false");
	assert.equal(task2?.googleFailure?.retryAttempts, 0, "跳过弹窗时不得发生任何 503 重发");
	assert.match(h1.textFiles.get("audio/second-file-503.transcript.md") ?? "", /status: failed/);

	// 4. 手动批量与手动重试：跳过弹窗但逐文件正常完成
	const audio3 = h1.addAudio("audio/batch-a.wav");
	const audio4 = h1.addAudio("audio/batch-b.wav");
	const batchNote = h1.addMarkdown("notes/batch.md", "![[audio/batch-a.wav]]\n![[audio/batch-b.wav]]");
	(h1.plugin as unknown as { startAnalysisTasks: () => void }).startAnalysisTasks = () => {};
	// handleTranscribeAllAudioInCurrentNote 为保持上方行号稳定，按倒序依次处理 batch-b、batch-a
	h1.bridge.queueResponse(createGoogleSuccessResponse("批量音频 B 正文。"));
	h1.bridge.queueResponse(createGoogleSuccessResponse("批量音频 A 正文。"));
	await (h1.plugin as unknown as {
		handleTranscribeAllAudioInCurrentNote(e: unknown, v: unknown): Promise<string>;
	}).handleTranscribeAllAudioInCurrentNote({ getValue: () => h1.textFiles.get(batchNote.path)! }, { file: batchNote });
	assert.equal(guardOpenedModals.length, 1, "手动批量命中相同目标不得重复弹窗");
	assert.match(h1.textFiles.get("audio/batch-a.transcript.md") ?? "", /批量音频 A 正文/);
	assert.match(h1.textFiles.get("audio/batch-b.transcript.md") ?? "", /批量音频 B 正文/);

	// 手动重试失败的 audio2：跳过弹窗直接重试成功
	h1.bridge.queueResponse(createGoogleSuccessResponse("手动重试成功正文。"));
	await (h1.plugin as unknown as {
		retryTranscriptionTask(a: string, s?: string, l?: string): Promise<void>;
	}).retryTranscriptionTask(audio2.path, note2.path, audio2.path);
	assert.equal(guardOpenedModals.length, 1, "手动重试命中相同目标不得重复弹窗");
	assert.match(h1.textFiles.get("audio/second-file-503.transcript.md") ?? "", /手动重试成功正文/);
	assert.ok(audio3 && audio4);

	// 5. 重启保持：用同一 Vault localStorage 与 SecretStorage 创建全新插件实例，仍保持免提醒且无需弹窗
	const hRestart = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		confirmBeforeTranscription: false,
		analysisEnabled: true,
		useRealConfirmModal: true,
		sharedSecrets: sharedVaultSecrets,
		sharedLocalStorage: sharedVaultStorage
	});
	hRestart.plugin.settings.analysisProvider = "custom-openai-compatible";
	hRestart.plugin.settings.analysisBaseUrl = sensitiveAnalysisUrl;
	hRestart.plugin.settings.analysisModel = "internal-summary-model";
	const apiRestart = getPluginReminderApi(hRestart.plugin);
	assert.equal((await apiRestart.getStatus()).suppressed, true, "重启后同 Vault 同目标必须保持已记住状态");
	const audioRestart = hRestart.addAudio("audio/after-restart.wav");
	const noteRestart = hRestart.addMarkdown("notes/after-restart.md", "![[audio/after-restart.wav]]");
	hRestart.bridge.queueResponse(createGoogleSuccessResponse("重启后免提醒直传成功。"));
	const resRestart = await (hRestart.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(audioRestart, noteRestart, { audioLinkPath: audioRestart.path });
	assert.ok(resRestart?.transcriptFile);
	assert.equal(guardOpenedModals.length, 0, "重启后同目标不同文件不得弹窗");
});

test("0.6.8 记住选择 C：恢复提醒重弹、模型/AI 目的地/密钥经插件切换错配重弹", async () => {
	const rememberCurrentScope = async (h: ReturnType<typeof createPluginHarness>, idx: number) => {
		const audio = h.addAudio(`audio/seed-${idx}.wav`);
		const note = h.addMarkdown(`notes/seed-${idx}.md`, `![[${audio.path}]]`);
		h.bridge.queueResponse(createGoogleSuccessResponse(`种子成功 ${idx}`));
		const modalsBeforeSeed = guardOpenedModals.length;
		const p = (h.plugin as unknown as {
			processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
		}).processAudioToTranscript(audio, note, { audioLinkPath: audio.path });
		const modal = await waitForOpenedModal(modalsBeforeSeed);
		modal.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true")!.click();
		modal.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "确认上传")!.click();
		const res = await p;
		assert.ok(res?.transcriptFile);
	};

	const sharedVaultStorage = new Map<string, unknown>();
	const h = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		analysisEnabled: true,
		useRealConfirmModal: true,
		sharedLocalStorage: sharedVaultStorage
	});
	h.plugin.settings.analysisProvider = "openai-official";
	h.plugin.settings.analysisBaseUrl = "https://api.openai.com/v1";
	h.plugin.settings.analysisModel = "gpt-5.4-mini";
	const api = getPluginReminderApi(h.plugin);

	await rememberCurrentScope(h, 1);
	assert.equal((await api.getStatus()).suppressed, true);

	// 1. 恢复上传提醒 -> 立即变回提醒态，不改全局 confirmBeforeTranscription，下次重新弹窗
	const resetResult = api.reset();
	assert.equal(resetResult.ok, true);
	assert.equal(resetResult.hadStoredPreference, true);
	assert.equal((await api.getStatus()).suppressed, false);
	assert.equal((await api.getStatus()).status, "remind");
	assert.equal(h.plugin.settings.confirmBeforeTranscription, false);

	const aAfterReset = h.addAudio("audio/after-reset.wav");
	const nAfterReset = h.addMarkdown("notes/after-reset.md", "![[audio/after-reset.wav]]");
	const modalsBeforeResetRun = guardOpenedModals.length;
	const pAfterReset = (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aAfterReset, nAfterReset, { audioLinkPath: aAfterReset.path });
	const modalAfterReset = await waitForOpenedModal(modalsBeforeResetRun);
	assert.equal(guardOpenedModals.length, modalsBeforeResetRun + 1, "恢复提醒后必须重新弹窗");
	modalAfterReset.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "取消")!.click();
	await pAfterReset;

	// 2. 重新记住后逐项验证目的地错配：模型切换 / AI 开关 / AI 服务商 / AI 端点 / AI 模型
	await rememberCurrentScope(h, 2);
	assert.equal((await api.getStatus()).suppressed, true);

	// 2a. 切换 Google 模型 -> 必须重新提醒
	h.plugin.settings.offlineTranscription.model = GOOGLE_TRANSCRIBE_35_MODEL_ID;
	assert.equal((await api.getStatus()).suppressed, false, "切换 Google 模型后必须重弹");
	h.plugin.settings.offlineTranscription.model = GOOGLE_TRANSCRIBE_DEFAULT_MODEL;
	assert.equal((await api.getStatus()).suppressed, true);

	// 2b. 关闭 AI 分析 -> 必须重新提醒
	h.plugin.settings.analysisEnabled = false;
	assert.equal((await api.getStatus()).suppressed, false, "AI 分析启用状态变化必须重弹");
	h.plugin.settings.analysisEnabled = true;
	assert.equal((await api.getStatus()).suppressed, true);

	// 2c. 切换 AI 分析服务商 / 端点 / 模型 -> 均必须重新提醒
	h.plugin.settings.analysisProvider = "ollama";
	assert.equal((await api.getStatus()).suppressed, false, "AI 服务商变化必须重弹");
	h.plugin.settings.analysisProvider = "openai-official";

	h.plugin.settings.analysisBaseUrl = "https://proxy.example.test/v1";
	assert.equal((await api.getStatus()).suppressed, false, "AI 端点变化必须重弹");
	h.plugin.settings.analysisBaseUrl = "https://api.openai.com/v1";

	h.plugin.settings.analysisModel = "gpt-5.4";
	assert.equal((await api.getStatus()).suppressed, false, "AI 模型变化必须重弹");
	h.plugin.settings.analysisModel = "gpt-5.4-mini";
	assert.equal((await api.getStatus()).suppressed, true);

	// 3. 密钥经插件切换 -> 立即失效（即使切回原密钥或重启也必须重新提醒）
	const oldKey = h.plugin.getApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID);
	await h.plugin.saveApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID, "rotated-google-key-068");
	assert.equal((await api.getStatus()).suppressed, false, "密钥经插件切换后必须立即失效");
	await h.plugin.saveApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID, oldKey);
	assert.equal((await api.getStatus()).suppressed, false, "密钥切换后即使切回旧密钥也不得恢复已失效的免提醒");

	const aAfterKey = h.addAudio("audio/after-key.wav");
	const nAfterKey = h.addMarkdown("notes/after-key.md", "![[audio/after-key.wav]]");
	const modalsBeforeKey = guardOpenedModals.length;
	const pAfterKey = (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aAfterKey, nAfterKey, { audioLinkPath: aAfterKey.path });
	const modalAfterKey = await waitForOpenedModal(modalsBeforeKey);
	assert.equal(guardOpenedModals.length, modalsBeforeKey + 1, "密钥切换后手动转写必须重新弹窗");
	modalAfterKey.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "取消")!.click();
	await pAfterKey;
});

test("0.6.8 记住选择 D：存储损坏、不可读、写入失败、恢复失败、换密存储失败全部按安全方向回退重弹", async () => {
	// 1. 损坏存储 / 非法全局布尔 / 未知版本 -> 必须安全回退重弹
	for (const corruptPayload of ["true", true, "{bad-json", JSON.stringify({ version: 99, scope: "abc" }), JSON.stringify({ skip: true })]) {
		const backing = new Map<string, unknown>([
			["echo-notes-google-upload-reminder-v1", corruptPayload],
			["echo-notes-google-key-generation-v1", "not-a-valid-uuid"]
		]);
		const hCorrupt = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			useRealConfirmModal: true,
			sharedLocalStorage: backing
		});
		const apiCorrupt = getPluginReminderApi(hCorrupt.plugin);
		assert.equal((await apiCorrupt.getStatus()).suppressed, false, `corrupt payload must force remind: ${String(corruptPayload)}`);
	}

	// 2. loadLocalStorage 抛错 -> status 为 storage_unreadable，suppressed=false，正常弹窗不崩
	const hUnreadable = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		useRealConfirmModal: true,
		localStorageLoad: () => {
			throw new Error("localStorage denied");
		}
	});
	const apiUnreadable = getPluginReminderApi(hUnreadable.plugin);
	assert.equal((await apiUnreadable.getStatus()).suppressed, false);
	assert.equal((await apiUnreadable.getStatus()).status, "storage_unreadable");
	const aUnread = hUnreadable.addAudio("audio/unreadable.wav");
	const nUnread = hUnreadable.addMarkdown("notes/unreadable.md", "![[audio/unreadable.wav]]");
	const modalsBeforeUnread = guardOpenedModals.length;
	const pUnread = (hUnreadable.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aUnread, nUnread, { audioLinkPath: aUnread.path });
	const modalUnread = await waitForOpenedModal(modalsBeforeUnread);
	assert.equal(guardOpenedModals.length, 1, "存储不可读时仍必须弹出确认窗");
	modalUnread.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "取消")!.click();
	await pUnread;

	// 3. 勾选“不再提醒”确认时 saveLocalStorage 抛错 -> 本次已确认转写继续完成，如实发 Notice，下次仍重新弹窗
	let failSaves = true;
	const hWriteFail = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		useRealConfirmModal: true,
		localStorageSave: (key, data, backing) => {
			if (failSaves) {
				throw new Error("QuotaExceededError");
			}
			if (data === null) backing.delete(key);
			else backing.set(key, data);
		}
	});
	const apiWriteFail = getPluginReminderApi(hWriteFail.plugin);
	const aWf1 = hWriteFail.addAudio("audio/wf1.wav");
	const nWf1 = hWriteFail.addMarkdown("notes/wf1.md", "![[audio/wf1.wav]]");
	hWriteFail.bridge.queueResponse(createGoogleSuccessResponse("写入失败但本次已确认仍完成。"));
	const modalsBeforeWf1 = guardOpenedModals.length;
	const pWf1 = (hWriteFail.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(aWf1, nWf1, { audioLinkPath: aWf1.path });
	const mWf1 = await waitForOpenedModal(modalsBeforeWf1);
	mWf1.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true")!.click();
	mWf1.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "确认上传")!.click();
	const resWf1 = await pWf1;
	assert.ok(resWf1?.transcriptFile, "本机偏好写入失败不应阻断本次已确认转写");
	assert.equal((await apiWriteFail.getStatus()).suppressed, false, "写入失败必须按安全方向保持提醒");
	assert.ok(hWriteFail.bridge.notices.some((msg) => /未能|保存|提醒/.test(msg)), "写入失败必须如实提示用户");

	// 4. 已记住态下 resetGoogleUploadReminder 遇到存储写入失败 -> 返回 ok=false 且本会话按安全方向立刻重弹
	failSaves = false;
	const aWf2 = hWriteFail.addAudio("audio/wf2.wav");
	const nWf2 = hWriteFail.addMarkdown("notes/wf2.md", "![[audio/wf2.wav]]");
	hWriteFail.bridge.queueResponse(createGoogleSuccessResponse("正常记住正文。"));
	const modalsBeforeWf2 = guardOpenedModals.length;
	const pWf2 = (hWriteFail.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(aWf2, nWf2, { audioLinkPath: aWf2.path });
	const mWf2 = await waitForOpenedModal(modalsBeforeWf2);
	mWf2.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true")!.click();
	mWf2.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "确认上传")!.click();
	await pWf2;
	assert.equal((await apiWriteFail.getStatus()).suppressed, true);

	failSaves = true;
	hWriteFail.plugin.settings.copyLanguage = "zh";
	const failedResetZh = apiWriteFail.reset();
	assert.equal(failedResetZh.ok, false, "清除存储失败必须如实返回 ok=false");
	assert.equal(failedResetZh.persisted, false, "清除存储失败必须明确标示未持久化");
	assert.match(failedResetZh.message ?? "", /未持久化/, "中文失败提示必须明确告知本次恢复未持久化");
	hWriteFail.plugin.settings.copyLanguage = "en";
	const failedResetEn = apiWriteFail.reset();
	assert.equal(failedResetEn.ok, false);
	assert.equal(failedResetEn.persisted, false);
	assert.match(failedResetEn.message ?? "", /not persisted/i, "英文失败提示必须明确告知未持久化");
	assert.equal((await apiWriteFail.getStatus()).suppressed, false, "清除失败后当前会话必须按安全方向立刻恢复提醒");

	// 5. 真实路径 ①：已记住态下换密且 localStorage 写入/清除全部失败 -> 当前会话与【重启后全新实例】均绝不沿用旧同意（且切回原密钥重启仍失效、零密钥泄露）
	failSaves = false;
	const staleLocalStorage = new Map<string, unknown>();
	const sharedSecretsForKeyFail = new Map<string, string>();
	const initialKeyForFail = "google-initial-key-for-restart-fail-001";
	const rotatedKeyForFail = "google-rotated-key-when-ls-fails-002";
	const hKeyWriteFail = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		apiKey: initialKeyForFail,
		useRealConfirmModal: true,
		sharedSecrets: sharedSecretsForKeyFail,
		sharedLocalStorage: staleLocalStorage,
		localStorageSave: (key, data, backing) => {
			if (failSaves) throw new Error("Storage readonly");
			if (data === null) backing.delete(key);
			else backing.set(key, data);
		}
	});
	const apiKeyWf = getPluginReminderApi(hKeyWriteFail.plugin);
	const aKw = hKeyWriteFail.addAudio("audio/kw.wav");
	const nKw = hKeyWriteFail.addMarkdown("notes/kw.md", "![[audio/kw.wav]]");
	hKeyWriteFail.bridge.queueResponse(createGoogleSuccessResponse("换密前记住。"));
	const modalsBeforeKw = guardOpenedModals.length;
	const pKw = (hKeyWriteFail.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(aKw, nKw, { audioLinkPath: aKw.path });
	const mKw = await waitForOpenedModal(modalsBeforeKw);
	mKw.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true")!.click();
	mKw.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "确认上传")!.click();
	await pKw;
	assert.equal((await apiKeyWf.getStatus()).suppressed, true);
	const staleEntrySnapshot = staleLocalStorage.get("echo-notes-google-upload-reminder-v1");
	assert.ok(staleEntrySnapshot, "旧 localStorage 记录存在");

	failSaves = true;
	await hKeyWriteFail.plugin.saveApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID, rotatedKeyForFail);
	assert.equal(hKeyWriteFail.plugin.getApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID), rotatedKeyForFail);
	assert.equal(staleLocalStorage.get("echo-notes-google-upload-reminder-v1"), staleEntrySnapshot, "确认模拟了 localStorage 清除失败且旧记录顽固残留");
	assert.equal((await apiKeyWf.getStatus()).suppressed, false, "换密写 localStorage 失败时当前会话仍必须安全回退为提醒");

	// 重启全新插件实例（读取同一份残留旧 localStorage 与已更新的 SecretStorage）-> 必须天然失配并重新弹窗！
	const hRestartAfterKeyFail = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		useRealConfirmModal: true,
		sharedSecrets: sharedSecretsForKeyFail,
		sharedLocalStorage: staleLocalStorage
	});
	const apiRestartAfterKeyFail = getPluginReminderApi(hRestartAfterKeyFail.plugin);
	assert.equal(
		(await apiRestartAfterKeyFail.getStatus()).suppressed,
		false,
		"换密遇 localStorage 写失败后，重启全新实例也绝不得沿用旧同意"
	);
	const aAfterRestartKeyFail = hRestartAfterKeyFail.addAudio("audio/after-restart-keyfail.wav");
	const nAfterRestartKeyFail = hRestartAfterKeyFail.addMarkdown("notes/after-restart-keyfail.md", "![[audio/after-restart-keyfail.wav]]");
	const modalsBeforeRestartKeyFail = guardOpenedModals.length;
	const pAfterRestartKeyFail = (hRestartAfterKeyFail.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aAfterRestartKeyFail, nAfterRestartKeyFail, { audioLinkPath: aAfterRestartKeyFail.path });
	const modalAfterRestartKeyFail = await waitForOpenedModal(modalsBeforeRestartKeyFail);
	assert.equal(guardOpenedModals.length, 1, "重启后必须重新弹出上传确认窗");
	modalAfterRestartKeyFail.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "取消")!.click();
	await pAfterRestartKeyFail;

	// 即使在 localStorage 仍不可写时把密钥切回原 Key A，重启全新实例也绝不恢复旧同意！
	const hRevertKeyFail = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		useRealConfirmModal: true,
		sharedSecrets: sharedSecretsForKeyFail,
		sharedLocalStorage: staleLocalStorage,
		localStorageSave: () => {
			throw new Error("Storage still readonly");
		}
	});
	await hRevertKeyFail.plugin.saveApiKey(GOOGLE_TRANSCRIBE_PROVIDER_ID, initialKeyForFail);
	const hRestartAfterRevert = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		useRealConfirmModal: true,
		sharedSecrets: sharedSecretsForKeyFail,
		sharedLocalStorage: staleLocalStorage
	});
	assert.equal(
		(await getPluginReminderApi(hRestartAfterRevert.plugin).getStatus()).suppressed,
		false,
		"换密后切回旧密钥并重启也绝不得恢复已失效的旧同意"
	);
	const localBlobAfterKeyFail = JSON.stringify(Object.fromEntries(staleLocalStorage.entries()));
	assert.doesNotMatch(localBlobAfterKeyFail, new RegExp(`${initialKeyForFail}|${rotatedKeyForFail}`), "localStorage 严禁含密钥原文");
	const revisionVal = sharedSecretsForKeyFail.get("echo-notes-google-transcribe-key-revision") ?? "";
	assert.doesNotMatch(revisionVal, new RegExp(`${initialKeyForFail}|${rotatedKeyForFail}`), "SecretStorage 修订槽严禁含密钥原文");
});

test("0.6.8 记住选择 E：跳过弹窗后守卫零放松（自动/无交互录音停止/私密/来源变更/缺密/篡改/飞行中改 AI 目标/并发/原稿保护 + 消除旧提示文案）", async () => {
	// 0. 消除过期“逐个文件确认”自动跳过提示文案
	assert.doesNotMatch(getGoogleTranscribeAutoSkipMessage("zh"), /逐个文件确认/);
	assert.doesNotMatch(getGoogleTranscribeAutoSkipMessage("en"), /confirm each file/i);

	const h = createPluginHarness({
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		analysisEnabled: true,
		skipExistingTranscript: false,
		useRealConfirmModal: true
	});
	h.plugin.settings.analysisProvider = "ollama";
	h.plugin.settings.analysisBaseUrl = "http://localhost:11434/v1";
	h.plugin.settings.analysisModel = "qwen3:8b";
	const api = getPluginReminderApi(h.plugin);

	// 先记住当前作用域
	const aSeed = h.addAudio("audio/guard-seed.wav");
	const nSeed = h.addMarkdown("notes/guard-seed.md", "![[audio/guard-seed.wav]]");
	h.bridge.queueResponse(createGoogleSuccessResponse("初始化记住态。"));
	const modalsBeforeGuardSeed = guardOpenedModals.length;
	const pSeed = (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(aSeed, nSeed, { audioLinkPath: aSeed.path });
	const mSeed = await waitForOpenedModal(modalsBeforeGuardSeed);
	mSeed.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true")!.click();
	mSeed.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "确认上传")!.click();
	await pSeed;
	assert.equal((await api.getStatus()).suppressed, true);
	const requestsAfterSeed = h.bridge.requests.length;

	// 1. 已记住态下：后台自动识别 & 无交互权限录音停止（allowUploadConfirmation: false）-> 严格拦截 0 POST
	h.plugin.settings.autoTranscribeOnAudioLink = true;
	const aAuto = h.addAudio("audio/auto-blocked.wav");
	const nAuto = h.addMarkdown("notes/auto-blocked.md", "![[audio/auto-blocked.wav]]");
	await (h.plugin as unknown as { handleAutoMarkdownFile(file: TFile): Promise<void> }).handleAutoMarkdownFile(nAuto);
	const resNoInteractive = await (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aAuto, nAuto, { allowUploadConfirmation: false, audioLinkPath: aAuto.path });
	assert.equal(resNoInteractive, null);
	assert.equal(h.bridge.requests.length, requestsAfterSeed, "已记住免提醒仍严禁后台自动或无交互上传");

	// 2. 已记住态下：私密笔记、来源移除链接、缺密钥、篡改地址 -> 全部 0 POST
	const aPriv = h.addAudio("audio/priv-blocked.wav");
	const nPriv = h.addMarkdown("notes/priv-blocked.md", "---\necho_notes_private: true\n---\n![[audio/priv-blocked.wav]]");
	assert.equal(
		await (h.plugin as unknown as {
			processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
		}).processAudioToTranscript(aPriv, nPriv, { audioLinkPath: aPriv.path }),
		null
	);
	const aNoLink = h.addAudio("audio/nolink-blocked.wav");
	const nNoLink = h.addMarkdown("notes/nolink-blocked.md", "已删除引用");
	assert.equal(
		await (h.plugin as unknown as {
			processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
		}).processAudioToTranscript(aNoLink, nNoLink, { audioLinkPath: aNoLink.path }),
		null
	);
	const savedKey = h.secrets.get(getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID))!;
	h.secrets.set(getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID), "");
	assert.equal(
		await (h.plugin as unknown as {
			processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
		}).processAudioToTranscript(aAuto, nAuto, { audioLinkPath: aAuto.path }),
		null
	);
	h.secrets.set(getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID), savedKey);
	h.plugin.settings.offlineTranscription.baseUrl = "https://evil.example.test";
	assert.equal(
		await (h.plugin as unknown as {
			processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
		}).processAudioToTranscript(aAuto, nAuto, { audioLinkPath: aAuto.path }),
		null
	);
	h.plugin.settings.offlineTranscription.baseUrl = GOOGLE_TRANSCRIBE_BASE_URL;
	assert.equal(h.bridge.requests.length, requestsAfterSeed);

	// 3. 跳过弹窗后、响应飞行期间切换 AI 目标 -> 仍创建并校验本次快照，阻止越权自动分析
	const aMidAi = h.addAudio("audio/mid-ai.wav");
	const nMidAi = h.addMarkdown("notes/mid-ai.md", "![[audio/mid-ai.wav]]");
	h.bridge.queueResponse(() => {
		h.plugin.settings.analysisProvider = "openai-official";
		h.plugin.settings.analysisBaseUrl = "https://api.openai.com/v1";
		h.plugin.settings.analysisModel = "gpt-5.4";
		return createGoogleSuccessResponse("跳过弹窗但飞行中切 AI 目标的正文。");
	});
	const resMidAi = await (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile; analysisEligible: boolean; analysisBlockedByConfirmation?: boolean } | null>;
	}).processAudioToTranscript(aMidAi, nMidAi, { audioLinkPath: aMidAi.path });
	assert.ok(resMidAi?.transcriptFile);
	assert.equal(resMidAi.analysisEligible, false, "跳过弹窗后仍必须校验本次快照，阻止向飞行中切换的新 AI 目标外发");
	assert.equal(resMidAi.analysisBlockedByConfirmation, true);

	// 复原 AI 目标以测试并发保护与原稿保护
	h.plugin.settings.analysisProvider = "ollama";
	h.plugin.settings.analysisBaseUrl = "http://localhost:11434/v1";
	h.plugin.settings.analysisModel = "qwen3:8b";

	// 4. 跳过弹窗后：手改原稿严格保护（新稿落 candidate，不覆写用户手改正文）
	const aProt = h.addAudio("audio/protected-skip.wav");
	const nProt = h.addMarkdown("notes/protected-skip.md", "![[audio/protected-skip.wav]]");
	const svc = new TranscriptService(h.app as never, h.plugin.settings);
	const initialProt = await svc.writeSuccessTranscript(aProt, nProt, {
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		text: "旧稿正文。"
	});
	const handEdited = (h.textFiles.get(initialProt.path) ?? "").replace("旧稿正文。", "用户手改受保护正文。");
	h.textFiles.set(initialProt.path, handEdited);
	h.bridge.queueResponse(createGoogleSuccessResponse("免弹窗重转新正文。"));
	const resProt = await (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	}).processAudioToTranscript(aProt, nProt, { audioLinkPath: aProt.path, forceTranscription: true });
	assert.ok(resProt?.transcriptFile);
	assert.equal(h.textFiles.get(initialProt.path), handEdited, "免弹窗重转不得覆盖用户手改原稿");
	const inspected = await svc.inspect(aProt);
	assert.ok(inspected.history.some((v) => v.kind === "candidate"), "冲突新稿必须保存为可核对 candidate");

	// 5. 并发保护：同一录音处理期间若配置变化，并发加入的请求必须被拦截
	let releaseInFlight!: () => void;
	const gate = new Promise<void>((resolve) => { releaseInFlight = resolve; });
	const aConc = h.addAudio("audio/concurrent-skip.wav");
	const nConc = h.addMarkdown("notes/concurrent-skip.md", "![[audio/concurrent-skip.wav]]");
	h.bridge.queueResponse(async () => {
		await gate;
		return createGoogleSuccessResponse("并发请求完成。");
	});
	const pFirst = (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aConc, nConc, { audioLinkPath: aConc.path });
	await new Promise((r) => setTimeout(r, 10));
	// 并发请求进入前切走语言导致 activeGemini.isCurrentSync() 为 false
	h.plugin.settings.offlineTranscription.language = "en";
	const pSecond = await (h.plugin as unknown as {
		processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
	}).processAudioToTranscript(aConc, nConc, { audioLinkPath: aConc.path });
	assert.equal(pSecond, null, "飞行中配置变化时并发请求必须被拦截");
	releaseInFlight();
	await pFirst;
});

test("0.6.8 真实路径 F：gemini-3.5-transcribe 的 0.6.7 旧指纹断点经 main.ts 全新实例重载 + 任务重试入口仅按新策略传余段（禁直传、不重传首段、保留质量提示、原稿保护、跨模型拒绝）", async () => {
	const duration = 1213.637;
	const sampleRate = WAV_SEGMENT_SAMPLE_RATE;
	const sampleCount = Math.round(duration * sampleRate);
	const channelData = new Float32Array(sampleCount);
	for (let i = 0; i < sampleCount; i += 1) channelData[i] = Math.sin(i * 0.08) * 0.12;
	// 0.6.7 旧首段切点在 292.9s；0.6.8 3.5 新余段（292.9..1213.637s ≈ 920.7s）在 292.9+590=882.9s 处放静音切点，自然切为 2 个新余段（各 ≤ 720s 且 < 32MB）
	for (const anchor of [292.9, 882.9]) {
		const start = Math.max(0, Math.floor((anchor - 0.15) * sampleRate));
		const end = Math.min(sampleCount, Math.ceil((anchor + 0.15) * sampleRate));
		channelData.fill(0, start, end);
	}

	const originalWindow = (globalThis as { window?: unknown }).window;
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			setTimeout,
			clearTimeout,
			AudioContext: class {
				async decodeAudioData() {
					return {
						sampleRate,
						length: sampleCount,
						duration: sampleCount / sampleRate,
						numberOfChannels: 1,
						getChannelData: () => channelData
					};
				}
				async close() { return undefined; }
			}
		}
	});

	// 严格按 0.6.7 3.5 旧策略指纹计算器（与 4b6650c 完全一致）构造旧版持久化断点，绝不手传兼容指纹数组
	const createLegacy067FingerprintFor35 = (baseUrl: string, language: string): string => {
		const raw = JSON.stringify({
			segmentationVersion: 1,
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			baseUrl: baseUrl.trim().replace(/\/+$/, ""),
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			language: language.trim(),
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
			let h = seed >>> 0;
			for (let i = 0; i < value.length; i += 1) {
				h ^= value.charCodeAt(i);
				h = Math.imul(h, 0x01000193) >>> 0;
			}
			return h.toString(16).padStart(8, "0");
		};
		return `${hash32(raw, 0x811c9dc5)}${hash32(raw, 0x9e3779b9)}${raw.length.toString(16).padStart(8, "0")}`;
	};

	const queueTwoRemainderResponses = (bridgeRef: ReturnType<typeof getBridge>) => {
		bridgeRef.queueResponse({
			status: 200,
			headers: { "x-request-id": "req-068-35-rem1" },
			arrayBuffer: new ArrayBuffer(0),
			json: {
				candidates: [{
					finishReason: "STOP",
					content: {
						parts: [{
							text: "3.5 新策略余段一正文。",
							audioTranscription: {
								text: "3.5 新策略余段一正文。",
								speakerLabel: "spk:0",
								words: [{ word: "余段一", startOffset: "10.0s", endOffset: "12.0s" }]
							}
						}]
					}
				}]
			},
			text: "{}"
		});
		bridgeRef.queueResponse({
			status: 200,
			headers: { "x-request-id": "req-068-35-rem2" },
			arrayBuffer: new ArrayBuffer(0),
			json: {
				candidates: [{
					finishReason: "STOP",
					content: {
						parts: [{
							text: "3.5 新策略余段二正文。",
							audioTranscription: {
								text: "3.5 新策略余段二正文。",
								speakerLabel: "spk:1",
								words: [{ word: "余段二", startOffset: "5.0s", endOffset: "8.0s" }]
							}
						}]
					}
				}]
			},
			text: "{}"
		});
	};

	try {
		const m4aBytes = createSyntheticM4aHeader(duration);
		const legacy067Fp = createLegacy067FingerprintFor35(GOOGLE_TRANSCRIBE_BASE_URL, "auto");

		// ===== F1：全新插件实例加载 0.6.7 持久化 3.5 首段断点（含质量提示）-> 经 main.ts retryTaskCenterTask 仅按新策略传 2 个余段 =====
		const h1 = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			language: "auto",
			skipExistingTranscript: false
		});
		const audioPath = "audio/legacy-067-35-1213s.m4a";
		const audio = new TFile(audioPath, { size: m4aBytes.byteLength, mtime: 1_700_000_067_000, ctime: 1_700_000_067_000 });
		h1.tree.set(audioPath, audio);
		h1.binaryFiles.set(audioPath, m4aBytes);
		const note = h1.addMarkdown("notes/legacy-067-35-1213s.md", `3.5 续传录音\n![[${audioPath}]]\n`);
		const legacy067CheckpointJson = JSON.stringify({
			schemaVersion: 1,
			segmentationVersion: 1,
			sourceAudio: { path: audioPath, size: audio.stat.size, mtime: audio.stat.mtime },
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			configurationFingerprint: legacy067Fp,
			updatedAt: "2026-12-29T12:00:00.000Z",
			segments: [
				{
					index: 1,
					total: 4,
					startSeconds: 0,
					endSeconds: 292.9,
					text: "0.6.7 首段已保留正文。",
					traceId: "req-067-35-seg1",
					utterances: [{ speakerId: "spk:0", text: "0.6.7 首段已保留正文。" }],
					googleQuality: {
						warnings: ["word_timestamps_degraded"],
						affectedSegments: 1,
						totalSegments: 1,
						degradedTimestampCount: 1
					}
				}
			]
		}, null, 2);

		const transcriptPath = "audio/legacy-067-35-1213s.transcript.md";
		const failedDoc = await sealGeneratedBlock([
			"---",
			"type: audio-transcript",
			`source_audio: "[[${audioPath}]]"`,
			`source_audio_path: "${audioPath}"`,
			`source_audio_size: ${audio.stat.size}`,
			`source_audio_mtime: ${audio.stat.mtime}`,
			`source_note: "[[${note.path}]]"`,
			`provider: "${GOOGLE_TRANSCRIBE_PROVIDER_ID}"`,
			`model: "${GOOGLE_TRANSCRIBE_35_MODEL_ID}"`,
			"status: failed",
			"---",
			"",
			"<!-- echo-notes-transcript:start -->",
			`来源音频：![[${audioPath}]]`,
			`来源笔记：[[${note.path}]]`,
			"",
			"0.6.7 首段已保留正文。",
			"",
			"%% echo-notes-checkpoint:start",
			legacy067CheckpointJson,
			"echo-notes-checkpoint:end %%",
			"<!-- echo-notes-transcript:end -->",
			""
		].join("\n"));
		h1.addMarkdown(transcriptPath, failedDoc);

		const taskId = createTaskId("transcription", audioPath);
		h1.plugin.settings.taskCenterState = normalizeTaskCenterState({
			schemaVersion: 2,
			tasks: [{
				id: taskId,
				kind: "transcription",
				title: audio.name,
				status: "failed",
				stage: "转写失败",
				provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
				model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
				targetPath: audioPath,
				sourcePath: note.path,
				outputPath: transcriptPath,
				bytes: audio.stat.size,
				currentSegment: 2,
				completedSegments: 1,
				totalSegments: 4,
				totalSeconds: duration,
				recovery: { kind: "transcription", audioPath, sourcePath: note.path, audioLinkPath: audioPath },
				createdAt: 1_700_000_100_000,
				updatedAt: 1_700_000_120_000,
				completedAt: 1_700_000_120_000
			}]
		});
		(h1.plugin as unknown as { restoreTaskCenter(): void }).restoreTaskCenter();

		// 先验跨模型拒绝：切到 gemini-transcribe-1 点击重试必须被拦截，0 POST
		h1.plugin.settings.offlineTranscription.model = GOOGLE_TRANSCRIBE_DEFAULT_MODEL;
		await h1.plugin.retryTaskCenterTask(taskId);
		assert.equal(h1.bridge.requests.length, 0, "切到 gemini-transcribe-1 不得复用 3.5 的 0.6.7 断点");

		// 切回 gemini-3.5-transcribe 走真实 retryTaskCenterTask
		h1.plugin.settings.offlineTranscription.model = GOOGLE_TRANSCRIBE_35_MODEL_ID;
		queueTwoRemainderResponses(h1.bridge);
		const retried = await h1.plugin.retryTaskCenterTask(taskId);
		assert.equal(retried, true);
		assert.equal(
			h1.bridge.requests.length,
			2,
			"0.6.7 3.5 首段断点经 main.ts 重试必须禁直传、不重传首段、仅按 0.6.8 新策略发 2 个余段"
		);
		for (const req of h1.bridge.requests) {
			assert.equal(req.url, `${GOOGLE_TRANSCRIBE_BASE_URL}/v1beta/models/${GOOGLE_TRANSCRIBE_35_MODEL_ID}:generateContent`);
			const bodyBytes = Buffer.byteLength(String(req.body ?? ""), "utf8");
			assert.ok(bodyBytes < 32_000_000, `3.5 新余段请求体必须 < 32MB，实际 ${bodyBytes}`);
			assert.match(String(req.body ?? ""), /"mimeType":"audio\/wav"/, "命中旧断点续传必须走本地 WAV 余段而非误走 m4a 整文件直传");
		}
		const finalDoc = h1.textFiles.get(transcriptPath) ?? "";
		assert.match(finalDoc, /status: done/);
		const idx1 = finalDoc.indexOf("0.6.7 首段已保留正文。");
		const idx2 = finalDoc.indexOf("3.5 新策略余段一正文。");
		const idx3 = finalDoc.indexOf("3.5 新策略余段二正文。");
		assert.ok(idx1 > 0 && idx1 < idx2 && idx2 < idx3, "旧首段与新余段必须完整有序合并");
		assert.ok(qualityWarnings(finalDoc).length >= 1, "续传后不得丢失 0.6.7 首段质量提示");
		const finalTask = h1.plugin.getTaskCenterTasks().find((t) => t.id === taskId);
		assert.equal(finalTask?.status, "success");
		assert.equal(finalTask?.error, undefined);
		const finalQuality = (finalTask as unknown as { googleQuality?: { warnings?: string[] } }).googleQuality;
		assert.ok(finalQuality?.warnings?.includes("word_timestamps_degraded"), "任务卡必须保留首段质量警告");

		// ===== F2：含手改原稿与既有 AI 纪要时，经 main.ts 续传 0.6.7 3.5 旧断点必须落 candidate 保护原稿 =====
		const h2 = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			language: "auto",
			skipExistingTranscript: false
		});
		const audio2Path = "audio/legacy-067-35-protected.m4a";
		const audio2 = new TFile(audio2Path, { size: m4aBytes.byteLength, mtime: 1_700_000_067_000, ctime: 1_700_000_067_000 });
		h2.tree.set(audio2Path, audio2);
		h2.binaryFiles.set(audio2Path, m4aBytes);
		const note2 = h2.addMarkdown("notes/legacy-067-35-protected.md", `受保护 3.5 录音\n![[${audio2Path}]]\n`);
		const svc2 = new TranscriptService(h2.app as never, h2.plugin.settings);
		const safe2 = await svc2.writeSuccessTranscript(audio2, note2, {
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			text: "原始旧稿正文。"
		});
		const handEdited2 = (h2.textFiles.get(safe2.path) ?? "")
			.replace("---\n", "---\ncustom_owner: keep-068\n")
			.replace("原始旧稿正文。", "用户手改受保护 3.5 正文。");
		h2.textFiles.set(safe2.path, handEdited2);

		await svc2.beginAttempt(audio2);
		await svc2.writeFailedTranscript(
			audio2,
			note2,
			GOOGLE_TRANSCRIBE_PROVIDER_ID,
			GOOGLE_TRANSCRIBE_35_MODEL_ID,
			"分段 2/4 失败",
			"req-067-f2",
			[{
				index: 1,
				total: 4,
				startSeconds: 0,
				endSeconds: 292.9,
				text: "0.6.7 受保护首段正文。",
				utterances: [{ speakerId: "spk:0", text: "0.6.7 受保护首段正文。" }],
				googleQuality: { warnings: ["word_timestamps_degraded"], affectedSegments: 1, totalSegments: 1, degradedTimestampCount: 1 }
			}],
			undefined,
			{
				sourceAudio: { path: audio2Path, size: audio2.stat.size, mtime: audio2.stat.mtime },
				provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
				model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
				configurationFingerprint: legacy067Fp
			}
		);
		const taskId2 = createTaskId("transcription", audio2Path);
		h2.plugin.settings.taskCenterState = normalizeTaskCenterState({
			schemaVersion: 2,
			tasks: [{
				id: taskId2,
				kind: "transcription",
				title: audio2.name,
				status: "failed",
				stage: "转写失败",
				provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
				model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
				targetPath: audio2Path,
				sourcePath: note2.path,
				outputPath: safe2.path,
				currentSegment: 2,
				completedSegments: 1,
				totalSegments: 4,
				recovery: { kind: "transcription", audioPath: audio2Path, sourcePath: note2.path, audioLinkPath: audio2Path },
				createdAt: 1_700_000_200_000,
				updatedAt: 1_700_000_220_000,
				completedAt: 1_700_000_220_000
			}]
		});
		(h2.plugin as unknown as { restoreTaskCenter(): void }).restoreTaskCenter();
		queueTwoRemainderResponses(h2.bridge);
		await h2.plugin.retryTaskCenterTask(taskId2);

		assert.equal(h2.bridge.requests.length, 2, "原稿保护分支同样只按新策略发 2 个余段");
		assert.equal(h2.textFiles.get(safe2.path), handEdited2, "手改原稿与自定义 frontmatter 必须 100% 保护");
		const inspected2 = await svc2.inspect(audio2);
		const candidate2 = inspected2.history.find((v) => v.kind === "candidate");
		assert.ok(candidate2, "冲突新稿应落为可核对 candidate");
		assert.match(candidate2.content, /0\.6\.7 受保护首段正文/);
		assert.match(candidate2.content, /3\.5 新策略余段一正文/);
		assert.match(candidate2.content, /3\.5 新策略余段二正文/);
		assert.ok(qualityWarnings(candidate2.content).length >= 1, "candidate 不得丢失质量提示");
	} finally {
		if (originalWindow === undefined) {
			Reflect.deleteProperty(globalThis, "window");
		} else {
			Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
		}
	}
});

test("0.6.8 真实路径 G：completionCost 双模型动态策略文案 + await remember() 异步窗口竞态绝不保存不当授权且绝不写出幽灵 running 任务", async () => {
	// 1. completionCost(rows) 按单一模型策略解析器动态生成双模型批量补全提示，消除硬编码“逐文件确认 / 统一 15 分钟 / Gemini Transcribe 1”
	for (const lang of ["zh", "en"] as const) {
		const h1 = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			copyLanguage: lang
		});
		const cost1 = (h1.plugin as unknown as { completionCost(rows: unknown[]): string }).completionCost([]);
		assert.match(cost1, /Gemini Transcribe 1/);
		assert.match(cost1, /gemini-transcribe-1/);
		if (lang === "zh") {
			assert.match(cost1, /15 分钟[\s\S]*5 分钟[\s\S]*6 分钟/);
			assert.match(cost1, /我已知晓，不再提醒/);
			assert.match(cost1, /美国可用，中国大陆地区暂未开放/);
			assert.match(cost1, /产品改进[\s\S]*人工审阅[\s\S]*付费/);
			assert.doesNotMatch(cost1, /逐文件确认/);
		} else {
			assert.match(cost1, /15 minutes[\s\S]*5-minute[\s\S]*6 minutes/i);
			assert.match(cost1, /I understand, don't remind me again/i);
			assert.match(cost1, /Available in the US; not available in mainland China/i);
			assert.doesNotMatch(cost1, /[\u4e00-\u9fff]/);
		}

		const h35 = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			copyLanguage: lang
		});
		const cost35 = (h35.plugin as unknown as { completionCost(rows: unknown[]): string }).completionCost([]);
		assert.match(cost35, /Gemini 3\.5 Transcribe/);
		assert.match(cost35, /gemini-3\.5-transcribe/);
		assert.doesNotMatch(cost35, /Gemini Transcribe 1/);
		if (lang === "zh") {
			assert.match(cost35, /30 分钟[\s\S]*10 分钟[\s\S]*12 分钟/);
			assert.doesNotMatch(cost35, /15 分钟|逐文件确认/);
		} else {
			assert.match(cost35, /30 minutes[\s\S]*10-minute[\s\S]*12 minutes/i);
			assert.doesNotMatch(cost35, /15 minutes|[\u4e00-\u9fff]/);
		}

		// 未知模型拒绝误报有效策略
		h35.plugin.settings.offlineTranscription.model = "gemini-unknown-invalid";
		const costInvalid = (h35.plugin as unknown as { completionCost(rows: unknown[]): string }).completionCost([]);
		assert.match(costInvalid, lang === "zh" ? /无效[\s\S]*阻止上传/ : /Invalid[\s\S]*block upload/i);
	}

	// 2. await remember() 异步摘要窗口内发生卸载 / 配置变更 / 密钥变更 / 来源变私密 / 音频变更：
	//    既绝不保存不当授权，也绝不继续执行 taskCenter.upsertTask 写出幽灵 running 任务，且 0 POST
	const asyncWindowMutations: Array<{
		name: string;
		mutate: (h: ReturnType<typeof createPluginHarness>, note: TFile, audio: TFile) => void;
	}> = [
		{ name: "unload-during-remember", mutate: (h) => { h.plugin.onunload(); } },
		{ name: "model-changed-during-remember", mutate: (h) => { h.plugin.settings.offlineTranscription.model = GOOGLE_TRANSCRIBE_35_MODEL_ID; } },
		{ name: "language-changed-during-remember", mutate: (h) => { h.plugin.settings.offlineTranscription.language = "en"; } },
		{ name: "key-changed-during-remember", mutate: (h) => { h.secrets.set(getTranscriptionApiKeySecretId(GOOGLE_TRANSCRIBE_PROVIDER_ID), "rotated-in-remember-window"); } },
		{ name: "source-became-private-during-remember", mutate: (h, note) => { h.textFiles.set(note.path, "---\necho_notes_private: true\n---\n![[audio/async-race.wav]]"); } },
		{ name: "audio-modified-during-remember", mutate: (_h, _note, audio) => { audio.stat.mtime += 777; } }
	];

	const originalDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
	for (const scenario of asyncWindowMutations) {
		const hRace = createPluginHarness({
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			language: "zh",
			useRealConfirmModal: true
		});
		const audio = hRace.addAudio("audio/async-race.wav");
		const note = hRace.addMarkdown("notes/async-race.md", "![[audio/async-race.wav]]");

		let injected = false;
		const subtle = globalThis.crypto.subtle as { digest: typeof originalDigest };
		const savedDigest = subtle.digest;
		subtle.digest = (async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
			const digest = await originalDigest(algorithm, data);
			if (!injected) {
				injected = true;
				scenario.mutate(hRace, note, audio);
			}
			return digest;
		}) as typeof originalDigest;

		try {
			const modalsBefore = guardOpenedModals.length;
			const p = (hRace.plugin as unknown as {
				processAudioToTranscript(a: TFile, n?: TFile, o?: Record<string, unknown>): Promise<unknown>;
			}).processAudioToTranscript(audio, note, { audioLinkPath: audio.path });
			const modal = await waitForOpenedModal(modalsBefore);
			modal.contentEl.findFirst((el) => el.getAttribute("data-google-remember-choice-checkbox") === "true")!.click();
			modal.contentEl.findFirst((el) => el.tagName === "button" && el.textContent === "确认上传")!.click();
			const res = await p;
			assert.equal(injected, true, `${scenario.name}: 必须真实命中 remember() 异步摘要窗口`);
			assert.equal(res, null, `${scenario.name}: 异步窗口竞态必须中止流程`);
			assert.equal(hRace.bridge.requests.length, 0, `${scenario.name}: 必须 0 POST`);
			assert.equal(hRace.localStorageMap.size, 0, `${scenario.name}: 绝不得保存不当免提醒授权`);
			assert.equal(
				hRace.plugin.getTaskCenterTasks().length,
				0,
				`${scenario.name}: 绝不得写出幽灵 running 任务到 taskCenter`
			);
		} finally {
			subtle.digest = savedDigest;
		}
	}
});
