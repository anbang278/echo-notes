import assert from "node:assert/strict";
import test from "node:test";
import type { App, RequestUrlResponse, TFile } from "obsidian";
import { requests, resetRequests, queueResponse } from "./fixtures/openai-official-obsidian";
import type { TranscriptionSegment } from "../src/providers/transcription-provider";
import { SiliconFlowTeleSpeechProvider } from "../src/providers/siliconflow-provider";
import { SiliconFlowBilling, SiliconFlowBillingError, checkSiliconFlowUpload, type BillingOptions } from "../src/providers/siliconflow-billing";
import { isSiliconFlowUpgradeModel } from "../src/providers/siliconflow-model-catalog";
import { describeSiliconFlowCost, quoteSiliconFlow, siliconFlowRate, SILICONFLOW_CN, SILICONFLOW_PRICED_IDS } from "../src/providers/siliconflow-pricing";
import { buildTranscriptionUploadPreview } from "../src/security/upload-preview";
import { readMpegDuration } from "../src/audio/bounded-duration";

const paid = Date.parse("2026-12-13T16:00:00Z");
const retirement = Date.parse("2026-12-24T16:00:00Z");
const diarize = "XingChenAGI/XingChenASR-Diarize-V3.0";
const ultra = "XingChenAGI/XingChenASR-V3.2-Ultra";
const standard = "XingChenAGI/XingChenASR-V3.2";
const english = "XingChenAGI/Xing-Audio4.0-ASR-Preview";
const qwen = "Qwen/Qwen3-ASR-1.7B";
const gsr = "XingChenAGI/XingChenGSR-V1.0";
const sense = "FunAudioLLM/SenseVoiceSmall";
const config = { provider: "siliconflow" as const, model: diarize, baseUrl: SILICONFLOW_CN, language: "auto" };
const file = (name: string) => ({ name, path: name, extension: "wav", stat: { mtime: 20, size: 50, ctime: 1 } }) as TFile;
const first = file("one.wav");
const second = file("two.wav");
const session = (options: Partial<BillingOptions> = {}) => new SiliconFlowBilling({
	config, interactive: true, isCurrent: () => true, changeModel: () => {},
	files: [{ file: first }], now: () => paid,
	confirm: async () => ({ accept: true }), ...options
});
function provider(model: string, sleep?: (ms: number) => Promise<void>) {
	return new SiliconFlowTeleSpeechProvider({} as App, { ...config, model }, "isolated", { probeDuration: async () => 90, sleep });
}
const response = (status = 200, text = "ok") => ({ status, headers: {}, text: "", json: { text } }) as RequestUrlResponse;
const input = (billing: SiliconFlowBilling, audioFile = first, role: "primary" | "auxiliary" = "primary") =>
	({ audioFile, preparedAudio: new ArrayBuffer(50), ...billing.input(role) });

test("七款中国站原始计价单位、调价瞬间和下线日", () => {
	assert.deepEqual([...SILICONFLOW_PRICED_IDS].sort(), [diarize, ultra, standard, english, qwen, gsr, sense].sort());
	for (const id of [diarize, ultra, standard]) {
		assert.equal(siliconFlowRate(id, SILICONFLOW_CN, paid - 1)?.microCny, 0);
		assert.equal(siliconFlowRate(id, SILICONFLOW_CN, paid - 1)?.requiresConfirmation, false);
		for (const now of [paid, paid + 1]) {
			assert.equal(siliconFlowRate(id, SILICONFLOW_CN, now)?.microCny, 168);
			assert.equal(siliconFlowRate(id, SILICONFLOW_CN, now)?.requiresConfirmation, true);
		}
	}
	for (const now of [paid - 1, paid, paid + 1]) {
		assert.equal(siliconFlowRate(english, SILICONFLOW_CN, now)?.microCny, 168);
		assert.equal(siliconFlowRate(english, SILICONFLOW_CN, now)?.requiresConfirmation, false);
		assert.equal(siliconFlowRate(qwen, SILICONFLOW_CN, now)?.microCny, 220);
		assert.equal(siliconFlowRate(gsr, SILICONFLOW_CN, now)?.microCny, 0);
		assert.equal(siliconFlowRate(sense, SILICONFLOW_CN, now)?.unit, "characters");
		assert.doesNotMatch(siliconFlowRate(sense, SILICONFLOW_CN, now)!.detail, /小时/);
	}
	assert.equal(isSiliconFlowUpgradeModel(gsr, retirement - 1), true);
	assert.equal(isSiliconFlowUpgradeModel(gsr, retirement), false);
	assert.equal(isSiliconFlowUpgradeModel(standard, paid), false);
	assert.equal(isSiliconFlowUpgradeModel(english, paid), false);
	for (const model of [qwen.toLowerCase(), "TeleAI/TeleSpeechASR", "custom/asr", " " + ultra]) assert.equal(siliconFlowRate(model), undefined);
	for (const baseUrl of ["https://api.siliconflow.cn.other", "https://elsewhere", SILICONFLOW_CN + "/v1", SILICONFLOW_CN + "?v=1", "http://api.siliconflow.cn"]) {
		assert.equal(siliconFlowRate(qwen, baseUrl), undefined);
	}
	assert.equal(describeSiliconFlowCost({ ...config, provider: "other" }), "");
});

