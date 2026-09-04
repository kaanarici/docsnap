import { expect, test } from "bun:test";
import { extractPage } from "../src/extract/html.ts";
import {
	chromeStopped,
	createChromeSession,
	maxConsecutiveRenderMisses,
	needsChrome,
	needsChromeFetch,
	skipChrome,
} from "../src/render/session.ts";
import { okFetch } from "./fixtures.ts";

test("selects Chrome only for extracted app-shell failures", async () => {
	for (const [body, expected] of [
		['<div id="app"></div><script src="/app.js"></script>', true],
		[
			"<main><h1>Guide</h1><p>Capture public documentation with DocSnap.</p></main>",
			false,
		],
		["<html><body></body></html>", false],
		["<main><h1>Sign in</h1><p>Please sign in to continue</p></main>", false],
	] as const) {
		const record = await extractPage({
			source: "seed",
			wasSeed: true,
			result: okFetch("https://docs.example.com/app", body),
		});
		expect(needsChrome(record)).toBe(expected);
	}
});

test("queues Chrome for fetched app shells using the same kind classifier", () => {
	const url = "https://docs.example.com/app";
	expect(
		needsChromeFetch(
			okFetch(
				url,
				`<html><head><title>Docs</title></head><body><div id="__next"></div><script src="/app.js"></script></body></html>`,
			),
		),
	).toBe(true);
	expect(
		needsChromeFetch(
			okFetch(
				url,
				`<html><body><main><h1>Install</h1><p>Run the capture command against a public documentation site.</p></main></body></html>`,
			),
		),
	).toBe(false);
});

test("shares the miss budget used by pipeline and map", () => {
	const session = createChromeSession();
	expect(chromeStopped(session)).toBe(false);
	session.misses = maxConsecutiveRenderMisses;
	expect(chromeStopped(session)).toBe(true);
	skipChrome(session, 4, "no_recovery");
	expect(session).toMatchObject({
		skipped: 4,
		truncated: true,
		stopReason: "no_recovery",
	});
});
