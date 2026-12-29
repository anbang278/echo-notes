import test from "node:test";
import assert from "node:assert/strict";
import { MockDomElement } from "obsidian";
import type { DiagnosticSession } from "../src/diagnostics/diagnostic-types";
import {
	GOOGLE_TRANSCRIBE_35_MODEL_ID,
	GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
	GOOGLE_TRANSCRIBE_PROVIDER_ID
} from "../src/providers/gemini-model-catalog";
import {
	formatGoogleTranscribeControlledErrorMessage,
	formatGoogleTranscribeQualityWarning,
	formatGoogleTranscribeQualityWarnings,
	GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
	isControlledGoogleTranscribeErrorMessage,
	mergeGoogleTranscribeQualitySummaries,
	normalizeGoogleTranscribeBlockReason,
	normalizeGoogleTranscribeFinishReason,
	sanitizeGoogleTranscribeErrorDetails,
	sanitizeGoogleTranscribeQualitySummary,
	type GoogleTranscribeErrorDetails,
	type GoogleTranscribeQualityWarningCode
} from "../src/providers/gemini-transcribe-errors";
import {
	formatGoogleTaskTechnicalDetails,
	formatTaskDetailsForClipboard,
	getTaskFailureGuidance,
	getTaskNextStep,
	resolveGoogleTaskFailureDetails
} from "../src/task-center/task-center-copy";
import {
	createTaskCenterState,
	createTaskId,
	normalizeTaskCenterState,
	type EchoNotesTask
} from "../src/task-center/task-center-store";
import { EchoNotesTaskCenterView } from "../src/task-center/task-center-view";
import type EchoNotesPlugin from "../src/main";
import type { CopyLanguage } from "../src/settings/settings";

function renderTaskCardDom(
	tasks: EchoNotesTask[],
	copyLanguage: CopyLanguage,
	options?: { getDiagnosticSessionById?: (id: string | undefined) => DiagnosticSession | undefined }
): MockDomElement {
	const mockPlugin = {
		settings: { copyLanguage },
		getTaskCenterTasks: () => tasks,
		getDiagnosticSessionById: (id: string | undefined) => options?.getDiagnosticSessionById?.(id),
		clearFinishedTaskCenterTasks: () => undefined,
		openTaskCenterTask: async () => undefined,
		openDiagnosticExport: () => undefined,
		retryTaskCenterTask: async () => true,
		subscribeTaskCenter: () => () => undefined,
		subscribeGettingStarted: () => () => undefined,
		getGettingStartedGuideSnapshot: () => ({
			state: { status: "completed" }
		}),
		getGettingStartedGuideActions: () => ({})
	} as unknown as EchoNotesPlugin;

	const view = new EchoNotesTaskCenterView({} as never, mockPlugin);
	const root = new MockDomElement("div");
	(view as unknown as { contentEl: MockDomElement }).contentEl = root;
	(view as unknown as { render(): void }).render();
	return root;
}

