import { describe, expect, onTestFinished, test } from "bun:test";
import { read } from "../src/index.ts";
import { openChromiumRenderer } from "../src/render/chromium.ts";
import { resolveSettings } from "../src/settings.ts";
import { allowTestOrigin } from "./fixtures.ts";

// Real Chrome, where this machine has it, against local pages: the
// renderer's interception and relay, cross-origin frames, closed shadow
// roots, and content that loads as the page scrolls. Whether to skip is
// decided as tests are registered, so the probe runs on import.
const probe = await openChromiumRenderer(resolveSettings());
if (probe.ok) await probe.renderer.close();

const robots = () => new Response("User-agent: *\nAllow: /\n");
const html = (body: string) =>
	new Response(body, { headers: { "content-type": "text/html" } });

function sites() {
	const embed = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt") return robots();
			if (path === "/embed")
				return html(
					`<main><p>${"Frame text from another origin. ".repeat(4)}</p></main>`,
				);
			return new Response("missing", { status: 404 });
		},
	});
	const site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt") return robots();
			if (path !== "/docs/page")
				return new Response("missing", { status: 404 });
			return html(`<!doctype html><html><head><title>Embedded</title></head><body><main>
<h1>Embedded content</h1>
<p>${"The page itself says this much in its own HTML. ".repeat(3)}</p>
<iframe src="${embed.url.origin}/embed" width="600" height="200"></iframe>
<docs-note></docs-note>
<div style="height: 3000px"></div>
<div id="later"></div>
<script>
customElements.define("docs-note", class extends HTMLElement {
	constructor() {
		super();
		this.attachShadow({ mode: "closed" }).innerHTML =
			"<p>${"Text in a closed shadow root. ".repeat(3)}</p>";
	}
});
addEventListener("scroll", () => {
	if (scrollY < 1500 || window.loaded) return;
	window.loaded = true;
	document.getElementById("later").innerHTML = "<p>${"Loaded after scrolling down. ".repeat(3)}</p>";
});
</script>
</main></body></html>`);
		},
	});
	onTestFinished(() => {
		embed.stop(true);
		site.stop(true);
	});
	allowTestOrigin(site.url.origin, embed.url.origin);
	return site.url.origin;
}

describe.skipIf(!probe.ok)("Chrome", () => {
	test("reads cross-origin frames, closed shadow roots, and content loaded on scroll", async () => {
		const origin = sites();
		const page = await read(`${origin}/docs/page`, {
			render: "always",
			timeoutMs: 20_000,
		});
		if (!page.ok) throw new Error(page.error);
		expect(page.byteSource).toBe("chrome");
		expect(page.markdown).toContain("The page itself says");
		expect(page.markdown).toContain("Frame text from another origin.");
		expect(page.markdown).toContain("Text in a closed shadow root.");
		expect(page.markdown).toContain("Loaded after scrolling down.");
	}, 60_000);

	test("captures a PNG screenshot and a PDF of the rendered page", async () => {
		const origin = sites();
		const page = await read(`${origin}/docs/page`, {
			screenshot: true,
			pdf: true,
			timeoutMs: 20_000,
		});
		if (!page.ok) throw new Error(page.error);
		if (!page.screenshot?.ok) throw new Error("no screenshot");
		if (!page.pdf?.ok) throw new Error("no PDF");
		const png = page.screenshot.bytes;
		expect([...png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
		expect(await new Bun.Image(png).metadata()).toMatchObject({
			format: "png",
			width: 1280,
		});
		expect(new TextDecoder().decode(page.pdf.bytes.subarray(0, 5))).toBe(
			"%PDF-",
		);
	}, 60_000);
});
