import { expect, test } from "bun:test";
import { extractPage } from "../src/extract/page.ts";
import {
	chromeStopped,
	chromeSummary,
	closeChromeSession,
	crawlChromeBudgetMs,
	createChromeSession,
	maxConsecutiveRenderMisses,
	needsChrome,
	renderChromePage,
	skipChrome,
} from "../src/render/session.ts";
import { FakeView, fakeRenderer, rendering } from "./fake-view.ts";
import { okFetch, testSettings } from "./fixtures.ts";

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
		const { record } = await extractPage({
			source: "seed",
			wasSeed: true,
			result: okFetch("https://docs.example.com/app", body),
		});
		expect(needsChrome(record)).toBe(expected);
	}
});

test("stops rendering after repeated misses and reports skipped pages", () => {
	const session = createChromeSession(10_000);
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

test("an exhausted time budget stops rendering before Chrome opens", async () => {
	const session = createChromeSession(0);
	const rendered = await renderChromePage(
		session,
		{
			source: "seed",
			wasSeed: true,
			result: okFetch("https://docs.example.com/app", '<div id="app"></div>'),
		},
		testSettings(),
	);
	expect(rendered).toBeUndefined();
	expect(session).toMatchObject({
		attempted: 0,
		truncated: true,
		stopReason: "budget",
	});
	expect(session.browser).toBeUndefined();
	expect(chromeStopped(session)).toBe(true);
	// Nothing was attempted, so there is nothing to report.
	expect(chromeSummary(session)).toBeUndefined();
});

test("gives a crawl five seconds of Chrome per page, within bounds", () => {
	const settings = testSettings({ timeoutMs: 10_000 });
	expect(crawlChromeBudgetMs(settings, 1)).toBe(10_000);
	expect(crawlChromeBudgetMs(settings, 4)).toBe(20_000);
	expect(crawlChromeBudgetMs(settings, 100)).toBe(120_000);
});

test("renders on one session take turns instead of refusing each other", async () => {
	const url = "https://docs.example.com/app";
	const settings = rendering();
	const session = createChromeSession(10_000);
	session.browser = fakeRenderer(new FakeView(url), settings);
	const input = {
		source: "seed" as const,
		wasSeed: true as const,
		result: okFetch(url, '<div id="app"></div>'),
	};
	try {
		const rendered = await Promise.all(
			[1, 2, 3].map(() => renderChromePage(session, input, settings)),
		);
		expect(rendered.map((result) => result?.ok)).toEqual([true, true, true]);
		expect(session.attempted).toBe(3);
	} finally {
		await closeChromeSession(session);
	}
});