test("红测 1：受控响应异常细分子码、受控枚举脱敏与经确认 HTTP 状态展示条件", () => {
	const fineCases: Array<{
		failureKind: string;
		httpStatus?: number;
		extra?: Record<string, unknown>;
		zhExpect: RegExp;
		enExpect: RegExp;
		detailExpect: RegExp;
	}> = [
		{
			failureKind: "response_truncated",
			httpStatus: 200,
			extra: { finishReason: "MAX_TOKENS" },
			zhExpect: /截断/,
			enExpect: /truncat/i,
			detailExpect: /MAX_TOKENS/
		},
		{
			failureKind: "response_blocked",
			httpStatus: 200,
			extra: { blockReason: "SAFETY" },
			zhExpect: /阻断|屏蔽/,
			enExpect: /block/i,
			detailExpect: /SAFETY/
		},
		{
			failureKind: "response_incomplete",
			httpStatus: 200,
			extra: { finishReason: "OTHER" },
			zhExpect: /未正常结束|未完成|非 STOP/,
			enExpect: /did not finish|incomplete|non-STOP/i,
			detailExpect: /OTHER/
		},
		{
			failureKind: "response_empty",
			httpStatus: 200,
			zhExpect: /无可靠正文|空转写|正文为空/,
			enExpect: /empty|no reliable transcript/i,
			detailExpect: /response_empty/
		},
		{
			failureKind: "response_structure_invalid",
			httpStatus: 200,
			extra: { candidateCount: 2 },
			zhExpect: /结构|候选/,
			enExpect: /structure|candidate/i,
			detailExpect: /2/
		},
		{
			failureKind: "response_json_invalid",
			httpStatus: 200,
			zhExpect: /JSON/i,
			enExpect: /JSON/i,
			detailExpect: /response_json_invalid/
		}
	];

	for (const item of fineCases) {
		const rawPayload: Record<string, unknown> = {
			failureKind: item.failureKind,
			httpStatus: item.httpStatus,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			audioDurationSeconds: 1213.637,
			segmentDurationSeconds: 308.3,
			segmentStartSeconds: 292.9,
			segmentEndSeconds: 601.2,
			segmentIndex: 2,
			totalSegments: 4,
			completedSegments: 1,
			retryAttempts: 0,
			maxRetryAttempts: GOOGLE_TRANSCRIBE_MAX_503_RETRIES,
			retryConsentGranted: false,
			diagnosticSessionId: "diag-fine-1",
			...(item.extra ?? {})
		};

		const sanitized = sanitizeGoogleTranscribeErrorDetails(rawPayload);
		assert.ok(sanitized, `必须接受受控细分子码 ${item.failureKind}`);
		assert.equal(sanitized.failureKind, item.failureKind);
		assert.equal(sanitized.httpStatus, 200);

		const zhMsg = formatGoogleTranscribeControlledErrorMessage("invalid_response", sanitized, "zh");
		const enMsg = formatGoogleTranscribeControlledErrorMessage("invalid_response", sanitized, "en");
		assert.equal(isControlledGoogleTranscribeErrorMessage(zhMsg), true, `中文受控错误应通过校验：${zhMsg}`);
		assert.equal(isControlledGoogleTranscribeErrorMessage(enMsg), true, `英文受控错误应通过校验：${enMsg}`);
		assert.match(zhMsg, item.zhExpect);
		assert.match(zhMsg, /HTTP 200/);
		assert.match(zhMsg, /2\/4/);
		assert.match(zhMsg, /1\/4/);
		assert.match(enMsg, item.enExpect);
		assert.match(enMsg, /HTTP 200/);
		assert.match(enMsg, /2\/4/);
		assert.match(enMsg, /1\/4/);
		assert.doesNotMatch(enMsg, /[\u4e00-\u9fff]/, `英文错误不得残留中文：${enMsg}`);

		const task: EchoNotesTask = {
			id: createTaskId("transcription", `audio/${item.failureKind}.m4a`),
			kind: "transcription",
			title: `${item.failureKind}.m4a`,
			status: "failed",
			stage: "转写失败",
			provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			targetPath: `audio/${item.failureKind}.m4a`,
			currentSegment: 2,
			totalSegments: 4,
			completedSegments: 1,
			totalSeconds: 1213.637,
			diagnosticSessionId: "diag-fine-1",
			googleFailure: sanitized,
			error: zhMsg,
			retry: { label: "重试转写", run: () => undefined },
			createdAt: 1000,
			updatedAt: 2000,
			completedAt: 2000
		};

		const zhGuidance = getTaskFailureGuidance("transcription", zhMsg, { task, copyLanguage: "zh" });
		const enGuidance = getTaskFailureGuidance("transcription", zhMsg, { task, copyLanguage: "en" });
		const zhDetails = formatGoogleTaskTechnicalDetails(task, undefined, "zh");
		const enDetails = formatGoogleTaskTechnicalDetails(task, undefined, "en");

		assert.match(zhGuidance.causedBy, item.zhExpect);
		assert.match(zhGuidance.causedBy, /HTTP 200/);
		assert.match(zhGuidance.causedBy, /2\/4/);
		assert.match(zhGuidance.causedBy, /1\/4/);
		assert.match(enGuidance.causedBy, item.enExpect);
		assert.match(enGuidance.causedBy, /HTTP 200/);
		assert.doesNotMatch(
			`${enGuidance.causedBy}\n${enGuidance.nextStep}\n${enDetails}`,
			/[\u4e00-\u9fff]/,
			`英文任务卡引导与技术详情不得残留中文（${item.failureKind}）`
		);
		assert.match(zhDetails, item.detailExpect);
		assert.match(enDetails, item.detailExpect);
		assert.match(zhDetails, /HTTP 200/);
		assert.match(enDetails, /HTTP 200/);
	}

	// 未知非受控字符串必须归一为 UNKNOWN，严禁回显原始服务端文本或凭据
	const sanitizedUnknown = sanitizeGoogleTranscribeErrorDetails({
		failureKind: "response_blocked",
		blockReason: "RAW_UPSTREAM_POLICY_AIzaSyLeakedSecret123",
		finishReason: "CUSTOM_SERVER_REASON_DO_NOT_ECHO",
		candidateCount: -3,
		completedSegments: 1,
		retryAttempts: 0,
		maxRetryAttempts: 2,
		retryConsentGranted: false
	}) as unknown as Record<string, unknown> | undefined;
	assert.ok(sanitizedUnknown, "含未知枚举值的受控错误结构应被安全归一化而非泄露原串");
	assert.equal(sanitizedUnknown.blockReason, "UNKNOWN");
	assert.equal(sanitizedUnknown.finishReason, "UNKNOWN");
	assert.equal(sanitizedUnknown.candidateCount, undefined);
	assert.doesNotMatch(JSON.stringify(sanitizedUnknown), /AIzaSy|CUSTOM_SERVER_REASON|RAW_UPSTREAM/);

	// 未提供经确认 httpStatus 时绝不显示或臆造 HTTP 200
	const noHttpStatus = sanitizeGoogleTranscribeErrorDetails({
		failureKind: "response_truncated",
		finishReason: "MAX_TOKENS",
		segmentIndex: 2,
		totalSegments: 4,
		completedSegments: 1,
		retryAttempts: 0,
		maxRetryAttempts: 2,
		retryConsentGranted: false
	});
	assert.ok(noHttpStatus);
	assert.equal(noHttpStatus.httpStatus, undefined);
	const noStatusMsgZh = formatGoogleTranscribeControlledErrorMessage("invalid_response", noHttpStatus, "zh");
	const noStatusMsgEn = formatGoogleTranscribeControlledErrorMessage("invalid_response", noHttpStatus, "en");
	assert.doesNotMatch(noStatusMsgZh, /HTTP \d{3}/);
	assert.doesNotMatch(noStatusMsgEn, /HTTP \d{3}/);
	const noStatusTask: EchoNotesTask = {
		id: createTaskId("transcription", "audio/no-http.m4a"),
		kind: "transcription",
		title: "no-http.m4a",
		status: "failed",
		stage: "转写失败",
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		targetPath: "audio/no-http.m4a",
		currentSegment: 2,
		totalSegments: 4,
		completedSegments: 1,
		googleFailure: noHttpStatus,
		error: noStatusMsgZh,
		createdAt: 1000,
		updatedAt: 2000,
		completedAt: 2000
	};
	assert.doesNotMatch(formatGoogleTaskTechnicalDetails(noStatusTask, undefined, "zh"), /HTTP \d{3}/);
	assert.doesNotMatch(formatGoogleTaskTechnicalDetails(noStatusTask, undefined, "en"), /HTTP \d{3}/);
});

