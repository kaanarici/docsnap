import { expect, onTestFinished, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { capture, InputError, map, refresh } from "../src/index.ts";
import { setTestEnv, tempDir } from "./fixtures.ts";

const page = (title: string, links = "") =>
	new Response(
		`<main><h1>${title}</h1><p>${`${title} documentation for the library test. `.repeat(8)}</p>${links}</main>`,
		{ headers: { "content-type": "text/html" } },
	);

test("captures, maps, and refreshes in-process with typed results", async () => {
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
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	setTestEnv("DOCSNAP_ALLOW_TEST_HOST", origin);
	const outDir = await tempDir("library");

	const captured = await capture({
		url: `${origin}/docs/`,
		outDir,
		max: 2,
		cache: false,
	});
	expect(captured).toMatchObject({
		ok: true,
		outDir,
		message: "Captured the requested limit of 2 pages. More pages may exist.",
		summary: { written: 2, failed: 0 },
	});
	expect(captured.pages.map((record) => record.url)).toEqual([
		`${origin}/docs/`,
		`${origin}/docs/guide`,
	]);
	const guide = captured.pages[1];
	if (!guide?.ok) throw new Error("guide was not captured");
	expect(guide.title).toBe("Guide");
	expect(guide.sections[0]?.tokens).toBeGreaterThan(0);
	expect(await readFile(`${outDir}/${guide.outputPath}`, "utf8")).toContain(
		"Guide documentation for the library test.",
	);

	const mapped = await map({ url: `${origin}/docs/`, max: 5, cache: false });
	expect(mapped).toMatchObject({ ok: true, complete: true });
	expect(mapped.entries.map((entry) => entry.url)).toEqual([
		`${origin}/docs/`,
		`${origin}/docs/guide`,
	]);

	const refreshed = await refresh({ outDir, cache: false });
	expect(refreshed).toMatchObject({
		ok: true,
		message: "Refreshed 2 pages. Nothing changed.",
		summary: { refresh: { unchanged: 2, changed: 0, new: 0, removed: 0 } },
	});

	await expect(
		capture({ url: "http://127.0.0.1/private", cache: false }),
	).rejects.toBeInstanceOf(InputError);
	await expect(
		refresh({ outDir: await tempDir("library-missing"), cache: false }),
	).rejects.toBeInstanceOf(InputError);
});
