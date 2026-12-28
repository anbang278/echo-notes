import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	DEFAULT_SETTINGS,
	GOOGLE_TRANSCRIBE_API_KEYS_URL,
	GOOGLE_TRANSCRIBE_BASE_URL,
	GOOGLE_TRANSCRIBE_DISPLAY_NAME,
	GOOGLE_TRANSCRIBE_LANGUAGES,
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MAX_SPEAKERS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MODEL,
	GOOGLE_TRANSCRIBE_PROJECTS_URL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	GOOGLE_TRANSCRIBE_RATE_LIMIT_URL,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS,
	OFFLINE_TRANSCRIPTION_PROVIDER_LABELS,
	OFFLINE_TRANSCRIPTION_PROVIDER_OPTIONS,
	PROVIDER_DEFAULTS,
	PROVIDER_LABELS,
	REMOVED_ANALYSIS_PROVIDER_IDS,
	getOfflineTranscriptionProviderDefaults,
	getTranscriptionProviderOption,
	isAnalysisProviderId,
	isGoogleTranscribeProviderId,
	isMemoryProviderId,
	isOfflineTranscriptionProviderId,
	isProviderId,
	isRemovedAnalysisProviderId,
	normalizeEchoNotesSettings,
	normalizeGoogleTranscribeLanguage,
	normalizeTranscriptionLanguageForProvider,
	switchOfflineTranscriptionProvider,
	type TranscriptionConfig
} from "../src/settings/settings";
import {
	getProviderCapabilitySummary,
	getTranscriptionProviderCapability
} from "../src/providers/provider-capabilities";
import {
	GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES as PROTOCOL_MAX_REQUEST_JSON_BYTES,
	GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS as PROTOCOL_MAX_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS as PROTOCOL_MIN_SEGMENT_SECONDS,
	GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS as PROTOCOL_SOFT_TARGET_SEGMENT_SECONDS
} from "../src/providers/gemini-transcribe-protocol";
import { resolveProviderTranscriptionPolicy } from "../src/providers/transcription-policy";
import { diagnoseTranscriptionProviderSettings } from "../src/providers/provider-diagnostics";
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
	model: GOOGLE_TRANSCRIBE_MODEL,
	language: "auto"
} as const;

test("Google Gemini Transcribe 1 registers as an optional offline provider without changing defaults or analysis IDs", () => {
	assert.equal(GOOGLE_TRANSCRIBE_PROVIDER_ID, "google-transcribe");
	assert.equal(GOOGLE_TRANSCRIBE_DISPLAY_NAME, "Google Gemini Transcribe 1");
	assert.equal(GOOGLE_TRANSCRIBE_BASE_URL, "https://generativelanguage.googleapis.com");
	assert.equal(GOOGLE_TRANSCRIBE_MODEL, "gemini-transcribe-1");
	assert.deepEqual(GOOGLE_TRANSCRIBE_LANGUAGES, ["auto", "zh", "en"]);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES, 100_000_000);
	assert.equal(GOOGLE_TRANSCRIBE_MAX_SEGMENT_SECONDS, 900);
	assert.equal(GOOGLE_TRANSCRIBE_SOFT_TARGET_SEGMENT_SECONDS, 840);
	assert.equal(GOOGLE_TRANSCRIBE_MIN_SEGMENT_SECONDS, 30);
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
	assert.equal(OFFLINE_TRANSCRIPTION_PROVIDER_OPTIONS["google-transcribe"], "Google Gemini Transcribe 1");
	assert.equal(OFFLINE_TRANSCRIPTION_PROVIDER_LABELS["google-transcribe"], "Google Gemini Transcribe 1");
	assert.equal(PROVIDER_LABELS["google-transcribe"], "Google Gemini Transcribe 1");
	assert.equal(getTranscriptionProviderOption("google-transcribe"), "google-transcribe");
	assert.equal(isProviderId("google-transcribe"), true);
	assert.equal(isOfflineTranscriptionProviderId("google-transcribe"), true);
	assert.equal(isGoogleTranscribeProviderId("google-transcribe"), true);
	assert.equal(isGoogleTranscribeProviderId("google-gemini"), false);
	assert.equal(isAnalysisProviderId("google-transcribe"), false);
	assert.equal(isMemoryProviderId("google-transcribe"), false);

	assert.deepEqual(PROVIDER_DEFAULTS["google-transcribe"], {
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: GOOGLE_TRANSCRIBE_MODEL,
		language: "auto"
	});
	assert.deepEqual(
		{ provider: "google-transcribe", ...getOfflineTranscriptionProviderDefaults("google-transcribe") },
		expectedDefaultConfig
	);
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

test("Active config and historical profiles converge forged baseUrl, model, language and strip foreign fields", () => {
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
				model: "wrong-model",
				language: "zh",
				apiKey: "should-not-persist"
			}
		}
	});
	assert.equal(inactiveWithForgedHistory.offlineTranscription.provider, "siliconflow");
	assert.deepEqual(inactiveWithForgedHistory.offlineTranscriptionByProvider["google-transcribe"], {
		provider: "google-transcribe",
		baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
		model: GOOGLE_TRANSCRIBE_MODEL,
		language: "zh"
	});
	assert.doesNotMatch(JSON.stringify(inactiveWithForgedHistory), /should-not-persist|proxy\.example\.test|wrong-model/);

	const legacyTopLevel = normalizeEchoNotesSettings({
		provider: "google-transcribe",
		baseUrl: "https://evil.example.test",
		model: "evil-model",
		language: "en"
	});
	assert.deepEqual(
		legacyTopLevel.offlineTranscription,
		expectedDefaultConfig,
		"Legacy top-level fields must never override Google Transcribe fixed config"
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

test("Switching into and out of google-transcribe preserves languages, other profiles and confirmation/automation preferences", () => {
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
		initial.offlineTranscription.language = "en";
		// Simulate forged mutation in memory before save/reload.
		initial.offlineTranscription.baseUrl = "https://forged.example.test";
		initial.offlineTranscription.model = "forged-model";

		const reloaded = normalizeEchoNotesSettings(JSON.parse(JSON.stringify(initial)));
		assert.deepEqual(reloaded.offlineTranscription, {
			provider: "google-transcribe",
			baseUrl: GOOGLE_TRANSCRIBE_BASE_URL,
			model: GOOGLE_TRANSCRIBE_MODEL,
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
			model: GOOGLE_TRANSCRIBE_MODEL,
			language: "en"
		});
		assert.notEqual(
			reloaded.offlineTranscription,
			reloaded.offlineTranscriptionByProvider["google-transcribe"],
			"Live config must not alias stored profile object"
		);
	}
});

