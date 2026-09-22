import { expect, onTestFinished, test } from "bun:test";
import { parseArgs } from "../src/cli.ts";
import { hashContent } from "../src/core/hash.ts";
import { readPage } from "../src/core/read.ts";
import { extractPage } from "../src/extract/html.ts";
import { allowTestOrigin, okFetch } from "./fixtures.ts";

const url = "https://example.com/reference";
function extract(body: string, fragment: string) {
	return extractPage(
		{
			source: "seed",
			result: okFetch(url, `<html><body>${body}</body></html>`),
		},
		undefined,
		{ fragment },
	);
}

test("source definition includes every description and nested option, but no next entry", async () => {
	const result = await extract(
		`<main><h1>Reference</h1><h2>Parameters</h2><dl>
	<dt id="commit">ON COMMIT</dt><dd>The three options apply to temporary tables.
	<dl><dt>PRESERVE</dt><dd>This is the default.</dd><dt>DELETE</dt><dd>Does not cascade to partitions.</dd></dl></dd>
	<dd>A second description includes an exception and a <a href="./exceptions">reference</a>.</dd>
	<dt id="next">Next entry</dt><dd>Excluded information.</dd></dl></main>`,
		"commit",
	);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).toContain("This is the default.");
	expect(result.markdown).toContain("Does not cascade to partitions.");
	expect(result.markdown).toContain("second description");
	expect(result.markdown).not.toContain("Excluded information");
	expect(result.markdown).toStartWith("**ON COMMIT** {#commit}");
	expect(result.selection).toEqual({
		fragment: "commit",
		kind: "definition",
		context: ["Reference", "Parameters"],
		scope: "source-fragment",
	});
	expect(result.links).toEqual(["https://example.com/exceptions"]);
});

test("named anchor before list item retains the whole item including nested lists", async () => {
	const result = await extract(
		`<main><h1>Limits</h1><ol><a name="limit"></a><li><p>Max arguments is 1000.</p><p>Hard bound is 32767.</p><ul><li>Only a runtime decrease is allowed.</li></ul></li><li>Other limit</li></ol></main>`,
		"limit",
	);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).toContain("1000");
	expect(result.markdown).toContain("32767");
	expect(result.markdown).toContain("runtime decrease");
	expect(result.markdown).not.toContain("Other limit");
	expect(result.markdown).toStartWith('<a id="limit"></a>');
	expect(result.selection?.fragment).toBe("limit");
});

test("heading and preceding anchor select sibling body through lower headings", async () => {
	const result = await extract(
		`<main><h1>Guide</h1><a id="setup"></a><h2>Setup</h2><p>Install first.</p><h3>Exceptions</h3><p>Only works on weekdays.</p><h2>Other</h2><p>Not selected.</p></main>`,
		"setup",
	);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).toContain("Only works on weekdays");
	expect(result.markdown).not.toContain("Not selected");
	expect(result.selection?.kind).toBe("heading");
	expect(result.selection?.context).toEqual(["Guide"]);
});

test("short exact definitions bypass article length heuristics", async () => {
	const result = await extract(
		'<main><h1>Defaults</h1><dl><dt id="flag">Flag</dt><dd>false</dd></dl></main>',
		"flag",
	);
	expect(result.ok).toBe(true);
	if (result.ok) expect(result.markdown).toContain("false");
});

test("nested definitions carry parent labels without importing sibling answers", async () => {
	const result = await extract(
		'<main><h1>Guide</h1><dl><dt>ON COMMIT</dt><dd>Temporary tables only.<dl><dt id="preserve">PRESERVE</dt><dd>The default.</dd><dt>DROP</dt><dd>Deletes table.</dd></dl></dd></dl></main>',
		"preserve",
	);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	expect(result.selection?.context).toEqual(["Guide", "ON COMMIT"]);
	expect(result.markdown).not.toContain("Deletes table");
});

