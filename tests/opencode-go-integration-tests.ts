import assert from "node:assert/strict";
import { test } from "node:test";
import type { RequestUrlResponse } from "obsidian";
import {
	TFile,
	notices,
	queueResponse,
	requests,
	resetGuardRuntime
} from "./fixtures/gemini-guard-obsidian";
import EchoNotesPlugin from "../src/main";
import { insertOrReplaceTranscriptAnalysis, renderTranscriptAnalysisWithTechnicalInfo } from "../src/analysis/analysis-output";
import { markTranscriptAnalysisDone } from "../src/transcript/transcript-analysis-metadata";
import { getAnalysisApiKeySecretId, getTranscriptionApiKeySecretId } from "../src/security/provider-secrets";
import { buildTranscriptionUploadPreview } from "../src/security/upload-preview";
import {
	DEFAULT_ANALYSIS_TEMPLATES,
	DEFAULT_SETTINGS,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	OPENCODE_GO_ANALYSIS_BASE_URL,
	OPENCODE_GO_DEFAULT_ANALYSIS_MODEL,
	normalizeEchoNotesSettings,
	type AnalysisProviderId,
	type CopyLanguage
} from "../src/settings/settings";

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

function createJsonResponse(json: unknown, status = 200, headers: Record<string, string> = {}): RequestUrlResponse {
	return {
		status,
		headers,
		json,
		text: JSON.stringify(json),
		arrayBuffer: new ArrayBuffer(0)
	};
}

interface IntegrationHarnessOptions {
	analysisProvider?: AnalysisProviderId;
	analysisBaseUrl?: string;
	analysisModel?: string;
	analysisApiKey?: string;
	analysisEnabled?: boolean;
	redactTranscriptBeforeAnalysis?: boolean;
	dualModelEnabled?: boolean;
	copyLanguage?: CopyLanguage;
}

