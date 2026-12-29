import {
	GOOGLE_TRANSCRIBE_PROVIDER_ID,
	normalizeGoogleTranscribeModel,
	type GoogleTranscribeModelId
} from "../providers/gemini-model-catalog";

export interface GoogleModelSwitchTarget {
	getCurrentProvider(): string;
	getCurrentModel(): string;
	setCurrentModel(model: GoogleTranscribeModelId): void;
	saveSettings(): Promise<void>;
	syncUi(model: GoogleTranscribeModelId): void;
	onSaveError(error: unknown): void;
}

/**
 * 串行化 Google AI Studio 模型切换并按 generation 严控过期回调：
 * - 连续快速切换时跳过已过期的中间写盘；
 * - 较早一次保存较晚失败时绝不回滚或覆写当前下拉选中态、说明文案及生效模型；
 * - 仅当最新一次保存失败且仍停留在 google-transcribe 时，才安全回滚到最近一次已提交模型。
 */
export class GoogleModelSwitchController {
	private generation = 0;
	private inFlight = 0;
	private lastCommittedModel: GoogleTranscribeModelId | null = null;
	private writeChain: Promise<void> = Promise.resolve();

	syncCommittedModel(model: string): void {
		if (this.inFlight === 0) {
			this.lastCommittedModel = normalizeGoogleTranscribeModel(model);
		}
	}

	select(rawValue: string, target: GoogleModelSwitchTarget): Promise<void> {
		if (target.getCurrentProvider() !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
			return Promise.resolve();
		}
		const requestGen = ++this.generation;
		const nextModel = normalizeGoogleTranscribeModel(rawValue);
		if (this.lastCommittedModel === null) {
			this.lastCommittedModel = normalizeGoogleTranscribeModel(target.getCurrentModel());
		}

		// 立即同步当前最新 UI 展示，后续仅允许相同 generation 的回调更新或回滚 UI。
		target.syncUi(nextModel);
		this.inFlight += 1;

		const run = this.writeChain.then(async () => {
			try {
				if (requestGen !== this.generation || target.getCurrentProvider() !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
					return;
				}
				const fallbackModel = this.lastCommittedModel ?? normalizeGoogleTranscribeModel(target.getCurrentModel());
				target.setCurrentModel(nextModel);
				try {
					await target.saveSettings();
				} catch (error) {
					if (requestGen !== this.generation || target.getCurrentProvider() !== GOOGLE_TRANSCRIBE_PROVIDER_ID) {
						return;
					}
					target.setCurrentModel(fallbackModel);
					target.syncUi(fallbackModel);
					target.onSaveError(error);
					return;
				}

				this.lastCommittedModel = nextModel;
				if (requestGen === this.generation && target.getCurrentProvider() === GOOGLE_TRANSCRIBE_PROVIDER_ID) {
					target.syncUi(nextModel);
				}
			} finally {
				this.inFlight = Math.max(0, this.inFlight - 1);
			}
		});

		this.writeChain = run.catch(() => undefined);
		return run;
	}

	waitForIdle(): Promise<void> {
		return this.writeChain;
	}
}
