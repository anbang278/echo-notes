import { App, TFile } from "obsidian";
import { assertTranscriptCanBeSent } from "../privacy/meetingsense";
import {
	DEFAULT_ANALYSIS_TEMPLATE_VERSION,
	getLocalizedCopy,
	type AnalysisTemplateConfig,
	type CopyLanguage
} from "../settings/settings";
import {
	insertOrReplaceTranscriptAnalysis,
	renderTranscriptAnalysisWithTechnicalInfo
} from "./analysis-output";
import type { AnalysisResult } from "./analysis-provider";
import { readTranscriptTechnicalItem, updateTranscriptRecordingSummary } from "./analysis-technical";
import type { AnalysisTextChunk } from "./analysis-chunking";
import {
	readResumableAnalysisResults,
	removeAnalysisCheckpoint,
	upsertAnalysisCheckpoint,
	type AnalysisCheckpoint,
	type AnalysisCheckpointIdentity
} from "./analysis-checkpoint";

import { analysisStamp, analysisTarget, getAnalysisState, matchesAnalysisBody } from "../transcript/analysis-freshness";
import { TranscriptJournal } from "../transcript/transcript-journal";
import { ProofreadingSessionStore } from "../proofreading/proofreading-session-store";
import { extractProofreadingReadingText } from "../proofreading/proofreading-document";
import { formalBody, hasPendingEdits } from "../transcript/transcript-validation";

interface AnalysisBaseline {
	body: string;
	target: string;
	path: string;
}

export class AnalysisService {
	private readonly baseline = new WeakMap<TFile, Map<string, AnalysisBaseline>>();
	readonly getAnalysisState = getAnalysisState;

	private app: App;

	constructor(app: App) {
		this.app = app;
	}

	async readTranscriptText(transcriptFile: TFile, templateId = ""): Promise<string> {
		const content = await this.app.vault.read(transcriptFile);
		assertTranscriptCanBeSent(content);
		const body = formalBody(content);
		const target = analysisTarget(content,templateId);
		if (target === undefined || hasPendingEdits(this.app, transcriptFile, content)) {
			throw new Error("转写稿有未保存修改或纪要标记异常，请核对后再分析。");
		}
		const inputs = this.baseline.get(transcriptFile) ?? new Map<string, AnalysisBaseline>();
		inputs.set(templateId,{ body, target, path: transcriptFile.path });
		this.baseline.set(transcriptFile, inputs);
		return body;
	}

	private assertCurrent(file: TFile, content: string, id: string, baseline: AnalysisBaseline): void {
		if (file.path !== baseline.path || this.app.vault.getAbstractFileByPath(file.path) !== file ||
			!baseline.body || formalBody(content) !== baseline.body ||
			analysisTarget(content,id) !== baseline.target || hasPendingEdits(this.app,file,content)) {
			throw new Error("转写正文或该模板的纪要已更改，已停止写入。请核对后再分析。");
		}
	}

