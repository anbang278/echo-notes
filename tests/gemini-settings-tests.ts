import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	DEFAULT_SETTINGS,
	GOOGLE_TRANSCRIBE_1_OFFICIAL_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_35_MODEL_ID,
	GOOGLE_TRANSCRIBE_35_OFFICIAL_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_API_KEYS_URL,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_CONSERVATIVE_DIRECT_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL_ID,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_LANGUAGES,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_SPEAKERS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_MODEL_IDS,
	GOOGLE_TRANSCRIBE_MODEL_OPTIONS,
	GOOGLE_TRANSCRIBE_MODELS,
	GOOGLE_TRANSCRIBE_PROJECTS_URL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_RATE_LIMIT_URL,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
	OFFLINE_TRANSCRIPTION_PROVIDER_LABELS,
	OFFLINE_TRANSCRIPTION_PROVIDER_OPTIONS,
	PROVIDER_DEFAULTS,
	PROVIDER_LABELS,
	REMOVED_ANALYSIS_PROVIDER_IDS,
	buildGoogleTranscribeApiPath,
	buildGoogleTranscribeEndpoint,
	formatGoogleTranscribeModelDisplayLabel,
	getGoogleTranscribeModelOption,
	getOfflineTranscriptionProviderDefaults,
	getTranscriptionProviderOption,
	isAnalysisProviderId,
	isGoogleTranscribeModel,
	isGoogleTranscribeModelId,
	isGoogleTranscribeProviderId,
	isMemoryProviderId,
	isOfflineTranscriptionProviderId,
	isProviderId,
	isRemovedAnalysisProviderId,
	normalizeEchoNotesSettings,
	normalizeGoogleTranscribeLanguage,
	normalizeGoogleTranscribeModel,
	normalizeTranscriptionLanguageForProvider,
	switchOfflineTranscriptionProvider,
	type TranscriptionConfig
} from "../src/settings/settings";
import {
	getProviderCapabilitySummary,
	getTranscriptionProviderCapability
} from "../src/providers/provider-capabilities";
import { diagnoseTranscriptionProviderSettings } from "../src/providers/provider-diagnostics";
import { GoogleModelSwitchController } from "../src/settings/google-model-switch";
import {
	formatGoogleTranscribeControlledErrorMessage,
	isControlledGoogleTranscribeErrorMessage,
	sanitizeGoogleTranscribeErrorDetails
} from "../src/providers/transcription-provider";
import {
	buildTranscriptionUploadPreview,
	getTranscriptionUploadConfirmCopy
} from "../src/security/upload-preview";
import {
	getAnalysisApiKeySecretId,
	getMemoryApiKeySecretId,
	getRemovedAnalysisApiKeySecretId,
	getTranscriptionApiKeySecretId,
	migrateLegacySecret,
	type SecretStorageLike
} from "../src/security/provider-secrets";

const expectedDefaultConfig = {
	provider: "google-transcribe",
	baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
	model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
	language: "auto"
} as const;

test("Google AI Studio registers as a single optional offline provider with two whitelisted models and unchanged defaults", () => {
	assert.equal(GOOGLE_TRANSCRIBE_PROVIDER_ID, "google-transcribe");
	assert.equal(GOOGLE_TRANSCRIBE_DISPLAY_NAME, "Google AI Studio");
	assert.equal(GOOGLE_TRANSCRIBE_BASE_URL, "https://generativelanguage.googleapis.com");
	assert.equal(GOOGLE_TRANSCRIBE_DEFAULT_MODEL, "gemini-transcribe-1");
	assert.equal(GOOGLE_TRANSCRIBE_DEFAULT_MODEL_ID, "gemini-transcribe-1");
	assert.equal(GOOGLE_TRANSCRIBE_MODEL, "gemini-transcribe-1");
	assert.equal(GOOGLE_TRANSCRIBE_35_MODEL_ID, "gemini-3.5-transcribe");
	assert.deepEqual(GOOGLE_TRANSCRIBE_MODELS, ["gemini-transcribe-1", "gemini-3.5-transcribe"]);
	assert.deepEqual(GOOGLE_TRANSCRIBE_MODEL_IDS, ["gemini-transcribe-1", "gemini-3.5-transcribe"]);
	assert.equal(GOOGLE_TRANSCRIBE_MODEL_OPTIONS.length, 2);
	assert.deepEqual(GOOGLE_TRANSCRIBE_LANGUAGES, ["auto", "zh", "en"]);

	// 严格区分官方单次上限（Transcribe 1: 15 分钟 / 3.5 文件模式: 30 分钟）与插件统一保守直传及本地切段策略。
	assert.equal(GOOGLE_TRANSCRIBE_1_OFFICIAL_MAX_SEGMENT_SECONDS, 900);
	assert.equal(GOOGLE_TRANSCRIBE_35_OFFICIAL_MAX_SEGMENT_SECONDS, 1800);
	assert.equal(GOOGLE_TRANSCRIBE_CONSERVATIVE_DIRECT_MAX_SEGMENT_SECONDS, 900);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS, 900);
	assert.equal(GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS, 300);
	assert.equal(GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_SEGMENT_SECONDS, 360);
	assert.equal(GOOGLE_TRANSCRIBE_LOCAL_CHUNK_MAX_REQUEST_JSON_BYTES, 16_000_000);
	assert.equal(GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS, 30);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES, 100_000_000);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_SPEAKERS, 8);
	assert.equal(GOOGLE_TRANSCRIBE_API_KEYS_URL, "https://aistudio.google.com/api-keys");
	assert.equal(GOOGLE_TRANSCRIBE_PROJECTS_URL, "https://aistudio.google.com/projects");
	assert.equal(GOOGLE_TRANSCRIBE_RATE_LIMIT_URL, "https://aistudio.google.com/rate-limit");

	assert.equal(DEFAULT_SETTINGS.offlineTranscription.provider, "aliyun-bailian");
	assert.equal(normalizeEchoNotesSettings(undefined).offlineTranscription.provider, "aliyun-bailian");
	assert.equal(normalizeEchoNotesSettings({}).offlineTranscription.provider, "aliyun-bailian");

	assert.deepEqual(Object.keys(OFFLINE_TRANSCRIPTION_PROVIDER_OPTIONS), [
		"aliyun-bailian",
		"siliconflow",
		"mosi",
		"google-transcribe",
		"ollama",
		"lm-studio",
		"local-openai-compatible"
	]);
	assert.equal(OFFLINE_TRANSCRIPTION_PROVIDER_OPTIONS["google-transcribe"], "Google AI Studio");
	assert.equal(OFFLINE_TRANSCRIPTION_PROVIDER_LABELS["google-transcribe"], "Google AI Studio");
	assert.equal(PROVIDER_LABELS["google-transcribe"], "Google AI Studio");
	assert.equal(getTranscriptionProviderOption("google-transcribe"), "google-transcribe");
	assert.equal(isProviderId("google-transcribe"), true);
	assert.equal(isOfflineTranscriptionProviderId("google-transcribe"), true);
	assert.equal(isGoogleTranscribeProviderId("google-transcribe"), true);
	assert.equal(isGoogleTranscribeProviderId("google-gemini"), false);
	assert.equal(isAnalysisProviderId("google-transcribe"), false);
	assert.equal(isMemoryProviderId("google-transcribe"), false);

	assert.deepEqual(PROVIDER_DEFAULTS["google-transcribe"], {
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		language: "auto"
	});
	assert.deepEqual(
		{ provider: "google-transcribe", ...getOfflineTranscriptionProviderDefaults("google-transcribe") },
		expectedDefaultConfig
	);
});

