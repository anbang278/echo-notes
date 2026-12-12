/** Isolated real HTTP client. stdin carries only an ephemeral test credential. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LocalOpenAICompatibleProvider } from "../../../src/providers/local-openai-compatible-provider";
import { MOSS_MODEL } from "../../../src/providers/local-mlx-result";
import { parseLocalTask } from "../../../src/providers/local-task-lifecycle";
import { renderTranscriptTemplate } from "../../../src/transcript/transcript-template";
import type { LocalTranscriptionTaskResume } from "../../../src/providers/transcription-provider";
import type { App, TFile } from "obsidian";

const [folder, phase] = process.argv.slice(2);
Object.assign(globalThis, {window: {require: createRequire(import.meta.url), setTimeout, clearTimeout}});
const app = { vault: {adapter: {getFullPath: (p: string) => path.join(folder, p), getBasePath: () => folder}},
	fileManager: { generateMarkdownLink: (f: TFile) => "[[" + f.path + "]]" } } as unknown as App;
const provider = new LocalOpenAICompatibleProvider(app, {
	provider: "local-openai-compatible", model: MOSS_MODEL, baseUrl: "http://127.0.0.1:18083/v1", language: "auto"
}, readFileSync(0, "utf8"));
const checkpoint = path.join(folder, "checkpoint.json");
const track = (name: string) => {
	const stat = statSync(path.join(folder, name));
	return { name, path: name, basename: name.split(".")[0], extension: name.split(".")[1],
		stat: { size: stat.size, ctime: stat.ctimeMs, mtime: stat.mtimeMs } } as TFile;
};
const previous = phase === "resume" ? parseLocalTask(JSON.parse(readFileSync(checkpoint, "utf8"))) : undefined;
if (phase === "resume") assert.equal(previous?.completedSegments, 3);
let latest: LocalTranscriptionTaskResume | undefined;
const pending = provider.transcribe({ audioFile: track("long.wav"), resumeLocalTask: previous,
	onLocalCheckpoint(task) { latest = task; writeFileSync(checkpoint, JSON.stringify(task)); } });
if (phase === "first") {
	await assert.rejects(pending, /本段未识别到完整语音/);
	assert.equal(latest?.phase, "failed");
	assert.equal(latest?.completedSegments, 3);
	assert.equal(latest?.totalSegments, 6);
	console.log("PASS: failure at 4/6, three durable windows");
} else {
	const result = await pending;
	assert.notEqual(latest?.instanceId, previous?.instanceId);
	assert.notEqual(latest?.jobId, previous?.jobId);
	assert.equal(latest?.totalSeconds, 7200);
	assert.equal(latest?.completedSegments, 6);
	const markdown = renderTranscriptTemplate({ app, audioFile: track("long.wav"), result,
		transcriptPath: "long.transcript.md", copyLanguage: "zh-CN" });
	assert.match(markdown, /status: done/);
	assert.match(markdown, /speech 1 /);
	assert.match(markdown, /speech 6 /);
	writeFileSync(path.join(folder, "long.transcript.md"), markdown);
	assert.equal((await provider.acknowledgeLocalResult(result.localTask!)).confirmed, true);
	for (let i = 0; i < 5; i++) {
		const sample = await provider.transcribe({audioFile: track("small.m4a")});
		assert.equal(sample.localTask?.completedSegments, 1);
		assert.equal((await provider.acknowledgeLocalResult(sample.localTask!)).confirmed, true);
	}
	console.log("PASS: resume 3/6, one Markdown, five additional M4A requests and six save acknowledgements");
}
