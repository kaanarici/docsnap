import type { Page, ReadResult } from "../core/types.ts";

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

export const binaryFormats: ReadonlySet<Format> = new Set([
	"screenshot",
	"pdf",
]);

export function isFormat(value: string): value is Format {
	return (formats as readonly string[]).includes(value);
}

// What a format needs read to fetch beyond Markdown.
export function readNeeds(wanted: readonly Format[]) {
	return {
		raw: wanted.includes("raw"),
		screenshot: wanted.includes("screenshot"),
		pdf: wanted.includes("pdf"),
	};
}

// A page in one format, or undefined when the page lacks it (no tables,
// no screenshot requested).
export function render(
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
			return page.screenshot;
		case "pdf":
			return page.pdf;
	}
}

// The page as JSON: everything but bytes (captures, a binary source),
// whose sizes it gives instead, plus its tables.
export function pageJson(result: ReadResult): Record<string, unknown> {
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
		...(screenshot ? { screenshotBytes: screenshot.byteLength } : {}),
		...(pdf ? { pdfBytes: pdf.byteLength } : {}),
	};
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

function htmlDocument(page: Page): string {
	const html = Bun.escapeHTML;
	const title = html(page.title ?? page.finalUrl);
	const body = Bun.markdown.html(headingAnchors(page.markdown), {
		tagFilter: true,
	});
	return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${title}</title>
<base href="${html(page.finalUrl)}">
<link rel="canonical" href="${html(page.canonicalUrl ?? page.finalUrl)}">
</head>
<body>
${body}</body>
</html>
`;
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
		.map((row) =>
			row
				.map((value) =>
					/[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value,
				)
				.join(","),
		)
		.join("\n")
		.concat("\n");
}
