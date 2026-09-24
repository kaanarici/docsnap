import {
	type CaptureKind,
	captureKinds,
	type Page,
	type PdfCapture,
	type ReadFailure,
	type ReadResult,
	type ScreenshotCapture,
} from "../core/types.ts";

// What a page can be written as. Screenshots and PDFs need local Chrome;
// raw is the fetched source: text, or a document's or image's bytes.
export const formats = [
	"markdown",
	"text",
	"html",
	"json",
	"links",
	"images",
	"tables",
	"csv",
	"raw",
	"screenshot",
	"pdf",
] as const;

export type Format = (typeof formats)[number];

export const formatExtensions: Record<Format, string> = {
	markdown: ".md",
	text: ".txt",
	html: ".html",
	json: ".json",
	links: ".links.txt",
	images: ".images.tsv",
	tables: ".tables.json",
	csv: ".csv",
	raw: ".raw",
	screenshot: ".png",
	pdf: ".pdf",
};

export function isFormat(value: string): value is Format {
	return formats.some((format) => format === value);
}

// The formats local Chrome captures of the rendered page, as bytes.
export function isCaptureFormat(format: Format): format is CaptureKind {
	return captureKinds.some((kind) => kind === format);
}

// A page in one format, or undefined when the page lacks it (no tables,
// no screenshot taken).
export function formatPage(
	page: Page,
	format: Format,
): string | Uint8Array | undefined {
	switch (format) {
		case "markdown":
			return `${page.markdown}\n`;
		case "text":
			return plainText(page.markdown);
		case "html":
			return htmlDocument(page);
		case "json":
			return `${JSON.stringify(pageJson(page), null, 2)}\n`;
		case "links":
			return lines(page.links);
		case "images":
			return lines(page.images.map((image) => `${image.url}\t${image.alt}`));
		case "tables": {
			const tables = markdownTables(page.markdown);
			return tables.length ? `${JSON.stringify(tables, null, 2)}\n` : undefined;
		}
		case "csv": {
			const tables = markdownTables(page.markdown);
			return tables.length ? tables.map(csv).join("\n") : undefined;
		}
		case "raw":
			return page.raw;
		case "screenshot":
		case "pdf": {
			const capture = page[format];
			return capture?.ok ? capture.bytes : undefined;
		}
	}
}

// The page as JSON: everything but bytes (captures, a binary source),
// whose sizes it gives instead, plus its tables.
export type PageJson =
	| ReadFailure
	| (Omit<Page, "raw" | CaptureKind> & {
			tables?: string[][][];
			raw?: string;
			rawBytes?: number;
			screenshot?: SizedCapture<ScreenshotCapture>;
			pdf?: SizedCapture<PdfCapture>;
	  });

// A capture as JSON gives it: the number of its bytes in their place.
type SizedCapture<Capture> = Capture extends { bytes: Uint8Array }
	? Omit<Capture, "bytes"> & { bytes: number }
	: Capture;

export function pageJson(result: ReadResult): PageJson {
	if (!result.ok) return { ...result };
	const { screenshot, pdf, raw, ...page } = result;
	const tables = markdownTables(page.markdown);
	return {
		...page,
		...(tables.length ? { tables } : {}),
		...(typeof raw === "string"
			? { raw }
			: raw
				? { rawBytes: raw.byteLength }
				: {}),
		...(screenshot ? { screenshot: sized(screenshot) } : {}),
		...(pdf ? { pdf: sized(pdf) } : {}),
	};
}

// A PDF is also a screenshot to the type checker, whose truncated it never
// has, so the PDF's signature comes first.
function sized(capture: PdfCapture): SizedCapture<PdfCapture>;
function sized(capture: ScreenshotCapture): SizedCapture<ScreenshotCapture>;
function sized(capture: ScreenshotCapture | PdfCapture) {
	if (!capture.ok) return capture;
	const { bytes, ...rest } = capture;
	return { ...rest, bytes: bytes.byteLength };
}

// Every GFM table in the Markdown as rows of plain-text cells.
export function markdownTables(markdown: string): string[][][] {
	if (!markdown.includes("|")) return [];
	const tables: string[][][] = [];
	let rows: string[][] = [];
	let cells: string[] = [];
	const cell = (children: string) => {
		cells.push(children.trim());
		return "";
	};
	Bun.markdown.render(withoutHeadingIds(markdown), {
		th: cell,
		td: cell,
		tr: () => {
			rows.push(cells);
			cells = [];
			return "";
		},
		table: () => {
			tables.push(rows);
			rows = [];
			return "";
		},
		html: () => "",
	});
	return tables;
}

