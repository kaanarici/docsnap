import { z } from "zod";
import { type JsonObject, parseWith } from "../core/json.ts";
import { type Tab, viewport } from "./browser.ts";
import { attachEmbedded } from "./embedded.ts";
import { renderedPageExpression, renderedPageSchema } from "./page.ts";
import type { Run } from "./run.ts";

// Largest screenshot, in CSS pixels. Taller pages are clipped and say so.
const maxCaptureWidth = 4_096;
const maxCaptureHeight = 16_384;

// Page.getLayoutMetrics, as far as a screenshot reads it.
const layoutResult = z.object({
	cssContentSize: z.object({ width: z.number(), height: z.number() }),
});

export type CaptureRequest = { screenshot?: boolean; pdf?: boolean };

// PNG and PDF bytes of the rendered page, and what limited them.
export type RenderCapture = {
	screenshot?: Uint8Array;
	// Set when the screenshot stops at the height cap.
	screenshotTruncated?: { height: number; pageHeight: number };
	pdf?: Uint8Array;
};

// The page's HTML. What the page's own world cannot reach (cross-origin
// frames, closed shadow roots) is attached in an isolated world first;
// when that fails, the page is read without it.
export async function serialize(
	tab: Tab,
	run: Run,
	closedHosts: number,
	maxBytes: number,
) {
	const { report, signal } = run;
	const expression = renderedPageExpression(maxBytes);
	const embedded = await attachEmbedded(tab, run, closedHosts, maxBytes).catch(
		(error: unknown) => {
			if (signal.aborted) throw error;
			return undefined;
		},
	);
	if (embedded) {
		const page = parseWith(
			renderedPageSchema,
			await tab
				.evaluateIn(embedded.world, expression, signal)
				.catch(() => undefined),
		);
		if (page?.html && !page.exceeded) {
			if (embedded.frames) report.frames = embedded.frames;
			if (embedded.closedShadowRoots)
				report.closedShadowRoots = embedded.closedShadowRoots;
			return page;
		}
		report.truncated = true;
	}
	return parseWith(renderedPageSchema, await tab.evaluate(expression, signal));
}

export async function capture(
	tab: Tab,
	wanted: CaptureRequest,
	signal: AbortSignal,
): Promise<RenderCapture> {
	const capture: RenderCapture = {};
	if (wanted.screenshot) {
		const size = parseWith(
			layoutResult,
			await tab.send("Page.getLayoutMetrics", {}, signal),
		)?.cssContentSize;
		// The whole page at the viewport's width; wider content keeps its
		// width, up to the cap.
		const width = Math.min(
			maxCaptureWidth,
			Math.max(viewport.width, Math.ceil(size?.width ?? 0)),
		);
		const pageHeight = Math.ceil(size?.height || viewport.height);
		const height = Math.min(maxCaptureHeight, pageHeight);
		const shot = decoded(
			await tab.send(
				"Page.captureScreenshot",
				{
					format: "png",
					captureBeyondViewport: true,
					clip: { x: 0, y: 0, width, height, scale: 1 },
				},
				signal,
			),
		);
		if (shot) capture.screenshot = shot;
		if (pageHeight > height)
			capture.screenshotTruncated = { height, pageHeight };
	}
	if (wanted.pdf) {
		const pdf = decoded(
			await tab.send(
				"Page.printToPDF",
				{
					printBackground: true,
					generateTaggedPDF: true,
					generateDocumentOutline: true,
				},
				signal,
			),
		);
		if (pdf) capture.pdf = pdf;
	}
	return capture;
}

// The base64 data a capture command answers with.
function decoded(response: JsonObject) {
	const data = response["data"];
	return typeof data === "string" ? Buffer.from(data, "base64") : undefined;
}
