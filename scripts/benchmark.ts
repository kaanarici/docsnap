import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const before = Bun.argv[2];
if (!before)
	throw new Error(
		"Pass the path to the baseline checkout with its dependencies installed.",
	);
const after = resolve(import.meta.dir, "..");
const output = await mkdtemp(join(tmpdir(), "docsnap-benchmark-"));
const runs = Number(Bun.argv[3] ?? 5);
if (!Number.isSafeInteger(runs) || runs < 1)
	throw new Error("Run count must be a positive integer.");
const variants = [resolve(before), after];
let scenario = "skewed";
let active = 0,
	peak = 0,
	requests = 0;
let sockets = new Set<number>();
let conditional = 0;
const firstRequests = new WeakSet<object>();
const text = (title: string) =>
	`# ${title}\n\n${"Practical documentation explains how to use this capability safely and effectively. ".repeat(12)}\n`;
const server = createServer(async (req, res) => {
	const path = new URL(req.url!, "http://fixture.test").pathname;
	requests++;
	active++;
	peak = Math.max(peak, active);
	sockets.add(req.socket.remotePort!);
	const first = !firstRequests.has(req.socket);
	firstRequests.add(req.socket);
	const respond = (body: string, status = 200, type = "text/markdown") => {
		active--;
		res.writeHead(status, { "content-type": type, etag: '"fixture-v1"' });
		res.end(status === 304 ? undefined : body);
	};
	if (scenario === "refresh" && first) await Bun.sleep(12);
	if (path === "/robots.txt") {
		if (scenario === "direct") await Bun.sleep(300);
		respond("User-agent: *\nAllow: /\n", 200, "text/plain");
		return;
	}
	if (path === "/guide.md") {
		respond(text("Guide"));
		return;
	}
	if (path === "/docs/") {
		respond(
			`<main data-docsnap-root><h1>Documentation</h1><p>${"Useful documentation. ".repeat(30)}</p>${scenario === "html" ? Array.from({ length: 32 }, (_, i) => `<a href="/docs/p${String(i).padStart(3, "0")}.html">Page ${i}</a>`).join("") : ""}</main>`,
			200,
			"text/html",
		);
		return;
	}
	const count = scenario === "refresh" ? 128 : 64;
	if (path === "/llms.txt" && scenario !== "html") {
		respond(
			`# Documentation\n\n${Array.from({ length: count }, (_, i) => `[Page ${i}](/docs/p${String(i).padStart(3, "0")}.md)`).join("\n")}`,
		);
		return;
	}
	if (scenario === "html" && /^\/docs\/p\d+\.html$/.test(path)) {
		respond(
			`<main data-docsnap-root><h1>${path}</h1>${Array.from({ length: 128 }, (_, i) => `<p>Paragraph ${i} ${"Documentation explains practical examples and behavior. ".repeat(16)}</p>`).join("")}</main>`,
			200,
			"text/html",
		);
		return;
	}
	const matched = path.match(/^\/docs\/p(\d+)\.md$/);
	if (matched) {
		const i = Number(matched[1]);
		await Bun.sleep(scenario === "skewed" && i % 16 === 0 ? 250 : 5);
		if (req.headers["if-none-match"]) {
			conditional++;
			respond("", 304);
		} else respond(text(`Page ${i}`));
		return;
	}
	respond("missing", 404, "text/plain");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("missing server");
const origin = `http://127.0.0.1:${address.port}`;
const results: Array<{
	scenario: string;
	variant: string;
	trial: number;
	ms: number;
	requests: number;
	peak: number;
	connections: number;
	conditional: number;
	written: number;
	failed: number;
	unchanged: number | undefined;
	digest: string;
}> = [];
async function cli(repo: string, args: string[]) {
	const started = performance.now();
	const child = Bun.spawn(
		[
			process.execPath,
			"--preload",
			join(repo, "test/allow-local.ts"),
			join(repo, "src/entry.ts"),
			...args,
		],
		{
			cwd: repo,
			env: { ...process.env, NODE_ENV: "test", DOCSNAP_TEST_ORIGIN: origin },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [exit, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (exit !== 0) throw new Error(`${repo}: ${stdout}\n${stderr}`);
	return {
		ms: Math.round((performance.now() - started) * 100) / 100,
		result: JSON.parse(stdout),
	};
}
try {
	for (const selected of ["direct", "skewed", "uniform", "html", "refresh"]) {
		scenario = selected;
		for (let trial = 0; trial < runs; trial++)
			for (const repo of trial % 2 ? [...variants].reverse() : variants) {
				const label = repo === resolve(before) ? "before" : "after";
				const outDir = join(output, `${selected}-${trial}-${label}`);
				const args =
					selected === "direct"
						? [`${origin}/guide.md`, "--page", "--out", outDir]
						: [
								`${origin}/docs/`,
								"--max",
								selected === "refresh"
									? "129"
									: selected === "html"
										? "33"
										: "65",
								"--out",
								outDir,
							];
				if (selected === "refresh") await cli(repo, args);
				requests = 0;
				peak = 0;
				conditional = 0;
				sockets = new Set();
				const run = await cli(
					repo,
					selected === "refresh" ? ["refresh", outDir] : args,
				);
				const summary = await Bun.file(join(outDir, "summary.json")).json();
				const records = (await Bun.file(join(outDir, "manifest.jsonl")).text())
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				const pages = await Promise.all(
					records
						.filter((p) => p.ok)
						.map(async (p) => ({
							path: p.outputPath,
							body: (await Bun.file(join(outDir, p.outputPath)).text())
								.replace(/^---\n[\s\S]*?\n---\n/, "")
								.replaceAll(origin, "http://fixture.test"),
						})),
				);
				const expected =
					selected === "direct"
						? 1
						: selected === "refresh"
							? 129
							: selected === "html"
								? 33
								: 65;
				if (summary.written !== expected || summary.failed !== 0 || peak > 8)
					throw new Error("Benchmark behavior mismatch");
				const digest = Bun.CryptoHasher.hash(
					"sha256",
					JSON.stringify(pages),
					"hex",
				);
				const row = {
					scenario: selected,
					variant: label,
					trial,
					ms: run.ms,
					requests,
					peak,
					connections: sockets.size,
					conditional,
					written: summary.written,
					failed: summary.failed,
					unchanged: summary.refresh?.unchanged,
					digest,
				};
				results.push(row);
				console.log(JSON.stringify(row));
			}
	}
	const scenarios = [...new Set(results.map((row) => row.scenario))];
	const median = (values: number[]) =>
		[...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
	const comparison = scenarios.map((scenario) => {
		const rows = results.filter((row) => row.scenario === scenario);
		if (new Set(rows.map((row) => row.digest)).size !== 1)
			throw new Error(`Captured content changed for ${scenario}`);
		const beforeMs = median(
			rows.filter((row) => row.variant === "before").map((row) => row.ms),
		);
		const afterMs = median(
			rows.filter((row) => row.variant === "after").map((row) => row.ms),
		);
		return {
			scenario,
			beforeMs,
			afterMs,
			speedup: beforeMs / afterMs,
			contentIdentical: true,
		};
	});
	await Bun.write(
		join(output, "results.json"),
		`${JSON.stringify(
			{
				runtime: Bun.version,
				baseline: resolve(before),
				candidate: after,
				runs,
				comparison,
				results,
			},
			null,
			2,
		)}\n`,
	);
	console.log(JSON.stringify({ output }));
} finally {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
}