test.each([
	[
		'<h1>Guide</h1><dl><dt id="x">One</dt><dd>First.</dd><dt id="x">Two</dt><dd>Second.</dd></dl>',
		"Ambiguous fragment",
	],
	[
		'<main hidden><dl><dt id="x">Hidden</dt><dd>Secret.</dd></dl></main>',
		"hidden or excluded",
	],
	[
		'<nav><dl><dt id="x">Navigation</dt><dd>Excluded.</dd></dl></nav>',
		"hidden or excluded",
	],
	[
		'<main><table><tr><td id="x">Cell with unknown context</td></tr></table></main>',
		"inside a table",
	],
	[
		'<main><p id="x">An arbitrary paragraph has no defined boundary.</p></main>',
		"Unsupported fragment",
	],
	['<main><h2 id="x">Only heading</h2></main>', "no sibling body"],
	[
		'<main><h2 id="x">Heading</h2><p>Selected.</p><div><h2>Wrapped peer</h2><p>Do not include.</p></div></main>',
		"wrapped heading",
	],
	[
		"<main><h1>Guide</h1><p>No such target exists.</p></main>",
		"Fragment not found",
	],
	[
		'<main><ol><a id="x"></a><li hidden>Hidden target.</li></ol></main>',
		"hidden or excluded",
	],
	[
		'<main><a id="x"></a><section hidden><p>Hidden target.</p></section></main>',
		"hidden or excluded",
	],
	[
		'<main><h2 id="x">Heading</h2><script>Only script content.</script></main>',
		"Empty fragment body",
	],
])("rejects ambiguous or unsupported boundaries: %s", async (body, error) => {
	const result = await extract(body, "x");
	expect(result.ok).toBe(false);
	if (!result.ok) expect(result.error).toContain(error);
});

test("fragment selection cannot bypass a blocked whole page", async () => {
	const result = await extract(
		'<h1>Client Challenge</h1><p>Please verify you are human.</p><dl><dt id="x">Answer</dt><dd>A plausible but blocked answer.</dd></dl>',
		"x",
	);
	expect(result).toMatchObject({ ok: false, failureKind: "blocked" });
});

test("hidden descendants are omitted from an explicitly selected section", async () => {
	const result = await extract(
		'<main><h1>Guide</h1><section id="x"><p>Visible explanation.</p><p hidden>Hidden secret.</p><script>malicious()</script></section></main>',
		"x",
	);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).toContain("Visible explanation");
	expect(result.markdown).not.toContain("Hidden secret");
	expect(result.markdown).not.toContain("malicious");
});

test("hidden descriptions cannot leak through the definition serializer", async () => {
	const result = await extract(
		'<main><h1>Guide</h1><dl><dt id="x">Option</dt><dd>Public value.</dd><dd hidden>Hidden value.</dd></dl></main>',
		"x",
	);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).toContain("Public value");
	expect(result.markdown).not.toContain("Hidden value");
	const empty = await extract(
		'<main><h1>Guide</h1><dl><dt id="x">Option</dt><dd hidden>Hidden value.</dd></dl></main>',
		"x",
	);
	expect(empty.ok).toBe(false);
	if (!empty.ok) expect(empty.error).toContain("Empty fragment body");
});

test("selected visible reference links and chrome-like prose are preserved", async () => {
	const result = await extract(
		'<main><h1>Guide</h1><section id="x"><div><p><a href="./one">A long reference title that forms most of this selected reference block</a></p><p><a href="./two">Another long reference title that must remain in the explicit selection</a></p></div><p>Table of contents</p><p>Read more</p></section></main>',
		"x",
	);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).toContain("A long reference title");
	expect(result.markdown).toContain("Another long reference title");
	expect(result.markdown).toContain("Table of contents");
	expect(result.markdown).toContain("Read more");
	expect(result.links).toEqual([
		"https://example.com/one",
		"https://example.com/two",
	]);
});