	async writeAnalysisToTranscript(
		transcriptFile: TFile,
		template: AnalysisTemplateConfig,
		result: AnalysisResult,
		copyLanguage: CopyLanguage
	): Promise<string | undefined> {
		const inputs = this.baseline.get(transcriptFile);
		const baseline = inputs?.get(template.id) ?? inputs?.get("");
		if (!baseline?.body || !result.text.trim() || /<!--\s*echo-notes-/.test(result.text)) {
			throw new Error("正文或纪要结果无法校验，已保留原内容。");
		}
		const copy = getLocalizedCopy(copyLanguage);
		const transcriptTitle = getTranscriptTitle(transcriptFile);
		const { analysisBlock, technicalBlock } = renderTranscriptAnalysisWithTechnicalInfo({
			templateId: template.id,
			templateName: template.name,
			templateVersion: template.version ?? DEFAULT_ANALYSIS_TEMPLATE_VERSION,
			result,
			copyLanguage
		});

		const stamp = await analysisStamp(baseline.body, template, analysisBlock);
		// Even an explicitly requested regeneration must leave the previous minutes recoverable.
		const prior = await this.app.vault.read(transcriptFile);
		this.assertCurrent(transcriptFile,prior,template.id,baseline);
		if (prior.includes("<!-- echo-notes-analysis-item:start " + template.id + " -->")) {
			const session = extractProofreadingReadingText(prior) === null ? null :
				await new ProofreadingSessionStore(this.app,"echo-notes").load(transcriptFile.path);
			await new TranscriptJournal(this.app).append(transcriptFile.path,{
				kind:"history", content:prior, session:session ?? undefined
			});
		}
		let technicalItem: string | undefined;
		await this.app.vault.process(transcriptFile, (content) => {
			this.assertCurrent(transcriptFile,content,template.id,baseline);
			const updated = insertOrReplaceTranscriptAnalysis(
				content,
				analysisBlock,
				template.id,
				formatSectionHeading(copy.analysisLinksHeading, transcriptTitle),
				[formatSectionHeading(copy.transcriptHeading, transcriptTitle), copy.transcriptHeading],
				technicalBlock + "\n" + stamp,
				copyLanguage
			);
			const next = content.startsWith("---\r\n") ? updated.replace(/\r?\n/g,"\r\n") : updated;
			technicalItem = readTranscriptTechnicalItem(next, template.id);
			if (!technicalItem?.includes(stamp) || formalBody(next) !== baseline.body || analysisTarget(next,template.id) === undefined) {
				throw new Error("纪要结果与转写正文不一致，请核对文档标记。");
			}
			return next;
		});
		const saved = await this.app.vault.read(transcriptFile);
		if (!technicalItem || readTranscriptTechnicalItem(saved,template.id) !== technicalItem || formalBody(saved) !== baseline.body) {
			throw new Error("纪要写入后未能核验，请核对稿件和历史版本。");
		}
		if (inputs?.get(template.id) === baseline) inputs.delete(template.id);
		if (inputs?.get("") === baseline) inputs.delete("");
		return technicalItem;
	}

	async writeRecordingSummaryToTranscript(
		transcriptFile: TFile,
		templateId: string,
		summary: string,
		expectedItem: string,
		isCurrent: () => boolean
	): Promise<boolean> {
		const previous = await this.app.vault.read(transcriptFile);
		if (!await matchesAnalysisBody(previous,expectedItem)) return false;
		let saved = false;
		await this.app.vault.process(transcriptFile, (content) => {
			if (!isCurrent() || this.app.vault.getAbstractFileByPath(transcriptFile.path) !== transcriptFile ||
				formalBody(content) !== formalBody(previous) || analysisTarget(content,templateId) !== analysisTarget(previous,templateId) ||
				hasPendingEdits(this.app,transcriptFile,content)) return content;
			const updated = updateTranscriptRecordingSummary(content, templateId, summary, expectedItem);
			if (updated === undefined) return content;
			saved = true;
			return updated;
		});
		return saved;
	}

	async readResumableChunkResults(
		transcriptFile: TFile,
		identity: AnalysisCheckpointIdentity,
		chunks: readonly AnalysisTextChunk[]
	): Promise<AnalysisResult[]> {
		const content = await this.app.vault.cachedRead(transcriptFile);
		return readResumableAnalysisResults(content, identity, chunks);
	}

	async writeAnalysisCheckpoint(transcriptFile: TFile, checkpoint: AnalysisCheckpoint): Promise<void> {
		const baseline = this.baseline.get(transcriptFile)?.get(checkpoint.templateId);
		if (!baseline) throw new Error("缺少分析输入版本，请重新分析。");
		await this.app.vault.process(transcriptFile, (content) => {
			this.assertCurrent(transcriptFile,content,checkpoint.templateId,baseline);
			return upsertAnalysisCheckpoint(content, checkpoint);
		});
	}

	async clearAnalysisCheckpoint(transcriptFile: TFile, templateId: string): Promise<void> {
		await this.app.vault.process(transcriptFile, (content) => removeAnalysisCheckpoint(content, templateId));
	}
}

function getTranscriptTitle(transcriptFile: TFile): string {
	return transcriptFile.basename.replace(/\.transcript$/, "");
}

function formatSectionHeading(label: string, title: string): string {
	return `${label} ${title}`.trim();
}
