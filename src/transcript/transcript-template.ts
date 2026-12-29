import type { App, TFile } from "obsidian";
import { formatSegmentTimeRange, formatSegmentTimestamp } from "../audio/audio-segmenter";
import type {
	TranscriptionResult,
	TranscriptionSegment,
	TranscriptionUtterance,
	StreamingTranscriptionState
} from "../providers/transcription-provider";
import {
	getLocalizedCopy,
	type AgentPlanSpeakerLabelStyle,
	type CopyLanguage
} from "../settings/settings";
import {
	createSourceAudioMetadata,
	renderSourceAudioMetadata,
	type SourceAudioMetadata
} from "./transcript-source-metadata";
import {
	renderTranscriptionCheckpoint,
	type TranscriptionCheckpoint
} from "./transcript-checkpoint";
import { TRANSCRIPT_MANAGED_END, TRANSCRIPT_MANAGED_START } from "./transcript-content";

export interface TranscriptTemplateInput {
	app: App;
	audioFile: TFile;
	transcriptPath: string;
	sourceNote?: TFile;
	result: TranscriptionResult;
	proofreading?: string;
	copyLanguage: CopyLanguage;
	speakerLabelStyle?: AgentPlanSpeakerLabelStyle;
}

export interface FailedTranscriptTemplateInput {
	app: App;
	audioFile: TFile;
	transcriptPath: string;
	sourceNote?: TFile;
	provider: string;
	model: string;
	error: string;
	traceId?: string;
	segments?: TranscriptionSegment[];
	streamingState?: StreamingTranscriptionState;
	speakerLabelStyle?: AgentPlanSpeakerLabelStyle;
	copyLanguage: CopyLanguage;
	checkpoint?: TranscriptionCheckpoint;
}

export interface ProgressTranscriptTemplateInput {
	app: App;
	audioFile: TFile;
	transcriptPath: string;
	sourceNote?: TFile;
	provider: string;
	model: string;
	segments: TranscriptionSegment[];
	streamingState?: StreamingTranscriptionState;
	speakerLabelStyle?: AgentPlanSpeakerLabelStyle;
	copyLanguage: CopyLanguage;
	checkpoint?: TranscriptionCheckpoint;
}

export function renderTranscriptTemplate(input: TranscriptTemplateInput): string {
	const copy = getLocalizedCopy(input.copyLanguage);
	const sourceAudioLink = input.app.fileManager.generateMarkdownLink(input.audioFile, input.transcriptPath);
	const sourceNoteLink = input.sourceNote
		? input.app.fileManager.generateMarkdownLink(input.sourceNote, input.transcriptPath)
		: "";
	const sourceAudioMetadata = createSourceAudioMetadata(input.audioFile);
	const title = input.audioFile.basename;

	return [
		"---",
		"type: audio-transcript",
		`source_audio: "${escapeYaml(sourceAudioLink)}"`,
		...renderSourceAudioMetadata(sourceAudioMetadata),
		`source_note: "${escapeYaml(sourceNoteLink)}"`,
		`provider: "${escapeYaml(input.result.provider)}"`,
		`model: "${escapeYaml(input.result.model)}"`,
		...(input.result.configurationFingerprint
			? [`transcription_configuration_fingerprint: "${escapeYaml(input.result.configurationFingerprint)}"`]
			: []),
		`transcribed_at: ${new Date().toISOString()}`,
		"status: done",
		`trace_id: "${escapeYaml(input.result.traceId ?? "")}"`,
		"---",
		"",
		TRANSCRIPT_MANAGED_START,
		...renderSourceInfo(copy, sourceAudioLink, sourceNoteLink),
		`# ${formatTranscriptTitle(copy, title)}`,
		"",
		input.proofreading ?? renderTranscriptionBody(
			input.result,
			input.copyLanguage,
			input.speakerLabelStyle ?? "speaker-with-time"
		),
		TRANSCRIPT_MANAGED_END,
		""
	].join("\n");
}

