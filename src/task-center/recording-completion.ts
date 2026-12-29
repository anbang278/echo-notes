import type { EchoNotesTask } from "./task-center-store";
import type { TranscriptService } from "../transcript/transcript-service";
import { isControlledGoogleTranscribeErrorMessage } from "../providers/transcription-provider";

export type Inspection = Awaited<ReturnType<TranscriptService["inspect"]>>;
export type RunMode = "all" | "transcript" | "minutes";
export interface RecordingState {
	inspection: Inspection;
	task?: EchoNotesTask;
	busy: boolean;
	needsReview: boolean;
}

export function planCompletion(item: RecordingState, mode: RunMode) {
	const { inspection, task, busy, needsReview } = item;
	const valid = inspection.status === "done";
	const templates = inspection.intranet ? [] : Object.entries(inspection.analyses);
	const done = templates.filter(([, status]) => valid && status === "done").length;
	const awaiting = templates.filter(([, status]) => status === "missing" || status === "failed");
	const review = needsReview || inspection.status === "conflict" || inspection.history.some(
		version => version.restorable && (!valid || version.kind === "candidate")
	);
	const blocked = busy || review || !!task?.localTask?.cancelRequested || task?.localTask?.phase === "cleanup-pending";
	const transcribe = !blocked && !valid && mode !== "minutes";
	const minutes = !blocked && mode !== "transcript" && (valid || transcribe) ? awaiting.map(([id]) => id) : [];
	return {
		valid, done, expected: templates.length, complete: valid && done === templates.length,
		review, transcribe, minutes, actionable: transcribe || minutes.length > 0,
		resume: transcribe && Boolean(inspection.hasCheckpoint || task?.localTask || task?.remoteTask)
	};
}

export function recordingTotals(items: readonly RecordingState[]) {
	const counts = { complete: 0, transcripts: 0, done: 0, expected: 0, review: 0, failed: 0 };
	for (const item of items) {
		const plan = planCompletion(item, "all");
		if (plan.complete) counts.complete++;
		if (plan.valid) counts.transcripts++;
		if (plan.review || Object.values(item.inspection.analyses).some(state => state === "unverified" || state === "stale")) counts.review++;
		if (item.task?.status === "failed" || Object.values(item.inspection.analyses).includes("failed")) counts.failed++;
		counts.done += plan.done;
		counts.expected += plan.expected;
	}
	return counts;
}

export function localRecordingDate(value: string): string | undefined {
	const match = /(?:^|\D)(20\d\d)[年._/-]?(\d\d)[月._/-]?(\d\d)(?!\d)/.exec(value);
	if (!match) return;
	const [,y,m,d] = match;
	const date = new Date(+y, +m - 1, +d);
	if (date.getMonth() === +m - 1 && date.getDate() === +d) return [y,m,d].join("-");
}

export function clockTime(seconds: number) {
	const whole = Math.max(0, Math.floor(seconds));
	return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60].map(t => String(t).padStart(2, "0")).join(":");
}

export function savedProgress(task: EchoNotesTask) {
	const stats: string[] = [];
	const total = task.totalSeconds ?? task.localTask?.totalSeconds;
	const seconds = task.processedSeconds ?? task.localTask?.processedSeconds;
	const completed = task.googleFailure?.completedSegments
		?? task.completedSegments
		?? task.localTask?.completedSegments
		?? (task.provider === "google-transcribe" && task.status !== "success" ? undefined : task.currentSegment);
	const segments = task.googleFailure?.totalSegments ?? task.localTask?.totalSegments ?? task.totalSegments;
	if (total && seconds != null) stats.push(Math.min(task.status === "success" ? 100 : 99, Math.round(seconds * 100 / total)) + "%");
	if (total) stats.push("录音 " + clockTime(total));
	if (segments && completed != null && (completed > 0 || task.status === "success")) {
		stats.push("已完成 " + completed + "/" + segments + " 段");
	}
	if (seconds != null) stats.push("已保存 " + clockTime(seconds));
	return stats.join(" · ");
}

export function readableFailure(message: string, analysis = false): string {
	if (!analysis && isControlledGoogleTranscribeErrorMessage(message)) {
		return message;
	}
	if (/\b40[13]\b|unauthori[sz]ed|invalid api[ _-]?key|鉴权失败|认证失败/i.test(message))
		return analysis ? "会议纪要生成失败，请检查 AI 分析服务的密钥和权限。转写正文已保存。" : "转写服务未通过身份验证，请检查转写密钥和权限。";
	if (/\b413\b|payload too large/i.test(message)) return "音频超过服务的大小或时长限制。请使用支持自动分段的服务或切换模型。";
	return message;
}

/** One inference at a time. A rejected job must never poison the next job. */
export class LocalRecordingQueue {
	private tail = Promise.resolve();
	private count = 0;
	get size(): number { return this.count; }
	enqueue<T>(run: () => Promise<T>): Promise<T> {
		this.count++;
		const result = this.tail.then(run).finally(() => { this.count--; });
		this.tail = result.then(() => undefined, () => undefined);
		return result;
	}
}
