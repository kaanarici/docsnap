import { expect, test } from "bun:test";
import type { JsonObject } from "../src/core/json.ts";
import type { Settings } from "../src/core/types.ts";
import { inspect } from "../src/read/inspect.ts";
import { pageWarnings, toPage } from "../src/read/page.ts";
import {
	closeChromeSession,
	createChromeSession,
} from "../src/render/session.ts";
import { FakeView, fakeRenderer, rendering } from "./fake-view.ts";
import { okFetch } from "./fixtures.ts";

const url = "https://docs.example.com/guide";
const html = `<html><body><main><h1>Guide</h1><p>${"Readable guide text. ".repeat(12)}</p></main></body></html>`;
const bytes = (text: string) => ({
	data: Buffer.from(text).toString("base64"),
});
const decoded = (value: Uint8Array | undefined) =>
	value && new TextDecoder().decode(value);

const tallPage: Record<string, JsonObject> = {
	"Page.getLayoutMetrics": { cssContentSize: { width: 900, height: 20_000 } },
	"Page.captureScreenshot": bytes("png bytes"),
	"Page.printToPDF": bytes("pdf bytes"),
};

test("screenshots the whole page at the viewport width, clipped past the cap", async () => {
	const view = new FakeView(url, tallPage);
	const renderer = fakeRenderer(view, rendering());
	try {
		const result = await renderer.renderPage(okFetch(url, html), {
			explicitSeed: true,
			capture: { screenshot: true },
		});
		if (!result.ok) throw new Error(result.error);
		expect(decoded(result.capture?.screenshot)).toBe("png bytes");
		expect(result.capture?.screenshotTruncated).toEqual({
			height: 16384,
			pageHeight: 20000,
		});
		const methods = view.calls.map((call) => call.method);
		expect(
			view.calls.find((call) => call.method === "Page.captureScreenshot")
				?.params,
		).toEqual({
			format: "png",
			captureBeyondViewport: true,
			clip: { x: 0, y: 0, width: 1280, height: 16_384, scale: 1 },
		});
		expect(methods).not.toContain("Page.printToPDF");
	} finally {
		await renderer.close();
	}
});

test("prints a tagged PDF with an outline and backgrounds", async () => {
	const view = new FakeView(url, tallPage);
	const renderer = fakeRenderer(view, rendering());
	try {
		const result = await renderer.renderPage(okFetch(url, html), {
			explicitSeed: true,
			capture: { pdf: true },
		});
		if (!result.ok) throw new Error(result.error);
		expect(decoded(result.capture?.pdf)).toBe("pdf bytes");
		expect(result.capture?.screenshotTruncated).toBeUndefined();
		expect(
			view.calls.find((call) => call.method === "Page.printToPDF")?.params,
		).toEqual({
			printBackground: true,
			generateTaggedPDF: true,
			generateDocumentOutline: true,
		});
		expect(view.calls.map((call) => call.method)).not.toContain(
			"Page.captureScreenshot",
		);
	} finally {
		await renderer.close();
	}
});

test("a read renders a readable page for its captures and keeps them", async () => {
	const settings: Settings = { ...rendering(), render: "auto" };
	const chrome = createChromeSession(10_000);
	chrome.browser = fakeRenderer(new FakeView(url, tallPage), settings);
	try {
		const inspection = await inspect(
			{ url, source: "seed", wasSeed: true, fetched: okFetch(url, html) },
			settings,
			{ chrome, capture: { screenshot: true, pdf: true } },
		);
		if (!inspection.record.ok) throw new Error(inspection.record.error);
		const page = toPage(inspection.record, inspection);
		expect(decoded(page.screenshot)).toBe("png bytes");
		expect(decoded(page.pdf)).toBe("pdf bytes");
		// The capture's limits are the page's too.
		expect(page.screenshotTruncated).toEqual({
			height: 16384,
			pageHeight: 20000,
		});
		expect(pageWarnings(page)).toEqual([
			"Screenshot shows the top 16384 of 20000 CSS pixels",
		]);
	} finally {
		await closeChromeSession(chrome);
	}
});

test("a screenshot is a request for Chrome, whatever the render mode", async () => {
	// Reading never goes through Chrome here; the capture still does.
	const settings: Settings = { ...rendering(), render: "never" };
	const chrome = createChromeSession(10_000);
	chrome.browser = fakeRenderer(new FakeView(url, tallPage), settings);
	try {
		const inspection = await inspect(
			{ url, source: "seed", wasSeed: true, fetched: okFetch(url, html) },
			settings,
			{ chrome, capture: { screenshot: true } },
		);
		expect(decoded(inspection.capture?.screenshot)).toBe("png bytes");
	} finally {
		await closeChromeSession(chrome);
	}
});

test("a capture that cannot happen says why on the page", async () => {
	const chrome = createChromeSession(10_000);
	try {
		const data = await inspect(
			{
				url: `${url}.json`,
				source: "seed",
				wasSeed: true,
				fetched: okFetch(`${url}.json`, '{"a":1}', {
					contentType: "application/json",
				}),
			},
			rendering(),
			{ chrome, capture: { screenshot: true } },
		);
		if (!data.record.ok) throw new Error(data.record.error);
		expect(data.captureErrors).toEqual({ screenshot: "the page is not HTML" });
		const page = toPage(data.record, data);
		expect(page.captureErrors).toEqual({ screenshot: "the page is not HTML" });
		expect(pageWarnings(page)).toEqual([
			"Screenshot unavailable: the page is not HTML",
		]);
	} finally {
		await closeChromeSession(chrome);
	}
});
