import { expect, onTestFinished, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { buildPipelineConfig } from "../src/core/config.ts";
import { runPipeline } from "../src/core/pipeline.ts";
import { markdownAlternateUrl } from "../src/fetch/candidate.ts";
import { setTestEnv, tempDir } from "./fixtures.ts";

const htmlPage = (title: string, links = "") =>
	new Response(
		`<html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${`${title} rendered as HTML. `.repeat(12)}</p>${links}</main></body></html>`,
		{ headers: { "content-type": "text/html" } },
	);
const markdownPage = (title: string, links = "") =>
	new Response(
		`# ${title}\n\n${`${title} served as Markdown. `.repeat(12)}\n\n${links}`,
		{ headers: { "content-type": "text/markdown" } },
	);

function serve(
	routes: (path: string) => Response | undefined,
	robots = "User-agent: *\nAllow: /\n",
) {
	const requests: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const path = new URL(request.url).pathname;
			requests.push(path);
			if (path === "/robots.txt") return new Response(robots);
			return routes(path) ?? new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	setTestEnv("DOCSNAP_ALLOW_TEST_HOST", origin);
	return { origin, requests };
}

async function manifest(outDir: string) {
	return (await readFile(`${outDir}/manifest.jsonl`, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}

test("maps page URLs to Markdown alternates", () => {
	const base = "https://docs.example.com";
	expect(markdownAlternateUrl(`${base}/guide`)).toBe(`${base}/guide.md`);
	expect(markdownAlternateUrl(`${base}/guide/`)).toBe(`${base}/guide/index.md`);
	expect(markdownAlternateUrl(`${base}/guide.html`)).toBe(`${base}/guide.md`);
	expect(markdownAlternateUrl(`${base}/guide.md`)).toBeUndefined();
	expect(markdownAlternateUrl(`${base}/guide?v=2`)).toBeUndefined();
	expect(markdownAlternateUrl(`${base}/report.pdf`)).toBeUndefined();
});

test("captures a site through Markdown alternates without fetching the HTML pages", async () => {
	const { origin, requests } = serve((path) => {
		if (path === "/docs/")
			return htmlPage("Docs", '<a href="/docs/a">A</a><a href="/docs/b">B</a>');
		if (path === "/docs/index.md")
			return markdownPage("Docs", "[A](/docs/a)\n[B](/docs/b)");
		if (path === "/docs/a.md") return markdownPage("Alpha");
		if (path === "/docs/b.md") return markdownPage("Beta");
		if (path === "/docs/a" || path === "/docs/b") return htmlPage(path);
		return undefined;
	});
	const outDir = await tempDir("alternates-site");
	const result = await runPipeline(
		buildPipelineConfig({
			seedUrl: `${origin}/docs/`,
			outDir,
			max: 3,
			cache: false,
		}),
	);
	expect(result.summary).toMatchObject({ ok: true, written: 3, failed: 0 });
	expect(
		(await manifest(outDir)).map((record) => [
			record.url,
			record.sourceUrl,
			record.extractor,
		]),
	).toEqual([
		[`${origin}/docs/`, `${origin}/docs/index.md`, "markdown"],
		[`${origin}/docs/a`, `${origin}/docs/a.md`, "markdown"],
		[`${origin}/docs/b`, `${origin}/docs/b.md`, "markdown"],
	]);
	expect(requests.filter((path) => /^\/docs\/[ab]$/.test(path))).toEqual([]);
	expect(await readFile(`${outDir}/a.md`, "utf8")).toContain(
		"Alpha served as Markdown",
	);
});

test("stops probing alternates after the first miss on an origin", async () => {
	const { origin, requests } = serve((path) => {
		if (path.endsWith(".md")) return undefined;
		if (path === "/docs/")
			return htmlPage(
				"Docs",
				'<a href="/docs/a">A</a><a href="/docs/b">B</a><a href="/docs/c">C</a>',
			);
		if (/^\/docs\/[abc]$/.test(path)) return htmlPage(path);
		return undefined;
	});
	const outDir = await tempDir("alternates-miss");
	const result = await runPipeline(
		buildPipelineConfig({
			seedUrl: `${origin}/docs/`,
			outDir,
			max: 4,
			cache: false,
		}),
	);
	expect(result.summary).toMatchObject({ ok: true, written: 4 });
	expect(requests.filter((path) => path.endsWith(".md"))).toEqual([
		"/docs/index.md",
	]);
	expect((await manifest(outDir)).every((record) => !record.sourceUrl)).toBe(
		true,
	);
});

test("keeps the explicit page but lets robots.txt veto its alternate", async () => {
	const { origin, requests } = serve((path) => {
		if (path === "/guide") return htmlPage("Guide");
		if (path === "/guide.md") return markdownPage("Guide");
		return undefined;
	}, "User-agent: *\nDisallow: /guide.md\n");
	const outDir = await tempDir("alternates-robots");
	const result = await runPipeline(
		buildPipelineConfig({
			seedUrl: `${origin}/guide`,
			outDir,
			pageOnly: true,
			cache: false,
		}),
	);
	expect(result.summary).toMatchObject({ ok: true, written: 1 });
	expect(requests).not.toContain("/guide.md");
	expect(await readFile(`${outDir}/index.md`, "utf8")).toContain(
		"Guide rendered as HTML",
	);
});
