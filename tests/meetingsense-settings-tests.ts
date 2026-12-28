import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_SETTINGS,
	OFFLINE_TRANSCRIPTION_PROVIDER_LABELS,
	OFFLINE_TRANSCRIPTION_PROVIDER_OPTIONS,
	getLocalModelOption,
	getOfflineTranscriptionProviderDefaults,
	getTranscriptionProviderOption,
	isOfflineTranscriptionProviderId,
	normalizeEchoNotesSettings,
	switchOfflineTranscriptionProvider,
	validateLocalOpenAIBaseUrl,
	type TranscriptionConfig
} from "../src/settings/settings";
import { getProviderCapabilitySummary, getTranscriptionProviderCapability } from "../src/providers/provider-capabilities";
import { diagnoseTranscriptionProviderSettings } from "../src/providers/provider-diagnostics";
import { isRetryablePolicyStatus, resolveProviderTranscriptionPolicy, shouldPreChunkTranscription, shouldSplitPolicyError } from "../src/providers/transcription-policy";

const origin = "https://meeting.corp.test:9443";
const expected = { provider: "meetingsense", model: "sensevoice-meeting", language: "zh", baseUrl: "" } as const;
const configured = { ...expected, baseUrl: origin + "/v1" };

test("The offline services include Google Gemini Transcribe 1 and keep SenseVoice under Local models without changing routing", () => {
	assert.deepEqual(Object.keys(OFFLINE_TRANSCRIPTION_PROVIDER_OPTIONS), [
		"aliyun-bailian", "siliconflow", "mosi", "google-transcribe", "ollama", "lm-studio", "local-openai-compatible"
	]);
	const upgraded = normalizeEchoNotesSettings({ offlineTranscription: configured });
	assert.equal(getTranscriptionProviderOption(upgraded.offlineTranscription.provider), "local-openai-compatible");
	assert.equal(getLocalModelOption(upgraded.offlineTranscription), "sensevoice-meeting");
	assert.deepEqual(upgraded.offlineTranscription, configured);
	assert.equal(upgraded.lastLocalTranscriptionProvider, "meetingsense");
	switchOfflineTranscriptionProvider(upgraded, "lm-studio");
	const reopened = normalizeEchoNotesSettings(JSON.parse(JSON.stringify(upgraded)));
	assert.equal(reopened.lastLocalTranscriptionProvider, "meetingsense");
	switchOfflineTranscriptionProvider(reopened, reopened.lastLocalTranscriptionProvider);
	assert.deepEqual(reopened.offlineTranscription, configured);
	switchOfflineTranscriptionProvider(reopened, "local-openai-compatible");
	assert.equal(reopened.lastLocalTranscriptionProvider, "local-openai-compatible");
	assert.equal(reopened.offlineTranscription.baseUrl, "http://127.0.0.1:18080/v1");
	assert.equal(getLocalModelOption(reopened.offlineTranscription), "mlx-community/Qwen3-ASR-0.6B-8bit");
	assert.deepEqual(reopened.offlineTranscriptionByProvider.meetingsense, configured);
});

test("A custom loopback model with the same ID cannot opt in to the intranet", () => {
	const local = { provider: "local-openai-compatible", model: "sensevoice-meeting", language: "en", baseUrl: "http://localhost:18999/v1" };
	const saved = normalizeEchoNotesSettings({
		offlineTranscription: local, offlineTranscriptionByProvider: { meetingsense: configured },
		lastLocalTranscriptionProvider: "meetingsense"
	});
	assert.equal(getLocalModelOption(saved.offlineTranscription), "__custom__");
	assert.equal(saved.lastLocalTranscriptionProvider, local.provider);
	switchOfflineTranscriptionProvider(saved, "siliconflow");
	const reloaded = normalizeEchoNotesSettings(saved);
	switchOfflineTranscriptionProvider(reloaded, reloaded.lastLocalTranscriptionProvider);
	assert.equal(reloaded.offlineTranscription.baseUrl, local.baseUrl);
	assert.equal(reloaded.offlineTranscription.provider, local.provider);
	assert.equal(reloaded.offlineTranscription.language, local.language);
	assert.equal(getLocalModelOption(reloaded.offlineTranscription), "__custom__");
	for (const raw of [
		{ lastLocalTranscriptionProvider: "meetingsense" },
		{ lastLocalTranscriptionProvider: "invalid", offlineTranscriptionByProvider: { meetingsense: configured } },
		{ offlineTranscriptionByProvider: { meetingsense: configured } }
	]) {
		assert.equal(normalizeEchoNotesSettings(raw).lastLocalTranscriptionProvider, local.provider);
	}
});

