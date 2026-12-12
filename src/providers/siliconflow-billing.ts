import type { TFile } from "obsidian";
import {
	quoteSiliconFlow, siliconFlowRate, SILICONFLOW_CN, SILICONFLOW_PRICING_DATE,
	type AsrPriceLine
} from "./siliconflow-pricing";

type Role = AsrPriceLine["role"];
type AudioFile = Pick<TFile, "path" | "name" | "stat">;
export interface BillingFile {
	file: AudioFile;
	durationSeconds?: number;
	/** An auxiliary-only resume must not quote the already completed primary. */
	auxiliaryOnly?: boolean;
}

export interface UploadWindow {
	file: AudioFile;
	model: string;
	baseUrl: string;
	startSeconds: number;
	totalSeconds?: number;
	signal?: AbortSignal;
}

export interface SiliconFlowUploadGuard {
	authorize(request: UploadWindow): Promise<void>;
	assertCurrent(request: UploadWindow): void;
	complete(file: AudioFile): void;
}

export interface BillingDecision {
	accept: boolean;
	remember?: boolean;
	changeModel?: boolean;
}

export interface BillingPreview {
	files: string[];
	text: string;
	signal?: AbortSignal;
}

export interface BillingOptions {
	config: { provider: string; model: string; baseUrl: string };
	auxiliaryModel?: string;
	files: BillingFile[];
	interactive: boolean;
	isCurrent: () => boolean;
	changeModel: () => void;
	confirm: (preview: BillingPreview) => Promise<BillingDecision>;
	previouslyAccepted?: (id: string) => boolean;
	remember?: (id: string) => void;
	now?: () => number;
}

export class SiliconFlowBillingError extends Error {
	constructor(message = "模型已开始计费，费用待确认。请核对剩余转写费用后继续。") {
		super(message);
		this.name = "SiliconFlowBillingError";
	}
}

function checkRetirement(retired?: boolean): void {
	if (retired) throw new SiliconFlowBillingError("模型已到计划下线日，请核对服务状态并在设置中更换模型。未上传本段音频。");
}

/** Fail closed even when a caller bypasses the interactive entry points. */
export function checkSiliconFlowUpload(request: UploadWindow, guard?: SiliconFlowUploadGuard): void {
	request.signal?.throwIfAborted();
	if (guard) {
		guard.assertCurrent(request);
		return;
	}
	const rate = siliconFlowRate(request.model, request.baseUrl);
	checkRetirement(rate?.retirementReview);
	if (rate?.requiresConfirmation) throw new SiliconFlowBillingError();
}

interface PlannedRole {
	file: AudioFile;
	role: Role;
	model: string;
	total?: number;
	start: number;
}

/** A session belongs to exactly one displayed task or batch. No shared global decisions. */
export class SiliconFlowBilling {
	private readonly plans: PlannedRole[] = [];
	private readonly baseUrl: string;
	private readonly approved = new Set<string>();
	private readonly now: () => number;
	private pending?: Promise<void>;
	private cancelled = false;

	constructor(private readonly options: BillingOptions) {
		this.baseUrl = options.config.baseUrl.replace(/\/+$/, "");
		this.now = options.now ?? Date.now;
		if (options.config.provider !== "siliconflow") return;
		const paths = new Set<string>();
		for (const item of options.files) {
			if (paths.has(item.file.path)) continue;
			paths.add(item.file.path);
			const file = { name: item.file.name, path: item.file.path, stat: { ...item.file.stat } };
			if (!item.auxiliaryOnly) this.plans.push({ role: "primary", model: options.config.model, file, total: item.durationSeconds, start: 0 });
			if (options.auxiliaryModel) this.plans.push({ role: "auxiliary", model: options.auxiliaryModel, file, total: item.durationSeconds, start: 0 });
		}
	}

	input(role: Role): { siliconFlowBilling: SiliconFlowUploadGuard } {
		return {
			siliconFlowBilling: {
				authorize: (request) => this.authorize(role, request),
				assertCurrent: (request) => {
					const plan = this.match(role, request);
					if (this.needsApproval(plan)) throw new SiliconFlowBillingError();
				},
				complete: (file) => {
					const index = this.plans.findIndex((plan) => plan.role === role && plan.file.path === file.path);
					if (index >= 0) this.plans.splice(index, 1);
				}
			}
		};
	}

	private match(role: Role, request: UploadWindow): PlannedRole {
		request.signal?.throwIfAborted();
		if (this.cancelled) throw new SiliconFlowBillingError("费用待确认，已取消本批次的后续上传。");
		const plan = this.plans.find((item) => item.role === role && item.file.path === request.file.path);
		if (!plan || plan.model !== request.model || plan.file.stat.mtime !== request.file.stat.mtime ||
			plan.file.stat.size !== request.file.stat.size || this.baseUrl !== request.baseUrl.replace(/\/+$/, "") ||
			!this.options.isCurrent()) {
			throw new SiliconFlowBillingError("录音或模型配置已变化，已停止上传。请重新核对本次转写。");
		}
		return plan;
	}

	private key(plan: PlannedRole): string | undefined {
		const rate = siliconFlowRate(plan.model, this.baseUrl, this.now());
		checkRetirement(rate?.retirementReview);
		if (!rate?.requiresConfirmation) return undefined;
		return ["echo-notes-asr-price", SILICONFLOW_PRICING_DATE, SILICONFLOW_CN, plan.model, plan.role, rate.unit, rate.microCny].join("|");
	}

	private needsApproval(plan: PlannedRole): boolean {
		const key = this.key(plan);
		return !!key && !this.approved.has(key) && !this.options.previouslyAccepted?.(key);
	}

	private async authorize(role: Role, request: UploadWindow): Promise<void> {
		const plan = this.match(role, request);
		plan.total = request.totalSeconds ?? plan.total;
		plan.start = request.startSeconds;
		if (!this.needsApproval(plan)) return;
		if (!this.options.interactive) throw new SiliconFlowBillingError();
		if (!this.pending) this.pending = this.prompt(role, request).finally(() => { this.pending = undefined; });
		await this.pending;
	}

	private async prompt(role: Role, request: UploadWindow): Promise<void> {
		const lines: AsrPriceLine[] = [];
		const keys = new Set<string>();
		for (const item of this.plans) {
			const key = this.key(item);
			if (key) keys.add(key);
			const line = lines.find((row) => row.role === item.role);
			const seconds = item.total !== undefined && item.total > item.start ? item.total - item.start : undefined;
			if (line) line.seconds = line.seconds !== undefined && seconds !== undefined ? line.seconds + seconds : undefined;
			else lines.push({ role: item.role, model: item.model, seconds });
		}
		const decision = await this.options.confirm({
			files: [...new Set(this.plans.map((item) => item.file.path))],
			text: quoteSiliconFlow(this.baseUrl, lines, this.now()).text,
			signal: request.signal
		});
		this.match(role, request);
		if (!decision.accept) {
			this.cancelled = true;
			if (decision.changeModel) this.options.changeModel();
			throw new SiliconFlowBillingError("费用待确认，已停止后续上传。已完成的转写内容保留。");
		}
		for (const key of keys) {
			if (decision.remember) this.options.remember?.(key);
			this.approved.add(key);
		}
	}
}
