import { expect, test } from "bun:test";
import { titleFromContent, titleFromMarkdown } from "../src/extract/title.ts";

test("a comment in a code block is not the page's title", () => {
	const markdown =
		"```sh\n# install the tools\nbrew install bun\n```\n\n# Getting started\n\nFirst steps.";
	expect(titleFromMarkdown(markdown, "https://docs.example.com/start")).toBe(
		"Getting started",
	);
	expect(titleFromContent(markdown)).toBe("Getting started");
	// With no heading outside code, the URL names the page.
	expect(
		titleFromMarkdown(
			"```sh\n# only a comment\n```",
			"https://docs.example.com/install-guide",
		),
	).toBe("Install Guide");
});