test("红测 2：历史 0.6.6 遗留 invalid_response（无细分原因、无确认 HTTP 状态）如实提示、绝不臆测", () => {
	const legacyDetails: GoogleTranscribeErrorDetails = {
		failureKind: "invalid_response",
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		audioDurationSeconds: 1213.637,
		segmentDurationSeconds: 308.3,
		segmentStartSeconds: 292.9,
		segmentEndSeconds: 601.2,
		segmentRangeText: "04:53-10:01",
		segmentIndex: 2,
		totalSegments: 4,
		completedSegments: 1,
		retryAttempts: 0,
		maxRetryAttempts: 2,
		retryConsentGranted: false,
		diagnosticSessionId: "diag-legacy-066"
	};

	const legacyTask: EchoNotesTask = {
		id: createTaskId("transcription", "audio/sample-1213s.m4a"),
		kind: "transcription",
		title: "sample-1213s.m4a",
		status: "failed",
		stage: "转写失败",
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		targetPath: "audio/sample-1213s.m4a",
		currentSegment: 2,
		totalSegments: 4,
		completedSegments: 1,
		totalSeconds: 1213.637,
		diagnosticSessionId: "diag-legacy-066",
		googleFailure: legacyDetails,
		error: "分段 2/4（04:53-10:01）转写失败：Google 返回的转写结果为空、被屏蔽、截断或结构异常，已拒绝写入并保留原稿；已保留已完成分段（1/4）。",
		retry: { label: "重试转写", run: () => undefined },
		createdAt: 1000,
		updatedAt: 2000,
		completedAt: 2000
	};

	const zhGuidance = getTaskFailureGuidance("transcription", legacyTask.error!, { task: legacyTask, copyLanguage: "zh" });
	const enGuidance = getTaskFailureGuidance("transcription", legacyTask.error!, { task: legacyTask, copyLanguage: "en" });
	const zhDetails = formatGoogleTaskTechnicalDetails(legacyTask, undefined, "zh");
	const enDetails = formatGoogleTaskTechnicalDetails(legacyTask, undefined, "en");
	const zhNext = getTaskNextStep(legacyTask, { copyLanguage: "zh" });
	const enNext = getTaskNextStep(legacyTask, { copyLanguage: "en" });

	// 必须如实指出历史记录未保存具体原因，且面向用户卡片正文简明不含 invalid_response 技术词，技术详情保留 invalid_response，绝不臆造 HTTP 200
	assert.match(zhGuidance.causedBy, /未保存具体原因|历史/);
	assert.doesNotMatch(zhGuidance.causedBy, /invalid_response/);
	assert.doesNotMatch(zhGuidance.nextStep, /invalid_response/);
	assert.match(zhGuidance.causedBy, /2\/4/);
	assert.match(zhGuidance.causedBy, /04:53-10:01/);
	assert.match(zhGuidance.causedBy, /1\/4/);
	assert.doesNotMatch(zhGuidance.causedBy, /HTTP 200/);
	assert.match(zhDetails, /invalid_response/);
	assert.match(zhDetails, /未记录具体|历史/);
	assert.doesNotMatch(zhDetails, /HTTP 200/);
	assert.match(zhNext, /重试|继续/);

	assert.match(enGuidance.causedBy, /legacy|not recorded/i);
	assert.doesNotMatch(enGuidance.causedBy, /invalid_response/);
	assert.doesNotMatch(enGuidance.nextStep, /invalid_response/);
	assert.match(enGuidance.causedBy, /2\/4/);
	assert.match(enGuidance.causedBy, /04:53-10:01/);
	assert.match(enGuidance.causedBy, /1\/4/);
	assert.doesNotMatch(enGuidance.causedBy, /HTTP 200/);
	assert.match(enDetails, /invalid_response/);
	assert.match(enDetails, /legacy|sub-reason not recorded/i);
	assert.doesNotMatch(enDetails, /HTTP 200/);
	assert.match(enNext, /retry|resume/i);
	assert.doesNotMatch(
		`${enGuidance.causedBy}\n${enGuidance.nextStep}\n${enDetails}\n${enNext}`,
		/[\u4e00-\u9fff]/
	);
});

