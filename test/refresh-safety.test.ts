import { expect, onTestFinished, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { buildPipelineConfig } from "../src/core/config.ts";
import { runPipeline } from "../src/core/pipeline.ts";
import { allowTestOrigin, tempDir } from "./fixtures.ts";

const page = (title: string, links = "") =>
	new Response(
		`<main><h1>${title}</h1><p>${title} documentation.</p>${links}</main>`,
		{ headers: { "content-type": "text/html" } },
	);

test("refresh removes pages that are no longer linked", async () => {
	let mode: "baseline" | "removed" = "baseline";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /");
			if (path === "/docs/") return page("Docs", '<a href="/docs/hub">Hub</a>');
			if (path === "/docs/hub") {
				return page(
					"Hub",
					mode === "removed"
						? '<a href="/docs/a">A</a><a href="/docs/c">C</a>'
						: '<a href="/docs/a">A</a><a href="/docs/b">B</a>',
				);
			}
			if (path === "/docs/a") return page("Alpha");
			if (path === "/docs/b" && mode === "baseline") return page("Beta");
			if (path === "/docs/c" && mode === "removed") return page("Gamma");
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = `http://127.0.0.1:${server.port}`;
	allowTestOrigin(origin);
	const config = (outDir: string) =>
		buildPipelineConfig({
			seedUrl: `${origin}/docs/`,
			outDir,
			max: 4,
			concurrency: 2,
		});

	const outDir = await tempDir("refresh-remove");
	await runPipeline(config(outDir));
	mode = "removed";
	const refreshed = await runPipeline(config(outDir));
	expect(refreshed.summary.refresh).toMatchObject({ new: 1, removed: 1 });
	const urls = (await readFile(`${outDir}/manifest.jsonl`, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line).url);
	expect(urls).toEqual([
		`${origin}/docs/`,
		`${origin}/docs/hub`,
		`${origin}/docs/a`,
		`${origin}/docs/c`,
	]);
});

test("leaves a corpus untouched when refresh discovery is incomplete", async () => {
	let unavailable = false;
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /");
			if (path === "/docs/") return page("Docs", '<a href="/docs/hub">Hub</a>');
			if (path === "/docs/hub") {
				return unavailable
					? new Response("unavailable", { status: 503 })
					: page("Hub", '<a href="/docs/a">A</a><a href="/docs/b">B</a>');
			}
			if (path === "/docs/a") return page("Alpha");
			if (path === "/docs/b") return page("Beta");
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = `http://127.0.0.1:${server.port}`;
	allowTestOrigin(origin);
	const outDir = await tempDir("refresh-incomplete");
	const config = buildPipelineConfig({
		seedUrl: `${origin}/docs/`,
		outDir,
		max: 4,
		concurrency: 2,
	});
	await runPipeline(config);
	const before = await readFile(`${outDir}/manifest.jsonl`, "utf8");
	unavailable = true;
	await expect(runPipeline(config)).rejects.toThrow("Refresh was incomplete");
	expect(await readFile(`${outDir}/manifest.jsonl`, "utf8")).toBe(before);
});

test("captures the same corpus regardless of response timing", async () => {
	const pages = 30;
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /");
			await Bun.sleep(Math.floor(Math.random() * 25));
			const etag = `"${Bun.hash(path)}"`;
			if (request.headers.get("if-none-match") === etag) {
				return new Response(null, { status: 304, headers: { etag } });
			}
			const withEtag = (response: Response) => {
				response.headers.set("etag", etag);
				return response;
			};
			if (path === "/docs/") {
				const links = Array.from(
					{ length: pages },
					(_, index) => `<a href="/docs/page-${index}">Page ${index}</a>`,
				).join("");
				return withEtag(page("Docs", links));
			}
			const match = path.match(/^\/docs\/page-(\d+)$/);
			if (!match) return new Response("missing", { status: 404 });
			const index = Number(match[1]);
			const next = (index + 7) % pages;
			return withEtag(
				page(`Page ${index}`, `<a href="/docs/page-${next}">Next</a>`),
			);
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = `http://127.0.0.1:${server.port}`;
	allowTestOrigin(origin);
	const config = (outDir: string) =>
		buildPipelineConfig({
			seedUrl: `${origin}/docs/`,
			outDir,
			max: 8,
			concurrency: 4,
		});

	const first = await tempDir("deterministic-a");
	const second = await tempDir("deterministic-b");
	await runPipeline(config(first));
	await runPipeline(config(second));
	const manifest = async (dir: string) =>
		(await readFile(`${dir}/manifest.jsonl`, "utf8"))
			.trim()
			.split("\n")
			.map((line) => {
				const { fetchedAt: _fetchedAt, ...record } = JSON.parse(line);
				return record;
			});
	const firstManifest = await manifest(first);
	expect(firstManifest).toHaveLength(8);
	expect(await manifest(second)).toEqual(firstManifest);

	const rawBefore = await readFile(`${first}/manifest.jsonl`, "utf8");
	const rerun = await runPipeline(config(first));
	expect(rerun.summary.ok).toBe(true);
	expect(rerun.summary.refresh).toMatchObject({
		new: 0,
		changed: 0,
		unchanged: 8,
		removed: 0,
	});
	expect(await readFile(`${first}/manifest.jsonl`, "utf8")).toBe(rawBefore);
});

test("fetches each crawl child once while expanding the corpus", async () => {
	const requests = new Map<string, number>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			requests.set(path, (requests.get(path) ?? 0) + 1);
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /");
			if (path === "/docs/") {
				const links = Array.from(
					{ length: 15 },
					(_, index) => `<a href="/docs/${index}">Page ${index}</a>`,
				).join("");
				return page("Docs", links);
			}
			if (/^\/docs\/\d+$/.test(path)) return page(path);
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	allowTestOrigin(origin);
	const result = await runPipeline(
		buildPipelineConfig({
			seedUrl: `${origin}/docs/`,
			outDir: await tempDir("crawl-once"),
			max: 16,
			concurrency: 8,
		}),
	);
	expect(result.summary.written).toBe(16);
	for (let index = 0; index < 15; index++) {
		expect(requests.get(`/docs/${index}`)).toBe(1);
	}
});
