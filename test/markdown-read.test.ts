import { expect, test } from "bun:test";
import {
	markdownImages,
	markdownLinkHrefs,
	markdownReferenceDefinitions,
	replaceMarkdownLinks,
} from "../src/core/markdown.ts";

test("angle destinations retain titles and encode spaces without retaining delimiters", () => {
	const markdown =
		'[guide](<./guide (draft).md> "Guide") ![plot](<./plot name.png>)';
	expect(markdownLinkHrefs(markdown)).toEqual(["./guide%20(draft).md"]);
	expect(markdownImages(markdown)).toEqual([
		{ url: "./plot%20name.png", alt: "plot" },
	]);
	expect(
		replaceMarkdownLinks(
			markdown,
			(link) => `[${link.text}](${link.href}${link.suffix})`,
		),
	).toBe('[guide](./guide%20(draft).md "Guide") ![plot](./plot%20name.png)');
});

test("reference images resolve full, collapsed and shortcut labels in source order with limits", () => {
	const markdown = [
		"![first][FIG ONE] ![second](./two.png) ![short][] ![short] ![missing][absent]",
		'[fig one]: <./one image.png> "caption"',
		"[short]: ./three.png",
		"[short]: ./wrong.png",
	].join("\n\n");
	expect(markdownImages(markdown)).toEqual([
		{ url: "./one%20image.png", alt: "first" },
		{ url: "./two.png", alt: "second" },
		{ url: "./three.png", alt: "short" },
		{ url: "./three.png", alt: "short" },
	]);
	expect(markdownImages(markdown, 2)).toHaveLength(2);
	expect(markdownImages(markdown, 0)).toEqual([]);
});

test("fenced and inline code do not supply definitions or image metadata", () => {
	const markdown = [
		"```md",
		"[hidden]: ./hidden.png",
		"![hidden](./hidden.png)",
		"```",
		"`![inline](./inline.png)`",
		"`multiline",
		"[also-hidden]: ./hidden.png",
		"`",
		"![visible][figure]",
		"[figure]: ./visible.png",
	].join("\n");
	expect(
		markdownReferenceDefinitions(markdown).map((definition) => definition.text),
	).toEqual(["[figure]: ./visible.png"]);
	expect(markdownImages(markdown)).toEqual([
		{ url: "./visible.png", alt: "visible" },
	]);
});

test("complete multiline definitions preserve nested footnote data and blank continuation paragraphs", () => {
	const footnote = [
		"[^note]: First line with `inline code`.",
		"    Nested details:",
		"        - item",
		"",
		"    Another paragraph.",
		"    ```text",
		"    [literal]: not a top-level definition",
		"    ```",
	].join("\n");
	const reference = '[figure]:\n  <./figure.png>\n  "Long title"';
	const markdown = `Body[^note].\n\n${footnote}\n\n# Next\n\n${reference}\n\nEnd.`;
	expect(
		markdownReferenceDefinitions(markdown).map((definition) => definition.text),
	).toEqual([footnote, reference]);
	expect(markdownImages(`${markdown}\n![plot][figure]`)).toEqual([
		{ url: "./figure.png", alt: "plot" },
	]);
});

test("reference definitions preserve original strings without rewriting unsafe destinations", () => {
	const markdown = "[remote]: javascript:alert(1)\n\n![remote]";
	expect(
		markdownReferenceDefinitions(markdown).map((definition) => definition.text),
	).toEqual(["[remote]: javascript:alert(1)"]);
	expect(markdownImages(markdown)).toEqual([
		{ url: "javascript:alert(1)", alt: "remote" },
	]);
	expect(markdown).toBe("[remote]: javascript:alert(1)\n\n![remote]");
});

test("definition boundaries do not consume a following indented fence", () => {
	const markdown = "[valid]: ./good.png\n\n  ```md\n[hidden]: ./bad.png\n  ```";
	expect(
		markdownReferenceDefinitions(markdown).map((definition) => definition.text),
	).toEqual(["[valid]: ./good.png"]);
	expect(markdownImages(`${markdown}\n![good][valid] ![bad][hidden]`)).toEqual([
		{ url: "./good.png", alt: "good" },
	]);
});

test("a malformed angle destination does not hide later valid images", () => {
	expect(markdownImages("![bad](<broken\n![good](./good.png)")).toEqual([
		{ url: "./good.png", alt: "good" },
	]);
});

test("an unmatched backtick run cannot open code from one of its suffixes", () => {
	const expected = [{ url: "./image.png", alt: "visible" }];
	expect(markdownImages("a ``\n![visible](./image.png)\nb `")).toEqual(
		expected,
	);
	expect(
		markdownImages(
			`x ${"`".repeat(2048)}\n${"a".repeat(64000)}\n![visible](./image.png)`,
			1,
		),
	).toEqual(expected);
});
