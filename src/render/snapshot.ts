import { z } from "zod";
import { errorMessage } from "../core/errors.ts";
import { type JsonObject, parseWith } from "../core/json.ts";
import type {
	CaptureFailure,
	CaptureKind,
	Captures,
	PdfCapture,
	ScreenshotCapture,
} from "../core/types.ts";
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

// The captures a render is asked for.
export type CaptureRequest = Partial<Record<CaptureKind, boolean>>;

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

// Each capture asked for: its bytes, or why Chrome gave none. One capture
// failing leaves the others, and the render, as they are.
export async function capture(
	tab: Tab,
	wanted: CaptureRequest,
	signal: AbortSignal,
): Promise<Captures> {
	const captures: Captures = {};
	if (wanted.screenshot)
		captures.screenshot = await taken(signal, () => screenshot(tab, signal));
	if (wanted.pdf)
		captures.pdf = await taken(signal, () => printed(tab, signal));
	return captures;
}

// The whole page at the viewport's width; wider content keeps its width,
// and a taller page its top, up to the cap.
async function screenshot(
	tab: Tab,
	signal: AbortSignal,
): Promise<ScreenshotCapture> {
	const size = parseWith(
		layoutResult,
		await tab.send("Page.getLayoutMetrics", {}, signal),
	)?.cssContentSize;
	const width = Math.min(
		maxCaptureWidth,
		Math.max(viewport.width, Math.ceil(size?.width ?? 0)),
	);
	const pageHeight = Math.ceil(size?.height || viewport.height);
	const height = Math.min(maxCaptureHeight, pageHeight);
	const bytes = decoded(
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
	if (!bytes) return { ok: false, error: "Chrome returned no image" };
	return pageHeight > height
		? { ok: true, bytes, truncated: { height, pageHeight } }
		: { ok: true, bytes };
}

async function printed(tab: Tab, signal: AbortSignal): Promise<PdfCapture> {
	const bytes = decoded(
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
	return bytes
		? { ok: true, bytes }
		: { ok: false, error: "Chrome returned no PDF" };
}

// A capture, or what stopped Chrome taking it. A render that ran out of
// time fails whole, as it would anywhere else.
async function taken<Capture>(
	signal: AbortSignal,
	take: () => Promise<Capture>,
): Promise<Capture | CaptureFailure> {
	try {
		return await take();
	} catch (error) {
		if (signal.aborted) throw error;
		return { ok: false, error: errorMessage(error) };
	}
}

// The bytes of the base64 data a capture command answers with, if any.
function decoded(response: JsonObject) {
	const data = response["data"];
	if (typeof data !== "string") return undefined;
	const bytes = Buffer.from(data, "base64");
	return bytes.length ? bytes : undefined;
}