test("历史 invalid_response 只读补显确证 HTTP 状态：精确匹配、冲突/无匹配、重复歧义、防误借首段 200 及旧 503 回归", () => {
	const makeLegacy066Task = (overrides: Partial<EchoNotesTask> = {}): EchoNotesTask => ({
		id: createTaskId("transcription", "audio/legacy-066-seg2.m4a"),
		kind: "transcription",
		title: "legacy-066-seg2.m4a",
		status: "failed",
		stage: "转写失败",
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		targetPath: "audio/legacy-066-seg2.m4a",
		currentSegment: 2,
		totalSegments: 4,
		completedSegments: 1,
		totalSeconds: 1213.637,
		traceId: "trace-seg2-exact",
		diagnosticSessionId: "diag-066-bound",
		googleFailure: {
			failureKind: "invalid_response",
			model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
			audioDurationSeconds: 1213.637,
			segmentDurationSeconds: 308.3,
			segmentStartSeconds: 292.9,
			segmentEndSeconds: 601.2,
			segmentRangeText: "04:53-10:01",
			segmentIndex: 2,
			totalSegments: 4,
			completedSegments: 1,
			retryAttempts: 0,
			maxRetryAttempts: 2,
			retryConsentGranted: false,
			diagnosticSessionId: "diag-066-bound"
		},
		error: "分段 2/4（04:53-10:01）转写失败：Google 返回的转写结果为空、被屏蔽、截断或结构异常，已拒绝写入并保留原稿；已保留已完成分段（1/4）。",
		retry: { label: "重试转写", run: () => undefined },
		createdAt: 1000,
		updatedAt: 36_000,
		completedAt: 36_000,
		...overrides
	});

	const makeBoundSession = (events: DiagnosticSession["events"], overrides: Partial<DiagnosticSession> = {}): DiagnosticSession => ({
		id: "diag-066-bound",
		chainId: "chain-066",
		kind: "transcription",
		status: "failed",
		startedAt: 1000,
		updatedAt: 36_000,
		completedAt: 36_000,
		events,
		...overrides
	});

	const exactSession = makeBoundSession([
		{
			id: "e-cfg",
			timestamp: 1001,
			category: "configuration",
			name: "google-transcribe-configuration",
			data: { provider: GOOGLE_TRANSCRIBE_PROVIDER_ID, model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL, durationSeconds: 1213.637 }
		},
		{
			id: "e-s1",
			timestamp: 1010,
			category: "progress",
			name: "google-transcribe-segment-started",
			data: { model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL, segmentIndex: 1, totalSegments: 4, startSeconds: 0, endSeconds: 292.9 }
		},
		{
			id: "e-f1",
			timestamp: 21_417,
			category: "request",
			name: "google-transcribe-request-finished",
			data: { model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL, status: 200, traceId: "trace-seg1-ok", durationMs: 20407 }
		},
		{
			id: "e-c1",
			timestamp: 21_420,
			category: "progress",
			name: "segment-completed",
			data: { segmentIndex: 1 }
		},
		{
			id: "e-s2",
			timestamp: 21_425,
			category: "progress",
			name: "google-transcribe-segment-started",
			data: { model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL, segmentIndex: 2, totalSegments: 4, startSeconds: 292.9, endSeconds: 601.2 }
		},
		{
			id: "e-f2",
			timestamp: 36_431,
			category: "request",
			name: "google-transcribe-request-finished",
			data: { model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL, status: 200, traceId: "trace-seg2-exact", durationMs: 15006 }
		}
	]);

	// 1. 精确匹配补显：只读补显 HTTP 200、不写回持久化数据、不猜子原因、正文简明不含 invalid_response
	const taskExact = makeLegacy066Task();
	const beforeSnapshot = JSON.stringify(taskExact.googleFailure);
	const resolvedExact = resolveGoogleTaskFailureDetails(taskExact, exactSession);
	assert.ok(resolvedExact);
	assert.equal(resolvedExact.failureKind, "invalid_response");
	assert.equal(resolvedExact.httpStatus, 200);
	assert.equal(taskExact.googleFailure?.httpStatus, undefined, "只读补显绝不可写回原 task.googleFailure");
	assert.equal(JSON.stringify(taskExact.googleFailure), beforeSnapshot);

	for (const lang of ["zh", "en"] as const) {
		const guidance = getTaskFailureGuidance("transcription", taskExact.error!, {
			task: taskExact,
			boundDiagnosticSession: exactSession,
			copyLanguage: lang
		});
		const tech = formatGoogleTaskTechnicalDetails(taskExact, exactSession, lang);
		assert.match(guidance.causedBy, /HTTP 200/);
		assert.doesNotMatch(guidance.causedBy, /invalid_response/);
		assert.doesNotMatch(guidance.nextStep, /invalid_response/);
		assert.match(tech, /invalid_response/);
		assert.match(tech, /HTTP 200/);
		if (lang === "en") {
			assert.doesNotMatch(`${guidance.causedBy}\n${guidance.nextStep}\n${tech}`, /[\u4e00-\u9fff]/);
		}
	}

	// DOM 视图真实只读补显（确认仅针对历史无 httpStatus invalid_response 查询绑定 session）
	let lookupCount = 0;
	const domExactZh = renderTaskCardDom([taskExact], "zh", {
		getDiagnosticSessionById: (id) => {
			lookupCount += 1;
			return id === "diag-066-bound" ? exactSession : undefined;
		}
	});
	assert.equal(lookupCount, 1);
	const causeText = domExactZh.findFirst((el) => el.className.includes("echo-notes-task-error-cause"))?.textContent ?? "";
	const guidanceText = domExactZh.findFirst((el) => el.className.includes("echo-notes-task-error-next"))?.textContent ?? "";
	const preText = domExactZh.findFirst((el) => el.tagName === "pre")?.textContent ?? "";
	assert.match(causeText, /HTTP 200/);
	assert.doesNotMatch(causeText, /invalid_response/);
	assert.doesNotMatch(guidanceText, /invalid_response/);
	assert.match(preText, /invalid_response/);
	assert.match(preText, /HTTP 200/);
	assert.equal(taskExact.googleFailure?.httpStatus, undefined);

	// 2. 无匹配 / 冲突不展示 HTTP 状态
	const conflictCases: Array<{ name: string; task: EchoNotesTask; session?: DiagnosticSession }> = [
		{ name: "无绑定会话", task: makeLegacy066Task(), session: undefined },
		{ name: "会话 ID 不匹配", task: makeLegacy066Task(), session: { ...exactSession, id: "other-session" } },
		{ name: "会话非 failed 状态", task: makeLegacy066Task(), session: { ...exactSession, status: "success" } },
		{ name: "任务无 traceId", task: makeLegacy066Task({ traceId: undefined }), session: exactSession },
		{
			name: "模型不一致",
			task: makeLegacy066Task(),
			session: makeBoundSession(
				exactSession.events.map((evt) => ({
					...evt,
					data: evt.data ? { ...evt.data, model: GOOGLE_TRANSCRIBE_35_MODEL_ID } : undefined
				}))
			)
		},
		{
			name: "分段索引冲突",
			task: makeLegacy066Task(),
			session: makeBoundSession(
				exactSession.events.map((evt) =>
					evt.id === "e-s2" ? { ...evt, data: { ...evt.data, segmentIndex: 3 } } : evt
				)
			)
		},
		{
			name: "分段起止区间冲突",
			task: makeLegacy066Task(),
			session: makeBoundSession(
				exactSession.events.map((evt) =>
					evt.id === "e-s2" ? { ...evt, data: { ...evt.data, startSeconds: 601.2, endSeconds: 900 } } : evt
				)
			)
		},
		{
			name: "最后一次 finished 后又有新请求开始",
			task: makeLegacy066Task(),
			session: makeBoundSession([
				...exactSession.events,
				{
					id: "e-trailing-start",
					timestamp: 36_500,
					category: "request",
					name: "google-transcribe-request-started",
					data: { model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL, segmentIndex: 2, totalSegments: 4 }
				}
			])
		}
	];
	for (const c of conflictCases) {
		const resolved = resolveGoogleTaskFailureDetails(c.task, c.session);
		assert.equal(resolved?.httpStatus, undefined, `冲突/无匹配场景「${c.name}」绝不可补显 HTTP 状态`);
		assert.doesNotMatch(formatGoogleTaskTechnicalDetails(c.task, c.session, "zh"), /HTTP 200/, c.name);
	}

	// 3. 重复 / 歧义不展示 HTTP 状态
	const duplicateTraceSession = makeBoundSession([
		...exactSession.events.slice(0, 2),
		{
			id: "e-f1-dup",
			timestamp: 21_417,
			category: "request",
			name: "google-transcribe-request-finished",
			data: { model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL, status: 200, traceId: "trace-seg2-exact" }
		},
		...exactSession.events.slice(3)
	]);
	assert.equal(
		resolveGoogleTaskFailureDetails(makeLegacy066Task(), duplicateTraceSession)?.httpStatus,
		undefined,
		"同一会话出现重复 traceId 时存在歧义，绝不可补显 HTTP 状态"
	);
	const mergedCountSession = makeBoundSession(
		exactSession.events.map((evt) => (evt.id === "e-f2" ? { ...evt, count: 2 } : evt))
	);
	assert.equal(
		resolveGoogleTaskFailureDetails(makeLegacy066Task(), mergedCountSession)?.httpStatus,
		undefined,
		"合并计数 count>1 的 finished 事件存在歧义，绝不可补显 HTTP 状态"
	);

	// 4. 首段 HTTP 200、次段不同 Trace ID（或次段未产生 finished）时绝不误借首段 200
	const seg2DifferentTraceTask = makeLegacy066Task({ traceId: "trace-seg2-different" });
	assert.equal(
		resolveGoogleTaskFailureDetails(seg2DifferentTraceTask, exactSession)?.httpStatus,
		undefined,
		"次段不同 Trace ID 绝不可补显 HTTP 200"
	);
	const seg2NoFinishSession = makeBoundSession(exactSession.events.slice(0, 5)); // 仅到 e-s2，无 e-f2
	const seg2BorrowAttemptTask = makeLegacy066Task({ traceId: "trace-seg1-ok" });
	assert.equal(
		resolveGoogleTaskFailureDetails(seg2BorrowAttemptTask, seg2NoFinishSession)?.httpStatus,
		undefined,
		"首段 HTTP 200 后已启动次段，绝不可把首段 200 误借给次段"
	);

	// 5. 既有旧 503 诊断补全回归 + 已有完整 httpStatus 的 503 卡仍保持零诊断查询开销
	const legacy064Task503: EchoNotesTask = {
		id: createTaskId("transcription", "audio/legacy-064-503.m4a"),
		kind: "transcription",
		title: "legacy-064-503.m4a",
		status: "failed",
		stage: "转写失败",
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		targetPath: "audio/legacy-064-503.m4a",
		currentSegment: 1,
		totalSegments: 2,
		diagnosticSessionId: "diag-legacy-503",
		error: "Google 转写服务暂时不可用或返回异常，已保留已完成分段，请稍后手动重试。",
		createdAt: 1000,
		updatedAt: 5000,
		completedAt: 5000
	};
	const legacy503Session = makeBoundSession(
		[
			{
				id: "e503-cfg",
				timestamp: 1001,
				category: "configuration",
				name: "google-transcribe-configuration",
				data: { model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL }
			},
			{
				id: "e503-fail",
				timestamp: 4999,
				category: "result",
				name: "google-transcribe-request-failed",
				data: { code: "api_error", httpStatus: 503 }
			}
		],
		{ id: "diag-legacy-503" }
	);
	const resolved503 = resolveGoogleTaskFailureDetails(legacy064Task503, legacy503Session);
	assert.equal(resolved503?.failureKind, "http_503");
	assert.equal(resolved503?.httpStatus, 503);

	let lookupCalls503 = 0;
	renderTaskCardDom(
		[
			{
				...legacy064Task503,
				traceId: "trace-503-existing",
				googleFailure: {
					failureKind: "http_503",
					httpStatus: 503,
					completedSegments: 0,
					retryAttempts: 0,
					maxRetryAttempts: 2,
					retryConsentGranted: false,
					diagnosticSessionId: "diag-legacy-503"
				}
			}
		],
		"zh",
		{
			getDiagnosticSessionById: () => {
				lookupCalls503 += 1;
				return legacy503Session;
			}
		}
	);
	assert.equal(lookupCalls503, 0, "已有完整 googleFailure 的 503 卡片不得额外查询诊断存储");
});