export function renderFailedTranscriptTemplate(input: FailedTranscriptTemplateInput): string {
	if (
		(input.segments && input.segments.length > 0) ||
		input.streamingState?.text.trim()
	) {
		return renderInterruptedTranscriptTemplate(input);
	}

	const copy = getLocalizedCopy(input.copyLanguage);
	const sourceAudioLink = input.app.fileManager.generateMarkdownLink(input.audioFile, input.transcriptPath);
	const sourceNoteLink = input.sourceNote
		? input.app.fileManager.generateMarkdownLink(input.sourceNote, input.transcriptPath)
		: "";
	const sourceAudioMetadata = createSourceAudioMetadata(input.audioFile);

	return [
		"---",
		"type: audio-transcript",
		`source_audio: "${escapeYaml(sourceAudioLink)}"`,
		...renderSourceAudioMetadata(sourceAudioMetadata),
		`source_note: "${escapeYaml(sourceNoteLink)}"`,
		`provider: "${escapeYaml(input.provider)}"`,
		`model: "${escapeYaml(input.model)}"`,
		`transcribed_at: ${new Date().toISOString()}`,
		"status: failed",
		`error: "${escapeYaml(input.error)}"`,
		`trace_id: "${escapeYaml(input.traceId ?? "")}"`,
		"---",
		"",
		TRANSCRIPT_MANAGED_START,
		`# ${copy.failedTitle}`,
		"",
		copy.errorReasonLabel,
		"",
		input.error,
		TRANSCRIPT_MANAGED_END,
		""
	].join("\n");
}

export function renderProgressTranscriptTemplate(input: ProgressTranscriptTemplateInput): string {
	const copy = getLocalizedCopy(input.copyLanguage);
	const sourceAudioLink = input.app.fileManager.generateMarkdownLink(input.audioFile, input.transcriptPath);
	const sourceNoteLink = input.sourceNote
		? input.app.fileManager.generateMarkdownLink(input.sourceNote, input.transcriptPath)
		: "";
	const sourceAudioMetadata = createSourceAudioMetadata(input.audioFile);
	const title = input.audioFile.basename;

	return [
		...renderTranscriptFrontmatter({
			sourceAudioLink,
			sourceAudioMetadata,
			sourceNoteLink,
			provider: input.provider,
			model: input.model,
			status: "transcribing"
		}),
		"",
		TRANSCRIPT_MANAGED_START,
		...renderSourceInfo(copy, sourceAudioLink, sourceNoteLink),
		`> ${renderProgressNotice(input, copy.transcribingNotice)}`,
		"",
		`# ${formatTranscriptTitle(copy, title)}`,
		"",
		renderProgressBody(input),
		...(input.checkpoint ? ["", renderTranscriptionCheckpoint(input.checkpoint)] : []),
		TRANSCRIPT_MANAGED_END,
		""
	].join("\n");
}

export function renderTranscriptionSegments(
	segments: TranscriptionSegment[],
	copyLanguage: CopyLanguage,
	speakerLabelStyle: AgentPlanSpeakerLabelStyle = "speaker-with-time",
	provider?: string
): string {
	const copy = getLocalizedCopy(copyLanguage);
	const segmentBody = segments
		.map((segment) => {
			const renderedUtterances = segment.utterances && segment.utterances.length > 0
				? renderTranscriptionUtterances(
						segment.utterances,
						copyLanguage,
						speakerLabelStyle,
						provider
					).trim()
				: "";
			return [
				`## ${copy.segmentHeadingPrefix} ${segment.index.toString().padStart(2, "0")}（${formatSegmentTimeRange(segment)}）`,
				...(segment.traceId ? [`<!-- trace_id: ${escapeHtmlComment(segment.traceId)} -->`] : []),
				"",
				renderedUtterances || segment.text.trim() || copy.emptySegmentText
			].join("\n");
		})
		.join("\n\n");
	if (!segments.some((segment) => segment.utterances && segment.utterances.length > 0)) {
		return segmentBody;
	}

	return `> ${copy.segmentSpeakerScopeNotice}\n\n${segmentBody}`;
}

