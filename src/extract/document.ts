import { createRequire } from "node:module";
import { errorCode, errorMessage } from "../core/errors.ts";
import { isRecord } from "../core/json.ts";
import { maxOcrPages } from "../core/limits.ts";
import { isRasterImageType, mediaType, sniffMediaType } from "../core/media.ts";
import type { FetchedUrl, FetchResult, PageRecord } from "../core/types.ts";
import { type OcrOptions, readImage } from "./image.ts";
import { ocrEngineNames, recognizePdfPages } from "./ocr.ts";
import { failedRecord, recordFromExtracted } from "./page-record.ts";
import { titleFromMarkdown } from "./title.ts";

export type DocumentOptions = OcrOptions & {
	// Keep a PDF's readable pages when others cannot be read.
	partial?: boolean;
};

// The parts of the native bindings DocSnap calls, as their declarations
// type them; loading checks that each is there. anydoc's package entry adds
// a JavaScript wrapper around its binding, which DocSnap skips.
type Anydoc = Pick<
	typeof import("@firecrawl/anydoc/index.js"),
	"Format" | "formatFromBytes" | "formatFromPath" | "toMarkdownBytes"
>;
type PdfInspector = Pick<
	typeof import("@firecrawl/pdf-inspector"),
	"processPdfAsync" | "extractPagesMarkdownAsync"
>;

// Converts document bytes (PDF, Office, OpenDocument, RTF, EPUB, CSV, TSV)
// and images to Markdown. Bytes that are none of these fail as unsupported,
// named by their content type.
export async function extractDocument(
	input: FetchedUrl,
	options: DocumentOptions = {},
): Promise<PageRecord> {
	const { result } = input;
	const bytes = result.document;
	if (!bytes) throw new Error("missing document payload");
	if (isRasterImageType(sniffMediaType(bytes) ?? mediaType(result.contentType)))
		return readImage(input, bytes, options);
	const path = new URL(result.finalUrl).pathname;
	try {
		const anydoc = loadNative("@firecrawl/anydoc", isAnydoc);
		// anydoc's CSV reader detects the delimiter, so TSV reads as CSV.
		const format =
			anydoc.formatFromBytes(bytes) ??
			anydoc.formatFromPath(path) ??
			(/\.tsv$/i.test(path) ||
			/^text\/(?:csv|tab-separated-values)$/.test(mediaType(result.contentType))
				? anydoc.Format.csv
				: null);
		if (!format)
			return failedRecord(
				result,
				input.source,
				unsupportedError(result, bytes),
				"unsupported",
				input.wasSeed,
			);
		let markdown: string;
		let warnings: string[] = [];
		if (format === anydoc.Format.pdf) {
			const inspector = await loadPdfInspector();
			if (!inspector) {
				return failedRecord(
					result,
					input.source,
					"PDF inspection is unavailable on this platform",
					"extract",
					input.wasSeed,
				);
			}
			const pdf = await pdfMarkdown(inspector, bytes, options);
			if ("error" in pdf)
				return failedRecord(
					result,
					input.source,
					pdf.error,
					"extract",
					input.wasSeed,
				);
			({ markdown, warnings } = pdf);
			if (!markdown.trim()) throw new Error("PDF contains no extractable text");
		} else {
			markdown = await anydoc.toMarkdownBytes(bytes, format);
		}
		return recordFromExtracted(
			input,
			{
				origin: "markdown",
				markdown,
				engine: format === anydoc.Format.pdf ? "pdf-inspector" : "anydoc",
				title: titleFromMarkdown(markdown, path.replace(/\.[^./]+$/, "")),
				...(warnings.length ? { warnings } : {}),
			},
			format === anydoc.Format.csv ? "data" : "binary",
		);
	} catch (error) {
		if (options.signal?.aborted) throw error;
		const failure = error instanceof Error ? error : new Error(String(error));
		const code = errorCode(failure);
		return failedRecord(
			result,
			input.source,
			documentError(failure, path),
			code === "resourceLimit"
				? "too_large"
				: code === "unsupported" && !/\.pdf$/i.test(path)
					? "unsupported"
					: "extract",
			input.wasSeed,
		);
	}
}

