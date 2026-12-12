import { Modal, Notice, type App } from "obsidian";
import { SiliconFlowBilling, type BillingOptions, type BillingPreview, type BillingDecision } from "./siliconflow-billing";
import {
	SILICONFLOW_NOTICE_URL, SILICONFLOW_PRICED_IDS, SILICONFLOW_PRICING_URL, siliconFlowRate
} from "./siliconflow-pricing";

export { SiliconFlowBilling, SiliconFlowBillingError } from "./siliconflow-billing";
export { describeSiliconFlowCost } from "./siliconflow-pricing";

export function renderSiliconFlowPrices(containerEl: HTMLElement): void {
	const root = containerEl.createDiv({ cls: "echo-notes-asr-prices" });
	root.createEl("strong", { text: "硅基流动在线推理 · 中国站" });
	root.createEl("p", { text: "2026 年 12 月 12 日核对 · 计费变化按北京时间生效。实际费用以平台账单为准。" });
	for (const model of SILICONFLOW_PRICED_IDS) {
		const row = root.createDiv({ cls: "echo-notes-asr-rate" });
		row.createEl("code", { text: model });
		row.createDiv({ text: siliconFlowRate(model)!.detail });
	}
	for (const [text, href] of [["官方模型广场", SILICONFLOW_PRICING_URL], ["调价与下线公告", SILICONFLOW_NOTICE_URL]]) {
		root.createEl("a", { text, href, attr: { target: "_blank", rel: "noopener noreferrer" } });
	}
}

class BillingModal extends Modal {
	private decision: BillingDecision = { accept: false };
	private readonly abort = () => this.close();

	constructor(app: App, private readonly preview: BillingPreview, private readonly finish: (decision: BillingDecision) => void) {
		super(app);
	}

	onOpen(): void {
		this.preview.signal?.addEventListener("abort", this.abort, { once: true });
		this.titleEl.setText("核对本次处理");
		this.modalEl.addClass("echo-notes-asr-billing-dialog");
		const root = this.contentEl;
		root.addClass("echo-notes-asr-billing");
		root.createEl("strong", { text: "模型已开始计费 · 硅基流动中国站" });
		root.createEl("p", { text: `以下 ${this.preview.files.length} 场录音将上传至硅基流动中国站。` });
		const list = root.createEl("ul");
		for (const file of this.preview.files) list.createEl("li", { text: file });
		for (const text of this.preview.text.split("\n")) root.createEl("p", { text });
		const label = root.createEl("label");
		const remember = label.createEl("input", { type: "checkbox" });
		label.appendText("在本机记住以上调价模型及用途，同价不再提醒");
		const actions = root.createDiv({ cls: "modal-button-container" });
		const cancel = actions.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.close());
		actions.createEl("button", { text: "更换模型" }).addEventListener("click", () => {
			this.decision = { accept: false, changeModel: true };
			this.close();
		});
		actions.createEl("button", { text: "确认费用并继续", cls: "mod-cta" }).addEventListener("click", () => {
			this.decision = { accept: true, remember: remember.checked };
			this.close();
		});
		cancel.focus();
	}

	onClose(): void {
		this.preview.signal?.removeEventListener("abort", this.abort);
		this.finish(this.decision);
		this.contentEl.empty();
	}
}

export function createSiliconFlowBilling({ app, ...options }: Omit<BillingOptions, "confirm" | "previouslyAccepted" | "remember"> & { app: App }): SiliconFlowBilling {
	return new SiliconFlowBilling({
		...options,
		confirm: (preview) => new Promise((resolve) => new BillingModal(app, preview, resolve).open()),
		previouslyAccepted: (id) => {
			try { return app.loadLocalStorage(id) === "accepted"; } catch { return false; }
		},
		remember: (id) => {
			try {
				app.saveLocalStorage(id, "accepted");
				if (app.loadLocalStorage(id) === "accepted") return;
			} catch { /* Consent stays scoped to this batch on storage errors. */ }
			new Notice("未能在本机保存价格确认。本次批次仍可继续，下次将再次询问。");
		}
	});
}
