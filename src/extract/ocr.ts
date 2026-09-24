import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { type JsonValue, parseJsonValue } from "../core/json.ts";
import {
	canSandbox,
	type HelperCommand,
	osascript,
	tesseractHelper,
	visionHelper,
} from "./ocr-sandbox.ts";

// Reads the text in images and scanned PDF pages on this machine. On macOS
// that is Apple's Vision framework, driven through osascript so there is
// nothing to install or compile. Elsewhere tesseract reads images when it is
// installed. Either runs as a helper process, sandboxed on macOS (see
// ocr-sandbox.ts). The bytes never leave the machine.

export type OcrEngine = "vision" | "tesseract";

export type OcrPage = { text: string; confidence: number };

// Recognized text by page: 1-based PDF page numbers, or 0 for an image.
// Pages OCR could not read are missing, and failure says why.
export type OcrResult = {
	engine: OcrEngine;
	pages: Map<number, OcrPage>;
	failure?: string;
};

export const ocrEngineNames: Record<OcrEngine, string> = {
	vision: "Apple Vision",
	tesseract: "tesseract",
};

// Rendered PDF pages: 144 dpi, and no side longer than this.
const maxPageSide = 4_000;

// Reads stdin as an image, or as a PDF whose listed pages it renders, and
// prints each page's lines as [text, confidence, x, y, width, height] in
// unit coordinates with the origin at the bottom left. Language correction
// stays off: it rewrites code toward words ("Client({" read as "Client ({").
const visionScript = `
ObjC.import("Vision");
ObjC.import("Quartz");
ObjC.import("AppKit");
function lines(handler) {
	const request = $.VNRecognizeTextRequest.alloc.init;
	request.recognitionLevel = 0;
	request.usesLanguageCorrection = false;
	request.automaticallyDetectsLanguage = true;
	const error = $();
	if (!handler.performRequestsError($([request]), error))
		throw new Error(ObjC.unwrap(error.localizedDescription));
	const results = request.results;
	const found = [];
	for (let index = 0; index < results.count; index++) {
		const observation = results.objectAtIndex(index);
		const box = observation.boundingBox;
		const candidate = observation.topCandidates(1).objectAtIndex(0);
		found.push([ObjC.unwrap(candidate.string), candidate.confidence, box.origin.x, box.origin.y, box.size.width, box.size.height]);
	}
	return found;
}
// Vision fails a page now and then and reads it on a second try.
function attempt(read) {
	try {
		return [read()];
	} catch (first) {
		try {
			return [read()];
		} catch (error) {
			return [null, String(error.message)];
		}
	}
}
function run(argv) {
	const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
	if (argv[0] === "image")
		return JSON.stringify([[0, ...attempt(() => lines($.VNImageRequestHandler.alloc.initWithDataOptions(data, $())))]]);
	const pdf = $.PDFDocument.alloc.initWithData(data);
	if (pdf.isNil()) throw new Error("unreadable PDF");
	return JSON.stringify(argv.slice(1).map(Number).map((number) => {
		if (number < 1 || number > pdf.pageCount) return [number, []];
		return [number, ...attempt(() => {
			const page = pdf.pageAtIndex(number - 1);
			const size = page.boundsForBox(0).size;
			const scale = Math.min(2, ${maxPageSide} / Math.max(size.width, size.height));
			const image = page.thumbnailOfSizeForBox($.NSMakeSize(size.width * scale, size.height * scale), 0);
			// Encoded pixels: Vision cannot read the lazy image of some scans.
			return lines($.VNImageRequestHandler.alloc.initWithDataOptions(image.TIFFRepresentation, $()));
		})];
	}));
}
`;

type VisionLine = [
	text: string,
	confidence: number,
	x: number,
	y: number,
	width: number,
	height: number,
];

const isVisionLine = (value: JsonValue): value is VisionLine =>
	Array.isArray(value) &&
	value.length === 6 &&
	typeof value[0] === "string" &&
	value.slice(1).every((part) => typeof part === "number");

// A page the helper read, or one it could not and why.
type VisionResult =
	| { page: number; lines: VisionLine[] }
	| { page: number; failure: string };

