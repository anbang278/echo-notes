import { readTranscriptFields } from "../transcript/transcript-source-metadata";
import { MEETINGSENSE_MODEL } from "../security/meetingsense-endpoint";

/** Check the actual saved source, even when settings have since switched to a cloud provider. */
export function isMeetingSenseTranscript(content: string): boolean {
	const fields = readTranscriptFields(content);
	if (fields?.provider === "meetingsense" || !fields?.provider && fields?.model === MEETINGSENSE_MODEL) return true;
	// Recheck quoted, commented or repeated fields before treating a document as unrestricted.
	const yaml = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1];
	if (!yaml) return false;
	if (/^[ \t]*["']?provider["']?[ \t]*:[ \t]*["']?meetingsense\b/mi.test(yaml)) return true;
	return !fields?.provider && /^[ \t]*["']?model["']?[ \t]*:[ \t]*["']?sensevoice-meeting\b/mi.test(yaml);
}

export function assertTranscriptCanBeSent(content: string): void {
	if (isMeetingSenseTranscript(content)) {
		throw new Error("公司会议稿已保留在本地。尚无获准的后续处理服务，已停止发送给分析和记忆模型。");
	}
}
