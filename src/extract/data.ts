import { errorMessage } from "../core/errors.ts";
import { maxDataChars, maxDataValues } from "../core/limits.ts";
import { safeDecode } from "../core/text.ts";
import type { FetchSuccess } from "../core/types.ts";
import {
	languageForPath,
	languageFromContentType,
	type SourceFormat,
} from "./content.ts";
import type { ExtractedBody } from "./page-record.ts";
import {
	maxBacktickRun,
	maxOutputChars,
	sanitizeText,
} from "./structured-fallback-shared.ts";

export type DataFormat = Extract<
	SourceFormat,
	"json" | "jsonl" | "yaml" | "toml" | "xml"
>;

// A table wider than this reads worse than the JSON it came from.
const maxTableColumns = 10;

type Parsed =
	| { value: unknown; exact: boolean; warnings: string[] }
	| { error: string };

// A data file reads as its source in a fenced block, or as a table when it
// is a list of flat records, and carries its parsed value as data.
export function readData(
	format: DataFormat,
	result: FetchSuccess,
): ExtractedBody {
	const text = result.body;
	const title = fileTitle(result.finalUrl);
	const warnings: string[] = [];
	let value: unknown;
	let exact = false;
	if (text.length > maxDataChars) {
		warnings.push(
			`data omitted: source exceeds ${maxDataChars / 1024 / 1024} MiB`,
		);
	} else {
		const parsed = parseData(format, text);
		if ("error" in parsed)
			warnings.push(`invalid ${format.toUpperCase()}: ${parsed.error}`);
		else {
			({ value, exact } = parsed);
			warnings.push(...parsed.warnings);
		}
	}
	// Records render as a table unless a number is too long for a double:
	// cells come from parsed values, and the Markdown must keep every digit.
	const rows =
		(format === "json" || format === "jsonl") && !/\d{16}/.test(text)
			? recordRows(value)
			: undefined;
	// Minified JSON is re-indented; everything else keeps its own layout.
	const source =
		format === "json" && exact && !text.trim().includes("\n")
			? indentJson(text, maxOutputChars + 1)
			: text;
	const body = rows ? markdownTable(rows) : fenced(source, format);
	const extracted: ExtractedBody = {
		markdown: `# ${sanitizeText(title)}\n\n${body.markdown}`,
		extractor: "text",
		title,
		generated: true,
	};
	if (body.truncated) extracted.truncated = true;
	if (value !== undefined) extracted.data = value;
	if (warnings.length) extracted.warnings = warnings;
	return extracted;
}

// Counts the values a tree holds when written out, a shared node once per
// place it appears, and stops as soon as the count passes max.
function expandsBeyond(value: unknown, max: number): boolean {
	const stack: unknown[] = [value];
	for (let count = 0; stack.length > 0; ) {
		const next = stack.pop();
		if (++count + stack.length > max) return true;
		if (next === null || typeof next !== "object") continue;
		for (const child of Array.isArray(next) ? next : Object.values(next)) {
			stack.push(child);
			if (count + stack.length > max) return true;
		}
	}
	return false;
}

// Source code reads as one fenced block in its language.
export function readCode(result: FetchSuccess): ExtractedBody {
	const title = fileTitle(result.finalUrl);
	const language =
		languageForPath(new URL(result.finalUrl).pathname) ||
		languageFromContentType(result.contentType);
	const body = fenced(result.body, language);
	const extracted: ExtractedBody = {
		markdown: `# ${sanitizeText(title)}\n\n${body.markdown}`,
		extractor: "text",
		title,
	};
	if (body.truncated) extracted.truncated = true;
	return extracted;
}

// The file a URL names, or its host for a bare origin.
export function fileTitle(url: string): string {
	const { pathname, hostname } = new URL(url);
	const name = pathname.split("/").filter(Boolean).at(-1);
	return name ? safeDecode(name) : hostname;
}

function parseData(format: DataFormat, text: string): Parsed {
	try {
		switch (format) {
			case "json":
				return parseJson(text);
			case "jsonl":
				return parseJsonLines(text);
			case "yaml": {
				// Aliases share nodes until the tree is written out, which is
				// where a small file becomes millions of values.
				const tree = Bun.YAML.parse(text);
				if (expandsBeyond(tree, maxDataValues))
					return {
						value: undefined,
						exact: false,
						warnings: [
							`data omitted: expands to more than ${maxDataValues} values`,
						],
					};
				return parsedValue(plainJson(tree));
			}
			case "toml":
				return parsedValue(plainJson(Bun.TOML.parse(text)));
			case "xml":
				return parsedValue(Bun.XML.parse(text));
		}
	} catch (error) {
		return { error: errorMessage(error).split("\n", 1)[0]!.slice(0, 200) };
	}
}