export function renderTranscriptionUtterances(
	utterances: TranscriptionUtterance[],
	copyLanguage: CopyLanguage,
	style: AgentPlanSpeakerLabelStyle,
	provider?: string
): string {
	// MeetingSense already groups speech. Every turn is a playback anchor, even after a long pause.
	const meetingSense = provider === "meetingsense";
	const googleTranscribe = provider === "google-transcribe";
	const turns = meetingSense
		? utterances
		: groupConsecutiveSpeakerUtterances(utterances, { preserveUnidentifiedSpeaker: googleTranscribe });
	const copy = getLocalizedCopy(copyLanguage);
	const speakerNumbers = new Map<string, number>();

	return turns
		.map((turn) => {
			let speakerLabel: string;
			if ((meetingSense || googleTranscribe) && !turn.speakerId) {
				speakerLabel = copyLanguage === "en" ? "Unidentified speaker" : "说话人未识别";
			} else if (turn.localSpeaker) {
				speakerLabel = renderLocalSpeakerLabel(turn.localSpeaker, copyLanguage);
			} else {
				let speakerNumber = speakerNumbers.get(turn.speakerId);
				if (speakerNumber === undefined) {
					speakerNumber = speakerNumbers.size + 1;
					speakerNumbers.set(turn.speakerId, speakerNumber);
				}
				speakerLabel = `${copy.speakerLabel} ${speakerNumber}`;
			}
			let localizedTimeRange = "";
			const showTime = meetingSense || style === "speaker-with-time" || (googleTranscribe && !turn.speakerId);
			const canRenderTime = googleTranscribe
				? hasValidUtteranceTimeRange(turn)
				: (
					turn.startSeconds !== undefined &&
					turn.endSeconds !== undefined &&
					turn.endSeconds >= turn.startSeconds
				);
			if (showTime && canRenderTime) {
				const startSeconds = turn.startSeconds!;
				const endSeconds = turn.endSeconds!;
				const formattedTimeRange = meetingSense
					? `${preciseTimestamp(startSeconds)}-${preciseTimestamp(endSeconds)}`
					: formatSegmentTimeRange({ startSeconds, endSeconds });
				localizedTimeRange =
					copyLanguage === "en" ? ` (${formattedTimeRange})` : `（${formattedTimeRange}）`;
			}
			return `**${speakerLabel}${localizedTimeRange}**\n\n${meetingSense ? meetingSpeech(turn.text) : turn.text}`;
		})
		.join("\n\n");
}

/** Keep MeetingSense playback anchors at the service's millisecond precision, including overlaps. */
function preciseTimestamp(seconds: number): string {
	const [whole, fraction] = seconds.toFixed(3).split(".");
	return formatSegmentTimestamp(Number(whole)) + ("." + fraction).replace(/\.?0+$/, "");
}

