import { errorCode, errorMessage } from "../core/errors.ts";
import { safeMarkdownDestination } from "../core/markdown.ts";
import type { FetchedUrl, PageRecord } from "../core/types.ts";
import { fileTitle } from "./data.ts";
import { ocrEngineNames, recognizeImage } from "./ocr.ts";
import { failedRecord, recordFromExtracted } from "./page-record.ts";
import { sanitizeText } from "./structured-fallback-shared.ts";

export type OcrOptions = {
	// Read text in images and scanned PDF pages; on unless false.
	ocr?: boolean | undefined;
	signal?: AbortSignal | undefined;
};

// A small file can declare a canvas big enough to exhaust memory; Bun.Image
// refuses it from the header, before decoding a pixel.
const maxImagePixels = 100_000_000;

// An image reads as itself and the text in it: its header gives the format
// and size, and OCR, when this machine has it, the text.
export async function readImage(
	input: FetchedUrl,
	bytes: Uint8Array,
	options: OcrOptions,
): Promise<PageRecord> {
	const { result } = input;
	let metadata: Bun.Image.Metadata;
	try {
		metadata = await new Bun.Image(bytes, {
			maxPixels: maxImagePixels,
		}).metadata();
	} catch (error) {
		const code = errorCode(error);
		return failedRecord(
			result,
			input.source,
			code === "ERR_IMAGE_TOO_MANY_PIXELS"
				? `image exceeds ${maxImagePixels} pixels`
				: `unreadable image: ${errorMessage(error).slice(0, 200)}`,
			code === "ERR_IMAGE_TOO_MANY_PIXELS"
				? "too_large"
				: code === "ERR_IMAGE_FORMAT_UNSUPPORTED"
					? "unsupported"
					: "extract",
			input.wasSeed,
		);
	}
	const title = fileTitle(result.finalUrl);
	const warnings: string[] = [];
	let text = "";
	if (options.ocr !== false) {
		try {
			const recognized = await recognizeImage(bytes, options.signal);
			text = recognized?.pages.get(0)?.text ?? "";
			if (!recognized) warnings.push("text not read: no OCR engine here");
			else if (recognized.failure)
				warnings.push(`text not read: ${recognized.failure}`);
			else if (text)
				warnings.push(
					`text read by OCR (${ocrEngineNames[recognized.engine]})`,
				);
		} catch (error) {
			if (options.signal?.aborted) throw error;
			warnings.push(`text not read: ${errorMessage(error)}`);
		}
	}
	const alt = sanitizeText(title).replace(/[[\]\\]/g, "\\$&");
	const image = `![${alt}](${safeMarkdownDestination(result.finalUrl)})`;
	return recordFromExtracted(
		input,
		{
			markdown: `# ${sanitizeText(title)}\n\n${image}${text ? `\n\n${text}` : ""}`,
			extractor: "text",
			title,
			generated: true,
			data: {
				format: metadata.format,
				width: metadata.width,
				height: metadata.height,
			},
			warnings,
		},
		"image",
	);
}