test("Google model catalog enforces exact whitelist, SiliconFlow-aligned bilingual prefixes, concise copy, and endpoints", () => {
	assert.equal(
		formatGoogleTranscribeModelDisplayLabel("gemini-transcribe-1", "zh"),
		"【有免费额度】Gemini Transcribe 1"
	);
	assert.equal(
		formatGoogleTranscribeModelDisplayLabel("gemini-3.5-transcribe", "zh"),
		"【有免费额度】Gemini 3.5 Transcribe"
	);
	assert.equal(
		formatGoogleTranscribeModelDisplayLabel("gemini-transcribe-1", "en"),
		"[Free tier] Gemini Transcribe 1"
	);
	assert.equal(
		formatGoogleTranscribeModelDisplayLabel("gemini-3.5-transcribe", "en"),
		"[Free tier] Gemini 3.5 Transcribe"
	);

	const v1Option = getGoogleTranscribeModelOption("gemini-transcribe-1");
	const v35Option = getGoogleTranscribeModelOption("gemini-3.5-transcribe");
	assert.ok(v1Option && v35Option);
	assert.equal(v1Option.officialMaxDurationMinutes, 15);
	assert.equal(v1Option.officialMaxDurationSeconds, 900);
	assert.equal(v35Option.officialMaxDurationMinutes, 30);
	assert.equal(v35Option.officialMaxDurationSeconds, 1800);
	assert.equal(v1Option.description.zh, "gemini-transcribe-1 · 默认，支持逐字转写、词级时间戳和说话人分离。");
	assert.equal(v35Option.description.zh, "gemini-3.5-transcribe · 上一代文件转写模型，支持同样的时间戳和说话人分离。");
	assert.match(v1Option.description.en, /^gemini-transcribe-1 · /);
	assert.match(v35Option.description.en, /^gemini-3\.5-transcribe · /);
	for (const option of GOOGLE_TRANSCRIBE_MODEL_OPTIONS) {
		assert.ok(option.description.zh.length <= 60, `模型行中文描述应精简克制：${option.description.zh}`);
		assert.ok(option.description.en.length <= 120, `模型行英文描述应精简克制：${option.description.en}`);
		assert.doesNotMatch(option.description.zh + option.description.en, /保证|一定免费|永不收费|guaranteed|always free/i);
	}

	assert.equal(isGoogleTranscribeModelId("gemini-transcribe-1"), true);
	assert.equal(isGoogleTranscribeModelId("gemini-3.5-transcribe"), true);
	assert.equal(isGoogleTranscribeModel("gemini-transcribe-1"), true);
	assert.equal(isGoogleTranscribeModel("gemini-3.5-transcribe"), true);
	for (const invalidModel of [
		"",
		"   ",
		" gemini-transcribe-1",
		"gemini-transcribe-1 ",
		"GEMINI-TRANSCRIBE-1",
		"gemini-2.5-pro",
		"gemini-transcribe-1?key=leak",
		"gemini-transcribe-1#frag",
		"../gemini-3.5-transcribe",
		"gemini-3.5-transcribe/extra",
		"__custom__"
	]) {
		assert.equal(isGoogleTranscribeModelId(invalidModel), false, `Must reject invalid model ${invalidModel}`);
		assert.equal(getGoogleTranscribeModelOption(invalidModel), undefined);
	}

	assert.equal(normalizeGoogleTranscribeModel("gemini-transcribe-1"), "gemini-transcribe-1");
	assert.equal(normalizeGoogleTranscribeModel(" gemini-3.5-transcribe "), "gemini-3.5-transcribe");
	assert.equal(normalizeGoogleTranscribeModel("gemini-2.5-pro"), "gemini-transcribe-1");
	assert.equal(normalizeGoogleTranscribeModel(""), "gemini-transcribe-1");
	assert.equal(normalizeGoogleTranscribeModel(null), "gemini-transcribe-1");

	assert.equal(buildGoogleTranscribeApiPath("gemini-transcribe-1"), "/v1beta/models/gemini-transcribe-1:generateContent");
	assert.equal(buildGoogleTranscribeApiPath("gemini-3.5-transcribe"), "/v1beta/models/gemini-3.5-transcribe:generateContent");
	assert.equal(
		buildGoogleTranscribeEndpoint("gemini-transcribe-1"),
		"https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent"
	);
	assert.equal(
		buildGoogleTranscribeEndpoint("gemini-3.5-transcribe"),
		"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-transcribe:generateContent"
	);
	assert.throws(() => buildGoogleTranscribeApiPath("gemini-2.5-pro" as never), RangeError);
});

test("Removed google-gemini analysis ID remains isolated and never migrates into google-transcribe", () => {
	assert.ok((REMOVED_ANALYSIS_PROVIDER_IDS as readonly string[]).includes("google-gemini"));
	assert.equal(isRemovedAnalysisProviderId("google-gemini"), true);
	assert.equal(isOfflineTranscriptionProviderId("google-gemini"), false);
	assert.equal(isProviderId("google-gemini"), false);

	const legacyAnalysis = normalizeEchoNotesSettings({
		analysisProvider: "google-gemini",
		analysisBaseUrl: "https://legacy-gemini.example.test/v1",
		analysisModel: "gemini-2.5-flash"
	});
	assert.equal(legacyAnalysis.analysisProvider, "custom-openai-compatible");
	assert.equal(legacyAnalysis.analysisBaseUrl, "https://legacy-gemini.example.test/v1");
	assert.equal(legacyAnalysis.analysisModel, "gemini-2.5-flash");
	assert.equal(legacyAnalysis.offlineTranscription.provider, "aliyun-bailian");
	assert.equal(legacyAnalysis.offlineTranscriptionByProvider["google-transcribe"], undefined);

	for (const raw of [
		{ provider: "google-gemini", baseUrl: "https://legacy.example.test", model: "gemini-1.5", language: "en" },
		{
			offlineTranscription: {
				provider: "google-gemini",
				baseUrl: "https://legacy.example.test",
				model: "gemini-1.5",
				language: "en"
			},
			offlineTranscriptionByProvider: {
				"google-gemini": {
					provider: "google-gemini",
					baseUrl: "https://legacy.example.test",
					model: "gemini-1.5",
					language: "zh"
				}
			}
		}
	]) {
		const normalized = normalizeEchoNotesSettings(raw);
		assert.equal(normalized.offlineTranscription.provider, "aliyun-bailian");
		assert.equal(normalized.offlineTranscriptionByProvider["google-transcribe"], undefined);
		assert.equal(
			Object.prototype.hasOwnProperty.call(normalized.offlineTranscriptionByProvider, "google-gemini"),
			false
		);
	}
});