// The helper prints [page, lines] for a page it read and [page, null,
// failure] for one it could not. It reads untrusted bytes, so its output is
// checked rather than trusted: lines that are not lines fail their page,
// and an entry without a page number names no page.
function visionResults(output: string): VisionResult[] {
	const pages = parseJsonValue(output);
	if (!Array.isArray(pages))
		throw new Error("OCR failed: unreadable helper output");
	return pages.flatMap((entry): VisionResult[] => {
		const [page, lines, failure] = Array.isArray(entry) ? entry : [];
		if (typeof page !== "number") return [];
		if (!lines) return [{ page, failure: String(failure) }];
		return Array.isArray(lines) && lines.every(isVisionLine)
			? [{ page, lines }]
			: [{ page, failure: "unreadable helper output" }];
	});
}

// The engine that would read this kind of source here, if any.
export function ocrEngine(kind: "image" | "pdf"): OcrEngine | undefined {
	if (canSandbox() && existsSync(osascript)) return "vision";
	if (kind === "image" && Bun.which("tesseract")) return "tesseract";
	return undefined;
}

export async function recognizeImage(
	bytes: Uint8Array,
	signal?: AbortSignal,
	engine = ocrEngine("image"),
): Promise<OcrResult | undefined> {
	if (engine === "vision") return vision(bytes, ["image"], signal);
	if (engine === "tesseract") return tesseract(bytes, signal);
	return undefined;
}

// Pages are 1-based, as PDF readers number them. Long documents split
// across helpers; each starts in half a second, so a share is 4+ pages.
export async function recognizePdfPages(
	bytes: Uint8Array,
	pages: number[],
	signal?: AbortSignal,
): Promise<OcrResult | undefined> {
	if (ocrEngine("pdf") !== "vision" || pages.length === 0) return undefined;
	const share = Math.max(4, Math.ceil(pages.length / maxHelpers));
	const shares: number[][] = [];
	for (let start = 0; start < pages.length; start += share)
		shares.push(pages.slice(start, start + share));
	const results = await Promise.all(
		shares.map((part) =>
			vision(bytes, ["pdf", ...part.map(String)], signal, part.length),
		),
	);
	const failure = results.find((result) => result.failure)?.failure;
	return {
		engine: "vision",
		pages: new Map(results.flatMap((result) => [...result.pages])),
		...(failure ? { failure } : {}),
	};
}

async function vision(
	bytes: Uint8Array,
	args: string[],
	signal: AbortSignal | undefined,
	pageCount = 1,
): Promise<OcrResult> {
	const output = await runOcrHelper(
		await visionHelper(visionScript, args),
		bytes,
		pageCount,
		signal,
	);
	const result: OcrResult = { engine: "vision", pages: new Map() };
	for (const read of visionResults(output)) {
		if ("lines" in read) result.pages.set(read.page, visionPage(read.lines));
		else result.failure ??= `OCR failed: ${read.failure}`;
	}
	return result;
}

async function tesseract(
	bytes: Uint8Array,
	signal: AbortSignal | undefined,
): Promise<OcrResult> {
	const helper = await tesseractHelper();
	// Leptonica's readers vary by build; PNG is the one every build has.
	const png = await new Bun.Image(bytes).png().bytes();
	const tsv = await runOcrHelper(helper, png, 1, signal);
	return { engine: "tesseract", pages: new Map([[0, tesseractPage(tsv)]]) };
}

// OCR is bound by the CPU and Neural Engine: a helper per four cores, up to
// four, and more only queue.
const maxHelpers = Math.max(
	1,
	Math.min(4, Math.floor(availableParallelism() / 4)),
);
// Vision compiles its models into the helper's home the first time it runs
// there, and again after each macOS update: half a minute on a fast Mac,
// longer on others. Until a helper has finished in this process, one runs
// at a time and has time for that, and those after it find the models
// compiled rather than each compiling them again.
const firstHelperMs = 120_000;
let helperFinished = false;
let helpers = 0;
const waiting: Array<() => void> = [];

const helperLimit = () => (helperFinished ? maxHelpers : 1);

