import { expect, onTestFinished, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { buildPipelineConfig } from "../src/core/config.ts";
import { runPipeline } from "../src/core/pipeline.ts";
import {
	fetchCandidate,
	markdownAlternateUrl,
} from "../src/fetch/candidate.ts";
import { allowTestOrigin, tempDir, testConfig } from "./fixtures.ts";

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
	allowTestOrigin(origin);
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
			preferMarkdown: true,
			seedUrl: `${origin}/docs/`,
			outDir,
			max: 3,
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
			preferMarkdown: true,
			seedUrl: `${origin}/docs/`,
			outDir,
			max: 4,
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

test("keeps alternate support deterministic when concurrent probes finish out of order", async () => {
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			requests.push(path);
			if (path === "/docs/index.md") return markdownPage("Docs");
			if (path === "/docs/a.md") {
				await Bun.sleep(5);
				return new Response("missing", { status: 404 });
			}
			if (path === "/docs/b.md") {
				await Bun.sleep(25);
				return markdownPage("Beta");
			}
			if (path === "/docs/c.md") return markdownPage("Gamma");
			return htmlPage(path);
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	allowTestOrigin(origin);
	const config = testConfig("unused", {
		preferMarkdown: true,
		seedUrl: `${origin}/docs/`,
		pageOnly: false,
		max: 4,
		concurrency: 2,
		perOrigin: 2,
	});
	await fetchCandidate({ url: `${origin}/docs/`, source: "seed" }, config);
	await Promise.all(
		["a", "b"].map((page) =>
			fetchCandidate(
				{ url: `${origin}/docs/${page}`, source: "crawl" },
				config,
			),
		),
	);
	await fetchCandidate({ url: `${origin}/docs/c`, source: "crawl" }, config);
	expect(requests).not.toContain("/docs/c.md");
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
			preferMarkdown: true,
			seedUrl: `${origin}/guide`,
			outDir,
			pageOnly: true,
		}),
	);
	expect(result.summary).toMatchObject({ ok: true, written: 1 });
	expect(requests).not.toContain("/guide.md");
	expect(await readFile(`${outDir}/index.md`, "utf8")).toContain(
		"Guide rendered as HTML",
	);
});

test("repairs a corrupted conditional page from its Markdown alternate", async () => {
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			requests.push(path);
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /");
			if (path === "/docs/index.md") {
				if (request.headers.get("if-none-match") === '"index"') {
					return new Response(null, {
						status: 304,
						headers: { etag: '"index"' },
					});
				}
				const response = markdownPage("Docs", "[Alpha](/docs/a)");
				response.headers.set("etag", '"index"');
				return response;
			}
			if (path === "/docs/a.md") {
				if (request.headers.get("if-none-match") === '"alpha"') {
					return new Response(null, {
						status: 304,
						headers: { etag: '"alpha"' },
					});
				}
				const response = markdownPage("Alpha");
				response.headers.set("etag", '"alpha"');
				return response;
			}
			if (path === "/docs/" || path === "/docs/a")
				return htmlPage("Wrong source");
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	allowTestOrigin(origin);
	const outDir = await tempDir("alternate-repair");
	const config = buildPipelineConfig({
		preferMarkdown: true,
		seedUrl: `${origin}/docs/`,
		outDir,
		max: 2,
	});
	await runPipeline(config);
	const alpha = (await manifest(outDir)).find((record) =>
		record.url.endsWith("/a"),
	);
	expect(alpha).toBeDefined();
	await writeFile(`${outDir}/${alpha.outputPath}`, "corrupted\n");
	requests.length = 0;
	await runPipeline(config);
	expect(requests).not.toContain("/docs/a");
	expect(await readFile(`${outDir}/${alpha.outputPath}`, "utf8")).toContain(
		"Alpha served as Markdown",
	);
});

test("default page capture fetches the requested page without speculative requests", async () => {
	const { origin, requests } = serve((path) =>
		path === "/guide" ? htmlPage("Direct") : undefined,
	);
	const outDir = await tempDir("direct-capture");
	const result = await runPipeline(
		buildPipelineConfig({ seedUrl: `${origin}/guide`, outDir, pageOnly: true }),
	);
	expect(result.summary.written).toBe(1);
	expect(result.summary.preferMarkdown).toBe(false);
	expect(requests).toEqual(["/guide"]);
	expect(await readFile(`${outDir}/index.md`, "utf8")).toContain(
		"Direct rendered as HTML",
	);
});

test("unreadable capture can recover Markdown without refetching the original", async () => {
	const { origin, requests } = serve((path) => {
		if (path === "/guide")
			return new Response('<html><body><div id="root"></div></body></html>', {
				headers: { "content-type": "text/html" },
			});
		if (path === "/guide.md") return markdownPage("Recovered");
		return undefined;
	});
	const outDir = await tempDir("direct-recovery");
	const result = await runPipeline(
		buildPipelineConfig({ seedUrl: `${origin}/guide`, outDir, pageOnly: true }),
	);
	expect(result.summary.written).toBe(1);
	expect(requests).toEqual(["/guide", "/robots.txt", "/guide.md"]);
	expect((await manifest(outDir))[0].sourceUrl).toBe(`${origin}/guide.md`);
});

test("unreadable capture keeps robots protection for guessed recovery URLs", async () => {
	const { origin, requests } = serve(
		(path) =>
			path === "/guide"
				? new Response('<html><body><div id="root"></div></body></html>', {
						headers: { "content-type": "text/html" },
					})
				: undefined,
		"User-agent: *\nDisallow: /guide.md\n",
	);
	const result = await runPipeline(
		buildPipelineConfig({
			seedUrl: `${origin}/guide`,
			outDir: await tempDir("direct-blocked-recovery"),
			pageOnly: true,
		}),
	);
	expect(result.summary.written).toBe(0);
	expect(requests).toEqual(["/guide", "/robots.txt"]);
});

test("failed Markdown recovery does not download the original twice", async () => {
	const { origin, requests } = serve((path) =>
		path === "/guide"
			? new Response('<html><body><div id="root"></div></body></html>', {
					headers: { "content-type": "text/html" },
				})
			: undefined,
	);
	const result = await runPipeline(
		buildPipelineConfig({
			seedUrl: `${origin}/guide`,
			outDir: await tempDir("failed-recovery"),
			pageOnly: true,
		}),
	);
	expect(result.summary.written).toBe(0);
	expect(requests).toEqual(["/guide", "/robots.txt", "/guide.md"]);
});

test("refresh never sends a Markdown alternate validator to the original page", async () => {
	let refreshed = false;
	const validators: Array<string | null> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /");
			if (path === "/guide.md") {
				const response = markdownPage("Recovered");
				response.headers.set("etag", '"shared"');
				return response;
			}
			if (path === "/guide") {
				validators.push(request.headers.get("if-none-match"));
				if (request.headers.has("if-none-match"))
					return new Response(null, { status: 304 });
				return refreshed
					? htmlPage("Updated HTML")
					: new Response('<html><body><div id="root"></div></body></html>', {
							headers: { "content-type": "text/html" },
						});
			}
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	allowTestOrigin(server.url.origin);
	const outDir = await tempDir("alternate-validator");
	const options = {
		seedUrl: `${server.url.origin}/guide`,
		outDir,
		pageOnly: true,
	};
	await runPipeline(buildPipelineConfig(options));
	refreshed = true;
	await runPipeline(buildPipelineConfig(options));
	expect(validators).toEqual([null, null]);
	expect(await readFile(`${outDir}/index.md`, "utf8")).toContain(
		"Updated HTML rendered as HTML",
	);
});