test("主辅模型分别报价，未知时长和未知地址不报零价", () => {
	const lines = [{ model: diarize, role: "primary", seconds: 5400 }, { model: qwen, role: "auxiliary", seconds: 5400 }] as const;
	const result = quoteSiliconFlow(SILICONFLOW_CN + "/", [...lines], paid);
	assert.equal(result.total, 2.0952);
	assert.match(result.text, /¥0.9072.*\n.*¥1.188/);
	assert.equal(quoteSiliconFlow(SILICONFLOW_CN, [{ role: "primary", model: ultra }], paid).total, undefined);
	assert.equal(quoteSiliconFlow("https://elsewhere", [...lines], paid).total, undefined);
	assert.equal(quoteSiliconFlow(SILICONFLOW_CN, [{ role: "primary", model: standard, seconds: 7020 }], paid).total, 1.17936);
	const preview = buildTranscriptionUploadPreview({
		...config, auxiliaryModel: qwen, analysisEnabled: false, analysisBaseUrl: "", analysisModel: "", analysisProvider: ""
	}, first);
	assert.match(preview.rows.find((row) => row.label === "模型与计费")!.value, /辅助模型 Qwen.*¥0\.000220/);
});

test("调价后自动、取消和配置变化均拦截真实 POST 入口", async () => {
	resetRequests();
	let current = true;
	let prompts = 0;
	for (const billing of [
		session({ interactive: false, confirm: async () => { throw new Error("自动任务不应弹窗"); } }),
		session({ confirm: async () => { prompts++; return { accept: false }; } }),
		session({ isCurrent: () => current, confirm: async () => { prompts++; current = false; return { accept: true }; } }),
		session({ config: { ...config, model: ultra } }),
		session({ files: [{ file: second }] }),
		session({ config: { ...config, baseUrl: "https://example.test" } })
	]) await assert.rejects(provider(diarize).transcribe(input(billing)), SiliconFlowBillingError);
	assert.equal(prompts, 2);
	assert.equal(requests.length, 0);
	await assert.rejects(provider(gsr).transcribe(input(session({ config: { ...config, model: gsr }, now: () => retirement }))), /已到计划下线日/);
	assert.equal(requests.length, 0);
});

test("跨日重试时只发出调价前那次请求", async () => {
	resetRequests();
	let now = paid - 1;
	const billing = session({ now: () => now, confirm: async () => ({ accept: false }), config: { ...config, model: ultra } });
	queueResponse(response(503));
	await assert.rejects(provider(ultra, async () => { now = paid; }).transcribe(input(billing)), SiliconFlowBillingError);
	assert.equal(requests.length, 1);
});

test("真实分段管线跨过调价时刻，取消不传第二段，续跑只计尚余十分钟", async () => {
	resetRequests();
	let now = paid - 1;
	let saved: TranscriptionSegment[] = [];
	const prompts: string[] = [];
	const billing = (accept: boolean) => session({
		now: () => now, confirm: async ({ text }) => { prompts.push(text); return { accept }; }
	});
	const asr = new SiliconFlowTeleSpeechProvider({} as App, config, "isolated", { probeDuration: async () => 1200 });
	// Stand in for Web Audio only. Both POSTs and the checkpoint pass through the real adaptive pipeline.
	Object.assign(asr, { createLongAudioChunks: async () => [0, 600].map((startSeconds, i) => ({
		index: i + 1, total: 2, startSeconds, endSeconds: startSeconds + 600,
		mimeType: "audio/wav", audioBuffer: new ArrayBuffer(50)
	})) });
	queueResponse(response(200, "第一段"));
	await assert.rejects(asr.transcribe({
		...input(billing(false)),
		onProgress: event => {
			if (event.type === "segment-completed") { saved = event.segments; now = paid; }
		}
	}), SiliconFlowBillingError);
	assert.equal(saved.length, 1);
	assert.equal(requests.length, 1);
	queueResponse(response(200, "第二段"));
	const result = await asr.transcribe({ ...input(billing(true)), resumeSegments: saved });
	assert.deepEqual(result.segments?.map(s => s.text), ["第一段", "第二段"]);
	assert.equal(requests.length, 2);
	assert.equal(prompts.length, 2);
	for (const text of prompts) assert.match(text, /10 分钟，约 ¥0.1008/);
});