test("Active config and historical profiles preserve both whitelisted models, converge forged inputs, and migrate 0.6.4 archives cleanly", () => {
	// 0.6.4 旧档案仅含 gemini-transcribe-1，升级后保持原选中不变。
	const legacy064 = normalizeEchoNotesSettings({
		offlineTranscription: {
			provider: "google-transcribe",
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: "gemini-transcribe-1",
			language: "zh"
		},
		offlineTranscriptionByProvider: {
			"google-transcribe": {
				provider: "google-transcribe",
				baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
				model: "gemini-transcribe-1",
				language: "zh"
			}
		}
	});
	assert.deepEqual(legacy064.offlineTranscription, {
		provider: "google-transcribe",
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: "gemini-transcribe-1",
		language: "zh"
	});

	// 选中 gemini-3.5-transcribe 保存重载后完整保留。
	const model35 = normalizeEchoNotesSettings({
		offlineTranscription: {
			provider: "google-transcribe",
			baseUrl: "https://forged.example.test",
			model: "gemini-3.5-transcribe",
			language: "en"
		},
		offlineTranscriptionByProvider: {
			"google-transcribe": {
				provider: "google-transcribe",
				baseUrl: "https://forged.example.test",
				model: "gemini-3.5-transcribe",
				language: "en"
			}
		}
	});
	assert.deepEqual(model35.offlineTranscription, {
		provider: "google-transcribe",
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: "gemini-3.5-transcribe",
		language: "en"
	});
	assert.deepEqual(model35.offlineTranscriptionByProvider["google-transcribe"], model35.offlineTranscription);

	const forgedUrls = [
		"",
		null,
		"http://generativelanguage.googleapis.com",
		"https://generativelanguage.googleapis.com/v1beta",
		"https://generativelanguage.googleapis.com?key=leaked-in-url",
		"https://generativelanguage.googleapis.com#frag",
		"https://user:pass@generativelanguage.googleapis.com",
		"https://generativelanguage.googleapis.com.evil.test",
		"https://proxy.example.test/v1"
	];

	for (const baseUrl of forgedUrls) {
		const active = normalizeEchoNotesSettings({
			offlineTranscription: {
				provider: "google-transcribe",
				baseUrl,
				model: "gemini-2.5-pro",
				language: "ja",
				apiKey: "AIza-nested-leak",
				aliyunFiletrans: { diarizationEnabled: false, speakerCount: 4 },
				localEnhancement: { hotwordEnhancementEnabled: true, contextEnhancementEnabled: true }
			},
			offlineTranscriptionByProvider: {
				"google-transcribe": {
					provider: "google-transcribe",
					baseUrl,
					model: "gemini-transcribe-2",
					language: "fr",
					apiKey: "AIza-profile-leak"
				}
			}
		});
		assert.deepEqual(active.offlineTranscription, expectedDefaultConfig);
		assert.deepEqual(active.offlineTranscriptionByProvider["google-transcribe"], expectedDefaultConfig);
		assert.doesNotMatch(
			JSON.stringify(active),
			/AIza-nested-leak|AIza-profile-leak|leaked-in-url|gemini-2\.5-pro|speakerCount|hotwordEnhancementEnabled/
		);
	}

	const inactiveWithForgedHistory = normalizeEchoNotesSettings({
		offlineTranscription: {
			provider: "siliconflow",
			...getOfflineTranscriptionProviderDefaults("siliconflow")
		},
		offlineTranscriptionByProvider: {
			"google-transcribe": {
				provider: "google-transcribe",
				baseUrl: "https://proxy.example.test/google",
				model: "gemini-3.5-transcribe",
				language: "zh",
				apiKey: "should-not-persist"
			}
		}
	});
	assert.equal(inactiveWithForgedHistory.offlineTranscription.provider, "siliconflow");
	assert.deepEqual(inactiveWithForgedHistory.offlineTranscriptionByProvider["google-transcribe"], {
		provider: "google-transcribe",
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: "gemini-3.5-transcribe",
		language: "zh"
	});
	assert.doesNotMatch(JSON.stringify(inactiveWithForgedHistory), /should-not-persist|proxy\.example\.test/);

	const legacyTopLevel = normalizeEchoNotesSettings({
		provider: "google-transcribe",
		baseUrl: "https://evil.example.test",
		model: "evil-model",
		language: "en"
	});
	assert.deepEqual(
		legacyTopLevel.offlineTranscription,
		expectedDefaultConfig,
		"Legacy top-level fields must never override Google AI Studio config"
	);

	assert.equal(normalizeGoogleTranscribeLanguage("auto"), "auto");
	assert.equal(normalizeGoogleTranscribeLanguage(" zh "), "zh");
	assert.equal(normalizeGoogleTranscribeLanguage("en"), "en");
	assert.equal(normalizeGoogleTranscribeLanguage("zh-CN"), "auto");
	assert.equal(normalizeGoogleTranscribeLanguage("ja"), "auto");
	assert.equal(normalizeGoogleTranscribeLanguage(""), "auto");
	assert.equal(normalizeTranscriptionLanguageForProvider("google-transcribe", "zh"), "zh");
	assert.equal(normalizeTranscriptionLanguageForProvider("google-transcribe", "en"), "en");
	assert.equal(normalizeTranscriptionLanguageForProvider("google-transcribe", "ko"), "auto");
});

