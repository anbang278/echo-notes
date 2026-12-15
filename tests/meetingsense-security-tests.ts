import assert from "node:assert/strict";
import test from "node:test";
import { getMeetingSenseBaseUrl, normalizeMeetingSenseBaseUrl, MEETINGSENSE_MODEL } from "../src/security/meetingsense-endpoint";
import { getTranscriptionApiKeySecretId, readMeetingSenseCredential, writeMeetingSenseCredential } from "../src/security/provider-secrets";
import { buildTranscriptionUploadPreview } from "../src/security/upload-preview";
import { shouldSkipAutomationForPrivateNote } from "../src/privacy/note-privacy";

const origin = "https://asr.office.test";
const second = "https://second.office.test:8443";
const base = origin + "/v1";
const env = { ECHO_NOTES_MEETINGSENSE_ORIGINS: origin + ", " + second };
Object.assign(globalThis, { window: { process: { env } } });

test("MeetingSense accepts only an exact, provisioned HTTPS origin and a single v1 path", () => {
	for (const value of [origin, base, base + "/", origin + "/", "  https://ASR.OFFICE.test:443/v1  "]) {
		assert.equal(getMeetingSenseBaseUrl(value), base);
	}
	assert.equal(getMeetingSenseBaseUrl(second), second + "/v1");
	for (const value of [
		"", "https://user@" + origin.slice(8), "https://@asr.office.test", "http://asr.office.test",
		base + "?", base + "#", origin + "/v1?token=a", origin + "/v1/#k", origin + ":8443/v1",
		base + "/..", base + "/v1", origin + "/api/../v1", origin + "/%2e/v1",
		origin + "//v1", origin + ".invalid", origin + ".", origin + "\\v1", "https://asr.office.\ntest",
		"https://%61sr.office.test/v1", "https://10.0.0.1", "https://127.0.0.1", "https://localhost", "https://[::1]"
	]) assert.equal(getMeetingSenseBaseUrl(value), undefined, value);
	const before = env.ECHO_NOTES_MEETINGSENSE_ORIGINS;
	try {
		for (const value of ["", origin + "/api", "*.office.test", "http://asr.office.test", origin + "/v1"]) {
			env.ECHO_NOTES_MEETINGSENSE_ORIGINS = value;
			assert.equal(getMeetingSenseBaseUrl(base), undefined);
		}
	} finally { env.ECHO_NOTES_MEETINGSENSE_ORIGINS = before; }
	assert.equal(normalizeMeetingSenseBaseUrl("https://other.test/v1"), "https://other.test/v1");
});

test("MeetingSense credentials are atomically bound to one origin and revision; no global or cloud fallback", () => {
	const values = new Map<string, string>([
		[getTranscriptionApiKeySecretId("siliconflow"), "cloud-fixture"],
		[getTranscriptionApiKeySecretId("meetingsense"), "unbound-fixture"]
	]);
	const store = { getSecret: (id: string) => values.get(id) ?? null, setSecret: (id: string, value: string) => { values.set(id, value); } };
	assert.equal(readMeetingSenseCredential(store, base), undefined);
	assert.throws(() => writeMeetingSenseCredential(store, "https://other.test", "test"));
	assert.throws(() => writeMeetingSenseCredential(store, origin, "invalid:key"));
	writeMeetingSenseCredential(store, origin, "fixture-A");
	const first = readMeetingSenseCredential(store, base)!;
	assert.equal(first.apiKey, "fixture-A");
	assert.equal(readMeetingSenseCredential(store, second), undefined);
	writeMeetingSenseCredential(store, base, "fixture-B");
	assert.notEqual(readMeetingSenseCredential(store, base)?.revision, first.revision);
	writeMeetingSenseCredential(store, second, "fixture-C");
	writeMeetingSenseCredential(store, base, "");
	assert.equal(readMeetingSenseCredential(store, second)?.apiKey, "fixture-C");
	assert.equal(readMeetingSenseCredential(store, origin), undefined);
	writeMeetingSenseCredential(store, second, "");
	assert.equal(readMeetingSenseCredential(store, second), undefined);
	assert.equal(values.get(getTranscriptionApiKeySecretId("siliconflow")), "cloud-fixture");
});

test("intranet preview identifies data sent to Windows and never suggests a second AI upload", () => {
	const preview = buildTranscriptionUploadPreview({
		provider: "meetingsense", baseUrl: base, model: MEETINGSENSE_MODEL, language: "auto",
		analysisEnabled: true, analysisBaseUrl: "http://cloud.test", analysisModel: "cloud-model", analysisProvider: "cloud"
	}, { name: "client.m4a", path: "private/client.m4a", stat: { size: 1024 } });
	const info = JSON.stringify(preview);
	for (const item of [base, "Windows", "自动", "1 KB", MEETINGSENSE_MODEL]) assert.ok(info.includes(item), item);
	assert.doesNotMatch(info, /cloud|private\//);
});

test("privacy flags remain effective across line endings and other false flags", () => {
	assert.ok(shouldSkipAutomationForPrivateNote("---\n'echo_notes_private': true # personal\n---\n"));
	assert.ok(shouldSkipAutomationForPrivateNote("---\ntags: [echo-notes-private] # personal\n---\n"));
	assert.ok(shouldSkipAutomationForPrivateNote("---\ntags: # privacy tags\n  - echo-notes-private\n---\n"));
	assert.ok(shouldSkipAutomationForPrivateNote("---\r\necho_notes_private: true\r\n---\r\n"));
	assert.ok(shouldSkipAutomationForPrivateNote("---\necho_notes_disable_automation: false\necho_notes_private: true\n---\n"));
});

import { markInterruptedTasks, normalizeTaskCenterState } from "../src/task-center/task-center-store";
import { isMeetingSenseTranscript } from "../src/privacy/meetingsense";

test("interruption differentiates checking, upload uncertainty and pending local save", () => {
	const tasks = ["checking", "submitting", "saving"].map((phase, i) => ({
		id: "meeting-" + i, provider: "meetingsense", kind: "transcription", status: "running", stage: "进行中",
		targetPath: "a.wav", title: "meeting", createdAt: 123, updatedAt: 123, meetingSensePhase: phase
	}));
	const [checking, submitted, saving] = markInterruptedTasks(normalizeTaskCenterState({ schemaVersion: 2, tasks }).tasks);
	assert.equal(checking.resultUnknown, undefined);
	assert.match(checking.stage, /未上传/);
	assert.equal(submitted.resultUnknown, true);
	assert.match(submitted.stage, /结果未知/);
	assert.match(saving.stage, /保存/);
	assert.equal(saving.status, "failed");
	assert.ok(isMeetingSenseTranscript('---\nprovider: "meetingsense"\n---\n'));
	assert.ok(isMeetingSenseTranscript("---\nprovider: 'meetingsense'\nprovider: 'cloud'\n---\n"));
	assert.ok(isMeetingSenseTranscript("---\nprovider: 'meetingsense' # company\n---\n"));
	assert.ok(isMeetingSenseTranscript("---\n'provider' : meetingsense\n---\n"));
	assert.ok(isMeetingSenseTranscript("---\nmodel: sensevoice-meeting\n---\n"));
	assert.ok(!isMeetingSenseTranscript("---\nprovider: local-openai-compatible\nmodel: sensevoice-meeting\n---\n"));
	assert.ok(!isMeetingSenseTranscript("---\nprovider: 'cloud'\n---\n正文中的 meetingsense"));
});