// Markdown as plain text: blocks separated by blank lines, list items
// marked with dashes and nested items indented, table cells separated by
// tabs.
export function plainText(markdown: string): string {
	const block = (children: string) => `${children.trim()}\n\n`;
	const text = Bun.markdown.render(withoutHeadingIds(markdown), {
		heading: block,
		paragraph: block,
		blockquote: block,
		code: (children) => `${children.replace(/\n+$/, "")}\n\n`,
		// A nested list follows its parent item's text on a new line.
		list: (children) => `\n${children}\n`,
		listItem: (children) => `- ${children.trim().replace(/\n+/g, "\n  ")}\n`,
		hr: () => "\n",
		table: (children) => `${children}\n`,
		tr: (children) => `${children.replace(/\t$/, "")}\n`,
		th: (children) => `${children.trim()}\t`,
		td: (children) => `${children.trim()}\t`,
		html: () => "",
	});
	return `${text.replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

// The page's own HTML stays, but inert: a browser that opens the file runs
// no script, and its links and media point only at web or mail addresses.
function htmlDocument(page: Page): string {
	const html = Bun.escapeHTML;
	const title = html(page.title ?? page.finalUrl);
	const body = inert(
		Bun.markdown.html(headingAnchors(page.markdown), { tagFilter: true }),
	);
	return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${contentPolicy}">
<title>${title}</title>
<base href="${html(page.finalUrl)}">
<link rel="canonical" href="${html(page.canonicalUrl ?? page.finalUrl)}">
</head>
<body>
${body}</body>
</html>
`;
}

const contentPolicy =
	"default-src 'none'; img-src http: https: data:; media-src http: https:; style-src 'unsafe-inline'";
// Elements that run code, load other documents, or change where the page
// resolves or sends anything.
const activeElements =
	"script, iframe, frame, frameset, object, embed, applet, form, base, meta, link";
const urlAttributes = [
	"href",
	"src",
	"srcset",
	"poster",
	"action",
	"formaction",
];
// Web and mail addresses, inline images, and addresses without a scheme.
const safeUrl = /^(?:https?:|mailto:|data:image\/|#|\/|\.|[^:]*$)/i;

function inert(html: string): string {
	return new HTMLRewriter()
		.on(activeElements, {
			element(element) {
				element.remove();
			},
		})
		.on("*", {
			element(element) {
				for (const [name, value] of [...element.attributes])
					if (
						/^on/i.test(name) ||
						(urlAttributes.includes(name) && !safeUrl.test(value.trim()))
					)
						element.removeAttribute(name);
			},
		})
		.transform(html);
}

// DocSnap writes heading and definition-term IDs as a trailing {#id};
// renderers that do not understand the attribute get an anchor instead.
const headingId = /^(#{1,6}\s.*?)\s*\{#([^}\s]+)\}\s*$/gm;
const definitionId = /^(\*\*.+\*\*)\s*\{#([^}\s]+)\}\s*$/gm;

function headingAnchors(markdown: string) {
	const anchor = (_: string, text: string, id: string) =>
		`${text} <a id="${Bun.escapeHTML(id)}"></a>`;
	return markdown.replace(headingId, anchor).replace(definitionId, anchor);
}

// Plain renderings drop heading IDs and the source anchors DocSnap keeps for
// fragment links; Bun's renderer passes inline HTML through as text.
const sourceAnchor = /<a id="[^"<>]*"><\/a>/g;

function withoutHeadingIds(markdown: string) {
	return markdown
		.replace(headingId, "$1")
		.replace(definitionId, "$1")
		.replace(sourceAnchor, "");
}

function lines(values: readonly string[]) {
	return values.length ? `${values.join("\n")}\n` : "";
}

function csv(rows: string[][]): string {
	return rows
		.map((row) => safeSemicolons(row.map(csvCell).join(",")))
		.join("\n")
		.concat("\n");
}

// A cell a spreadsheet would run as a formula gets a leading ', which makes
// it text.
function csvCell(value: string) {
	const cell = isFormula(value) ? `'${value}` : value;
	return /[",\n\r]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

// Where a comma is the decimal mark, Excel splits a CSV row at each ;
// instead, quotes or not, so a cell starts after every ; in the row, and
// runs on into the cells that follow. One that would be a formula gets a '
// as well.
function safeSemicolons(row: string) {
	return row.replace(/;(?=([^;]*))/g, (_, cell: string) =>
		isFormula(cell.replace(/^"+/, "")) ? ";'" : ";",
	);
}

// After OWASP's advice on CSV injection: a cell that starts with = or @
// (or their full-width forms), a tab, a carriage return, or a line feed is
// a formula, and so is one that starts with a sign, unless the whole cell
// is a number or a phone number, or the sign alone. A sign and a digit are
// not enough: -1+HYPERLINK(...) is a formula too.
function isFormula(cell: string) {
	return (
		/^[=@\t\r\n＝＠]/.test(cell) ||
		(/^[+\-＋－][\s\S]/.test(cell) && !signedNumber.test(cell))
	);
}

// -5, -0.5, -.5, -1,234.5, -1 234,5, -2.5e-3, -5%, +1 (555) 010-0199.
const signedNumber = /^[+-]\.?\d[\d .,()  -]*(?:e[+-]?\d+)?%?$/i;