test("MeetingSense is opt-in and switching providers preserves previously selected 0.6 settings", () => {
	assert.equal(isOfflineTranscriptionProviderId("meetingsense"), true);
	assert.equal(OFFLINE_TRANSCRIPTION_PROVIDER_LABELS.meetingsense, "MeetingSense（公司内网）");
	assert.deepEqual({ provider: "meetingsense", ...getOfflineTranscriptionProviderDefaults("meetingsense") }, expected);
	assert.equal(normalizeEchoNotesSettings(undefined).offlineTranscription.provider, DEFAULT_SETTINGS.offlineTranscription.provider);
	for (const provider of ["aliyun-bailian", "siliconflow", "google-transcribe", "local-openai-compatible", "mosi", "lm-studio", "ollama"] as const) {
		const original = normalizeEchoNotesSettings({
			offlineTranscription: { provider, ...getOfflineTranscriptionProviderDefaults(provider) },
			dualModelProofreading: { enabled: true }
		});
		const beforeSwitch = structuredClone(original.offlineTranscription);
		assert.equal(original.offlineTranscriptionByProvider.meetingsense, undefined);
		switchOfflineTranscriptionProvider(original, "meetingsense");
		assert.deepEqual({ ...original.offlineTranscription }, expected);
		original.offlineTranscription.language = "auto";
		original.offlineTranscription.baseUrl = origin + "/";
		const restored = normalizeEchoNotesSettings(JSON.parse(JSON.stringify(original)));
		switchOfflineTranscriptionProvider(restored, provider);
		assert.deepEqual(restored.offlineTranscription, beforeSwitch);
		switchOfflineTranscriptionProvider(restored, "meetingsense");
		assert.deepEqual(restored.offlineTranscription, { ...configured, language: "auto" });
		assert.notEqual(restored.offlineTranscription, restored.offlineTranscriptionByProvider.meetingsense);
		assert.equal(restored.dualModelProofreading.enabled, true, "Switching should not change another provider's preferences");
	}
});

test("MeetingSense profile drops foreign enhancements, credentials, invalid URLs and stale model options", () => {
	for (const baseUrl of [null, "http://meeting.corp.test", "https://u:p@meeting.corp.test", origin + "/v1?key=nested", origin + "/v1#s", origin + "/../v1"]) {
		const settings = normalizeEchoNotesSettings({
			offlineTranscription: {
				...configured, baseUrl, model: "cloud-model", language: "en", apiKey: "nested",
				localEnhancement: { hotwordEnhancementEnabled: true }, aliyunFiletrans: { speakerCount: 3 }
			},
			offlineTranscriptionByProvider: { meetingsense: { ...configured, apiKey: "nested" } }
		});
		assert.deepEqual(settings.offlineTranscription, expected);
		assert.deepEqual(settings.offlineTranscriptionByProvider.meetingsense, expected);
		assert.doesNotMatch(JSON.stringify(settings.offlineTranscriptionByProvider), /nested|apiKey|speakerCount/);
	}
	const legacy = normalizeEchoNotesSettings({ provider: "meetingsense", baseUrl: origin, language: "auto" });
	assert.deepEqual(legacy.offlineTranscription, expected, "Never take a URL from legacy global settings");
	assert.ok(validateLocalOpenAIBaseUrl(origin));
});