test("Google Transcribe uses a dedicated SecretStorage slot isolated from removed google-gemini and other providers", () => {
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
	// Clearing Google key leaves other providers untouched.
	storage.setSecret(googleSlot, "");
	assert.equal(storage.getSecret(googleSlot), "");
	assert.equal(storage.getSecret(getTranscriptionApiKeySecretId("siliconflow")), "sf-key");
	assert.equal(storage.getSecret(removedGeminiAnalysisSlot), "legacy-google-gemini-analysis-key");
});

test("Google Transcribe capability declaration matches protocol and policy limits, formats decimal 100 MB, and preserves other providers", (t) => {
	const capability = getTranscriptionProviderCapability("google-transcribe", "offline", GOOGLE_TRANSCRIBE_MODEL);
	const policy = resolveProviderTranscriptionPolicy({
		provider: "google-transcribe",
		model: GOOGLE_TRANSCRIBE_MODEL
	});
	assert.equal(capability.maxAudioBytes, null);
	assert.equal(capability.maxInlineRequestBytes, 100_000_000);
	assert.equal(capability.maxInlineRequestBytes, GOOGLE_TRANSCRIBE_MAX_REQUEST_JSON_BYTES);
	assert.equal(capability.maxInlineRequestBytes, PROTOCOL_MAX_REQUEST_JSON_BYTES);
	assert.equal(capability.maxAudioDurationSeconds, 900);
	assert.equal(capability.maxAudioDurationSeconds, PROTOCOL_MAX_SEGMENT_SECONDS);
	assert.equal(capability.maxAudioDurationSeconds, policy.maxSourceDurationSeconds);
	assert.equal(capability.transcriptionPolicy?.targetSegmentSeconds, 840);
	assert.equal(capability.transcriptionPolicy?.targetSegmentSeconds, PROTOCOL_SOFT_TARGET_SEGMENT_SECONDS);
	assert.equal(capability.transcriptionPolicy?.targetSegmentSeconds, policy.targetSegmentSeconds);
	assert.equal(capability.transcriptionPolicy?.minSegmentSeconds, 30);
	assert.equal(capability.transcriptionPolicy?.minSegmentSeconds, PROTOCOL_MIN_SEGMENT_SECONDS);
	assert.equal(capability.transcriptionPolicy?.minSegmentSeconds, policy.minSegmentSeconds);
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
	assert.deepEqual(capability.recommendedModels, [GOOGLE_TRANSCRIBE_MODEL]);

	const summaryLines = getProviderCapabilitySummary(capability);
	assert.equal(summaryLines[0], "单次请求上限：100 MB（含 Base64 的单次 JSON）");
	const summary = summaryLines.join(" | ");
	assert.doesNotMatch(summary, /95(?:\.\d+)?\s*MB/);
	assert.match(summary, /15 分钟/);
	assert.match(summary, /长音频分段：支持/);
	assert.match(summary, /语言参数：支持/);
	assert.match(summary, /时间戳：支持/);
	assert.match(summary, /说话人分离：支持/);

	// Ensure other providers retain their existing binary/MiB capability units untouched.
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

	for (const validKey of ["AIzaSySyntheticTestKey123456", "aq.modern-token_v2", "short", "k-1"]) {
		for (const language of ["auto", "zh", "en"]) {
			const ok = diagnose({ language }, validKey);
			assert.equal(ok.providerLabel, GOOGLE_TRANSCRIBE_DISPLAY_NAME);
			assert.equal(ok.canAttemptTranscription, true, `Valid key ${validKey} and language ${language} must pass`);
			assert.equal(JSON.stringify(ok).includes(validKey), false, "Diagnostics must never echo the API Key");
		}
	}

	const zhResult = diagnose({}, "synthetic-zh-key", { copyLanguage: "zh" });
	const zhText = JSON.stringify(zhResult);
	assert.match(zhText, /美国可用，中国大陆地区暂未开放/);
	assert.match(zhText, /Free Tier/);
	assert.match(zhText, /建议/);
	assert.match(zhText, /人工审阅/);
	assert.match(zhText, /15 分钟/);
	assert.match(zhText, /8 位发言人/);
	assert.match(zhText, /不联网/);

	const enResult = diagnose({}, "synthetic-en-key", { copyLanguage: "en" });
	const enText = JSON.stringify(enResult);
	assert.match(enText, /Available in the US; not currently available in mainland China/);
	assert.match(enText, /Free Tier/);
	assert.match(enText, /recommended/i);
	assert.match(enText, /reviewed by humans/);
	assert.match(enText, /15 minutes/);
	assert.match(enText, /8 speakers/);
	assert.match(enText, /no network calls/i);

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
		{ language: "ja" }
	]) {
		const res = diagnose(badConfig, "synthetic-key");
		assert.equal(res.canAttemptTranscription, false);
		assert.doesNotMatch(JSON.stringify(res), /secret-url-token|synthetic-key/);
	}

	assert.equal(diagnose({}, "synthetic-key", { usage: "realtime" }).canAttemptTranscription, false);
	assert.equal(networkCalls, 0);
});

