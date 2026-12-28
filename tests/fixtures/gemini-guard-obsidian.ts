import type { RequestUrlParam, RequestUrlResponse } from "obsidian";

if (typeof globalThis.window === "undefined") {
	Object.assign(globalThis, {
		window: {
			setTimeout: globalThis.setTimeout.bind(globalThis),
			clearTimeout: globalThis.clearTimeout.bind(globalThis),
			setInterval: globalThis.setInterval.bind(globalThis),
			clearInterval: globalThis.clearInterval.bind(globalThis)
		}
	});
}

export type MockRequestResponse =
	| RequestUrlResponse
	| Error
	| ((request: RequestUrlParam) => Promise<RequestUrlResponse> | RequestUrlResponse);

export const requests: RequestUrlParam[] = [];
export const notices: string[] = [];
const responses: MockRequestResponse[] = [];

export function resetGuardRuntime(): void {
	requests.length = 0;
	responses.length = 0;
	notices.length = 0;
}

export function queueResponse(response: MockRequestResponse): void {
	responses.push(response);
}

export class TFile {
	constructor(
		public path: string,
		public stat: { size: number; mtime: number; ctime: number } = { size: 1234, mtime: 123, ctime: 123 }
	) {}

	get name(): string {
		return this.path.split("/").at(-1) ?? this.path;
	}

	get basename(): string {
		return this.name.replace(/\.[^.]+$/, "");
	}

	get extension(): string {
		const idx = this.name.lastIndexOf(".");
		return idx >= 0 ? this.name.slice(idx + 1).toLowerCase() : "";
	}
}

export class TFolder {
	constructor(public path = "", public children: unknown[] = []) {}
}

export class FileSystemAdapter {}
export class MarkdownView {}
export class App {}
export class Scope {}
export class Editor {}
export class ToggleComponent {}

export class Plugin {
	constructor(public app: unknown, public manifest: unknown) {}

	register(): void {}
	registerEvent(): void {}
	registerInterval(id: number): number {
		return id;
	}
	registerView(): void {}
	addSettingTab(): void {}
	addCommand(): void {}
	removeCommand(): void {}
	addRibbonIcon() {
		return {
			addClass() {},
			toggleClass() {},
			toggle() {},
			setAttribute() {}
		};
	}
	addStatusBarItem() {
		return {
			addClass() {},
			addEventListener() {},
			hide() {},
			show() {}
		};
	}
	async loadData(): Promise<unknown> {
		return null;
	}
	async saveData(_value: unknown): Promise<void> {}
}

export class PluginSettingTab {
	containerEl: Record<string, unknown> = {};
	constructor(public app: unknown, public plugin: unknown) {}
}

export class ItemView {
	containerEl: Record<string, unknown> = {};
	constructor(public leaf: unknown) {}
}

export class Modal {
	contentEl = { empty() {}, addClass() {} };
	titleEl = { setText() {}, addClass() {} };
	modalEl = { addClass() {} };
	onOpen?: () => void;
	onClose?: () => void;

	constructor(public app: unknown) {}

	setTitle(_title: string): void {}
	open(): void {
		this.onOpen?.();
	}
	close(): void {
		this.onClose?.();
	}
}

export class FuzzySuggestModal extends Modal {}

export class Setting {
	constructor(_containerEl?: unknown) {}

	setName(_name: string): this {
		return this;
	}
	setDesc(_desc: string): this {
		return this;
	}
	addButton(
		callback?: (button: {
			setButtonText: () => unknown;
			setCta: () => unknown;
			onClick: () => unknown;
			buttonEl: { addClass: () => void };
		}) => void
	): this {
		const button = {
			setButtonText: () => button,
			setCta: () => button,
			onClick: () => button,
			buttonEl: { addClass: () => {} }
		};
		callback?.(button);
		return this;
	}
}

export class Notice {
	constructor(message: string) {
		notices.push(String(message));
	}

	setMessage(message: string): void {
		notices.push(String(message));
	}

	hide(): void {}
}

export const Platform = {
	isMobile: false,
	isDesktopApp: true,
	isMacOS: true
};

export function normalizePath(path: string): string {
	return String(path)
		.replace(/\\/g, "/")
		.replace(/\/+/g, "/")
		.replace(/^\/+|\/+$/g, "");
}

export function setIcon(): void {}

export function parseYaml(): Record<string, unknown> {
	return {};
}

export function stringifyYaml(value: unknown): string {
	return JSON.stringify(value);
}

export async function requestUrl(request: RequestUrlParam): Promise<RequestUrlResponse> {
	requests.push(request);
	const response = responses.shift();
	if (!response) {
		throw new Error(`Unexpected mock requestUrl call: ${request.url}`);
	}
	if (response instanceof Error) {
		throw response;
	}
	return typeof response === "function" ? await response(request) : response;
}
