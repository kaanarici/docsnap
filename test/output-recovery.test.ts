import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadPrior } from "../src/output/prior.ts";
import { transactionPath } from "../src/output/transaction.ts";
import {
	prepareOutput,
	recoverInterruptedOutput,
} from "../src/output/writer.ts";
import { buildSummary } from "../src/report/summary.ts";
import { commitRun, tempDir, testConfig, testPage } from "./fixtures.ts";

test.each([
	{ clean: false, step: "1" },
	{ clean: false, step: "2" },
	{ clean: false, step: "3" },
	{ clean: false, step: "4" },
	{ clean: false, step: "5" },
	{ clean: false, step: "6" },
	{ clean: false, step: "7" },
	{ clean: false, step: "8" },
	{ clean: true, step: "1" },
	{ clean: true, step: "2" },
	{ clean: false, step: "committed" },
	{ clean: true, step: "committed" },
	{ clean: false, step: "2", recovery: "rename" },
	{ clean: true, step: "2", recovery: "cleanup" },
	{ clean: false, step: "2", recovery: "cleanup" },
])(
	"recovers a process killed at commit step $step with clean=$clean",
	async ({
		clean,
		step,
		recovery,
	}: {
		clean: boolean;
		step: string;
		recovery?: string;
	}) => {
		const root = await tempDir("crash-recovery");
		const outDir = `${root}/corpus`;
		const config = testConfig(outDir, { max: 2 });
		await prepareOutput(config);
		const old = testPage("# Previous guide\n\nPreserve the original corpus.");
		const stale = {
			...testPage("# Stale\n\nPrevious page."),
			url: "https://docs.example.com/stale",
			finalUrl: "https://docs.example.com/stale",
			outputPath: "stale.md",
		};
		const oldPages = [old, stale];
		await commitRun(
			oldPages,
			oldPages,
			buildSummary(oldPages, oldPages, config),
			config,
		);
		const expected = await Promise.all(
			["summary.json", "manifest.jsonl", "guide.md", "stale.md"].map(
				async (path) =>
					[path, await readFile(`${outDir}/${path}`, "utf8")] as const,
			),
		);
		const changed = testPage("# Updated guide\n\nThe new complete corpus.");
		const added = {
			...testPage("# Added\n\nNew page."),
			url: "https://docs.example.com/added",
			finalUrl: "https://docs.example.com/added",
			outputPath: "added.md",
		};
		const pages = [changed, added];
		const repo = resolve(import.meta.dir, "..");
		const script = `${root}/kill.ts`;
		await Bun.write(
			script,
			`
let moved = 0;
Bun.plugin({name:"kill-at-commit",setup(build) {
 build.onLoad({filter:/\\/output\\/transaction\\.ts$/}, async args => {
  let contents = await Bun.file(args.path).text();
  contents = contents.replace("await rename(move.from, move.to);", "await rename(move.from, move.to); if (++globalThis.__moved === ${JSON.stringify(Number(step))}) process.kill(process.pid, 'SIGKILL');");
  if (${JSON.stringify(step)} === "committed") contents = contents.replace(${JSON.stringify('transaction.phase = "committed";\n\t\tawait save(transaction);')}, ${JSON.stringify('transaction.phase = "committed";\n\t\tawait save(transaction); process.kill(process.pid, "SIGKILL");')});
  return {contents,loader:"ts"};
 });
}});
globalThis.__moved = 0;
const {stagePages,stageStalePages,commitStagedOutput,prepareOutput} = await import(${JSON.stringify(`${repo}/src/output/writer.ts`)});
const {loadPrior} = await import(${JSON.stringify(`${repo}/src/output/prior.ts`)});
const {buildSummary} = await import(${JSON.stringify(`${repo}/src/report/summary.ts`)});
const config = ${JSON.stringify({ ...config, clean })};
const pages = ${JSON.stringify(pages)};
await prepareOutput(config);
const prior = await loadPrior(config);
const staged = await stagePages(pages, config, prior);
await stageStalePages(staged,prior,config);
await commitStagedOutput(staged,pages,buildSummary(pages,pages,config),config);
throw new Error("kill point did not run");
`,
		);
		const child = Bun.spawn([process.execPath, script], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exit, stderr] = await Promise.all([
			child.exited,
			new Response(child.stderr).text(),
		]);
		expect(exit, stderr).toBe(137);
		expect(stderr).not.toContain("kill point did not run");
		expect(await Bun.file(transactionPath(outDir)).exists()).toBe(true);
		if (recovery) {
			const rollback = `${root}/rollback.ts`;
			const needle =
				recovery === "rename"
					? "await rename(move.to, move.from);"
					: "await rm(transactionPath(transaction.root), { force: true });";
			const replacement =
				recovery === "rename"
					? '{ await rename(move.to, move.from); process.kill(process.pid, "SIGKILL"); }'
					: 'process.kill(process.pid, "SIGKILL");';
			await Bun.write(
				rollback,
				`Bun.plugin({name:"kill-rollback",setup(build) {build.onLoad({filter:/\\/output\\/transaction\\.ts$/},async args => ({contents:(await Bun.file(args.path).text()).replace(${JSON.stringify(needle)},${JSON.stringify(replacement)}),loader:"ts"}));}}); const {recoverInterruptedOutput}=await import(${JSON.stringify(`${repo}/src/output/writer.ts`)}); await recoverInterruptedOutput(${JSON.stringify(outDir)});`,
			);
			const child = Bun.spawn([process.execPath, rollback], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exit, error] = await Promise.all([
				child.exited,
				new Response(child.stderr).text(),
			]);
			expect(exit, error).toBe(137);
		}
		await recoverInterruptedOutput(outDir);
		await recoverInterruptedOutput(outDir);
		expect((await loadPrior(config)).enabled).toBe(true);
		if (step === "committed") {
			expect(await readFile(`${outDir}/guide.md`, "utf8")).toBe(
				changed.rendered,
			);
			expect(await readFile(`${outDir}/added.md`, "utf8")).toBe(added.rendered);
			expect(await Bun.file(`${outDir}/stale.md`).exists()).toBe(false);
		} else {
			for (const [path, body] of expected)
				expect(await readFile(`${outDir}/${path}`, "utf8")).toBe(body);
			expect(await Bun.file(`${outDir}/added.md`).exists()).toBe(false);
		}
		expect(await Bun.file(transactionPath(outDir)).exists()).toBe(false);
	},
);

test("rejects an interrupted transaction with paths outside its corpus", async () => {
	const outDir = `${await tempDir("unsafe-recovery")}/corpus`;
	await prepareOutput(testConfig(outDir));
	await Bun.write(
		transactionPath(outDir),
		JSON.stringify({
			version: 1,
			root: outDir,
			kind: "files",
			phase: "prepared",
			moves: [
				{
					from: "/etc/hosts",
					to: `${outDir}/page.1.12345678-1234-1234-1234-123456789abc.backup`,
				},
			],
		}),
	);
	await expect(recoverInterruptedOutput(outDir)).rejects.toThrow(
		"Unsafe interrupted output path",
	);
});
