import type { FetchSuccess } from "../core/types.ts";
import { fenced, fileTitle } from "./data.ts";
import type { ExtractedBody } from "./page-record.ts";
import { maxOutputChars } from "./structured-fallback-shared.ts";
import { titleFromMarkdown } from "./title.ts";

// Jupyter's nbformat 4, and the worksheets and inputs of nbformat 3.
type Text = string | string[];
type Output = {
	output_type?: string;
	text?: Text;
	data?: Record<string, Text>;
	ename?: string;
	evalue?: string;
	traceback?: string[];
};
type Cell = {
	cell_type?: string;
	source?: Text;
	input?: Text;
	outputs?: Output[];
};
type Notebook = {
	cells?: Cell[];
	worksheets?: { cells?: Cell[] }[];
	metadata?: {
		kernelspec?: { language?: string };
		language_info?: { name?: string };
	};
};

// A notebook reads as its cells in order: Markdown cells as written, code
// fenced in the kernel's language, and each cell's text output after it.
// Images and HTML outputs are left out; the raw format keeps them.
export function readNotebook(result: FetchSuccess): ExtractedBody | undefined {
	let notebook: Notebook;
	try {
		notebook = JSON.parse(result.body);
	} catch {
		return undefined;
	}
	const cells =
		notebook?.cells ??
		notebook?.worksheets?.flatMap((sheet) => sheet.cells ?? []);
	if (!Array.isArray(cells)) return undefined;
	const language =
		notebook.metadata?.kernelspec?.language ??
		notebook.metadata?.language_info?.name ??
		"";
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
		const source = text(cell.source ?? cell.input);
		if (cell.cell_type === "markdown") add(source.trim());
		else if (cell.cell_type === "code") {
			if (source.trim()) add(fenced(source, language));
			for (const output of cell.outputs ?? []) {
				const shown = outputText(output);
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

function outputText(
	output: Output,
): { text: string; markdown?: true } | undefined {
	if (output.traceback?.length)
		return { text: stripAnsi(output.traceback.join("\n")) };
	if (output.ename)
		return { text: `${output.ename}: ${output.evalue ?? ""}`.trim() };
	const data = output.data ?? {};
	const markdown = data["text/markdown"];
	if (markdown !== undefined) return { text: text(markdown), markdown: true };
	const plain = data["text/plain"] ?? output.text;
	return plain === undefined ? undefined : { text: stripAnsi(text(plain)) };
}

const text = (value: Text | undefined) =>
	Array.isArray(value) ? value.join("") : (value ?? "");

// Tracebacks carry terminal colors: ESC, "[", parameters, and a letter.
const ansiEscape = new RegExp(
	`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`,
	"g",
);
const stripAnsi = (value: string) => value.replace(ansiEscape, "");
