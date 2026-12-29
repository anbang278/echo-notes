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
	openedModals.length = 0;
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

export class MockDomElement {
	tagName: string;
	className = "";
	textContent = "";
	type = "";
	value = "";
	checked = false;
	disabled = false;
	hidden = false;
	id = "";
	dataset: Record<string, string> = {};
	attributes = new Map<string, string>();
	children: MockDomElement[] = [];
	listeners = new Map<string, Array<(event?: unknown) => void>>();

	constructor(tagName = "div") {
		this.tagName = tagName.toLowerCase();
	}

	empty(): void {
		this.children = [];
		this.textContent = "";
	}

	addClass(cls: string): void {
		for (const token of cls.split(/\s+/).filter(Boolean)) {
			const parts = this.className.split(/\s+/).filter(Boolean);
			if (!parts.includes(token)) {
				parts.push(token);
				this.className = parts.join(" ");
			}
		}
	}

	removeClass(cls: string): void {
		const targets = new Set(cls.split(/\s+/).filter(Boolean));
		this.className = this.className
			.split(/\s+/)
			.filter((token) => token && !targets.has(token))
			.join(" ");
	}

	setText(text: string): void {
		this.textContent = text;
	}

	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
		if (name === "id") this.id = value;
		if (name === "type") this.type = value;
	}

	getAttribute(name: string): string | null {
		return this.attributes.get(name) ?? null;
	}

	removeAttribute(name: string): void {
		this.attributes.delete(name);
	}

	appendText(text: string): void {
		this.textContent += text;
	}

	addEventListener(event: string, listener: (event?: unknown) => void): void {
		const list = this.listeners.get(event) ?? [];
		list.push(listener);
		this.listeners.set(event, list);
	}

	click(): void {
		if (this.tagName === "input" && this.type === "checkbox") {
			this.checked = !this.checked;
			for (const listener of this.listeners.get("change") ?? []) {
				listener({ target: this });
			}
		}
		for (const listener of this.listeners.get("click") ?? []) {
			listener({ target: this, preventDefault() {} });
		}
	}

	createEl(
		tag: string,
		options?: string | { cls?: string; text?: string; type?: string; attr?: Record<string, string> }
	): MockDomElement {
		const el = new MockDomElement(tag);
		if (typeof options === "string") {
			el.addClass(options);
		} else if (options) {
			if (options.cls) el.addClass(options.cls);
			if (options.text !== undefined) el.textContent = options.text;
			if (options.type) el.type = options.type;
			if (options.attr) {
				for (const [k, v] of Object.entries(options.attr)) {
					el.setAttribute(k, v);
				}
			}
		}
		this.children.push(el);
		return el;
	}

	createDiv(options?: string | { cls?: string; text?: string; attr?: Record<string, string> }): MockDomElement {
		return this.createEl("div", options);
	}

	createSpan(options?: string | { cls?: string; text?: string; attr?: Record<string, string> }): MockDomElement {
		return this.createEl("span", options);
	}

	findAll(predicate: (el: MockDomElement) => boolean): MockDomElement[] {
		const result: MockDomElement[] = [];
		const walk = (node: MockDomElement) => {
			if (predicate(node)) result.push(node);
			for (const child of node.children) walk(child);
		};
		walk(this);
		return result;
	}

	findFirst(predicate: (el: MockDomElement) => boolean): MockDomElement | undefined {
		return this.findAll(predicate)[0];
	}

	getAllText(): string {
		const parts: string[] = [];
		const walk = (node: MockDomElement) => {
			if (node.textContent) parts.push(node.textContent);
			for (const child of node.children) walk(child);
		};
		walk(this);
		return parts.join("\n");
	}
}

export const openedModals: Modal[] = [];

export class Modal {
	contentEl = new MockDomElement("div");
	titleEl = new MockDomElement("div");
	modalEl = new MockDomElement("div");

	constructor(public app: unknown) {}

	setTitle(title: string): void {
		this.titleEl.setText(title);
	}
	onOpen(): void {}
	onClose(): void {}
	open(): void {
		openedModals.push(this);
		this.onOpen();
	}
	close(): void {
		this.onClose();
	}
}

export class FuzzySuggestModal extends Modal {}

export class Setting {
	private containerEl?: MockDomElement;
	constructor(containerEl?: unknown) {
		if (containerEl instanceof MockDomElement) {
			this.containerEl = containerEl;
		}
	}

	setName(_name: string): this {
		return this;
	}
	setDesc(_desc: string): this {
		return this;
	}
	addButton(
		callback?: (button: {
			setButtonText: (text: string) => unknown;
			setCta: () => unknown;
			onClick: (cb: () => void) => unknown;
			buttonEl: MockDomElement;
		}) => void
	): this {
		const buttonEl = this.containerEl ? this.containerEl.createEl("button") : new MockDomElement("button");
		const button = {
			setButtonText: (text: string) => {
				buttonEl.setText(text);
				return button;
			},
			setCta: () => {
				buttonEl.addClass("mod-cta");
				return button;
			},
			onClick: (cb: () => void) => {
				buttonEl.addEventListener("click", cb);
				return button;
			},
			buttonEl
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
