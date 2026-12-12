import { extractTranscriptAnalyses, TRANSCRIPT_ANALYSIS_END, TRANSCRIPT_ANALYSIS_START } from "../analysis/analysis-output";
import { readTranscriptTechnicalItem } from "../analysis/analysis-technical";
import { evidenceSha256 as sha256 } from "../evidence/evidence-hash";
import { DEFAULT_ANALYSIS_TEMPLATE_VERSION, type AnalysisTemplateConfig } from "../settings/settings";
import { hasFailedAnalysis } from "./transcript-analysis-metadata";
import { TRANSCRIPT_TECHNICAL_END, TRANSCRIPT_TECHNICAL_START } from "./transcript-content";
import { formalBody } from "./transcript-validation";

export type AnalysisState = "done" | "missing" | "stale" | "unverified" | "failed";

function templateRevision(template: AnalysisTemplateConfig): Promise<string> {
	return sha256(JSON.stringify([
		template.id, template.version ?? DEFAULT_ANALYSIS_TEMPLATE_VERSION,
		template.systemPrompt, template.customPrompt
	]));
}

function singleOrAbsent(content: string, start: string, end: string): boolean {
	if (!content.includes(start) && !content.includes(end)) return true;
	const a = content.indexOf(start);
	const b = content.indexOf(end);
	return a >= 0 && a < b && content.lastIndexOf(start) === a && content.lastIndexOf(end) === b;
}

export function analysisTarget(content: string, id: string): string | undefined {
	const start = "<!-- echo-notes-analysis-item:start " + id + " -->";
	const end = "<!-- echo-notes-analysis-item:end " + id + " -->";
	const techStart = "<!-- echo-notes-technical-item:start " + id + " -->";
	const techEnd = "<!-- echo-notes-technical-item:end " + id + " -->";
	if (!singleOrAbsent(content,TRANSCRIPT_ANALYSIS_START,TRANSCRIPT_ANALYSIS_END) ||
		!singleOrAbsent(content,TRANSCRIPT_TECHNICAL_START,TRANSCRIPT_TECHNICAL_END) ||
		!singleOrAbsent(content,start,end) || !singleOrAbsent(content,techStart,techEnd)) return undefined;
	const items = extractTranscriptAnalyses(content,[id]);
	const technical = readTranscriptTechnicalItem(content,id);
	if (items.length > 1 || (content.includes(start) && items.length !== 1) ||
		(content.includes(techStart) && !technical)) return undefined;
	return JSON.stringify([items[0]?.markdown,technical]);
}

/** Keep provenance inside the template's technical item so downstream prompts never include it. */
export async function analysisStamp(body: string, template: AnalysisTemplateConfig, block: string): Promise<string> {
	const markdown = extractTranscriptAnalyses(TRANSCRIPT_ANALYSIS_START + block + TRANSCRIPT_ANALYSIS_END,[template.id])[0]?.markdown;
	if (!markdown) throw new Error("无法校验纪要区块，已保留原内容。");
	return "<!-- echo-notes-analysis-revision " + [
		await sha256(body), await templateRevision(template), await sha256(markdown)
	].join(" ") + " -->";
}

function revision(item: string): RegExpMatchArray | undefined {
	const matches = [...item.matchAll(/<!-- echo-notes-analysis-revision ([a-f0-9]{64}) ([a-f0-9]{64}) ([a-f0-9]{64}) -->/g)];
	return matches.length === 1 ? matches[0] : undefined;
}

export async function matchesAnalysisBody(content: string, technical: string): Promise<boolean> {
	return revision(technical)?.[1] === await sha256(formalBody(content));
}

export async function getAnalysisState(content: string, template: AnalysisTemplateConfig): Promise<AnalysisState> {
	if (analysisTarget(content,template.id) === undefined) return "unverified";
	const item = extractTranscriptAnalyses(content,[template.id])[0];
	const technical = readTranscriptTechnicalItem(content,template.id);
	if (!item) {
		if (technical) return "unverified";
		return hasFailedAnalysis(content,template.id) ? "failed" : "missing";
	}
	const stamp = revision(technical ?? "");
	if (!stamp || stamp[3] !== await sha256(item.markdown.replace(/\r\n/g,"\n"))) return "unverified";
	const body = formalBody(content);
	return body && stamp[1] === await sha256(body) && stamp[2] === await templateRevision(template) ? "done" : "stale";
}
