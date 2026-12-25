import { expect, test } from "bun:test";
import { crawl } from "../src/crawl/crawl.ts";
import { read } from "../src/read/read.ts";
import { htmlResponse, serve } from "./fixtures.ts";

const text = (about: string) =>
	`${about} for people who read manuals. `.repeat(8);

test("a page written in capitals reads like any other", async () => {
	const site: Record<string, string> = {
		"/manual/": `<HTML><HEAD><TITLE>Manual</TITLE><META NAME="description" CONTENT="The manual"></HEAD><BODY><H1 ID="top">Manual</H1><P>${text("Contents")}</P><UL><LI><A HREF="one.html">One</A><LI><A HREF='two.html#part'>Two</A></UL><IMG SRC="logo.gif" ALT="Logo"></BODY></HTML>`,
		"/manual/one.html": `<HTML><HEAD><TITLE>One</TITLE><LINK REL="next" HREF="three.html"></HEAD><BODY><H1>One</H1><P>${text("Part one")}</P></BODY></HTML>`,
		"/manual/two.html": `<HTML><BODY><H1>Two</H1><H2 ID="part">Part</H2><P>${text("Part two")}</P></BODY></HTML>`,
		"/manual/three.html": `<HTML><BODY><H1>Three</H1><P>${text("Part three")}</P></BODY></HTML>`,
	};
	const { origin } = serve((path) => {
		const html = site[path];
		return html ? htmlResponse(html) : undefined;
	});
	const run = crawl(`${origin}/manual/`);
	const found: string[] = [];
	for await (const page of run) if (page.ok) found.push(page.finalUrl);
	expect(found.map((url) => url.replace(origin, "")).sort()).toEqual([
		"/manual/",
		"/manual/one.html",
		"/manual/three.html",
		"/manual/two.html",
	]);
	const front = await read(`${origin}/manual/`);
	expect(front).toMatchObject({
		ok: true,
		links: expect.arrayContaining([
			`${origin}/manual/one.html`,
			`${origin}/manual/two.html#part`,
		]),
		images: [{ url: `${origin}/manual/logo.gif`, alt: "Logo" }],
	});
	const two = await read(`${origin}/manual/two.html`);
	expect(two.ok && two.sections.map(({ id }) => id)).toContain("part");
});