test("红测 3：Google 成功任务携带受控质量提示持久保存、双语渲染、绝不误报红色错误框且零服务端字符串泄露", () => {
	const rawTaskWithQuality = {
		id: createTaskId("transcription", "audio/quality-ok.m4a"),
		kind: "transcription" as const,
		title: "quality-ok.m4a",
		status: "success" as const,
		stage: "转写完成",
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		targetPath: "audio/quality-ok.m4a",
		outputPath: "audio/quality-ok.transcript.md",
		currentSegment: 4,
		completedSegments: 4,
		totalSegments: 4,
		totalSeconds: 1213.637,
		googleQuality: {
			warnings: [
				"word_timestamps_degraded",
				"speaker_labels_missing",
				"RAW_SERVER_LEAK_AIzaSySecret123456"
			],
			affectedSegments: 1,
			totalSegments: 4,
			degradedTimestampCount: 3,
			unidentifiedSpeakerParts: 1,
			injectedRawMessage: "DO_NOT_PERSIST_SERVER_TEXT"
		},
		createdAt: 1000,
		updatedAt: 5000,
		completedAt: 5000
	};

	const persisted = createTaskCenterState([rawTaskWithQuality as unknown as EchoNotesTask]);
	const normalized = normalizeTaskCenterState(persisted);
	assert.equal(normalized.tasks.length, 1);
	const restored = normalized.tasks[0] as unknown as Record<string, unknown>;
	const restoredQuality = restored.googleQuality as Record<string, unknown> | undefined;

	assert.ok(restoredQuality, "TaskCenterState 持久化与恢复必须保留受控 googleQuality");
	assert.deepEqual(restoredQuality.warnings, ["word_timestamps_degraded", "speaker_labels_missing"]);
	assert.equal(restoredQuality.affectedSegments, 1);
	assert.equal(restoredQuality.totalSegments, 4);
	assert.equal(restoredQuality.degradedTimestampCount, 3);
	assert.equal(restoredQuality.unidentifiedSpeakerParts, 1);
	assert.equal(restoredQuality.injectedRawMessage, undefined);
	assert.doesNotMatch(JSON.stringify(normalized), /RAW_SERVER_LEAK|AIzaSySecret|DO_NOT_PERSIST/);

	// 中文任务卡渲染：成功带质量提示不得渲染红色 .echo-notes-task-error，应渲染受控非错误质量提示区
	const zhRoot = renderTaskCardDom([normalized.tasks[0]], "zh");
	assert.equal(
		zhRoot.findFirst((el) => el.className.split(/\s+/).includes("echo-notes-task-error")),
		undefined,
		"Google 成功任务携带质量提示绝不可渲染红色 .echo-notes-task-error 错误框"
	);
	const zhQualityEl = zhRoot.findFirst((el) => el.className.split(/\s+/).includes("echo-notes-task-quality"));
	assert.ok(zhQualityEl, "Google 成功任务携带质量提示应渲染 .echo-notes-task-quality 非错误质量提示区");
	const zhQualityText = zhQualityEl.getAllText();
	assert.match(zhQualityText, /时间戳/);
	assert.match(zhQualityText, /正文/);
	assert.match(zhQualityText, /word_timestamps_degraded/);
	assert.doesNotMatch(zhQualityText, /转写未能完成|发生原因|RAW_SERVER_LEAK|DO_NOT_PERSIST/);

	// 英文任务卡渲染：中英文同义，且英文视图下无中文残留、无红框
	const enRoot = renderTaskCardDom([normalized.tasks[0]], "en");
	assert.equal(
		enRoot.findFirst((el) => el.className.split(/\s+/).includes("echo-notes-task-error")),
		undefined,
		"English Google success task with quality summary must not render red .echo-notes-task-error"
	);
	const enQualityEl = enRoot.findFirst((el) => el.className.split(/\s+/).includes("echo-notes-task-quality"));
	assert.ok(enQualityEl, "English Google success task must render .echo-notes-task-quality");
	const enQualityText = enQualityEl.getAllText();
	assert.match(enQualityText, /timestamp/i);
	assert.match(enQualityText, /transcript|text/i);
	assert.match(enQualityText, /word_timestamps_degraded/);
	assert.doesNotMatch(enQualityText, /[\u4e00-\u9fff]/, `英文质量提示区不得残留中文：${enQualityText}`);

	// 剪贴板详情同时包含受控质量提示，且不泄露服务端原始串
	const zhClip = formatTaskDetailsForClipboard(normalized.tasks[0], { copyLanguage: "zh" });
	const enClip = formatTaskDetailsForClipboard(normalized.tasks[0], { copyLanguage: "en" });
	assert.match(zhClip, /word_timestamps_degraded/);
	assert.match(enClip, /word_timestamps_degraded/);
	assert.doesNotMatch(`${zhClip}\n${enClip}`, /RAW_SERVER_LEAK|DO_NOT_PERSIST/);

	// 兼容检查：历史 Google 成功任务若意外残留旧版 qualityWarnings 文本在 task.error，也绝不可误报“Google 转写未能完成”红框
	const legacySuccessWithError: EchoNotesTask = {
		id: createTaskId("transcription", "audio/legacy-success-warn.m4a"),
		kind: "transcription",
		title: "legacy-success-warn.m4a",
		status: "success",
		stage: "转写完成",
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		targetPath: "audio/legacy-success-warn.m4a",
		outputPath: "audio/legacy-success-warn.transcript.md",
		error: "部分或全部片段缺少词级时间戳，已保留正文并跳过缺失时段的时间显示，请对照录音核对时间。",
		createdAt: 1000,
		updatedAt: 5000,
		completedAt: 5000
	};
	const legacySuccessDom = renderTaskCardDom([legacySuccessWithError], "zh");
	assert.equal(
		legacySuccessDom.findFirst((el) => el.className.split(/\s+/).includes("echo-notes-task-error")),
		undefined,
		"历史 Google 成功任务残留旧版质量文本也不得误渲染为红色失败框"
	);
	assert.doesNotMatch(legacySuccessDom.getAllText(), /Google 转写未能完成/);
});