function createIntegrationHarness(options: IntegrationHarnessOptions = {}) {
	resetGuardRuntime();

	const tree = new Map<string, TFile>();
	const textFiles = new Map<string, string>();
	const binaryFiles = new Map<string, ArrayBuffer>();
	const hiddenFiles = new Map<string, string>();
	const folders = new Set<string>();
	const secrets = new Map<string, string>();

	const addAudio = (path: string, durationSeconds = 1): TFile => {
		const buf = createMinimalWavBuffer(durationSeconds);
		const file = new TFile(path, { size: buf.byteLength, mtime: 1000, ctime: 1000 });
		tree.set(path, file);
		binaryFiles.set(path, buf);
		return file;
	};

	const addMarkdown = (path: string, content: string): TFile => {
		const file = new TFile(path, { size: content.length, mtime: 2000, ctime: 2000 });
		tree.set(path, file);
		textFiles.set(path, content);
		return file;
	};

	const adapter = {
		exists: async (path: string) => hiddenFiles.has(path) || folders.has(path),
		mkdir: async (path: string) => { folders.add(path); },
		list: async (path: string) => ({
			files: [...hiddenFiles.keys()].filter((file) => file.startsWith(`${path}/`) && !file.slice(path.length + 1).includes("/")),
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
		createFolder: async (path: string) => { folders.add(path); },
		create: async (path: string, content: string) => {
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
			setSecret: (id: string, value: string) => { secrets.set(id, value); }
		},
		metadataCache: {
			resolvedLinks: {},
			getFirstLinkpathDest: (linkPath: string) => tree.get(linkPath) ?? tree.get(`${linkPath}.md`) ?? null
		},
		workspace: {
			getLeavesOfType: () => [],
			on: () => ({}),
			onLayoutReady: (callback: () => void) => callback()
		},
		fileManager: {
			generateMarkdownLink: (file: TFile) => `[[${file.path}]]`
		}
	};

	const analysisProvider = options.analysisProvider ?? "opencode-go";
	const settings = normalizeEchoNotesSettings({
		outputStrategy: "same-folder",
		copyLanguage: options.copyLanguage ?? "zh",
		confirmBeforeTranscription: false,
		skipExistingTranscript: false,
		analysisEnabled: options.analysisEnabled ?? true,
		analysisProvider,
		analysisBaseUrl: options.analysisBaseUrl ?? (analysisProvider === "opencode-go" ? OPENCODE_GO_ANALYSIS_BASE_URL : "https://fixture.custom.invalid/v1"),
		analysisModel: options.analysisModel ?? (analysisProvider === "opencode-go" ? OPENCODE_GO_DEFAULT_ANALYSIS_MODEL : "custom-model"),
		redactTranscriptBeforeAnalysis: options.redactTranscriptBeforeAnalysis ?? false,
		offlineTranscription: {
			provider: "siliconflow",
			baseUrl: "https://fixture.siliconflow.invalid/v1",
			model: "XingChenAGI/XingChenGSR-V1.0",
			language: "zh"
		},
		dualModelProofreading: {
			...DEFAULT_SETTINGS.dualModelProofreading,
			enabled: options.dualModelEnabled ?? false,
			auxiliaryModel: "Qwen/Qwen3-ASR-1.7B"
		}
	});
	// Preserve caller-provided raw baseUrl when explicitly testing bypass/preflight paths.
	if (options.analysisBaseUrl !== undefined) {
		settings.analysisBaseUrl = options.analysisBaseUrl;
	}

	const plugin = new EchoNotesPlugin(app as never, { id: "echo-notes", version: "0.6.5" } as never);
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

	secrets.set(getTranscriptionApiKeySecretId("siliconflow"), "synthetic-sf-transcription-key");
	secrets.set(getAnalysisApiKeySecretId(analysisProvider), options.analysisApiKey ?? "synthetic-go-analysis-key");

	return {
		app,
		plugin,
		secrets,
		textFiles,
		addAudio,
		addMarkdown,
		getPersistedData: () => persistedData
	};
}

function buildTranscriptWithPriorSuccessAnalysis(): string {
	const rendered = renderTranscriptAnalysisWithTechnicalInfo({
		templateId: "work-minutes",
		templateName: "工作纪要",
		result: {
			provider: "opencode-go",
			model: "gpt-5.6-luna",
			text: "## 既有成功纪要\n\n这条原有成功纪要必须保持原封不动。",
			traceId: "req-prior-ok"
		},
		copyLanguage: "zh"
	});
	const base = [
		"---",
		"source_audio: \"[[meeting.wav]]\"",
		"transcript_status: done",
		"---",
		"",
		"<!-- echo-notes:transcript:start -->",
		"合成测试转写正文：讨论下周接口联调计划。",
		"<!-- echo-notes:transcript:end -->",
		""
	].join("\n");
	const withAnalysis = insertOrReplaceTranscriptAnalysis(
		base,
		rendered.analysisBlock,
		"work-minutes",
		"AI 分析",
		undefined,
		rendered.technicalBlock,
		"zh"
	);
	return markTranscriptAnalysisDone(withAnalysis, {
		templateId: "work-minutes",
		provider: "opencode-go",
		model: "gpt-5.6-luna",
		timestamp: "2026-12-28T08:00:00.000Z"
	});
}

test("OpenCode Go invalid/removed model is blocked before metadata, TaskCenter, diagnostics, or network across auto and manual paths", async () => {
	const sentinelModel = "SENTINEL-INVALID-GO-MODEL-NO-LEAK-9876";
	const priorContent = buildTranscriptWithPriorSuccessAnalysis();
	const workTemplate = DEFAULT_ANALYSIS_TEMPLATES["work-minutes"];
	const studyTemplate = DEFAULT_ANALYSIS_TEMPLATES["study-notes"];

	for (const badModel of [sentinelModel, "deepseek-v4-flash", "iceman-contributor-free"]) {
		const h = createIntegrationHarness({
			analysisProvider: "opencode-go",
			analysisBaseUrl: OPENCODE_GO_ANALYSIS_BASE_URL,
			analysisModel: badModel,
			analysisEnabled: true
		});
		assert.equal(h.plugin.settings.analysisModel, badModel, "Normalization must preserve invalid non-empty Go ID");

		const transcriptFile = h.addMarkdown("meeting.transcript.md", priorContent);
		const pluginAny = h.plugin as unknown as {
			runMissingAnalysis(file: TFile, templates: (typeof workTemplate)[], chain?: string): Promise<void>;
			runAnalysisBatch(file: TFile, templates: (typeof workTemplate)[]): Promise<void>;
			startAnalysisTask(file: TFile, template: typeof workTemplate): Promise<boolean>;
			runAnalysisTask(file: TFile, template: typeof workTemplate, key: string, taskId: string, diagId: string): Promise<boolean>;
			taskCenter: { getTasks(): unknown[] };
			diagnostics: { getState(): { sessions: unknown[] } };
		};

		// 1. Auto-analysis path (missing template triggers runMissingAnalysis -> runAnalysisBatch)
		await pluginAny.runMissingAnalysis(transcriptFile, [studyTemplate]);
		// 2. Manual batch path (re-running already-succeeded work-minutes template)
		await pluginAny.runAnalysisBatch(transcriptFile, [workTemplate]);
		// 3. Direct startAnalysisTask path
		const started = await pluginAny.startAnalysisTask(transcriptFile, workTemplate);
		assert.equal(started, false);
		// 4. Direct runAnalysisTask defense-in-depth path
		const ran = await pluginAny.runAnalysisTask(transcriptFile, workTemplate, "k", "t", "d");
		assert.equal(ran, false);

		assert.equal(requests.length, 0, `Zero outbound requests allowed for invalid Go model ${badModel}`);
		assert.equal(
			h.textFiles.get(transcriptFile.path),
			priorContent,
			`Transcript metadata and prior successful analysis must remain byte-for-byte intact for ${badModel}`
		);
		assert.equal(pluginAny.taskCenter.getTasks().length, 0, "No TaskCenter record may be created for invalid Go model");
		assert.equal(pluginAny.diagnostics.getState().sessions.length, 0, "No diagnostic session may be created for invalid Go model");
		assert.equal(JSON.stringify(h.getPersistedData() ?? {}).includes(badModel), false);
		assert.ok(notices.length > 0, "User should receive a controlled notice");
		for (const notice of notices) {
			assert.equal(notice.includes(badModel), false, `Notice must never echo raw invalid Go model ${badModel}`);
		}
	}
});

test("OpenCode Go dual-model proofreading blocks invalid model and invalid URL locally without diagnostics/raw echo or network", async () => {
	const sentinelModel = "SENTINEL-PROOFREAD-INVALID-GO-MODEL-555";
	const primaryText = "联系人：张三，手机 13812345678，主稿讨论方案一。";
	const auxiliaryText = "联系人：张三，手机 13812345678，辅稿讨论方案二。";

	for (const scenario of [
		{ name: "invalid-model", baseUrl: OPENCODE_GO_ANALYSIS_BASE_URL, model: sentinelModel },
		{ name: "invalid-url", baseUrl: "https://rogue.invalid/go", model: OPENCODE_GO_DEFAULT_ANALYSIS_MODEL }
	]) {
		const h = createIntegrationHarness({
			analysisProvider: "opencode-go",
			analysisBaseUrl: scenario.baseUrl,
			analysisModel: scenario.model,
			dualModelEnabled: true
		});
		const audioFile = h.addAudio("dual-check.wav");
		queueResponse(createJsonResponse({ text: primaryText }));
		queueResponse(createJsonResponse({ text: auxiliaryText }));

		const pluginAny = h.plugin as unknown as {
			performAudioToTranscript(audio: TFile, sourceNote: undefined, options: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
			diagnostics: { getState(): { sessions: Array<{ events: Array<{ name: string; data?: unknown }> }> } };
			transcriptService: { getProofreadingDocument(file: TFile, content: string): Promise<{ session: { primary: { text: string }; auxiliary?: { text: string } } } | null> };
		};

		const result = await pluginAny.performAudioToTranscript(audioFile, undefined, {});
		assert.ok(result?.transcriptFile, `Transcription should succeed for ${scenario.name}`);
		// Exactly 2 transcription requests (primary + auxiliary), 0 Go proofreading requests.
		assert.equal(requests.length, 2, `Proofreading request must be blocked locally for ${scenario.name}`);
		assert.equal(requests.some((req) => req.url.includes("opencode.ai") || req.url.includes("rogue.invalid")), false);

		const savedTranscript = h.textFiles.get(result.transcriptFile.path) ?? "";
		const doc = await pluginAny.transcriptService.getProofreadingDocument(result.transcriptFile, savedTranscript);
		assert.equal(doc?.session.primary.text, primaryText);
		assert.equal(doc?.session.auxiliary?.text, auxiliaryText);

		const serializedDiagnostics = JSON.stringify(pluginAny.diagnostics.getState());
		assert.equal(serializedDiagnostics.includes(sentinelModel), false);
		assert.equal(serializedDiagnostics.includes("rogue.invalid"), false);
		assert.equal(savedTranscript.includes(sentinelModel), false);
		const skippedEvents = pluginAny.diagnostics
			.getState()
			.sessions.flatMap((s) => s.events)
			.filter((e) => e.name === "dual-model-proofreading-skipped");
		assert.equal(skippedEvents.length, 0, "Invalid Go proofreading config must skip before emitting diagnostic error logs");
	}
});

test("OpenCode Go dual-model proofreading redacts both outbound drafts when redaction is enabled while preserving local originals", async () => {
	const primaryText = "联系人：张三，电话 13812345678，邮箱 alice@example.com，确认方案甲。";
	const auxiliaryText = "联系人：李四，电话 13987654321，邮箱 bob@example.com，确认方案乙。";

	const h = createIntegrationHarness({
		analysisProvider: "opencode-go",
		analysisBaseUrl: OPENCODE_GO_ANALYSIS_BASE_URL,
		analysisModel: OPENCODE_GO_DEFAULT_ANALYSIS_MODEL,
		redactTranscriptBeforeAnalysis: true,
		dualModelEnabled: true
	});
	const audioFile = h.addAudio("dual-redacted.wav");
	queueResponse(createJsonResponse({ text: primaryText }));
	queueResponse(createJsonResponse({ text: auxiliaryText }));
	queueResponse(
		createJsonResponse(
			{
				choices: [
					{
						finish_reason: "stop",
						message: {
							content: JSON.stringify([
								{ primary: "确认方案甲", auxiliary: "确认方案乙", reason: "方案编号不同", risk: "high" }
							])
						}
					}
				]
			},
			200,
			{ "x-request-id": "req-go-proofread-001" }
		)
	);

	const pluginAny = h.plugin as unknown as {
		performAudioToTranscript(audio: TFile, sourceNote: undefined, options: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
		transcriptService: {
			getProofreadingDocument(file: TFile, content: string): Promise<{
				session: {
					primary: { text: string };
					auxiliary?: { text: string };
					readingText: string;
					issues: Array<{ primary: string; auxiliary: string }>;
				};
			} | null>;
		};
	};

	const result = await pluginAny.performAudioToTranscript(audioFile, undefined, {});
	assert.ok(result?.transcriptFile);
	assert.equal(requests.length, 3);

	const goReq = requests[2];
	assert.equal(goReq.url, `${OPENCODE_GO_ANALYSIS_BASE_URL}/openai/v1/chat/completions`);
	assert.equal(goReq.headers?.Authorization, "Bearer synthetic-go-analysis-key");
	assert.match(String(goReq.headers?.["x-opencode-session"] ?? ""), /^ses_[0-9a-f]{32}$/);
	const outboundBody = String(goReq.body ?? "");
	for (const sensitive of ["张三", "李四", "13812345678", "13987654321", "alice@example.com", "bob@example.com"]) {
		assert.equal(outboundBody.includes(sensitive), false, `Outbound Go proofreading payload must not leak "${sensitive}"`);
	}
	assert.equal(outboundBody.includes("[REDACTED_FIELD]"), true);
	assert.equal(outboundBody.includes("[REDACTED_PHONE]"), true);
	assert.equal(outboundBody.includes("[REDACTED_EMAIL]"), true);

	// Local transcript and proofreading session must preserve both unredacted originals untouched.
	const savedTranscript = h.textFiles.get(result.transcriptFile.path) ?? "";
	const doc = await pluginAny.transcriptService.getProofreadingDocument(result.transcriptFile, savedTranscript);
	assert.equal(doc?.session.primary.text, primaryText);
	assert.equal(doc?.session.auxiliary?.text, auxiliaryText);
	assert.equal(doc?.session.readingText, primaryText);
	assert.equal(doc?.session.issues.length, 1);
	assert.equal(doc?.session.issues[0].primary, "确认方案甲");
	assert.equal(doc?.session.issues[0].auxiliary, "确认方案乙");
});

test("Non-Go dual-model proofreading behavior remains unchanged when redaction is enabled", async () => {
	const primaryText = "联系人：张三，电话 13812345678，主稿。";
	const auxiliaryText = "联系人：李四，电话 13987654321，辅稿。";

	const h = createIntegrationHarness({
		analysisProvider: "custom-openai-compatible",
		analysisBaseUrl: "https://fixture.custom.invalid/v1",
		analysisModel: "custom-model",
		redactTranscriptBeforeAnalysis: true,
		dualModelEnabled: true
	});
	const audioFile = h.addAudio("dual-custom.wav");
	queueResponse(createJsonResponse({ text: primaryText }));
	queueResponse(createJsonResponse({ text: auxiliaryText }));
	queueResponse(createJsonResponse({ choices: [{ message: { content: "[]" } }] }));

	const pluginAny = h.plugin as unknown as {
		performAudioToTranscript(audio: TFile, sourceNote: undefined, options: Record<string, unknown>): Promise<{ transcriptFile: TFile } | null>;
	};
	const result = await pluginAny.performAudioToTranscript(audioFile, undefined, {});
	assert.ok(result?.transcriptFile);
	assert.equal(requests.length, 3);
	const customBody = String(requests[2].body ?? "");
	assert.equal(customBody.includes("13812345678"), true, "Non-Go proofreading behavior must remain untouched");
});

test("Upload preview never exposes raw invalid OpenCode Go model or non-official URL while preserving Google and other providers", () => {
	const sentinelModel = "SENTINEL-PREVIEW-INVALID-GO-MODEL-111";
	const sentinelUrl = "https://rogue.invalid/SENTINEL-URL-222?secret=abc";
	const audio = { name: "sample.wav", path: "recordings/sample.wav", stat: { size: 4096 } };

	for (const provider of ["siliconflow", GOOGLE_TRANSCRIBE_PROVIDER_ID] as const) {
		for (const copyLanguage of ["zh", "en"] as const) {
			const invalidPreview = buildTranscriptionUploadPreview(
				{
					provider,
					baseUrl: provider === GOOGLE_TRANSCRIBE_PROVIDER_ID ? GOOGLE_TRANSCRIBE_BASE_URL : "https://api.siliconflow.cn/v1",
					model: provider === GOOGLE_TRANSCRIBE_PROVIDER_ID ? GOOGLE_TRANSCRIBE_MODEL : "FunAudioLLM/SenseVoiceSmall",
					copyLanguage,
					analysisEnabled: true,
					analysisProvider: "opencode-go",
					analysisBaseUrl: sentinelUrl,
					analysisModel: sentinelModel
				},
				audio
			);
			const serialized = JSON.stringify(invalidPreview);
			assert.equal(serialized.includes(sentinelModel), false, `Preview must not echo raw invalid Go model (${provider}/${copyLanguage})`);
			assert.equal(serialized.includes("SENTINEL-URL-222"), false, `Preview must not echo raw invalid Go URL (${provider}/${copyLanguage})`);
			assert.equal(serialized.includes("rogue.invalid"), false);
			assert.equal(
				serialized.includes("will be sent separately"),
				false,
				`Blocked Go preview must not promise automatic analysis send (${provider}/${copyLanguage})`
			);
			assert.equal(
				serialized.includes("处理转写文本"),
				false,
				`Blocked Go preview must not promise automatic analysis send in Chinese (${provider}/${copyLanguage})`
			);
			assert.ok(
				invalidPreview.warnings.some((warning) => /blocked locally|不会自动发送转写文本/.test(warning)),
				`Blocked Go preview must state analysis is blocked locally (${provider}/${copyLanguage})`
			);

			// Also verify valid official URL + invalid model alone triggers the blocked warning without promising auto-send.
			const invalidModelOnlyPreview = buildTranscriptionUploadPreview(
				{
					provider,
					baseUrl: provider === GOOGLE_TRANSCRIBE_PROVIDER_ID ? GOOGLE_TRANSCRIBE_BASE_URL : "https://api.siliconflow.cn/v1",
					model: provider === GOOGLE_TRANSCRIBE_PROVIDER_ID ? GOOGLE_TRANSCRIBE_MODEL : "FunAudioLLM/SenseVoiceSmall",
					copyLanguage,
					analysisEnabled: true,
					analysisProvider: "opencode-go",
					analysisBaseUrl: OPENCODE_GO_ANALYSIS_BASE_URL,
					analysisModel: sentinelModel
				},
				audio
			);
			const modelOnlyText = JSON.stringify(invalidModelOnlyPreview);
			assert.equal(modelOnlyText.includes(sentinelModel), false);
			assert.equal(modelOnlyText.includes("will be sent separately"), false);
			assert.equal(modelOnlyText.includes("处理转写文本"), false);
			assert.ok(invalidModelOnlyPreview.warnings.some((warning) => /blocked locally|不会自动发送转写文本/.test(warning)));

			const validPreview = buildTranscriptionUploadPreview(
				{
					provider,
					baseUrl: provider === GOOGLE_TRANSCRIBE_PROVIDER_ID ? GOOGLE_TRANSCRIBE_BASE_URL : "https://api.siliconflow.cn/v1",
					model: provider === GOOGLE_TRANSCRIBE_PROVIDER_ID ? GOOGLE_TRANSCRIBE_MODEL : "FunAudioLLM/SenseVoiceSmall",
					copyLanguage,
					analysisEnabled: true,
					analysisProvider: "opencode-go",
					analysisBaseUrl: `${OPENCODE_GO_ANALYSIS_BASE_URL}/`,
					analysisModel: ` ${OPENCODE_GO_DEFAULT_ANALYSIS_MODEL} `
				},
				audio
			);
			const validText = JSON.stringify(validPreview);
			assert.equal(validText.includes(OPENCODE_GO_ANALYSIS_BASE_URL), true);
			assert.equal(validText.includes(OPENCODE_GO_DEFAULT_ANALYSIS_MODEL), true);
			assert.equal(
				validPreview.warnings.some((warning) => /blocked locally|不会自动发送转写文本/.test(warning)),
				false
			);
		}
	}

	// Non-Go analysis provider display remains untouched.
	const bailianPreview = buildTranscriptionUploadPreview(
		{
			provider: "siliconflow",
			baseUrl: "https://api.siliconflow.cn/v1",
			model: "FunAudioLLM/SenseVoiceSmall",
			copyLanguage: "zh",
			analysisEnabled: true,
			analysisProvider: "aliyun-bailian",
			analysisBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
			analysisModel: "deepseek-v4-pro"
		},
		audio
	);
	assert.equal(JSON.stringify(bailianPreview).includes("deepseek-v4-pro"), true);
});