test("跨日分段只报价剩余窗口，已完成主角色不重算", async () => {
	resetRequests();
	let now = paid - 1;
	const previews: string[] = [];
	const billing = session({
		now: () => now, config: { ...config, model: qwen }, auxiliaryModel: ultra,
		confirm: async ({ text }) => { previews.push(text); return { accept: false }; }
	});
	queueResponse(response());
	await provider(qwen).transcribe(input(billing));
	now = paid;
	const guard = billing.input("auxiliary").siliconFlowBilling;
	const upload = { model: ultra, baseUrl: SILICONFLOW_CN, file: first, startSeconds: 1200, totalSeconds: 3600 };
	await assert.rejects(guard.authorize(upload), SiliconFlowBillingError);
	assert.equal(previews.length, 1);
	assert.doesNotMatch(previews[0], /主模型|Qwen/);
	assert.match(previews[0], /40 分钟，约 ¥0.4032/);
	assert.equal(requests.length, 1);
});

test("并发只共享已列出的批次，勾选后同价按角色独立，真实请求中模型为纯 ID", async () => {
	resetRequests();
	const saved = new Set<string>();
	let prompts = 0;
	const options: Partial<BillingOptions> = {
		files: [{ file: first, durationSeconds: 90 }, { file: second, durationSeconds: 90 }],
		remember: (key) => { saved.add(key); }, previouslyAccepted: (key) => saved.has(key),
		confirm: async ({ files }) => {
			assert.deepEqual(files, ["one.wav", "two.wav"]);
			prompts++; return { accept: true, remember: true };
		}
	};
	const billing = session(options);
	for (let i = 0; i < 3; i++) queueResponse(response());
	await Promise.all([first, second].map((item) => provider(diarize).transcribe(input(billing, item))));
	await provider(diarize).transcribe(input(session({ ...options, interactive: false })));
	assert.equal(prompts, 1);
	assert.equal(requests.length, 3);
	for (const request of requests) {
		const data = new TextDecoder().decode(request.body as ArrayBuffer);
		assert.ok(data.includes(diarize));
		assert.doesNotMatch(data, /【|¥/);
	}
	await assert.rejects(provider(diarize).transcribe(input(session({ interactive: false }))), SiliconFlowBillingError);
	await assert.rejects(provider(diarize).transcribe(input(session({
		...options, interactive: false, config: { ...config, model: qwen }, auxiliaryModel: diarize
	}), first, "auxiliary")), SiliconFlowBillingError);
	assert.equal(requests.length, 3);
});

test("确认后、实际请求前再次校验变化，无授权或已取消时拒绝上传", async () => {
	let now = paid - 1;
	const guard = session({ now: () => now }).input("primary").siliconFlowBilling;
	const request = { model: diarize, file: first, baseUrl: SILICONFLOW_CN, startSeconds: 0 };
	await guard.authorize(request);
	now++;
	assert.throws(() => checkSiliconFlowUpload(request, guard), SiliconFlowBillingError);
	assert.throws(() => checkSiliconFlowUpload({ ...request, signal: AbortSignal.abort() }, guard));
});

test("MP3 仅使用可核实的 Xing 帧数，读取有界", async () => {
	const raw = new Uint8Array(64);
	raw.set([255, 251, 0, 0]);
	raw.set(new TextEncoder().encode("Xing"), 36);
	raw[43] = 1;
	new DataView(raw.buffer).setUint32(44, 44100);
	let reads = 0;
	const handle = { size: async () => 500_000_000, readRange: async (offset: number, length: number) => {
		reads += length; return raw.slice(offset, offset + length);
	} };
	assert.equal(await readMpegDuration(handle as never), 1152);
	assert.equal(reads, 74);
	raw[43] = 0;
	assert.equal(await readMpegDuration(handle as never), undefined);
});
