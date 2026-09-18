import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = Bun.argv[2];
if (!cli) throw new Error("packed CLI path is required");

const target = "https://example.com/";
const outputDir = await mkdtemp(join(tmpdir(), "docsnap-packed-smoke-"));

try {
	const child = Bun.spawn(
		[cli, target, "--page", "--out", outputDir, "--clean"],
		{
			env: process.env,
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (exitCode !== 0) throw new Error(stderr || stdout || "packed CLI failed");
	const result = JSON.parse(stdout);
	if (!result.ok || result.data?.written !== 1) {
		throw new Error(`unexpected packed CLI result: ${stdout}`);
	}
	const [summary, manifest, page] = await Promise.all([
		readFile(join(outputDir, "summary.json"), "utf8"),
		readFile(join(outputDir, "manifest.jsonl"), "utf8"),
		readFile(join(outputDir, "index.md"), "utf8"),
	]);
	if (!JSON.parse(summary).ok) throw new Error("invalid summary");
	if (!manifest.includes('"ok":true')) throw new Error("invalid manifest");
	if (!page.includes("Example Domain")) {
		throw new Error("captured page is missing expected content");
	}
} finally {
	await rm(outputDir, { recursive: true, force: true });
}