test("Switching into and out of google-transcribe preserves selected model, language, other profiles, and preferences", () => {
	const others = [
		"aliyun-bailian",
		"siliconflow",
		"mosi",
		"ollama",
		"lm-studio",
		"local-openai-compatible",
		"meetingsense"
	] as const;

	for (const other of others) {
		const initial = normalizeEchoNotesSettings({
			offlineTranscription: {
				provider: other,
				...getOfflineTranscriptionProviderDefaults(other)
			},
			confirmBeforeTranscription: false,
			autoTranscribeOnAudioLink: true,
			autoTranscribeOnAudioCreated: true,
			dualModelProofreading: { enabled: true }
		});
		const before = structuredClone(initial.offlineTranscription);

		switchOfflineTranscriptionProvider(initial, "google-transcribe");
		assert.deepEqual(initial.offlineTranscription, expectedDefaultConfig);
		initial.offlineTranscription.model = GOOGLE_TRANSCRIBE_35_MODEL_ID;
		initial.offlineTranscription.language = "en";
		// 模拟伪造 baseUrl 写入内存后重载，验证只收敛 baseUrl 而保留合法 3.5 模型。
		initial.offlineTranscription.baseUrl = "https://forged.example.test";

		const reloaded = normalizeEchoNotesSettings(JSON.parse(JSON.stringify(initial)));
		assert.deepEqual(reloaded.offlineTranscription, {
			provider: "google-transcribe",
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			language: "en"
		});
		assert.equal(reloaded.confirmBeforeTranscription, false);
		assert.equal(reloaded.autoTranscribeOnAudioLink, true);
		assert.equal(reloaded.autoTranscribeOnAudioCreated, true);
		assert.equal(reloaded.dualModelProofreading.enabled, true);

		switchOfflineTranscriptionProvider(reloaded, other);
		assert.deepEqual(reloaded.offlineTranscription, before);

		switchOfflineTranscriptionProvider(reloaded, "google-transcribe");
		assert.deepEqual(reloaded.offlineTranscription, {
			provider: "google-transcribe",
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: GOOGLE_TRANSCRIBE_35_MODEL_ID,
			language: "en"
		});
		assert.notEqual(
			reloaded.offlineTranscription,
			reloaded.offlineTranscriptionByProvider["google-transcribe"],
			"Live config must not alias stored profile object"
		);
	}
});

test("Google AI Studio keeps a dedicated SecretStorage slot isolated from removed google-gemini and other providers", () => {
	const googleSlot = getTranscriptionApiKeySecretId("google-transcribe");
	const removedGeminiAnalysisSlot = getRemovedAnalysisApiKeySecretId("google-gemini");
	assert.equal(googleSlot, "echo-notes-transcription-api-key-google-transcribe");
	assert.equal(removedGeminiAnalysisSlot, "echo-notes-analysis-api-key-google-gemini");
	assert.notEqual(googleSlot, removedGeminiAnalysisSlot);

	const otherSlots = [
		...Object.keys(OFFLINE_TRANSCRIPTION_PROVIDER_LABELS)
			.filter((id) => id !== "google-transcribe")
			.map((id) => getTranscriptionApiKeySecretId(id as keyof typeof OFFLINE_TRANSCRIPTION_PROVIDER_LABELS)),
		getTranscriptionApiKeySecretId("volcengine-agentplan"),
		getAnalysisApiKeySecretId("aliyun-bailian"),
		getMemoryApiKeySecretId("aliyun-bailian"),
		removedGeminiAnalysisSlot
	];
	assert.equal(otherSlots.includes(googleSlot), false);

	const map = new Map<string, string>([
		["echo-notes-api-key", "legacy-global-key"],
		[removedGeminiAnalysisSlot, "legacy-google-gemini-analysis-key"],
		[getTranscriptionApiKeySecretId("siliconflow"), "sf-key"]
	]);
	const storage: SecretStorageLike = {
		getSecret: (id) => map.get(id) ?? null,
		setSecret: (id, secret) => { map.set(id, secret); }
	};
	migrateLegacySecret(storage, "echo-notes-api-key", getTranscriptionApiKeySecretId("aliyun-bailian"));
	assert.equal(storage.getSecret(googleSlot), null);
	storage.setSecret(googleSlot, "aq.synthetic-google-key");
	assert.equal(storage.getSecret(googleSlot), "aq.synthetic-google-key");
	assert.equal(storage.getSecret(getTranscriptionApiKeySecretId("siliconflow")), "sf-key");
	storage.setSecret(googleSlot, "");
	assert.equal(storage.getSecret(googleSlot), "");
	assert.equal(storage.getSecret(getTranscriptionApiKeySecretId("siliconflow")), "sf-key");
	assert.equal(storage.getSecret(removedGeminiAnalysisSlot), "legacy-google-gemini-analysis-key");
});

