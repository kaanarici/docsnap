import { describe, expect, test } from "bun:test";
import type { Page, ReadFailure } from "../src/core/types.ts";
import {
	formatExtensions,
	formatPage,
	formats,
	isFormat,
	markdownTables,
	pageJson,
	plainText,
} from "../src/write/formats.ts";
import { testPage } from "./fixtures.ts";

const markdown = `# Guide {#guide}

Intro with **bold**, \`code\`, and a [link](https://docs.example.com/next "Next").

<a id="legacy"></a>
## Limits {#request-limits}

- First item
- Second with [a link](/x)
  - Nested item
- Third

1. One
2. Two

> Quoted text.

| Plan | Requests, per day | Note |
| --- | --- | --- |
| Pro | 100 | says "hi" |
| Free | 10 | multi-line |

\`\`\`ts
const x = 1;
\`\`\`

---

**glob(pattern)** {#glob}
: Glob the given pattern.

![Diagram](./diagram.svg)

<script>alert(1)</script>
`;

const page = testPage("https://docs.example.com/docs/guide", markdown, {
	title: 'A <b>"Guide"</b>',
	links: ["https://docs.example.com/next", "https://docs.example.com/x"],
	images: [
		{ url: "https://docs.example.com/docs/diagram.svg", alt: "Diagram" },
	],
});

