import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = Bun.argv[2];
if (!cli) throw new Error("packed CLI path is required");

const target = "https://example.com/";
const outputDir = await mkdtemp(join(tmpdir(), "docsnap-packed-smoke-"));

async function run(args: string[]) {
	const child = Bun.spawn([cli!, ...args], {
		env: process.env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (exitCode !== 0) throw new Error(stderr || stdout || "packed CLI failed");
	return stdout;
}

try {
	const markdown = await run([target]);
	if (!markdown.includes("documentation examples"))
		throw new Error(`read is missing expected content: ${markdown}`);

	const folder = join(outputDir, "example");
	const result = JSON.parse(
		await run(["crawl", target, "-m", "1", "-o", folder]),
	);
	if (!result.ok || result.data?.folder?.pages !== 1)
		throw new Error(`unexpected crawl result: ${JSON.stringify(result)}`);
	const [index, page] = await Promise.all([
		readFile(join(folder, "docsnap.json"), "utf8"),
		readFile(join(folder, "index.md"), "utf8"),
	]);
	if (JSON.parse(index).pages?.length !== 1) throw new Error("invalid index");
	if (!page.includes("Example Domain"))
		throw new Error("crawled page is missing expected content");
} finally {
	await rm(outputDir, { recursive: true, force: true });
}
