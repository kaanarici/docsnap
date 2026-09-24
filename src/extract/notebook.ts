import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "../core/json.ts";
import type { FetchSuccess } from "../core/types.ts";
import { fenced, fileTitle } from "./data.ts";
import type { ExtractedBody } from "./page-record.ts";
import { maxOutputChars } from "./structured-fallback-shared.ts";
import { titleFromMarkdown } from "./title.ts";

// A notebook reads as its cells in order: Markdown cells as written, code
// fenced in the kernel's language, and each cell's text output after it.
// Images and HTML outputs are left out; the raw format keeps them. The
// format is Jupyter's nbformat 4, or the worksheets and inputs of nbformat
// 3; the JSON is the page's own, so each field is checked where it is read.
export function readNotebook(result: FetchSuccess): ExtractedBody | undefined {
	let notebook: JsonValue;
	try {
		notebook = parseJsonValue(result.body);
	} catch {
		return undefined;
	}
	if (!isJsonObject(notebook)) return undefined;
	const cells = notebook["cells"] ?? worksheetCells(notebook["worksheets"]);
	if (!Array.isArray(cells)) return undefined;
	const language = kernelLanguage(notebook["metadata"]);
	const blocks: string[] = [];
	let length = 0;
	let truncated = false;
	const add = (block: { markdown: string; truncated: boolean } | string) => {
		const markdown = typeof block === "string" ? block : block.markdown;
		if (typeof block !== "string" && block.truncated) truncated = true;
		if (!markdown.trim()) return;
		length += markdown.length + 2;
		if (length > maxOutputChars) truncated = true;
		else blocks.push(markdown);
	};
	for (const cell of cells) {
		if (truncated) break;
		if (!isJsonObject(cell)) continue;
		const source = text(cell["source"] ?? cell["input"]);
		const type = cell["cell_type"];
		if (type === "markdown") add(source.trim());
		else if (type === "code") {
			if (source.trim()) add(fenced(source, language));
			const outputs = cell["outputs"];
			for (const output of Array.isArray(outputs) ? outputs : []) {
				const shown = isJsonObject(output) ? outputText(output) : undefined;
				if (shown)
					add(shown.markdown ? shown.text : fenced(shown.text, "output"));
			}
		} else if (source.trim()) add(fenced(source, ""));
	}
	const markdown = blocks.join("\n\n");
	const extracted: ExtractedBody = {
		markdown,
		extractor: "text",
		title: titleFromMarkdown(markdown, fileTitle(result.finalUrl)),
		generated: true,
	};
	if (truncated) extracted.truncated = true;
	return extracted;
}

// nbformat 3 kept its cells in worksheets.
function worksheetCells(worksheets: JsonValue | undefined) {
	return Array.isArray(worksheets)
		? worksheets.flatMap((sheet) =>
				isJsonObject(sheet) ? (sheet["cells"] ?? []) : [],
			)
		: undefined;
}

// The kernel's language names the code fences, if it can: with a backtick
// in it the line would not open a fence at all, and a line break would end
// the fence's opening line early and put the rest into the page.
function kernelLanguage(metadata: JsonValue | undefined): string {
	if (!isJsonObject(metadata)) return "";
	const kernel = metadata["kernelspec"];
	const info = metadata["language_info"];
	return (
		fenceLanguage(isJsonObject(kernel) ? kernel["language"] : undefined) ??
		fenceLanguage(isJsonObject(info) ? info["name"] : undefined) ??
		""
	);
}

const fenceLanguage = (value: JsonValue | undefined) =>
	typeof value === "string" && !/[`\r\n]/.test(value) ? value : undefined;

function outputText(
	output: JsonObject,
): { text: string; markdown?: true } | undefined {
	const traceback = output["traceback"];
	if (Array.isArray(traceback) && traceback.length)
		return { text: stripAnsi(traceback.join("\n")) };
	const name = output["ename"];
	if (name) return { text: `${name}: ${output["evalue"] ?? ""}`.trim() };
	const data = output["data"];
	const bundle = isJsonObject(data) ? data : {};
	const markdown = bundle["text/markdown"];
	if (markdown !== undefined) return { text: text(markdown), markdown: true };
	const plain = bundle["text/plain"] ?? output["text"];
	return plain === undefined ? undefined : { text: stripAnsi(text(plain)) };
}

// Notebook text is a string or a list of lines.
const text = (value: JsonValue | undefined) =>
	Array.isArray(value)
		? value.join("")
		: typeof value === "string"
			? value
			: "";

// Tracebacks carry terminal colors: ESC, "[", parameters, and a letter.
const ansiEscape = new RegExp(
	`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`,
	"g",
);
const stripAnsi = (value: string) => value.replace(ansiEscape, "");