test("MeetingSense diagnosis uses only local configuration and requires an approved machine origin and personal key", (t) => {
	const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	t.after(() => {
		if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow);
		else Reflect.deleteProperty(globalThis, "window");
	});
	let networkCalls = 0;
	const unexpected = () => { networkCalls++; throw new Error("No network in diagnostics"); };
	const env: Record<string, string> = {};
	Object.defineProperty(globalThis, "window", { configurable: true, value: { process: { env }, require: unexpected, fetch: unexpected } });
	const key = "synthetic-personal";
	const diagnose = (changes: Partial<TranscriptionConfig> = {}) => diagnoseTranscriptionProviderSettings({ ...configured, ...changes }, key);
	assert.equal(diagnose().canAttemptTranscription, false, "No managed policy");
	env.ECHO_NOTES_MEETINGSENSE_ORIGINS = origin;
	assert.equal(diagnose().canAttemptTranscription, true);
	assert.equal(diagnose({ language: "auto" }).canAttemptTranscription, true);
	for (const changes of [
		{ language: "yue" }, { model: "wrong" }, { baseUrl: "" }, { baseUrl: origin + "/v1/models" },
		{ baseUrl: "https://meeting.corp.test.evil.test:9443" }, { baseUrl: "https://meeting.corp.test" },
		{ baseUrl: "http://meeting.corp.test:9443" }, { baseUrl: origin + "/v1?key=secret-in-url" }
	]) {
		const result = diagnose(changes);
		assert.equal(result.canAttemptTranscription, false);
		assert.doesNotMatch(JSON.stringify(result), /synthetic-personal|secret-in-url|meeting\.corp\.test/);
	}
	for (const options of [{ isMobile: true }, { isFileSystemVault: false }, { usage: "realtime" as const }]) {
		assert.equal(diagnoseTranscriptionProviderSettings(configured, key, options).canAttemptTranscription, false);
	}
	for (const invalidKey of ["", " ", "invalid key", "invalid\r\nkey", "invalid密钥", "invalid:key", "bad=token", "bad,token", "bad#token"]) {
		const result = diagnoseTranscriptionProviderSettings(configured, invalidKey, { copyLanguage: "en" });
		assert.equal(result.providerLabel, "MeetingSense (company intranet)");
		assert.equal(result.canAttemptTranscription, false);
		if (invalidKey.trim()) assert.equal(JSON.stringify(result).includes(JSON.stringify(invalidKey)), false);
		assert.doesNotMatch(JSON.stringify(result), /meeting\.corp\.test/);
	}
	assert.equal(networkCalls, 0);
});

test("Streaming is a single synchronous meeting with no segmentation, retries or enhancement policy", () => {
	const capability = getTranscriptionProviderCapability("meetingsense", "offline", expected.model);
	assert.deepEqual(capability.recommendedModels, [expected.model]);
	assert.equal(capability.supportsStreamingUpload, true);
	assert.equal(capability.maxRequestBodyBytes, 512 * 1024 * 1024);
	assert.equal(capability.maxAudioBytes, null);
	assert.equal(capability.supportsStreaming, false);
	assert.equal(capability.supportsChunking, false);
	assert.equal(capability.supportsSpeakerDiarization, true);
	assert.equal(capability.supportsTimestamp, true);
	assert.equal(capability.supportsLanguage, true);
	assert.ok(!capability.supportsAsyncTasks && !capability.supportsNativeHotwords && !capability.supportsContextEnhancement);
	assert.equal(capability.maxAudioDurationSeconds, 7200);
	const details = getProviderCapabilitySummary(capability).join(" ");
	assert.match(details, /512 MiB/);
	assert.doesNotMatch(details, /本地服务|25 MiB/);
	const policy = resolveProviderTranscriptionPolicy(expected);
	assert.equal(policy.maxSourceDurationSeconds, 7200);
	assert.equal(shouldPreChunkTranscription({ policy, sourceBytes: 26 * 1024 * 1024, durationSeconds: 3600 }), false);
	for (const status of [401, 413, 422, 429, 500, 503]) {
		assert.equal(isRetryablePolicyStatus(policy, status), false);
		assert.equal(shouldSplitPolicyError(policy, status), false);
	}
});