/** Remote speech must not become an embedded resource, a code fence or a new speaker heading. */
function meetingSpeech(text: string): string {
	return text.replace(/<(?=[a-z!/])/gi, "&lt;").replace(/!(?=\[)/g, "&#33;").replace(/%(?=%)/g, "&#37;")
		.replace(/^([ \t]*)(\*\*|#{1,6}\s|`{3}|~{3})/gm, "$1\\$2");
}

function renderLocalSpeakerLabel(attribution: NonNullable<TranscriptionUtterance["localSpeaker"]>, language: CopyLanguage): string {
	const english = language === "en";
	if (attribution.kind === "unassigned") return english ? "Speaker undetermined" : "说话人未确定";
	const speakers = attribution.speakers.map((number) => `${english ? "Speaker" : "说话人"} ${number}`).join(" / ");
	if (attribution.kind === "identified") return speakers;
	if (english) return `${attribution.kind === "overlap" ? "Overlapping speech" : "Speaker transition"} (${speakers}, attribution unverified)`;
	return `${attribution.kind === "overlap" ? "重叠发言" : "说话人切换处"}（${speakers}，归属待核对）`;
}

function renderInterruptedTranscriptTemplate(input: FailedTranscriptTemplateInput): string {
	const copy = getLocalizedCopy(input.copyLanguage);
	const sourceAudioLink = input.app.fileManager.generateMarkdownLink(input.audioFile, input.transcriptPath);
	const sourceNoteLink = input.sourceNote
		? input.app.fileManager.generateMarkdownLink(input.sourceNote, input.transcriptPath)
		: "";
	const sourceAudioMetadata = createSourceAudioMetadata(input.audioFile);
	const title = input.audioFile.basename;

	return [
		...renderTranscriptFrontmatter({
			sourceAudioLink,
			sourceAudioMetadata,
			sourceNoteLink,
			provider: input.provider,
			model: input.model,
			status: "failed",
			error: input.error,
			traceId: input.traceId
		}),
		"",
		TRANSCRIPT_MANAGED_START,
		...renderSourceInfo(copy, sourceAudioLink, sourceNoteLink),
		`> ${copy.partialFailureNotice}`,
		"",
		copy.errorReasonLabel,
		"",
		input.error,
		"",
		`# ${formatTranscriptTitle(copy, title)}`,
		"",
		renderInterruptedBody(input),
		...(input.checkpoint ? ["", renderTranscriptionCheckpoint(input.checkpoint)] : []),
		TRANSCRIPT_MANAGED_END,
		""
	].join("\n");
}

function renderSourceInfo(
	copy: ReturnType<typeof getLocalizedCopy>,
	sourceAudioLink: string,
	sourceNoteLink: string
): string[] {
	return [`${copy.sourceAudioLabel}!${sourceAudioLink}`, ...(sourceNoteLink ? [`${copy.sourceNoteLabel}${sourceNoteLink}`] : []), ""];
}

function formatTranscriptTitle(copy: ReturnType<typeof getLocalizedCopy>, title: string): string {
	return `${copy.transcriptHeading} ${title}`.trim();
}

function renderTranscriptFrontmatter(input: {
	sourceAudioLink: string;
	sourceAudioMetadata: SourceAudioMetadata;
	sourceNoteLink: string;
	provider: string;
	model: string;
	status: "transcribing" | "failed";
	error?: string;
	traceId?: string;
}): string[] {
	return [
		"---",
		"type: audio-transcript",
		`source_audio: "${escapeYaml(input.sourceAudioLink)}"`,
		...renderSourceAudioMetadata(input.sourceAudioMetadata),
		`source_note: "${escapeYaml(input.sourceNoteLink)}"`,
		`provider: "${escapeYaml(input.provider)}"`,
		`model: "${escapeYaml(input.model)}"`,
		`transcribed_at: ${new Date().toISOString()}`,
		`status: ${input.status}`,
		...(input.error ? [`error: "${escapeYaml(input.error)}"`] : []),
		`trace_id: "${escapeYaml(input.traceId ?? "")}"`,
		"---"
	];
}

function renderTranscriptionBody(
	result: TranscriptionResult,
	copyLanguage: CopyLanguage,
	speakerLabelStyle: AgentPlanSpeakerLabelStyle
): string {
	// Keep multi-segment Google transcripts scoped per segment so speaker labels reset per segment.
	if (result.provider === "google-transcribe" && result.segments && result.segments.length > 0) {
		return renderTranscriptionSegments(result.segments, copyLanguage, speakerLabelStyle, result.provider);
	}

	if (result.utterances && result.utterances.length > 0) {
		const rendered = renderTranscriptionUtterances(result.utterances, copyLanguage, speakerLabelStyle, result.provider);
		if (rendered.trim()) {
			return rendered;
		}
	}

	if (result.segments && result.segments.length > 0) {
		return renderTranscriptionSegments(result.segments, copyLanguage, speakerLabelStyle, result.provider);
	}

	return result.provider === "meetingsense" ? meetingSpeech(result.text.trim()) : result.text.trim();
}

function hasValidUtteranceTimeRange(
	turn: Pick<TranscriptionUtterance, "startSeconds" | "endSeconds">
): turn is { startSeconds: number; endSeconds: number } {
	return (
		typeof turn.startSeconds === "number" &&
		Number.isFinite(turn.startSeconds) &&
		turn.startSeconds >= 0 &&
		typeof turn.endSeconds === "number" &&
		Number.isFinite(turn.endSeconds) &&
		turn.endSeconds >= turn.startSeconds
	);
}

const GOOGLE_ANONYMOUS_SPEAKER_PATTERN = /^spk:[0-7]$/;

function groupConsecutiveSpeakerUtterances(
	utterances: TranscriptionUtterance[],
	options: { preserveUnidentifiedSpeaker?: boolean } = {}
): TranscriptionUtterance[] {
	const turns: TranscriptionUtterance[] = [];
	for (const utterance of utterances) {
		const text = utterance.text.trim();
		const rawSpeakerId = utterance.speakerId.trim();
		if (!options.preserveUnidentifiedSpeaker) {
			if (!text || !rawSpeakerId) {
				continue;
			}
			const previous = turns.at(-1);
			const canGroupLocal = !previous?.localSpeaker && !utterance.localSpeaker
				|| previous?.localSpeaker?.kind === "identified" && utterance.localSpeaker?.kind === "identified"
					&& previous.localSpeaker.speakers[0] === utterance.localSpeaker.speakers[0]
					&& (utterance.startSeconds ?? 0) - (previous.endSeconds ?? 0) <= 1.5;
			if (previous?.speakerId === rawSpeakerId && canGroupLocal) {
				previous.text = joinUtteranceText(previous.text, text);
				previous.startSeconds ??= utterance.startSeconds;
				if (utterance.endSeconds !== undefined) {
					previous.endSeconds = utterance.endSeconds;
				}
				continue;
			}
			turns.push({ ...utterance, speakerId: rawSpeakerId, text });
			continue;
		}

		const speakerId = rawSpeakerId && !GOOGLE_ANONYMOUS_SPEAKER_PATTERN.test(rawSpeakerId) ? "" : rawSpeakerId;
		if (!text) {
			continue;
		}
		const currentValidTime = hasValidUtteranceTimeRange(utterance);
		const sanitizedTurn: TranscriptionUtterance = {
			...utterance,
			speakerId,
			text,
			startSeconds: currentValidTime ? utterance.startSeconds : undefined,
			endSeconds: currentValidTime ? utterance.endSeconds : undefined
		};

		const previous = turns.at(-1);
		const previousValidTime = previous ? hasValidUtteranceTimeRange(previous) : false;
		const compatibleTiming =
			previousValidTime === currentValidTime &&
			(!previousValidTime || sanitizedTurn.startSeconds! >= previous!.startSeconds!);
		if (speakerId && previous?.speakerId === speakerId && compatibleTiming) {
			previous.text = joinUtteranceText(previous.text, text);
			if (currentValidTime) {
				previous.startSeconds ??= sanitizedTurn.startSeconds;
				previous.endSeconds =
					previous.endSeconds !== undefined && Number.isFinite(previous.endSeconds)
						? Math.max(previous.endSeconds, sanitizedTurn.endSeconds!)
						: sanitizedTurn.endSeconds;
			}
			continue;
		}

		turns.push(sanitizedTurn);
	}
	return turns;
}

function joinUtteranceText(left: string, right: string): string {
	const separator = /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right) ? " " : "";
	return `${left}${separator}${right}`;
}

function renderSegmentsOrEmpty(
	segments: TranscriptionSegment[],
	copyLanguage: CopyLanguage,
	speakerLabelStyle: AgentPlanSpeakerLabelStyle = "speaker-with-time",
	provider?: string
): string {
	if (segments.length > 0) {
		return renderTranscriptionSegments(segments, copyLanguage, speakerLabelStyle, provider);
	}

	return getLocalizedCopy(copyLanguage).emptySegmentText;
}

function renderProgressNotice(input: ProgressTranscriptTemplateInput, fallback: string): string {
	const state = input.streamingState;
	if (state?.realtime) {
		const elapsed = formatProgressTime(state.processedSeconds);
		const utteranceCount = state.utterances?.length ?? 0;
		return input.copyLanguage === "en"
			? `Realtime recording: ${elapsed}, ${state.connectionStatus ?? "connecting"}${utteranceCount > 0 ? `, ${utteranceCount} stable utterances written` : ""}.`
			: `正在实时录音：${elapsed}，${state.connectionStatus ?? "正在连接 AgentPlan"}${utteranceCount > 0 ? `，已写入 ${utteranceCount} 个确定分句` : ""}。`;
	}
	if (!state) {
		return fallback;
	}
	if (state.totalSeconds <= 0) {
		return fallback;
	}

	const processed = formatProgressTime(state.processedSeconds);
	const total = formatProgressTime(state.totalSeconds);
	const utteranceCount = state.utterances?.length ?? 0;
	return input.copyLanguage === "en"
		? `Transcription is running: ${processed} / ${total} sent${utteranceCount > 0 ? `, ${utteranceCount} stable utterances written` : ""}.`
		: `音频正在转写：已发送 ${processed} / ${total}${utteranceCount > 0 ? `，已写入 ${utteranceCount} 个确定分句` : ""}。`;
}

function renderProgressBody(input: ProgressTranscriptTemplateInput): string {
	const state = input.streamingState;
	const provisional = state?.provisionalText?.trim();
	let stable: string;
	if (state?.utterances && state.utterances.length > 0) {
		stable = renderTranscriptionUtterances(
			state.utterances,
			input.copyLanguage,
			input.speakerLabelStyle ?? "speaker-with-time",
			input.provider
		);
	} else if (state?.text.trim()) {
		stable = state.text.trim();
	} else {
		stable = renderSegmentsOrEmpty(
			input.segments,
			input.copyLanguage,
			input.speakerLabelStyle,
			input.provider
		);
	}
	if (!provisional) {
		return stable;
	}
	const provisionalBlock = input.copyLanguage === "en"
		? `> [!info] Recognizing\n> ${provisional.replace(/\n/g, "\n> ")}`
		: `> [!info] 正在识别\n> ${provisional.replace(/\n/g, "\n> ")}`;
	return `${stable}\n\n${provisionalBlock}`;
}

function renderInterruptedBody(input: FailedTranscriptTemplateInput): string {
	const state = input.streamingState;
	if (state?.utterances && state.utterances.length > 0) {
		return renderTranscriptionUtterances(
			state.utterances,
			input.copyLanguage,
			input.speakerLabelStyle ?? "speaker-with-time",
			input.provider
		);
	}
	if (state?.text.trim()) {
		return state.text.trim();
	}
	return renderSegmentsOrEmpty(
		input.segments ?? [],
		input.copyLanguage,
		input.speakerLabelStyle,
		input.provider
	);
}

function formatProgressTime(seconds: number): string {
	const safeSeconds = Math.max(0, Math.floor(seconds));
	const hours = Math.floor(safeSeconds / 3600);
	const minutes = Math.floor((safeSeconds % 3600) / 60);
	const remainingSeconds = safeSeconds % 60;
	return hours > 0
		? `${hours.toString().padStart(2, "0")}:${minutes.toString().padStart(2, "0")}:${remainingSeconds.toString().padStart(2, "0")}`
		: `${minutes.toString().padStart(2, "0")}:${remainingSeconds.toString().padStart(2, "0")}`;
}

function escapeYaml(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function escapeHtmlComment(value: string): string {
	return value.replace(/--/g, "- -").replace(/>/g, "&gt;");
}