// A PDF's native text, with its scanned pages read by OCR in page order
// when this machine can. Pages left unread fail the document, unless the
// caller keeps partial content.
async function pdfMarkdown(
	inspector: PdfInspector,
	bytes: Uint8Array,
	options: DocumentOptions,
): Promise<{ markdown: string; warnings: string[] } | { error: string }> {
	const buffer = Buffer.from(bytes);
	const pdf = await inspector.processPdfAsync(buffer);
	if (pdf.pagesNeedingOcr.length === 0)
		return { markdown: pdf.markdown ?? "", warnings: [] };
	// The coarse detector also flags short, valid text pages; the per-page
	// extractor decides which pages have no usable text.
	const { pages } = await inspector.extractPagesMarkdownAsync(buffer);
	let missing = pages
		.filter((page) => page.needsOcr)
		.map((page) => page.page + 1);
	const native = () =>
		pages
			.filter((page) => !page.needsOcr)
			.map((page) => page.markdown)
			.join("\n\n");
	let markdown = pdf.markdown?.trim() ? pdf.markdown : native();
	const warnings: string[] = [];
	let ocrFailure = "";
	if (missing.length > 0 && options.ocr !== false) {
		try {
			const recognized = await recognizePdfPages(
				bytes,
				missing.slice(0, maxOcrPages),
				options.signal,
			);
			if (recognized) {
				markdown = pages
					.map((page) =>
						page.needsOcr
							? (recognized.pages.get(page.page + 1)?.text ?? "")
							: page.markdown,
					)
					.filter((text) => text.trim())
					.join("\n\n");
				const read = missing.filter((page) => recognized.pages.has(page));
				if (read.length)
					warnings.push(
						`PDF pages ${pageList(read)} of ${pdf.pageCount} read by OCR (${ocrEngineNames[recognized.engine]})`,
					);
				missing = missing.filter((page) => !recognized.pages.has(page));
				if (recognized.failure) ocrFailure = `; ${recognized.failure}`;
			}
		} catch (error) {
			if (options.signal?.aborted) throw error;
			ocrFailure = `; ${errorMessage(error)}`;
		}
	}
	if (missing.length > 0) {
		const warning = `PDF pages ${pageList(missing)} of ${pdf.pageCount} require OCR${ocrFailure}`;
		if (!options.partial || !markdown.trim()) return { error: warning };
		warnings.push(`Partial PDF content: ${warning}`);
	}
	return { markdown, warnings };
}

function pageList(pages: number[]) {
	const omitted = pages.length - 12;
	return `${pages.slice(0, 12).join(", ")}${omitted > 0 ? ` and ${omitted} more` : ""}`;
}

// Names what the bytes are, by header and by signature when they disagree.
function unsupportedError(result: FetchResult, bytes: Uint8Array) {
	const declared = mediaType(result.contentType) || "none";
	const sniffed = sniffMediaType(bytes);
	return sniffed && sniffed !== declared
		? `unsupported content type: ${declared} (bytes are ${sniffed})`
		: `unsupported content type: ${declared}`;
}

async function loadPdfInspector() {
	if (process.platform === "darwin" && process.arch === "x64") return;
	return loadNative("@firecrawl/pdf-inspector", isPdfInspector);
}

// Load the package-selected native binding directly. The generated wrapper
// honors NAPI_RS_NATIVE_LIBRARY_PATH, which makes a working-directory .env an
// executable-code input. DocSnap has no need for that override.
function loadNative<Binding>(
	base: string,
	isBinding: (value: unknown) => value is Binding,
): Binding {
	const packageRequire = createRequire(requireFromHere.resolve(base));
	const binding: unknown = packageRequire(nativePackage(base));
	if (!isBinding(binding))
		throw new Error(`${base} does not export what DocSnap calls`);
	return binding;
}

// A compiled addon carries no types. A binding with the exports DocSnap
// calls is taken as those exports' declarations.
function isAnydoc(binding: unknown): binding is Anydoc {
	return (
		exportsFunctions(binding, [
			"formatFromBytes",
			"formatFromPath",
			"toMarkdownBytes",
		]) && isRecord(binding["Format"])
	);
}

function isPdfInspector(binding: unknown): binding is PdfInspector {
	return exportsFunctions(binding, [
		"processPdfAsync",
		"extractPagesMarkdownAsync",
	]);
}

function exportsFunctions(
	value: unknown,
	names: readonly string[],
): value is Record<string, unknown> {
	return (
		isRecord(value) && names.every((name) => typeof value[name] === "function")
	);
}

const requireFromHere = createRequire(import.meta.url);

function nativePackage(base: string) {
	const { platform, arch } = process;
	if (platform === "darwin" && arch === "arm64") return `${base}-darwin-arm64`;
	if (platform === "darwin" && arch === "x64") return `${base}-darwin-x64`;
	if (platform === "win32" && arch === "x64") return `${base}-win32-x64-msvc`;
	if (platform === "linux" && (arch === "x64" || arch === "arm64")) {
		return `${base}-linux-${arch}-${linuxLibc()}`;
	}
	throw new Error(`unsupported native document platform: ${platform}-${arch}`);
}

// glibc reports its version in the process report; musl does not. The
// report is costly to gather, so it is read once per process.
let libc: "gnu" | "musl" | undefined;
function linuxLibc() {
	if (libc) return libc;
	const report = process.report?.getReport?.();
	const header = report && "header" in report ? report.header : undefined;
	libc = isRecord(header) && header["glibcVersionRuntime"] ? "gnu" : "musl";
	return libc;
}

function documentError(error: Error, path: string) {
	const code = errorCode(error);
	if (code === "needsOcr") return "PDF contains pages that require OCR";
	if (code === "unsupported") {
		return /\.pdf$/i.test(path)
			? "PDF requires OCR or contains no extractable text"
			: "unsupported document format";
	}
	if (code === "encrypted") return "encrypted document";
	if (code === "malformed") return "malformed document";
	if (code === "resourceLimit") return "document exceeds parser safety limits";
	if (code === "missingPart") return "document is missing required content";
	return `document conversion failed: ${error.message.slice(0, 200)}`;
}