test("Google AI Studio capability and local diagnostics enforce dual-model whitelist, model-specific segmentation policies, and stay offline", (t) => {
	const modelExpectations = [
		{
			model: "gemini-transcribe-1" as const,
			directSeconds: 900,
			targetSeconds: 300,
			summaryDuration: "15 分钟",
			zhPatterns: [/15 分钟/, /5 分钟/, /6 分钟/, /16 MB/],
			enPatterns: [/15[- ]minute/i, /5[- ]minute/i, /6[- ]minute/i, /16 MB/]
		},
		{
			model: "gemini-3.5-transcribe" as const,
			directSeconds: 1800,
			targetSeconds: 600,
			summaryDuration: "30 分钟",
			zhPatterns: [/30 分钟/, /10 分钟/, /12 分钟/, /32 MB/],
			enPatterns: [/30[- ]minute/i, /10[- ]minute/i, /12[- ]minute/i, /32 MB/]
		}
	];

	for (const expected of modelExpectations) {
		const capability = getTranscriptionProviderCapability("google-transcribe", "offline", expected.model);
		assert.equal(capability.maxAudioBytes, null);
		assert.equal(capability.maxInlineRequestBytes, 100_000_000);
		assert.equal(capability.maxAudioDurationSeconds, expected.directSeconds);
		assert.equal(capability.transcriptionPolicy?.targetSegmentSeconds, expected.targetSeconds);
		assert.equal(capability.transcriptionPolicy?.minSegmentSeconds, 30);
		assert.deepEqual(capability.transcriptionPolicy?.retryableHttpStatuses, []);
		assert.equal(capability.supportsChunking, true);
		assert.equal(capability.supportsLanguage, true);
		assert.equal(capability.supportsTimestamp, true);
		assert.equal(capability.supportsSpeakerDiarization, true);
		assert.equal(capability.supportsStreaming, false);
		assert.equal(capability.supportsAsyncTasks, false);
		assert.equal(capability.supportsNativeHotwords, false);
		assert.equal(capability.supportsContextEnhancement, false);
		assert.equal(capability.uploadMode, "inline-base64");
		assert.equal(capability.endpointShape, "gemini-generate-content");
		assert.deepEqual(capability.recommendedModels, ["gemini-transcribe-1", "gemini-3.5-transcribe"]);

		const notesText = capability.notes.join("\n");
		assert.match(notesText, /gemini-transcribe-1/);
		assert.match(notesText, /gemini-3\.5-transcribe/);
		for (const pattern of expected.zhPatterns) {
			assert.match(notesText, pattern, `${expected.model} capability notes must reflect model policy ${pattern}`);
		}
		assert.match(notesText, /不再提醒|恢复上传提醒/);
		assert.doesNotMatch(notesText, /统一采用不超过 15 分钟|每次外发音频均需手动逐文件确认/);
		assert.doesNotMatch(notesText, /gemini-3\.5-transcribe[^。\n]*官方[^。\n]*15 分钟/);

		const summaryLines = getProviderCapabilitySummary(capability);
		assert.equal(summaryLines[0], "单次请求上限：100 MB（含 Base64 的单次 JSON）");
		const summary = summaryLines.join(" | ");
		assert.doesNotMatch(summary, /95(?:\.\d+)?\s*MB/);
		assert.ok(summary.includes(expected.summaryDuration), `${expected.model} summary must show ${expected.summaryDuration}: ${summary}`);
		assert.match(summary, /长音频分段：支持/);
	}

	// Ensure other providers retain their existing capability units untouched.
	assert.equal(getProviderCapabilitySummary(getTranscriptionProviderCapability("siliconflow"))[0], "单次音频上限：50 MB");
	assert.equal(getProviderCapabilitySummary(getTranscriptionProviderCapability("ollama"))[0], "单次音频上限：25 MB");
	assert.equal(getProviderCapabilitySummary(getTranscriptionProviderCapability("lm-studio"))[0], "单次音频上限：25 MB");
	assert.equal(getProviderCapabilitySummary(getTranscriptionProviderCapability("aliyun-bailian"))[0], "单次音频上限：1024 MB");
	assert.equal(
		getProviderCapabilitySummary(getTranscriptionProviderCapability("aliyun-bailian", "offline", "qwen3-asr-flash"))[0],
		"单次编码输入上限：10 MB"
	);
	assert.equal(
		getProviderCapabilitySummary(getTranscriptionProviderCapability("meetingsense"))[0],
		"单次请求上限：512 MiB（含表单）"
	);

	const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	t.after(() => {
		if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow);
		else Reflect.deleteProperty(globalThis, "window");
	});
	let networkCalls = 0;
	const forbidNetwork = () => {
		networkCalls += 1;
		throw new Error("Diagnostics must never perform network calls");
	};
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: { fetch: forbidNetwork, require: forbidNetwork }
	});

	const diagnose = (
		changes: Partial<TranscriptionConfig> = {},
		apiKey = "aq.synthetic-modern-key_123",
		options: { usage?: "offline" | "realtime"; copyLanguage?: "zh" | "en" } = {}
	) => diagnoseTranscriptionProviderSettings({ ...expectedDefaultConfig, ...changes }, apiKey, options);

	for (const model of GOOGLE_TRANSCRIBE_MODELS) {
		for (const validKey of ["AIzaSySyntheticTestKey123456", "aq.modern-token_v2", "short", "k-1"]) {
			for (const language of ["auto", "zh", "en"]) {
				const ok = diagnose({ model, language }, validKey);
				assert.equal(ok.providerLabel, "Google AI Studio");
				assert.equal(ok.canAttemptTranscription, true, `Valid model ${model}, key ${validKey}, language ${language} must pass`);
				assert.equal(JSON.stringify(ok).includes(validKey), false, "Diagnostics must never echo the API Key");
			}
		}
	}

	for (const expected of modelExpectations) {
		const zhResult = diagnose({ model: expected.model }, "synthetic-zh-key", { copyLanguage: "zh" });
		const zhText = JSON.stringify(zhResult);
		assert.match(zhText, /美国可用，中国大陆地区暂未开放/);
		assert.match(zhText, /Free Tier/);
		assert.match(zhText, /建议使用专用 Free Tier API Key/);
		assert.match(zhText, /人工审阅/);
		assert.match(zhText, /8 位发言人/);
		assert.match(zhText, /不联网/);
		assert.match(zhText, /不再提醒|恢复上传提醒/);
		for (const pattern of expected.zhPatterns) {
			assert.match(zhText, pattern, `${expected.model} zh diagnostics must include ${pattern}`);
		}
		assert.doesNotMatch(zhText, /统一采用不超过 15 分钟|每次上传需手动逐文件确认|保证免费|一定免费|永不收费/);

		const enResult = diagnose({ model: expected.model }, "synthetic-en-key", { copyLanguage: "en" });
		const enText = JSON.stringify(enResult);
		assert.match(enText, /Available in the US; not currently available in mainland China/);
		assert.match(enText, /Free Tier/);
		assert.match(enText, /recommended/i);
		assert.match(enText, /reviewed by humans/);
		assert.match(enText, /8 speakers/);
		assert.match(enText, /no network calls/i);
		assert.match(enText, /remind/i);
		for (const pattern of expected.enPatterns) {
			assert.match(enText, pattern, `${expected.model} en diagnostics must include ${pattern}`);
		}
		assert.doesNotMatch(enText, /uniform conservative|Each file requires manual confirmation|guaranteed free|always free/i);
		assert.doesNotMatch(enText, /[\u4e00-\u9fff]/);
	}

	for (const badKey of ["", "   ", "has space", "line1\nline2", "tab\tkey"]) {
		const res = diagnose({}, badKey);
		assert.equal(res.canAttemptTranscription, false);
		if (badKey.trim()) {
			assert.equal(JSON.stringify(res).includes(badKey.trim()), false);
		}
	}

	for (const badConfig of [
		{ baseUrl: "https://proxy.example.test?key=secret-url-token" },
		{ baseUrl: "http://generativelanguage.googleapis.com" },
		{ model: "gemini-2.5-pro" },
		{ model: "gemini-transcribe-1?key=secret-model-leak" },
		{ model: " gemini-transcribe-1 " },
		{ model: "" },
		{ language: "ja" }
	]) {
		const res = diagnose(badConfig, "synthetic-key");
		assert.equal(res.canAttemptTranscription, false, `Invalid config must fail: ${JSON.stringify(badConfig)}`);
		assert.doesNotMatch(JSON.stringify(res), /secret-url-token|secret-model-leak|synthetic-key/);
	}

	assert.equal(diagnose({}, "synthetic-key", { usage: "realtime" }).canAttemptTranscription, false);
	assert.equal(networkCalls, 0);
});

