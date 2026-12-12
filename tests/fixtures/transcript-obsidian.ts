export class TFile {
	constructor(public path: string, public stat = { size: 1234, mtime: 123 }) {}
	get name(): string { return this.path.split("/").at(-1)!; }
	get basename(): string { return this.name.replace(/\.[^.]+$/, ""); }
}
export class TFolder {}
export class MarkdownView {}
export const normalizePath = (path: string) => path;