describe("formats", () => {
	test("every format has its own file extension", () => {
		for (const format of formats) {
			expect(isFormat(format)).toBe(true);
			expect(formatExtensions[format]).toStartWith(".");
		}
		expect(new Set(Object.values(formatExtensions)).size).toBe(formats.length);
		expect(isFormat("docx")).toBe(false);
	});

	test("markdown is the page's Markdown with a final newline", () => {
		expect(formatPage(page, "markdown")).toBe(`${markdown}\n`);
	});

	test("text keeps the words and structure without Markdown syntax", () => {
		const text = plainText(markdown);
		expect(text).toStartWith("Guide\n\nIntro with bold, code, and a link.\n\n");
		expect(text).toContain("Limits\n\n");
		expect(text).toContain(
			"- First item\n- Second with a link\n  - Nested item\n- Third\n",
		);
		expect(text).toContain("- One\n- Two\n");
		expect(text).toContain("Quoted text.");
		expect(text).toContain(
			'Plan\tRequests, per day\tNote\nPro\t100\tsays "hi"\nFree\t10\tmulti-line\n',
		);
		expect(text).toContain("const x = 1;");
		expect(text).toContain("glob(pattern)\n: Glob the given pattern.");
		// DocSnap's id markup, source anchors, and raw HTML are not text.
		expect(text).not.toContain("{#");
		expect(text).not.toContain("<a id");
		expect(text).not.toContain("alert(1)");
		expect(text).not.toMatch(/\n{3}/);
		expect(text).toEndWith("\n");
		expect(formatPage(page, "text")).toBe(text);
	});

	test("html is a standalone document that resolves links against the page", () => {
		const html = formatPage(page, "html");
		if (typeof html !== "string") throw new Error("html must be text");
		expect(html).toStartWith("<!doctype html>\n<html>");
		expect(html).toContain(
			"<title>A &lt;b&gt;&quot;Guide&quot;&lt;/b&gt;</title>",
		);
		expect(html).toContain('<base href="https://docs.example.com/docs/guide">');
		expect(html).toContain(
			'<link rel="canonical" href="https://docs.example.com/docs/guide">',
		);
		// Heading and definition ids become anchors fragment links can reach.
		expect(html).toContain('<h2>Limits <a id="request-limits"></a></h2>');
		expect(html).toContain('<strong>glob(pattern)</strong> <a id="glob"></a>');
		expect(html).not.toContain("{#");
		expect(html).toContain("<td>says &quot;hi&quot;</td>");
		expect(html).toContain('<code class="language-ts">');
		// Raw script tags from the page are neutralized.
		expect(html).not.toContain("<script>");
		expect(html).toContain("Content-Security-Policy");
		expect(
			formatPage(
				{ ...page, canonicalUrl: "https://docs.example.com/c" },
				"html",
			),
		).toContain('<link rel="canonical" href="https://docs.example.com/c">');
	});

	test("html keeps a page's markup but nothing that runs or reaches elsewhere", () => {
		const hostile = {
			...page,
			markdown: [
				"# Title",
				'<img src="x.png" onerror="alert(1)"> <a href="javascript:alert(2)">run</a>',
				"[safe](https://docs.example.com/a) [mail](mailto:team@example.com) [data](data:text/html,x)",
				'<iframe src="https://evil.example/"></iframe><form action="https://evil.example/"><input></form>',
				'<details open><summary>More</summary><p onclick="alert(3)">Kept text.</p></details>',
			].join("\n\n"),
		};
		const html = formatPage(hostile, "html");
		if (typeof html !== "string") throw new Error("html must be text");
		for (const gone of [
			"onerror",
			"onclick",
			"javascript:",
			"data:text",
			"<iframe",
			"<form",
		])
			expect(html).not.toContain(gone);
		expect(html).toContain('<img src="x.png">');
		expect(html).toContain('href="https://docs.example.com/a"');
		expect(html).toContain('href="mailto:team@example.com"');
		expect(html).toContain("<summary>More</summary>");
		expect(html).toContain("Kept text.");
	});

	test("tables become rows of plain-text cells, as JSON and as CSV", () => {
		const rows = [
			["Plan", "Requests, per day", "Note"],
			["Pro", "100", 'says "hi"'],
			["Free", "10", "multi-line"],
		];
		expect(markdownTables(markdown)).toEqual([rows]);
		expect(JSON.parse(String(formatPage(page, "tables")))).toEqual([rows]);
		expect(formatPage(page, "csv")).toBe(
			'Plan,"Requests, per day",Note\nPro,100,"says ""hi"""\nFree,10,multi-line\n',
		);
		const two = testPage(
			undefined,
			"| A |\n| - |\n| 1 |\n\nBetween.\n\n| B | C |\n| - | - |\n| 2 | 3 |\n",
		);
		expect(markdownTables(two.markdown)).toEqual([
			[["A"], ["1"]],
			[
				["B", "C"],
				["2", "3"],
			],
		]);
		expect(formatPage(two, "csv")).toBe("A\n1\n\nB,C\n2,3\n");
	});

	test("csv gives a spreadsheet no formula to run, but keeps numbers as numbers", () => {
		const cells: Array<[markdown: string, csv: string]> = [
			["=1+2", "'=1+2"],
			["@SUM(A1)", "'@SUM(A1)"],
			["+cmd", "'+cmd"],
			["-cmd", "'-cmd"],
			["--timeout", "'--timeout"],
			// A sign and a digit can still open a formula.
			["-2+3+cmd\\|' /C calc'!A0", "'-2+3+cmd|' /C calc'!A0"],
			[
				'-1+HYPERLINK("https://evil.example/", "x")',
				`"'-1+HYPERLINK(""https://evil.example/"", ""x"")"`,
			],
			// Full-width forms, which some locales run too.
			["＝1+1", "'＝1+1"],
			["＠SUM(A1)", "'＠SUM(A1)"],
			["－cmd", "'－cmd"],
			["-5", "-5"],
			["-0.5", "-0.5"],
			["-.5", "-.5"],
			["-1,234.5", '"-1,234.5"'],
			["-1\u00a0234,5", '"-1\u00a0234,5"'],
			["-2.5e-3", "-2.5e-3"],
			["-5%", "-5%"],
			["+1 555 010 0199", "+1 555 010 0199"],
			["+1 (555) 010-0199", "+1 (555) 010-0199"],
			["-", "-"],
			["Plain text", "Plain text"],
		];
		const table = testPage(
			undefined,
			["| Cell |", "| --- |", ...cells.map(([cell]) => `| ${cell} |`)].join(
				"\n",
			),
		);
		expect(formatPage(table, "csv")).toBe(
			["Cell", ...cells.map(([, csv]) => csv), ""].join("\n"),
		);
	});

	test("csv gives no formula to a spreadsheet that splits rows at semicolons", () => {
		const table = testPage(
			undefined,
			[
				"| A | B |",
				"| - | - |",
				'| x;=HYPERLINK("https://evil.example/") | b |',
				// Split at ;, the row reads -1,2+HYPERLINK(...): a formula
				// where the comma is the decimal mark.
				'| x;-1 | 2+HYPERLINK("https://evil.example/") |',
				"| a;b | -1;-5 |",
			].join("\n"),
		);
		expect(formatPage(table, "csv")).toBe(
			[
				"A,B",
				`"x;'=HYPERLINK(""https://evil.example/"")",b`,
				`x;'-1,"2+HYPERLINK(""https://evil.example/"")"`,
				"a;b,'-1;-5",
				"",
			].join("\n"),
		);
	});

	test("a page without tables, raw source, or captures has no such output", () => {
		const bare = testPage();
		for (const format of ["tables", "csv", "raw", "screenshot", "pdf"] as const)
			expect(formatPage(bare, format)).toBeUndefined();
		// A pipe in prose is not a table.
		expect(markdownTables("Use a | b in shell pipelines.")).toEqual([]);
	});

	test("links and images list one URL per line", () => {
		expect(formatPage(page, "links")).toBe(
			"https://docs.example.com/next\nhttps://docs.example.com/x\n",
		);
		expect(formatPage(page, "images")).toBe(
			"https://docs.example.com/docs/diagram.svg\tDiagram\n",
		);
		expect(formatPage(testPage(), "links")).toBe("");
	});

	test("raw and captures pass through the bytes read returned", () => {
		const png = new Uint8Array([137, 80, 78, 71]);
		const pdf = new Uint8Array([37, 80, 68, 70]);
		const captured: Page = {
			...page,
			raw: "<main>source</main>",
			screenshot: { ok: true, bytes: png },
			pdf: { ok: true, bytes: pdf },
		};
		expect(formatPage(captured, "raw")).toBe("<main>source</main>");
		expect(formatPage(captured, "screenshot")).toBe(png);
		expect(formatPage(captured, "pdf")).toBe(pdf);
		// A capture that could not be taken has no output.
		const missing = { ok: false, error: "Chrome unavailable" } as const;
		expect(
			formatPage({ ...page, screenshot: missing }, "screenshot"),
		).toBeUndefined();
	});

	test("json is the whole page with its tables, and its captures' sizes for their bytes", () => {
		const cut = { height: 16_384, pageHeight: 20_000 };
		const json = pageJson({
			...page,
			screenshot: { ok: true, bytes: new Uint8Array(12), truncated: cut },
			pdf: { ok: false, error: "Chrome unavailable" },
		});
		// Nothing in it is bytes, so it reads back as it was written.
		expect(JSON.parse(JSON.stringify(json))).toEqual(json);
		expect(json).toMatchObject({
			ok: true,
			url: page.url,
			markdown,
			contentTrust: "unverified_web",
			tables: [expect.any(Array)],
			screenshot: { ok: true, bytes: 12, truncated: cut },
			pdf: { ok: false, error: "Chrome unavailable" },
		});
		expect(JSON.parse(String(formatPage(page, "json")))).toEqual(
			JSON.parse(JSON.stringify(pageJson(page))),
		);
		expect(pageJson(testPage())).not.toHaveProperty("tables");
		const failure: ReadFailure = {
			ok: false,
			url: page.url,
			finalUrl: page.url,
			status: 404,
			source: "seed",
			redirects: [],
			fetchedAt: page.fetchedAt,
			error: "HTTP 404",
			failureKind: "not_found",
			contentTrust: "unverified_web",
		};
		expect(pageJson(failure)).toEqual({ ...failure });
	});
});