async function runOcrHelper(
	helper: HelperCommand,
	input: Uint8Array,
	pages: number,
	signal: AbortSignal | undefined,
): Promise<string> {
	while (helpers >= helperLimit())
		await new Promise<void>((resolve) => waiting.push(resolve));
	helpers++;
	try {
		signal?.throwIfAborted();
		const child = Bun.spawn(helper.argv, {
			env: helper.env,
			stdin: input,
			stdout: "pipe",
			stderr: "pipe",
			timeout: (helperFinished ? 20_000 : firstHelperMs) + pages * 10_000,
			killSignal: "SIGKILL",
			...(signal ? { signal } : {}),
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		signal?.throwIfAborted();
		if (code !== 0) {
			if (child.signalCode) throw new Error("OCR timed out");
			// osascript reports "execution error: Error: <message> (-2700)".
			const message = stderr
				.trim()
				.split("\n")
				.at(-1)
				?.replace(/^execution error: (?:Error: )*/, "")
				.replace(/ \(-?\d+\)$/, "");
			throw new Error(`OCR failed: ${message || `exit ${code}`}`);
		}
		helperFinished = true;
		return stdout;
	} finally {
		helpers--;
		for (let free = helperLimit() - helpers; free > 0; free--)
			waiting.shift()?.();
	}
}

type LineBox = {
	text: string;
	x: number;
	right: number;
	top: number;
	bottom: number;
};

// Vision returns lines in reading order, margin notes and all; this only
// decides what comes before each line. A line level with the one before
// continues it. A gap wider than the page's usual gap between lines, or a
// jump back up (a new column), starts a paragraph.
export function visionPage(lines: VisionLine[]): OcrPage {
	const boxes = lines.map(
		([text, , x, y, width, height]): LineBox => ({
			text,
			x,
			right: x + width,
			top: 1 - y - height,
			bottom: 1 - y,
		}),
	);
	// Level: overlapping by half the shorter line, of like height (a tall
	// stamp beside a line is not on it), and to its right.
	const level = (a: LineBox, b: LineBox) => {
		const short = Math.min(a.bottom - a.top, b.bottom - b.top);
		const tall = Math.max(a.bottom - a.top, b.bottom - b.top);
		const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
		return tall < short * 2 && overlap > short / 2 && b.x >= a.x;
	};
	const lower = (values: number[]) =>
		values.sort((a, b) => a - b)[(values.length - 1) >> 1] ?? 0;
	const lineHeight = lower(boxes.map((box) => box.bottom - box.top));
	const usualGap = lower(
		boxes
			.flatMap((box, index) => {
				const previous = boxes[index - 1];
				return previous && !level(previous, box)
					? [box.top - previous.bottom]
					: [];
			})
			.filter((gap) => gap > 0),
	);
	let text = "";
	boxes.forEach((box, index) => {
		const previous = boxes[index - 1];
		if (previous) {
			const gap = box.top - previous.bottom;
			text += level(previous, box)
				? " "
				: gap < -lineHeight || gap > Math.max(usualGap * 1.6, lineHeight * 0.6)
					? "\n\n"
					: "\n";
		}
		text += box.text;
	});
	return { text, confidence: mean(lines.map((line) => line[1])) };
}

// Tesseract's TSV has one row per word with its block, paragraph, and line.
export function tesseractPage(tsv: string): OcrPage {
	let text = "";
	let paragraph = "";
	let line = "";
	const confidences: number[] = [];
	for (const row of tsv.split("\n")) {
		const cells = row.split("\t");
		const word = cells[11]?.trim();
		if (cells[0] !== "5" || !word) continue;
		const wordParagraph = `${cells[1]}.${cells[2]}.${cells[3]}`;
		const wordLine = `${wordParagraph}.${cells[4]}`;
		if (wordLine === line) text += " ";
		else if (line) text += wordParagraph === paragraph ? "\n" : "\n\n";
		paragraph = wordParagraph;
		line = wordLine;
		text += word;
		confidences.push(Number(cells[10]) / 100);
	}
	return { text, confidence: mean(confidences) };
}

function mean(values: number[]) {
	return values.length
		? values.reduce((sum, value) => sum + value, 0) / values.length
		: 0;
}
