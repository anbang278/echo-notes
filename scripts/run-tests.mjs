import { execFileSync } from "node:child_process";
import esbuild from "esbuild";
import { mkdir, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";

await rm(".tmp", { force: true, recursive: true });
await mkdir(".tmp", { recursive: true });

await esbuild.build({
	entryPoints: ["tests/smoke-tests.ts"],
	bundle: true,
	format: "esm",
	platform: "node",
	outfile: ".tmp/smoke-tests.mjs",
	logLevel: "silent"
});

await import(pathToFileURL(`${process.cwd()}/.tmp/smoke-tests.mjs`).href);
await import(pathToFileURL(`${process.cwd()}/tests/local-audio-dataset-tests.mjs`).href);

await esbuild.build({
	entryPoints: ["tests/openai-official-analysis-tests.ts"],
	bundle: true,
	format: "esm",
	platform: "node",
	alias: { obsidian: "./tests/fixtures/openai-official-obsidian.ts" },
	outfile: ".tmp/openai-official-analysis-tests.mjs",
	logLevel: "silent"
});
execFileSync(process.execPath, ["--test", ".tmp/openai-official-analysis-tests.mjs"], { stdio: "inherit" });

for (const [name, fixture] of [
	["transcript-protection-tests", "transcript-obsidian"],
	["recording-completion-tests", "transcript-obsidian"],
	["meetingsense-security-tests", "transcript-obsidian"],
	["meetingsense-settings-tests", "transcript-obsidian"],
	["meetingsense-provider-tests", "openai-official-obsidian"],
	["meetingsense-result-tests", "transcript-obsidian"],
	["siliconflow-pricing-tests", "openai-official-obsidian"],
	["gemini-provider-tests", "openai-official-obsidian"],
	["gemini-long-audio-verification", "openai-official-obsidian"],
	["gemini-settings-tests", "transcript-obsidian"],
	["gemini-feedback-tests", "gemini-guard-obsidian"],
	["gemini-guard-tests", "gemini-guard-obsidian"],
	["opencode-go-analysis-tests", "openai-official-obsidian"],
	["opencode-go-integration-tests", "gemini-guard-obsidian"]
]) {
	await esbuild.build({
		entryPoints: ["tests/" + name + ".ts"], bundle: true, format: "esm", platform: "node",
		alias: { obsidian: "./tests/fixtures/" + fixture + ".ts" },
		outfile: ".tmp/" + name + ".mjs", logLevel: "silent"
	});
	execFileSync(process.execPath, ["--test", ".tmp/" + name + ".mjs"], { stdio: "inherit" });
}

for (const name of ["local-asr-enhancement-tests", "local-mlx-jobs-tests", "local-streaming-tests", "local-task-lifecycle-tests", "local-asr-lifecycle-tests", "local-asr-discovery-tests"]) {
	await esbuild.build({ entryPoints: [`tests/${name}.ts`], bundle: true, format: "esm", platform: "node", outfile: `.tmp/${name}.mjs`, logLevel: "silent" });
	if (name === "local-task-lifecycle-tests") {
		execFileSync(process.execPath, ["--input-type=module", "-e", "const tests = await import(process.argv[1]); await tests.runLocalTaskLifecycleTests();", pathToFileURL(`${process.cwd()}/.tmp/${name}.mjs`).href], { stdio: "inherit" });
	} else if (name === "local-asr-lifecycle-tests") {
		execFileSync(process.execPath, ["--input-type=module", "-e", "const tests = await import(process.argv[1]); tests.runLocalAsrSettingsTests(); await tests.runLocalAsrManagerTests(); await tests.runLocalAsrMobileSafetyTests(); console.log('Local ASR lifecycle tests passed.');", pathToFileURL(`${process.cwd()}/.tmp/${name}.mjs`).href], { stdio: "inherit" });
	} else {
		execFileSync(process.execPath, ["--test", `.tmp/${name}.mjs`], { stdio: "inherit" });
	}
}

await import(pathToFileURL(`${process.cwd()}/tests/local-asr-mobile-settings-tests.mjs`).href);

// 0.5 domains use the same registered complete regression entry point.
for (const [name, entry] of [["catalog-tests", "runCatalogTests"], ["catalog-migration-tests", "runCatalogMigrationTests"], ["workspace-state-tests", "runWorkspaceStateTests"]]) {
	await esbuild.build({ entryPoints: [`tests/${name}.ts`], bundle: true, format: "esm", platform: "node", outfile: `.tmp/${name}.mjs`, logLevel: "silent" });
	const suite = await import(pathToFileURL(`${process.cwd()}/.tmp/${name}.mjs`).href);
	await suite[entry]();
}
for (const name of ["evidence-tests", "agent-memory-tests"]) {
	await esbuild.build({ entryPoints: [`tests/${name}.ts`], bundle: true, format: "esm", platform: "node", outfile: `.tmp/${name}.mjs`, logLevel: "silent" });
	execFileSync(process.execPath, ["--test", `.tmp/${name}.mjs`], { stdio: "inherit" });
}
execFileSync(process.execPath, ["scripts/build-memory-reader.mjs"], { stdio: "inherit" });
execFileSync(process.execPath, ["--test", "tests/agent-memory-cli-tests.mjs"], { stdio: "inherit" });
