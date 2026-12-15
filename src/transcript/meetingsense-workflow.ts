import type { App, TFile } from "obsidian";
import type { DiagnosticStore } from "../diagnostics/diagnostic-store";
import { TranscriptionError, type TranscriptionResult } from "../providers/transcription-provider";
import { readMeetingSenseCredential } from "../security/provider-secrets";
import type { EchoNotesSettings } from "../settings/settings";
import type { TaskCenterStore } from "../task-center/task-center-store";
import type { TranscriptService } from "./transcript-service";

type Config = EchoNotesSettings["offlineTranscription"];

/** Capture before any await, including upload confirmation. Do not close over the secret itself. */
export function captureMeetingSenseRequest(
	app: App, audio: TFile, config: Config, current: () => Config, unloading: () => boolean
) {
	const { baseUrl, model, language } = config;
	const revision = readMeetingSenseCredential(app.secretStorage, baseUrl)?.revision;
	const { path, stat: { size, mtime } } = audio;
	const isCurrent = () => {
		const next = current();
		return !unloading() && next.provider === "meetingsense" && next.baseUrl === baseUrl
			&& next.model === model && next.language === language
			&& audio.path === path && audio.stat.size === size && audio.stat.mtime === mtime
			&& app.vault.getAbstractFileByPath(path) === audio
			&& readMeetingSenseCredential(app.secretStorage, baseUrl)?.revision === revision;
	};
	return {
		revision, isCurrent,
		assertCurrent: () => {
			if (!isCurrent()) throw new TranscriptionError("source_changed", "录音、服务地址或个人凭据已变化，请重新核对。");
		}
	};
}

export type MeetingSenseRequest = ReturnType<typeof captureMeetingSenseRequest>;

interface Publication {
	taskId: string;
	sessionId: string;
	request: MeetingSenseRequest;
	tasks: TaskCenterStore;
	diagnostics: DiagnosticStore;
	transcripts: TranscriptService;
	audio: TFile;
	source?: TFile;
	result: TranscriptionResult;
	onSaved: (file: TFile) => Promise<void>;
	persist: () => Promise<void>;
	notify: (message: string) => void;
	unloading: () => boolean;
}

/** End only the publication whose candidate the user explicitly archived in version history. */
export function finishArchivedMeetingSenseSave(tasks: TaskCenterStore, taskId: string, candidateId: string): void {
	const task = tasks.getTask(taskId);
	if (task?.provider !== "meetingsense" || task.meetingSensePhase !== "saving" || task.status !== "paused" ||
		task.retry?.meetingSenseCandidateId !== candidateId) return;
	tasks.updateTask(taskId, {
		status: "cancelled", stage: "已保留当前稿，新稿已存入历史版本", completedAt: Date.now(),
		error: undefined, retry: undefined, recovery: undefined, meetingSensePhase: undefined
	});
}

/** Only a checked publication, never the provider or the audio request, can be retried here. */
export async function publishMeetingSenseTranscript(input: Publication): Promise<TFile | null> {
	const { tasks, taskId, sessionId, request, diagnostics, result, persist, notify, unloading, onSaved } = input;
	const belongs = () => {
		const task = tasks.getTask(taskId);
		return !unloading() && task?.diagnosticSessionId === sessionId && task.status !== "cancelled";
	};
	const guard = () => {
		if (!belongs()) throw new TranscriptionError("source_changed", "转写任务已结束。");
		request.assertCurrent();
	};
	const flush = async () => {
		if (!belongs()) return;
		try { await persist(); }
		catch { notify("任务状态保存失败，请检查可用空间。原录音已保留。"); }
	};
	guard();
	tasks.updateTask(taskId, { stage: "正在保存公司会议稿", meetingSensePhase: "saving", retry: undefined });
	await flush();
	guard();
	let candidateId: string | undefined;
	const publish = await input.transcripts.prepareMeetingSenseSave(input.audio, input.source, result, guard, id => { candidateId = id; });
	const warnings = result.qualityWarnings?.join("；");
	const traceId = result.traceId;
	const save = async (): Promise<TFile | null> => {
		if (!belongs()) return null;
		tasks.updateTask(taskId, { status: "running", stage: "正在保存公司会议稿", error: undefined, retry: undefined });
		const start = Date.now();
		let file: TFile;
		try {
			file = await publish();
		} catch {
			if (!belongs()) return null;
			const canRetry = request.isCurrent();
			const message = canRetry ? "请检查可用空间和原稿。可仅重试保存，原稿有修改时请从历史版本对照。"
				: "录音或配置已变化，未覆盖原稿。请先核对历史版本。";
			tasks.updateTask(taskId, {
				status: canRetry ? "paused" : "failed", stage: "识别已完成，转写稿未保存", error: message, traceId,
				meetingSensePhase: canRetry ? "saving" : undefined,
				retry: canRetry ? { label: "仅重试保存", meetingSenseCandidateId: candidateId, run: async () => { await save(); } } : undefined
			});
			diagnostics.complete(sessionId, "failed", { reason: "publication-failed", traceId });
			notify("MeetingSense 已完成识别。" + message);
			await flush();
			return null;
		}
		if (!belongs()) return null;
		tasks.updateTask(taskId, {
			status: "success", stage: warnings ? "转写完成，请核对发言和时间" : "转写完成",
			outputPath: file.path, completedAt: Date.now(), traceId, error: warnings,
			meetingSensePhase: undefined, retry: undefined, resultUnknown: undefined
		});
		diagnostics.complete(sessionId, "success", { traceId, saveMs: Date.now() - start });
		await flush();
		if (!belongs()) return file;
		try { await onSaved(file); }
		catch { notify("会议稿已保存，请在任务中心核对来源回链。"); }
		if (belongs()) notify(warnings ?? "公司会议稿已保存。未自动发送给分析或记忆服务。");
		return file;
	};
	return save();
}
