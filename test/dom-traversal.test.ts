import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { isRecoverableAppShell } from "../src/extract/app-shell.ts";
import { structuredFallback } from "../src/extract/structured-fallback.ts";
import { pushNodeChildren } from "../src/extract/structured-fallback-shared.ts";

test("shell text threshold preserves whitespace across node boundaries", () => {
	const shell = (content: string) => {
		const html = `<html><body><div id="app">${content}</div><script>load()</script></body></html>`;
		return isRecoverableAppShell(html, parseHTML(html).document);
	};
	expect(
		shell(`<span>${"a".repeat(249)} </span><span>\n ${"b".repeat(249)}</span>`),
	).toBe(true);
	expect(
		shell(`<span>${"a".repeat(249)} </span><span>\n ${"b".repeat(250)}</span>`),
	).toBe(false);
	expect(
		shell(`<span>   </span><span>${"a".repeat(499)}</span><span> \n </span>`),
	).toBe(true);
	expect(
		shell(
			`<script>${"a".repeat(1000)}</script><style>body{color:red}</style><noscript>${"b".repeat(1000)}</noscript>`,
		),
	).toBe(true);
	expect(shell("<h1>Ready</h1>")).toBe(false);
});

test("bounded child scheduling preserves stack order and the existing tail limit", () => {
	const document = parseHTML(
		"<div>first<i>second</i>third<b>fourth</b></div>",
	).document;
	const stack: Node[] = [];
	pushNodeChildren(stack, document.querySelector("div")!, 3);
	expect(stack.reverse().map((node) => node.textContent)).toEqual([
		"second",
		"third",
		"fourth",
	]);
});

test("wide structured content retains document order", () => {
	const paragraphs = Array.from(
		{ length: 2000 },
		(_, index) =>
			`<p>Paragraph ${index} contains a distinct reference entry with enough explanatory prose.</p>`,
	).join("");
	const document = parseHTML(
		`<html><body><main><h1>Reference</h1>${paragraphs}</main></body></html>`,
	).document;
	const result = structuredFallback(document, "https://example.com/reference");
	expect(result.truncated).toBe(false);
	expect(result.markdown.indexOf("Paragraph 0 ")).toBeLessThan(
		result.markdown.indexOf("Paragraph 1999 "),
	);
	expect(result.markdown).toContain("Paragraph 1999 contains");
});
