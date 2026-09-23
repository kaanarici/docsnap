import { createRequire } from "node:module";
import { errorCode } from "../core/errors.ts";
import { mediaType, sniffMediaType } from "../core/media.ts";
import type { FetchedUrl, FetchResult } from "../core/types.ts";
import { failedRecord, recordFromExtracted } from "./page-record.ts";
import { titleFromMarkdown } from "./title.ts";

// Converts document bytes (PDF, Office, OpenDocument, RTF, EPUB, CSV, TSV)
// to Markdown. Bytes that are none of these fail as unsupported, named by
// their content type.
export async function extractDocument(input: FetchedUrl, allowPartial = false) {
	const { result } = input;
	const bytes = result.document;
	if (!bytes) throw new Error("missing document payload");
	const path = new URL(result.finalUrl).pathname;
	try {
		const anydoc =
			loadNative<typeof import("@firecrawl/anydoc")>("@firecrawl/anydoc");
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
		let partialWarning: string | undefined;
		const inspector =
			format === anydoc.Format.pdf ? await loadPdfInspector() : undefined;
		if (format === anydoc.Format.pdf) {
			if (!inspector) {
				return failedRecord(
					result,
					input.source,
					"PDF inspection is unavailable on this platform",
					"extract",
					input.wasSeed,
				);
			}
			const buffer = Buffer.from(bytes);
			const pdf = await inspector.processPdfAsync(buffer);
			markdown = pdf.markdown ?? "";
			let needingOcr = pdf.pagesNeedingOcr;
			if (needingOcr.length > 0 && (markdown.trim() || allowPartial)) {
				// The coarse detector also flags short, valid text pages. Ask the
				// extractor about those pages before rejecting usable native text.
				const checked = await inspector.extractPagesMarkdownAsync(
					buffer,
					markdown.trim() ? needingOcr.map((page) => page - 1) : undefined,
				);
				if (!markdown.trim()) {
					markdown = checked.pages
						.filter((page) => !page.needsOcr)
						.map((page) => page.markdown)
						.join("\n\n");
				}
				needingOcr = checked.pages
					.filter((page) => page.needsOcr)
					.map((page) => page.page + 1);
			}
			if (needingOcr.length > 0) {
				const pages = needingOcr.slice(0, 12).join(", ");
				const omitted = needingOcr.length - 12;
				const warning = `PDF pages ${pages}${omitted > 0 ? ` and ${omitted} more` : ""} of ${pdf.pageCount} require OCR`;
				if (
					!allowPartial ||
					!markdown.trim() ||
					needingOcr.length === pdf.pageCount
				)
					return failedRecord(
						result,
						input.source,
						warning,
						"extract",
						input.wasSeed,
					);
				partialWarning = `Partial PDF content: ${warning}`;
			}
			if (!markdown.trim()) throw new Error("PDF contains no extractable text");
		} else {
			markdown = await anydoc.toMarkdownBytes(bytes, format);
		}
		return recordFromExtracted(
			input,
			{
				markdown,
				extractor: "markdown",
				engine: format === anydoc.Format.pdf ? "pdf-inspector" : "anydoc",
				title: titleFromMarkdown(markdown, path.replace(/\.[^./]+$/, "")),
				...(partialWarning ? { warnings: [partialWarning] } : {}),
			},
			format === anydoc.Format.csv ? "data" : "binary",
		);
	} catch (error) {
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
	return loadNative<typeof import("@firecrawl/pdf-inspector")>(
		"@firecrawl/pdf-inspector",
	);
}

// Load the package-selected native binding directly. The generated wrapper
// honors NAPI_RS_NATIVE_LIBRARY_PATH, which makes a working-directory .env an
// executable-code input. DocSnap has no need for that override.
function loadNative<T>(base: string): T {
	const packageRequire = createRequire(requireFromHere.resolve(base));
	return packageRequire(nativePackage(base)) as T;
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

function linuxLibc() {
	const report = process.report?.getReport?.() as
		| { header?: { glibcVersionRuntime?: string } }
		| undefined;
	return report?.header?.glibcVersionRuntime ? "gnu" : "musl";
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