function parsedValue(value: unknown, exact = true): Parsed {
	return { value, exact, warnings: [] };
}

// Strict JSON first; JSON5 also reads the comments and trailing commas of
// hand-written config files such as tsconfig.json.
function parseJson(text: string): Parsed {
	try {
		return parsedValue(JSON.parse(text));
	} catch (error) {
		try {
			return parsedValue(Bun.JSON5.parse(text), false);
		} catch {
			throw error;
		}
	}
}

function parseJsonLines(text: string): Parsed {
	const values: unknown[] = [];
	let invalid = 0;
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			values.push(JSON.parse(line));
		} catch {
			invalid++;
		}
	}
	if (values.length === 0) throw new Error("no line is a JSON value");
	const warnings = invalid
		? [`${invalid} line${invalid === 1 ? " is" : "s are"} not JSON`]
		: [];
	return { value: values, exact: true, warnings };
}

// YAML and TOML parsers return dates and infinities; data is plain JSON.
function plainJson(value: unknown): unknown {
	const json = JSON.stringify(value);
	return json === undefined ? null : JSON.parse(json);
}

// An array of objects whose values are all scalars, as a header row of
// keys in first-seen order and one row per record.
function recordRows(value: unknown): string[][] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const columns: string[] = [];
	const seen = new Set<string>();
	for (const record of value) {
		if (!isRecord(record)) return undefined;
		for (const [key, cell] of Object.entries(record)) {
			if (cell !== null && typeof cell === "object") return undefined;
			if (seen.has(key)) continue;
			if (columns.push(key) > maxTableColumns) return undefined;
			seen.add(key);
		}
	}
	return [
		columns,
		...value.map((record: Record<string, unknown>) =>
			columns.map((column) => {
				const cell = record[column];
				return cell === null || cell === undefined ? "" : String(cell);
			}),
		),
	];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A GFM table whose cells read back as the text that went in: newlines
// become spaces and every character Markdown would interpret is escaped.
export function markdownTable(rows: string[][]) {
	const line = (cells: string[]) =>
		`| ${cells.map((cell) => tableCell(cell)).join(" | ")} |`;
	const [header = [], ...body] = rows;
	const lines = [line(header), `| ${header.map(() => "---").join(" | ")} |`];
	let chars = lines[0]!.length + lines[1]!.length;
	for (const row of body) {
		const next = line(row);
		chars += next.length + 1;
		if (chars > maxOutputChars)
			return { markdown: lines.join("\n"), truncated: true };
		lines.push(next);
	}
	return { markdown: lines.join("\n"), truncated: false };
}

function tableCell(value: string) {
	return value
		.replace(/\s*[\r\n]+\s*/g, " ")
		.replace(/[\\`*_[\]<>|~&]/g, "\\$&")
		.trim();
}

export function fenced(text: string, language: string) {
	let body = text
		.replace(/\r\n?/g, "\n")
		.replace(/^(?:[ \t]*\n)+/, "")
		.trimEnd();
	let truncated = false;
	if (body.length > maxOutputChars) {
		const cut = body.lastIndexOf("\n", maxOutputChars);
		body = body.slice(0, cut > 0 ? cut : maxOutputChars);
		truncated = true;
	}
	const fence = "`".repeat(Math.max(3, maxBacktickRun(body) + 1));
	return { markdown: `${fence}${language}\n${body}\n${fence}`, truncated };
}

// Re-indents valid JSON without re-serializing it, so numbers keep their
// digits and keys their order. Stops once the output passes limit.
function indentJson(text: string, limit: number): string {
	let out = "";
	let depth = 0;
	const newline = () => `\n${"  ".repeat(depth)}`;
	for (let index = 0; index < text.length && out.length < limit; index++) {
		const char = text[index]!;
		if (char === '"') {
			const end = stringEnd(text, index);
			out += text.slice(index, end);
			index = end - 1;
		} else if (char === "{" || char === "[") {
			const close = char === "{" ? "}" : "]";
			let next = index + 1;
			while (/\s/.test(text[next] ?? "")) next++;
			if (text[next] === close) {
				out += char + close;
				index = next;
			} else {
				depth++;
				out += char + newline();
			}
		} else if (char === "}" || char === "]") {
			depth--;
			out += newline() + char;
		} else if (char === ",") out += `,${newline()}`;
		else if (char === ":") out += ": ";
		else if (!/\s/.test(char)) out += char;
	}
	return out;
}

// The index just past a JSON string that opens at start.
function stringEnd(text: string, start: number) {
	for (let index = start + 1; index < text.length; index++) {
		if (text[index] === "\\") index++;
		else if (text[index] === '"') return index + 1;
	}
	return text.length;
}