test("fragment refuses incomplete wrapper headings and legacy serializer limits", async () => {
	const cases = [
		`<main><section id="x"><div>${"important prose ".repeat(1200)}FINAL EXCEPTION</div></section></main>`,
		'<main><div><h2 id="x">Scope</h2><p>First qualifier.</p></div><p>Second qualifier still in scope.</p><h2>Other</h2></main>',
		`<main><ul><li id="x">${"<p>Text.</p>".repeat(2000)}<p>FINAL EXCEPTION</p></li></ul></main>`,
		`<main><dl><dt id="x">Option</dt><dd>${"Value ".repeat(3000)}FINAL EXCEPTION</dd></dl></main>`,
		`<main><section id="x"><pre>${"code ".repeat(9000)}FINAL EXCEPTION</pre></section></main>`,
		`<main><section id="x"><ul>${"<li>Item</li>".repeat(501)}</ul></section></main>`,
		`<main><section id="x"><table>${"<tr><td>Cell</td></tr>".repeat(241)}</table></section></main>`,
	];
	for (const body of cases) {
		const result = await extract(body, "x");
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.error).toMatch(
				/Unsupported heading container|extraction limits/,
			);
	}
});

test("direct fragment read requests HTML, keeps complete source hash and only selected links", async () => {
	const requests: Array<{ path: string; accept: string | null }> = [];
	const html =
		'<html><head><title>Guide</title></head><body><main><h1>Guide</h1><dl><dt id="flag">Flag</dt><dd>Defaults to false. See <a href="./ref">reference</a>.</dd><dt>Other</dt><dd><a href="./other">Other page</a></dd></dl></main></body></html>';
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			requests.push({
				path: new URL(request.url).pathname,
				accept: request.headers.get("accept"),
			});
			return new Response(
				new URL(request.url).pathname === "/markdown"
					? "# Flag\n\nFalse is the default."
					: html,
				{
					headers: {
						"content-type":
							new URL(request.url).pathname === "/markdown"
								? "text/markdown"
								: "text/html",
					},
				},
			);
		},
	});
	onTestFinished(() => server.stop(true));
	allowTestOrigin(server.url.origin);
	const result = await readPage({
		url: `${server.url.origin}/guide`,
		fragment: "flag",
	});
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	expect(result.sourceHash).toBe(hashContent(html));
	expect(result.contentHash).toBe(hashContent(result.markdown));
	expect(result.links).toEqual([`${server.url.origin}/ref`]);
	expect(requests).toEqual([
		{ path: "/guide", accept: "text/html,application/xhtml+xml;q=0.9" },
	]);
	const unsupported = await readPage({
		url: `${server.url.origin}/markdown`,
		fragment: "flag",
	});
	expect(unsupported.ok).toBe(false);
	if (!unsupported.ok)
		expect(unsupported.error).toContain("requires source HTML");
	expect(requests.map((request) => request.path)).toEqual([
		"/guide",
		"/markdown",
	]);
});

test("section and fragment selection are explicitly mutually exclusive", async () => {
	expect(parseArgs(["read", url, "--fragment", "option"])).toMatchObject({
		command: "read",
		options: { fragment: "option" },
	});
	expect(() =>
		parseArgs(["read", url, "--fragment", "option", "--section", "intro"]),
	).toThrow("mutually exclusive");
	await expect(
		readPage({ url, fragment: "option", section: "intro" }),
	).rejects.toThrow("mutually exclusive");
	await expect(readPage({ url, fragment: "#option" })).rejects.toThrow(
		"exact source ID",
	);
});

test("fragment detects clipping introduced by formatting compact inline JSON", async () => {
	let value: unknown = "FINAL EXCEPTION";
	for (let depth = 0; depth < 100; depth++) value = { item: value };
	const compact = JSON.stringify(value).replace("{", "{ ");
	expect(compact.length).toBeLessThan(2000);
	const result = await extract(
		`<main><section id="x"><p><code>${compact}</code></p></section></main>`,
		"x",
	);
	expect(result).toMatchObject({
		ok: false,
		failureKind: "extract",
		error: "Fragment exceeds extraction limits: x",
	});
});