test("边界回归：非 Google 服务商既有成功/失败任务卡渲染不受影响", () => {
	const otherSuccessWithWarn: EchoNotesTask = {
		id: createTaskId("transcription", "audio/other.wav"),
		kind: "transcription",
		title: "other.wav",
		status: "success",
		stage: "转写完成",
		provider: "siliconflow",
		model: "FunAudioLLM/SenseVoiceSmall",
		targetPath: "audio/other.wav",
		outputPath: "audio/other.transcript.md",
		error: "正文有连续重复，请对照录音。",
		createdAt: 1000,
		updatedAt: 2000,
		completedAt: 2000
	};
	const dom = renderTaskCardDom([otherSuccessWithWarn], "zh");
	assert.ok(
		dom.findFirst((el) => el.className.split(/\s+/).includes("echo-notes-task-error")),
		"非 Google 服务商既有渲染行为必须保持不变"
	);
});

test("强化断言：受控质量摘要合并（断点续传保告警）、全枚举双语对等、历史错误识别与无重试按钮指引", () => {
	// 1. 全 5 种质量警告枚举中英文对等且无中文残留
	const allQualityCodes: readonly GoogleTranscribeQualityWarningCode[] = [
		"word_timestamps_degraded",
		"word_timestamps_missing",
		"speaker_labels_missing",
		"speaker_labels_invalid",
		"metadata_absent_plain_text"
	];
	for (const code of allQualityCodes) {
		const zh = formatGoogleTranscribeQualityWarning(code, "zh");
		const en = formatGoogleTranscribeQualityWarning(code, "en");
		assert.ok(zh.length > 10, `zh quality copy must be descriptive for ${code}`);
		assert.ok(en.length > 10, `en quality copy must be descriptive for ${code}`);
		assert.match(zh, /正文/);
		assert.match(en, /transcript|text/i);
		assert.doesNotMatch(en, /[\u4e00-\u9fff]/, `en quality copy must not contain Chinese for ${code}`);
	}

	// 2. 断点续传多段合并：第 1 段质量告警 + 续传第 2/3/4 段合并后告警不丢失且去重累加
	const seg1Quality = sanitizeGoogleTranscribeQualitySummary({
		warnings: ["word_timestamps_degraded"],
		affectedSegments: 1,
		degradedTimestampCount: 2
	});
	const seg3Quality = sanitizeGoogleTranscribeQualitySummary({
		warnings: ["speaker_labels_missing", "word_timestamps_degraded"],
		affectedSegments: 1,
		degradedTimestampCount: 1,
		unidentifiedSpeakerParts: 2
	});
	const merged = mergeGoogleTranscribeQualitySummaries([seg1Quality, undefined, seg3Quality, undefined], 4);
	assert.deepEqual(merged, {
		warnings: ["word_timestamps_degraded", "speaker_labels_missing"],
		affectedSegments: 2,
		totalSegments: 4,
		degradedTimestampCount: 3,
		unidentifiedSpeakerParts: 2
	});
	assert.equal(formatGoogleTranscribeQualityWarnings(merged, "zh").length, 2);
	assert.equal(formatGoogleTranscribeQualityWarnings(merged, "en").length, 2);
	assert.equal(mergeGoogleTranscribeQualitySummaries([undefined, undefined], 4), undefined);

	// 3. 白名单枚举归一化
	assert.equal(normalizeGoogleTranscribeFinishReason("max_tokens"), "MAX_TOKENS");
	assert.equal(normalizeGoogleTranscribeFinishReason("  "), "MISSING");
	assert.equal(normalizeGoogleTranscribeFinishReason("RAW_PROVIDER_ERROR_LEAK"), "UNKNOWN");
	assert.equal(normalizeGoogleTranscribeFinishReason(undefined), undefined);
	assert.equal(normalizeGoogleTranscribeBlockReason("safety"), "SAFETY");
	assert.equal(normalizeGoogleTranscribeBlockReason("BLOCK_REASON_UNSPECIFIED"), undefined);
	assert.equal(normalizeGoogleTranscribeBlockReason("CUSTOM_RAW_BLOCK_LEAK"), "UNKNOWN");

	// 4. 历史 0.6.6 受控错误字符串兼容识别 + 恶意追加严格拦截
	const legacy066Err =
		"分段 2/4（04:53-10:01）转写失败：Google 返回的转写结果为空、被屏蔽、截断或结构异常，已拒绝写入并保留原稿；已保留已完成分段（1/4）。";
	assert.equal(isControlledGoogleTranscribeErrorMessage(legacy066Err), true);
	assert.equal(isControlledGoogleTranscribeErrorMessage(`${legacy066Err} raw-leak`), false);

	// 5. 失败任务无重试按钮时，顶部下一步与处理建议不重复，且不误导点击不存在的重试按钮，非法 model 不回显
	const truncatedDetails = sanitizeGoogleTranscribeErrorDetails({
		failureKind: "response_truncated",
		httpStatus: 200,
		finishReason: "MAX_TOKENS",
		model: GOOGLE_TRANSCRIBE_DEFAULT_MODEL,
		segmentIndex: 2,
		totalSegments: 4,
		segmentStartSeconds: 292.9,
		segmentEndSeconds: 601.2,
		completedSegments: 1,
		retryAttempts: 0,
		maxRetryAttempts: 2,
		retryConsentGranted: false
	})!;
	const noRetryTask: EchoNotesTask = {
		id: createTaskId("transcription", "audio/no-retry-truncated.m4a"),
		kind: "transcription",
		title: "no-retry-truncated.m4a",
		status: "failed",
		stage: "转写失败",
		provider: GOOGLE_TRANSCRIBE_PROVIDER_ID,
		model: "injected-bad-model",
		targetPath: "audio/no-retry-truncated.m4a",
		currentSegment: 2,
		totalSegments: 4,
		completedSegments: 1,
		googleFailure: truncatedDetails,
		error: formatGoogleTranscribeControlledErrorMessage("invalid_response", truncatedDetails, "zh"),
		createdAt: 1000,
		updatedAt: 2000,
		completedAt: 2000
	};
	for (const lang of ["zh", "en"] as const) {
		const top = getTaskNextStep(noRetryTask, { copyLanguage: lang });
		const guidance = getTaskFailureGuidance("transcription", noRetryTask.error!, { task: noRetryTask, copyLanguage: lang });
		const tech = formatGoogleTaskTechnicalDetails(noRetryTask, undefined, lang);
		assert.notEqual(top, guidance.nextStep);
		assert.doesNotMatch(tech, /injected-bad-model/);
		if (lang === "zh") {
			assert.match(top, /回到原笔记/);
			assert.doesNotMatch(top, /点击重试/);
		} else {
			assert.match(top, /source note/i);
			assert.doesNotMatch(top, /click Retry/i);
			assert.doesNotMatch(`${top}\n${guidance.causedBy}\n${guidance.nextStep}\n${tech}`, /[\u4e00-\u9fff]/);
		}
	}
});