test("Settings tab and bilingual README disclose regional availability, billing, privacy, portals and limits", () => {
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
	assert.match(settingsTabSource, /建议使用专用 Free Tier API Key/);
	assert.match(settingsTabSource, /Using a dedicated Free Tier API Key is recommended/);
	assert.doesNotMatch(settingsTabSource, /仅符合条件的专用 Free Tier 项目免费|Free only on an eligible dedicated Free Tier project/);
	assert.match(settingsTabSource, /GOOGLE_TRANSCRIBE_API_KEYS_URL/);
	assert.match(settingsTabSource, /GOOGLE_TRANSCRIBE_PROJECTS_URL/);
	assert.match(settingsTabSource, /GOOGLE_TRANSCRIBE_RATE_LIMIT_URL/);
	assert.match(settingsTabSource, /人工审阅/);
	assert.match(settingsTabSource, /reviewed by humans/);
	assert.doesNotMatch(settingsTabSource, /API key/);

	const readmeZh = readFileSync("README.zh-CN.md", "utf8");
	const readmeEn = readFileSync("README.md", "utf8");
	for (const doc of [readmeZh, readmeEn]) {
		assert.match(doc, /Google Gemini Transcribe 1/);
		assert.match(doc, /gemini-transcribe-1/);
		assert.match(doc, /https:\/\/generativelanguage\.googleapis\.com/);
		assert.match(doc, /美国可用，中国大陆地区暂未开放/);
		assert.match(doc, /https:\/\/aistudio\.google\.com\/api-keys/);
		assert.match(doc, /https:\/\/aistudio\.google\.com\/projects/);
		assert.match(doc, /https:\/\/aistudio\.google\.com\/rate-limit/);
		assert.match(doc, /Free Tier/);
		assert.doesNotMatch(doc, /300\s*[×x*]\s*15/);
		assert.doesNotMatch(doc, /仅符合条件的专用 Free Tier 项目免费|eligible dedicated Free Tier project/);
	}
	assert.match(readmeZh, /人工审阅/);
	assert.match(readmeZh, /15 分钟/);
	assert.match(readmeZh, /8 位/);
	assert.match(readmeEn, /Available in the US; not currently available in mainland China/);
	assert.match(readmeEn, /reviewed by humans/);
	assert.match(readmeEn, /15 minutes/);
	assert.match(readmeEn, /8 (?:anonymous )?speakers/);
});
