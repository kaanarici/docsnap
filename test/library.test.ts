import { expect, onTestFinished, test } from "bun:test";
import { join } from "node:path";
import {
	crawl,
	defaultPlugins,
	fetchUrl,
	formatPage,
	InputError,
	map,
	type Plugin,
	parseHTML,
	read,
	writeFolder,
} from "../src/index.ts";
import { allowTestOrigin, tempDir } from "./fixtures.ts";

const page = (title: string, links = "") =>
	new Response(
		`<main><h1>${title}</h1><p>${`${title} documentation for the library test. `.repeat(8)}</p>${links}</main>`,
		{ headers: { "content-type": "text/html" } },
	);

function docsSite() {
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /\n");
			if (path === "/docs/")
				return page("Docs", '<a href="/docs/guide">Guide</a>');
			if (path === "/docs/guide") return page("Guide");
			if (path === "/data.json")
				return Response.json({ items: [{ name: "a" }, { name: "b" }] });
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	allowTestOrigin(origin);
	return origin;
}

const quiet = { render: "never" as const };

test("reads, maps, crawls, and writes folders in-process with typed results", async () => {
	const origin = docsSite();

	const guide = await read(`${origin}/docs/guide`, quiet);
	if (!guide.ok) throw new Error(guide.error);
	expect(guide).toMatchObject({
		title: "Guide",
		contentTrust: "unverified_web",
	});
	expect(formatPage(guide, "text")).toContain("Guide documentation");

	expect(await map(`${origin}/docs/`, quiet)).toMatchObject({
		scope: "/docs/",
		urls: [
			{ url: `${origin}/docs/`, source: "seed" },
			{ url: `${origin}/docs/guide` },
		],
	});

	const run = crawl(`${origin}/docs/`, quiet);
	const { seed, scope } = await run.discovery;
	const folder = await writeFolder(
		join(await tempDir("library"), "docs"),
		run,
		{
			seedUrl: seed,
			scope,
			complete: async () => (await run.summary).complete,
		},
	);
	expect(folder).toMatchObject({ pages: 2, complete: true });
	expect(await run.summary).toMatchObject({ pages: 2, failed: 0 });
});

test("gives a scraper raw fetches, a DOM, and plugin hooks", async () => {
	const origin = docsSite();
	const raw = await fetchUrl(`${origin}/data.json`);
	expect(raw.ok && JSON.parse(raw.body)).toEqual({
		items: [{ name: "a" }, { name: "b" }],
	});
	const html = await fetchUrl(`${origin}/docs/guide`);
	const { document } = parseHTML(html.body);
	expect(document.querySelector("h1")?.textContent).toBe("Guide");

	const headings: Plugin = {
		name: "headings",
		async extract({ document }) {
			if (!document) return undefined;
			const titles = [...document.querySelectorAll("h1")].map(
				(heading) => heading.textContent,
			);
			return { markdown: titles.join("\n"), data: { titles } };
		},
	};
	const scraped = await read(`${origin}/docs/guide`, {
		...quiet,
		plugins: [...defaultPlugins, headings],
	});
	expect(scraped).toMatchObject({
		ok: true,
		plugin: "headings",
		data: { titles: ["Guide"] },
	});
});

test("invalid options throw InputError before any request", async () => {
	await expect(read("http://127.0.0.1/secret")).rejects.toBeInstanceOf(
		InputError,
	);
	expect(() => crawl("https://docs.example.com", { max: 0 })).toThrow(
		InputError,
	);
	await expect(
		read("https://docs.example.com", { section: "a", fragment: "b" }),
	).rejects.toBeInstanceOf(InputError);
});
