import assert from "node:assert/strict";
import { test } from "node:test";
import { createTaskCenterState, markInterruptedTasks, normalizeTaskCenterState, TaskCenterStore, type EchoNotesTask } from "../src/task-center/task-center-store";
import { LocalRecordingQueue, localRecordingDate, planCompletion, savedProgress, readableFailure, recordingTotals, type RecordingState } from "../src/task-center/recording-completion";

test("preserve pending work past the display limit, strip unexpected persisted fields", () => {
	const store = new TaskCenterStore();
	for (let i = 0; i < 110; i++) store.upsertTask({
		id: String(i), kind:"transcription", title:"a", targetPath:"a" + i + ".wav", provider:"local-openai-compatible",
		stage:"wait", status:i < 3 ? "running" : i === 3 ? "paused" : "success", updatedAt:100 + i,
		queuedLocal: i < 2 ? { fingerprint:"1", size:2, mtime:3, force:false } : undefined,
		recovery: { kind:"transcription", audioPath:"a" + i + ".wav" }, templateIds:[]
	});
	const state = createTaskCenterState(store.getTasks());
	assert.equal(state.tasks.length, 104);
	const tasks = markInterruptedTasks(normalizeTaskCenterState(state).tasks);
	assert.equal(tasks.find(t => t.id === "0")?.status, "running");
	assert.deepEqual(tasks.find(t => t.id === "0")?.templateIds, []);
	assert.equal(tasks.find(t => t.id === "2")?.status, "failed");
	store.restoreTasks(tasks);
	store.clearFinishedTasks();
	assert.equal(store.getTasks().length, 4);
	assert.equal(store.getTask("2")?.resultUnknown, true, "Unknown POST must survive clear until the user checks it");
});

test("five tasks remain serial when the third fails", async () => {
	const queue = new LocalRecordingQueue();
	const order: string[] = [];
	const work = [1,2,3,4,5].map(n => queue.enqueue(async () => {
		order.push("start" + n);
		await Promise.resolve();
		if (n === 3) throw new Error("intentional business error");
		order.push("end" + n);
	}));
	assert.equal(queue.size, 5);
	assert.equal((await Promise.allSettled(work)).filter(r => r.status === "rejected").length, 1);
	assert.deepEqual(order, ["start1","end1","start2","end2","start3","start4","end4","start5","end5"]);
	assert.equal(queue.size, 0);
});

test("saved progress, day bounds and readable failures", () => {
	assert.equal(savedProgress({ currentSegment:3, totalSegments:5, totalSeconds:5400, processedSeconds:3600 } as EchoNotesTask),
		"67% · 录音 01:30:00 · 已完成 3/5 段 · 已保存 01:00:00");
	assert.match(readableFailure("HTTP 401",true), /分析服务/);
	assert.match(readableFailure("HTTP 413"), /自动分段/);
	assert.equal(localRecordingDate("会议2026-12-11 15-00"), "2026-12-11");
	assert.equal(localRecordingDate("2026-02-30"), undefined);
});

test("unknown, edited and stale summaries require review, only missing templates enter inference", () => {
	const row: RecordingState = { busy:false, needsReview:false, inspection:{
		file:null, status:"done", history:[], analyses:{ a:"stale", b:"unverified", c:"missing", d:"failed", e:"done" },
		hasCheckpoint:false, warnings:[]
	} };
	assert.deepEqual(planCompletion(row,"all").minutes,["c","d"]);
	assert.equal(planCompletion(row,"transcript").actionable,false);
	assert.equal(planCompletion({...row,busy:true},"all").actionable,false);
	assert.equal(recordingTotals([row]).done,1);
	assert.equal(recordingTotals([row]).complete,0);
	assert.equal(planCompletion({...row,inspection:{...row.inspection,status:"missing"}},"minutes").actionable,false);
});