test("Settings tab and bilingual README keep concise non-duplicated notices, dynamic per-model segmentation policies, and restore upload reminder UX", () => {
	const settingsTabSource = readFileSync("src/settings/settings-tab.ts", "utf8");
	assert.equal(
		settingsTabSource.match(/美国可用，中国大陆地区暂未开放。/g)?.length ?? 0,
		1,
		"设置页仅在说明框第一条展示地区原话，不应在相邻服务商摘要重复"
	);
	assert.equal(
		settingsTabSource.match(/Available in the US; not currently available in mainland China\./g)?.length ?? 0,
		1,
		"English settings page must show the regional notice once in the notice box without adjacent duplication"
	);
	assert.match(settingsTabSource, /data-google-model-select|googleModelSelect/);
	assert.match(settingsTabSource, /GOOGLE_TRANSCRIBE_MODEL_OPTIONS/);
	assert.match(settingsTabSource, /formatGoogleTranscribeModelDisplayLabel/);
	assert.match(settingsTabSource, /resolveGoogleTranscribeModelPolicy|getGoogleTranscribeModelPolicy/);
	assert.match(settingsTabSource, /恢复上传提醒/);
	assert.match(settingsTabSource, /Restore upload reminders/i);
	assert.match(settingsTabSource, /未持久化/);
	assert.match(settingsTabSource, /not persisted/i);
	assert.match(settingsTabSource, /googleReminderSyncGeneration/);
	assert.match(settingsTabSource, /syncGoogleAutomationConfirmUi/);
	assert.match(settingsTabSource, /建议使用专用 Free Tier API Key/);
	assert.match(settingsTabSource, /dedicated Free Tier API Key is recommended/i);
	assert.doesNotMatch(settingsTabSource, /仅符合条件的专用 Free Tier 项目免费|Free only on an eligible dedicated Free Tier project/);
	assert.doesNotMatch(settingsTabSource, /保证免费|一定免费|guaranteed free|always free/i);
	assert.match(settingsTabSource, /GOOGLE_TRANSCRIBE_API_KEYS_URL/);
	assert.match(settingsTabSource, /GOOGLE_TRANSCRIBE_PROJECTS_URL/);
	assert.match(settingsTabSource, /GOOGLE_TRANSCRIBE_RATE_LIMIT_URL/);
	assert.match(settingsTabSource, /人工审阅/);
	assert.match(settingsTabSource, /reviewed by humans/);
	// 0.6.8：设置页彻底消除写死的“始终强制逐文件弹窗”与“两模型统一 15/5/6 分钟”过期文案。
	assert.doesNotMatch(
		settingsTabSource,
		/每次外发前必须逐文件手动确认|每次外发前必须确认|requires manual confirmation for each file before upload|per-file confirmation before upload/
	);
	assert.doesNotMatch(
		settingsTabSource,
		/两款模型均支持最多 8 位说话人。超过 15 分钟或时长未知时，按约 5 分钟分段上传，每段最长 6 分钟/
	);
	assert.doesNotMatch(
		settingsTabSource,
		/Both models support up to 8 speakers\. Audio over 15 minutes or of unknown duration is split into ~5-minute segments \(up to 6 minutes each\)/
	);
	assert.doesNotMatch(settingsTabSource, /gemini-3\.5-transcribe[^"\n]*官方[^"\n]*15 分钟/);
	assert.doesNotMatch(settingsTabSource, /API key/);

	const readmeZh = readFileSync("README.zh-CN.md", "utf8");
	const readmeEn = readFileSync("README.md", "utf8");
	for (const doc of [readmeZh, readmeEn]) {
		assert.match(doc, /Google AI Studio/);
		assert.match(doc, /gemini-transcribe-1/);
		assert.match(doc, /gemini-3\.5-transcribe/);
		assert.match(doc, /https:\/\/generativelanguage\.googleapis\.com/);
		assert.match(doc, /美国可用，中国大陆地区暂未开放/);
		assert.match(doc, /https:\/\/aistudio\.google\.com\/api-keys/);
		assert.match(doc, /https:\/\/aistudio\.google\.com\/projects/);
		assert.match(doc, /https:\/\/aistudio\.google\.com\/rate-limit/);
		assert.match(doc, /Free Tier/);
		assert.match(doc, /16 MB/);
		assert.match(doc, /32 MB/);
		assert.match(doc, /503/);
		assert.doesNotMatch(doc, /300\s*[×x*]\s*15/);
		assert.doesNotMatch(doc, /仅符合条件的专用 Free Tier 项目免费|eligible dedicated Free Tier project/);
		assert.doesNotMatch(doc, /保证免费|一定免费|guaranteed free|always free/i);
	}
	assert.match(readmeZh, /人工审阅/);
	assert.match(readmeZh, /15 分钟/);
	assert.match(readmeZh, /5 分钟/);
	assert.match(readmeZh, /6 分钟/);
	assert.match(readmeZh, /30 分钟/);
	assert.match(readmeZh, /10 分钟/);
	assert.match(readmeZh, /12 分钟/);
	assert.match(readmeZh, /8 位/);
	assert.match(readmeZh, /我已知晓，不再提醒/);
	assert.match(readmeZh, /恢复上传提醒/);
	assert.doesNotMatch(
		readmeZh,
		/统一沿用不超过 15 分钟|统一采用不超过 15 分钟|统一 ≤15 分钟|每次外发须手动逐文件确认|每次外发音频给 Google AI Studio 前都必须手动逐文件确认|每次上传需手动逐文件确认|必须手动逐文件确认|重试前仍需再次手动确认|续传重试前仍需再次手动确认/
	);
	assert.match(readmeEn, /Available in the US; not currently available in mainland China/);
	assert.match(readmeEn, /reviewed by humans/);
	assert.match(readmeEn, /15[- ]minute|15 min/);
	assert.match(readmeEn, /5[- ]minute|5 min/);
	assert.match(readmeEn, /6[- ]minute|6 min/);
	assert.match(readmeEn, /30[- ]minute|30 min/);
	assert.match(readmeEn, /10[- ]minute|10 min/);
	assert.match(readmeEn, /12[- ]minute|12 min/);
	assert.match(readmeEn, /8 (?:anonymous )?speakers/);
	assert.match(readmeEn, /I understand, don't remind me again/);
	assert.match(readmeEn, /restore upload reminders/i);
	assert.doesNotMatch(
		readmeEn,
		/uniform conservative ≤15-minute|conservative ≤15-minute|conservative ≤15 min|manual per-file confirmation required|manual per-file confirmation is required|requires manual per-file upload confirmation|Every audio upload to Google AI Studio requires explicit manual confirmation per file|retries always require manual confirmation again/
	);
});

test("GoogleModelSwitchController serializes rapid switches so a stale failing save never overwrites the latest selection", async () => {
	// 场景 1：第 1 次保存进入挂起状态期间用户快速连续切换，第 1 次较晚失败时绝不覆写最新 UI 与生效模型，过期中间写入被跳过。
	{
		const controller = new GoogleModelSwitchController();
		controller.syncCommittedModel("gemini-transcribe-1");
		let currentModel = "gemini-transcribe-1";
		let uiModel = "gemini-transcribe-1";
		const uiTransitions: string[] = [];
		const savedModels: string[] = [];
		const errors: unknown[] = [];
		let markFirstSaveStarted!: () => void;
		const firstSaveStarted = new Promise<void>((resolve) => {
			markFirstSaveStarted = resolve;
		});
		let releaseFirstSave!: () => void;
		let saveCallCount = 0;

		const target = {
			getCurrentProvider: () => "google-transcribe",
			getCurrentModel: () => currentModel,
			setCurrentModel: (model: string) => { currentModel = model; },
			saveSettings: () => {
				saveCallCount += 1;
				const callIndex = saveCallCount;
				const snapshot = currentModel;
				if (callIndex === 1) {
					return new Promise<void>((_, reject) => {
						releaseFirstSave = () => reject(new Error("stale disk failure"));
						markFirstSaveStarted();
					});
				}
				savedModels.push(snapshot);
				return Promise.resolve();
			},
			syncUi: (model: string) => {
				uiModel = model;
				uiTransitions.push(model);
			},
			onSaveError: (error: unknown) => { errors.push(error); }
		};

		const p1 = controller.select("gemini-3.5-transcribe", target);
		assert.equal(uiModel, "gemini-3.5-transcribe");
		await firstSaveStarted;

		// 第 1 次保存挂起中，用户快速连续切换：v35 -> v1 -> v35。
		const p2 = controller.select("gemini-transcribe-1", target);
		assert.equal(uiModel, "gemini-transcribe-1");
		const p3 = controller.select("gemini-3.5-transcribe", target);
		assert.equal(uiModel, "gemini-3.5-transcribe");

		// 第 1 次较早保存延迟失败：generation 已推进至 3，绝不回滚至 v1，第 2 次过期写入被跳过，仅第 3 次写入成功。
		releaseFirstSave();
		await Promise.all([p1, p2, p3]);
		await controller.waitForIdle();

		assert.equal(uiModel, "gemini-3.5-transcribe");
		assert.equal(currentModel, "gemini-3.5-transcribe");
		assert.deepEqual(savedModels, ["gemini-3.5-transcribe"]);
		assert.equal(saveCallCount, 2, "Expired intermediate switch p2 must be skipped while p1 and p3 execute serially");
		assert.deepEqual(uiTransitions, [
			"gemini-3.5-transcribe",
			"gemini-transcribe-1",
			"gemini-3.5-transcribe",
			"gemini-3.5-transcribe"
		]);
		assert.equal(errors.length, 0, "Stale save failure must not emit error or roll back newer selection");
	}

	// 场景 2：仅当最新一次保存失败且仍处于 google-transcribe 时，才安全回滚到最近一次已提交模型。
	{
		const controller = new GoogleModelSwitchController();
		controller.syncCommittedModel("gemini-transcribe-1");
		let currentModel = "gemini-transcribe-1";
		let uiModel = "gemini-transcribe-1";
		const errors: unknown[] = [];

		await controller.select("gemini-3.5-transcribe", {
			getCurrentProvider: () => "google-transcribe",
			getCurrentModel: () => currentModel,
			setCurrentModel: (model: string) => { currentModel = model; },
			saveSettings: () => Promise.reject(new Error("latest save failed")),
			syncUi: (model: string) => { uiModel = model; },
			onSaveError: (error: unknown) => { errors.push(error); }
		});

		assert.equal(currentModel, "gemini-transcribe-1");
		assert.equal(uiModel, "gemini-transcribe-1");
		assert.equal(errors.length, 1);
	}

	// 场景 3：切走服务商后，之前挂起的 Google 保存延迟失败不得污染新服务商或旧 UI。
	{
		const controller = new GoogleModelSwitchController();
		controller.syncCommittedModel("gemini-transcribe-1");
		let currentProvider = "google-transcribe";
		let currentModel = "gemini-transcribe-1";
		let uiModel = "gemini-transcribe-1";
		const errors: unknown[] = [];
		let markSaveStarted!: () => void;
		const saveStarted = new Promise<void>((resolve) => {
			markSaveStarted = resolve;
		});
		let failSave!: () => void;

		const pending = controller.select("gemini-3.5-transcribe", {
			getCurrentProvider: () => currentProvider,
			getCurrentModel: () => currentModel,
			setCurrentModel: (model: string) => { currentModel = model; },
			saveSettings: () => new Promise<void>((_, reject) => {
				failSave = () => reject(new Error("late failure after provider switch"));
				markSaveStarted();
			}),
			syncUi: (model: string) => { uiModel = model; },
			onSaveError: (error: unknown) => { errors.push(error); }
		});

		await saveStarted;
		currentProvider = "lm-studio";
		currentModel = "whisper-1";
		failSave();
		await pending;

		assert.equal(currentProvider, "lm-studio");
		assert.equal(currentModel, "whisper-1");
		assert.equal(uiModel, "gemini-3.5-transcribe");
		assert.equal(errors.length, 0);
	}
});

test("Google controlled 415/503 failure enums align with dual-model whitelist and never misreport completed=0", () => {
	const details503 = sanitizeGoogleTranscribeErrorDetails({
		failureKind: "http_503",
		httpStatus: 503,
		model: "gemini-3.5-transcribe",
		segmentIndex: 1,
		totalSegments: 4,
		segmentRangeText: "00:00-05:00",
		completedSegments: 0,
		retryAttempts: 2,
		maxRetryAttempts: 2,
		retryConsentGranted: true,
		retryAfterSeconds: 15,
		suggestedWaitSeconds: 15
	});
	assert.ok(details503);
	assert.equal(details503.model, "gemini-3.5-transcribe");
	const zh503 = formatGoogleTranscribeControlledErrorMessage("api_error", details503, "zh");
	const en503 = formatGoogleTranscribeControlledErrorMessage("api_error", details503, "en");
	assert.match(zh503, /503/);
	assert.match(zh503, /1\/4/);
	assert.doesNotMatch(zh503, /保留已完成|已保留/);
	assert.equal(isControlledGoogleTranscribeErrorMessage(zh503), true);
	assert.match(en503, /503/);
	assert.match(en503, /1\/4/);
	assert.doesNotMatch(en503, /completed segments?\s+(?:kept|preserved)/i);
	assert.equal(isControlledGoogleTranscribeErrorMessage(en503), true);

	const details415 = sanitizeGoogleTranscribeErrorDetails({
		failureKind: "http_415",
		httpStatus: 415,
		model: "gemini-transcribe-1",
		completedSegments: 0,
		retryAttempts: 0,
		maxRetryAttempts: 2,
		retryConsentGranted: false
	});
	assert.ok(details415);
	const zh415 = formatGoogleTranscribeControlledErrorMessage("unsupported_format", details415, "zh");
	const en415 = formatGoogleTranscribeControlledErrorMessage("unsupported_format", details415, "en");
	assert.match(zh415, /415/);
	assert.match(en415, /415/);
	assert.equal(isControlledGoogleTranscribeErrorMessage(zh415), true);
	assert.equal(isControlledGoogleTranscribeErrorMessage(en415), true);

	// 非法模型与恶意拼接正文不得通过受控结构化校验。
	const sanitizedUnknownModel = sanitizeGoogleTranscribeErrorDetails({
		failureKind: "http_503",
		httpStatus: 503,
		model: "gemini-2.5-pro?key=AIzaLeak",
		completedSegments: 0,
		retryAttempts: 0,
		maxRetryAttempts: 2,
		retryConsentGranted: false
	});
	assert.equal(sanitizedUnknownModel?.model, undefined);
	assert.equal(isControlledGoogleTranscribeErrorMessage(`${zh503} raw-upstream-leak`), false);
});

test("Upload confirmation preview aligns with Google AI Studio per-model segmentation policies, 503 retry option, remember-choice copy, and leaves other providers unchanged", () => {
	const audio = { name: "sample.wav", path: "Recordings/sample.wav", stat: { size: 1024 * 1024 } };
	const modelPreviewCases = [
		{
			model: "gemini-transcribe-1" as const,
			zhInclude: [/15 分钟/, /5 分钟/, /6 分钟/, /16 MB/],
			zhExclude: [/统一按不超过 15 分钟保守直传/, /30 分钟/, /10 分钟/, /12 分钟/, /32 MB/],
			enInclude: [/15 min/i, /5 min/i, /6 min/i, /16 MB/],
			enExclude: [/conservatively uploads audio up to 15 minutes/i, /30 min/i, /10 min/i, /12 min/i, /32 MB/]
		},
		{
			model: "gemini-3.5-transcribe" as const,
			zhInclude: [/30 分钟/, /10 分钟/, /12 分钟/, /32 MB/],
			zhExclude: [/统一按不超过 15 分钟保守直传/, /15 分钟/, /5 分钟/, /6 分钟/, /16 MB/],
			enInclude: [/30 min/i, /10 min/i, /12 min/i, /32 MB/],
			enExclude: [/conservatively uploads audio up to 15 minutes/i, /15 min/i, /5 min/i, /6 min/i, /16 MB/]
		}
	];

	for (const modelCase of modelPreviewCases) {
		for (const copyLanguage of ["zh", "en"] as const) {
			const dialogCopy = getTranscriptionUploadConfirmCopy("google-transcribe", copyLanguage);
			assert.ok(dialogCopy.retryOn503Option, `Google ${copyLanguage} upload dialog must provide retryOn503Option`);
			assert.match(dialogCopy.retryOn503Option.label, /503/);
			assert.match(dialogCopy.retryOn503Option.description, /2/);

			const rememberChoice = (dialogCopy as { rememberChoiceOption?: { label: string; description: string } }).rememberChoiceOption;
			assert.ok(rememberChoice, `Google ${copyLanguage} upload dialog must provide rememberChoiceOption`);
			if (copyLanguage === "zh") {
				assert.equal(rememberChoice.label, "我已知晓，不再提醒");
				assert.ok(rememberChoice.description.length <= 70, `弹窗记住选择说明应精简克制：${rememberChoice.description}`);
				assert.match(rememberChoice.description, /手动/);
				assert.match(rememberChoice.description, /自动上传/);
				assert.match(rememberChoice.description, /重发/);
				assert.match(rememberChoice.description, /恢复/);
			} else {
				assert.equal(rememberChoice.label, "I understand, don't remind me again");
				assert.ok(rememberChoice.description.length <= 180, `English remember-choice description must stay concise: ${rememberChoice.description}`);
				assert.match(rememberChoice.description, /manual/i);
				assert.match(rememberChoice.description, /auto-upload/i);
				assert.match(rememberChoice.description, /retries/i);
				assert.match(rememberChoice.description, /restore/i);
				assert.doesNotMatch(rememberChoice.label + rememberChoice.description, /[\u4e00-\u9fff]/);
			}

			const preview = buildTranscriptionUploadPreview(
				{
					provider: "google-transcribe",
					baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
					model: modelCase.model,
					language: "auto",
					copyLanguage,
					analysisEnabled: false,
					analysisProvider: "aliyun-bailian",
					analysisBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
					analysisModel: "deepseek-v4-pro"
				},
				audio
			);
			const text = JSON.stringify(preview);
			assert.match(text, /Google AI Studio/);
			assert.doesNotMatch(text, /Google AI Studio\s*[（(]Google[）)]/);
			assert.ok(text.includes(modelCase.model));
			assert.ok(text.includes(formatGoogleTranscribeModelDisplayLabel(modelCase.model, copyLanguage)));
			if (copyLanguage === "zh") {
				for (const pattern of modelCase.zhInclude) {
					assert.match(text, pattern, `${modelCase.model} zh preview must match ${pattern}`);
				}
				for (const pattern of modelCase.zhExclude) {
					assert.doesNotMatch(text, pattern, `${modelCase.model} zh preview must not match ${pattern}`);
				}
			} else {
				for (const pattern of modelCase.enInclude) {
					assert.match(text, pattern, `${modelCase.model} en preview must match ${pattern}`);
				}
				for (const pattern of modelCase.enExclude) {
					assert.doesNotMatch(text, pattern, `${modelCase.model} en preview must not match ${pattern}`);
				}
				assert.doesNotMatch(text, /[\u4e00-\u9fff]/);
			}
		}
	}

	// 无效模型在上传预览中仍必须明确显示阻断，不得输出直传上限承诺。
	for (const copyLanguage of ["zh", "en"] as const) {
		const invalidPreview = buildTranscriptionUploadPreview(
			{
				provider: "google-transcribe",
				baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
				model: "gemini-2.5-pro",
				language: "auto",
				copyLanguage,
				analysisEnabled: false,
				analysisProvider: "aliyun-bailian",
				analysisBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
				analysisModel: "deepseek-v4-pro"
			},
			audio
		);
		const invalidText = JSON.stringify(invalidPreview);
		if (copyLanguage === "zh") {
			assert.match(invalidText, /拒绝上传/);
			assert.doesNotMatch(invalidText, /15 分钟|30 分钟/);
		} else {
			assert.match(invalidText, /upload blocked/i);
			assert.doesNotMatch(invalidText, /15 min|30 min/i);
			assert.doesNotMatch(invalidText, /[\u4e00-\u9fff]/);
		}
	}

	// 非 Google 厂商上传确认文案不受影响，不附带 Google 503 重试与记住选择勾选框。
	for (const provider of ["siliconflow", "aliyun-bailian", "mosi", "meetingsense"]) {
		const otherCopy = getTranscriptionUploadConfirmCopy(provider, "zh");
		assert.equal(otherCopy.retryOn503Option, undefined);
		assert.equal((otherCopy as { rememberChoiceOption?: unknown }).rememberChoiceOption, undefined);
	}
});
