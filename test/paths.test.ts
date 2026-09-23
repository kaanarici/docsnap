import { describe, expect, test } from "bun:test";
import { shortHash } from "../src/core/hash.ts";
import { pageBasePath, storedUrl } from "../src/write/paths.ts";

const docs = "https://docs.example.com";

describe("page paths", () => {
	test("maps a URL to its path under the crawl scope, the same way every time", () => {
		const cases: Array<[string, string]> = [
			[`${docs}/docs/`, "index"],
			[`${docs}/docs`, "index"],
			[`${docs}/docs/index.html`, "index"],
			[`${docs}/docs/guide`, "guide"],
			[`${docs}/docs/guide/`, "guide"],
			[`${docs}/docs/guide.html`, "guide"],
			[`${docs}/docs/guide.md`, "guide"],
			[`${docs}/docs/guide/index.mdx`, "guide"],
			[`${docs}/docs/api/v2/client.txt`, "api/v2/client"],
			[`${docs}/docs/release_notes-2.0`, "release_notes-2.0"],
		];
		for (const [url, path] of cases) {
			expect(pageBasePath(url, "/docs/")).toBe(path);
			expect(pageBasePath(url, "/docs/")).toBe(pageBasePath(url, "/docs/"));
		}
		expect(pageBasePath(`${docs}/`, "/")).toBe("index");
		expect(pageBasePath(`${docs}/docs/guide`, "/")).toBe("docs/guide");
		// A scope without a trailing slash is the same section.
		expect(pageBasePath(`${docs}/docs/guide`, "/docs")).toBe("guide");
	});

	test("hashes the original path into any segment it cannot write verbatim", () => {
		const lossy = (path: string) =>
			`${pageBasePath(`${docs}${path}`, "/docs/")}`;
		expect(lossy("/docs/Guide")).toBe(`guide-${shortHash("/docs/Guide")}`);
		expect(lossy("/docs/a%20b")).toBe(`a-b-${shortHash("/docs/a%20b")}`);
		expect(lossy("/docs/caf%C3%A9")).toBe(
			`caf-${shortHash("/docs/caf%C3%A9")}`,
		);
		// Distinct URLs never share a path, even when their slugs match.
		const paths = [
			"/docs/guide",
			"/docs/Guide",
			"/docs/GUIDE",
			"/docs/a-b",
			"/docs/a%20b",
			"/docs/a+b",
			"/docs/a/b",
			"/docs/a%2Fb",
		].map(lossy);
		expect(new Set(paths).size).toBe(paths.length);
		const long = lossy(`/docs/${"x".repeat(300)}`);
		expect(long).toBe(
			`${"x".repeat(120)}-${shortHash(`/docs/${"x".repeat(300)}`)}`,
		);
	});

	test("never produces a path that climbs out of the folder", () => {
		for (const path of [
			"/docs/%2e%2e/%2e%2e/etc/passwd",
			"/docs/..%2F..%2Fetc",
			"/docs/.hidden",
			"/docs/%00",
		]) {
			const base = pageBasePath(`${docs}${path}`, "/docs/");
			expect(base.split("/")).not.toContain("..");
			expect(
				base.split("/").every((segment) => /^[a-z0-9_]/.test(segment)),
			).toBe(true);
		}
	});

	test("gives a query its own hash, independent of parameter order", () => {
		const first = pageBasePath(`${docs}/docs/guide?v=2&lang=en`, "/docs/");
		expect(first).toMatch(/^guide-q[0-9a-f]{8}$/);
		expect(pageBasePath(`${docs}/docs/guide?lang=en&v=2`, "/docs/")).toBe(
			first,
		);
		expect(pageBasePath(`${docs}/docs/guide?v=3&lang=en`, "/docs/")).not.toBe(
			first,
		);
		// Query values never become part of a path.
		expect(first).not.toContain("en");
	});

	test("puts pages outside the scope under _outside/<host>", () => {
		expect(pageBasePath(`${docs}/blog/post`, "/docs/")).toBe(
			"_outside/docs.example.com/blog/post",
		);
		expect(pageBasePath("https://cdn.example.com:8443/x", "/docs/")).toBe(
			`_outside/cdn.example.com-8443/x-${shortHash("/x")}`,
		);
		// A sibling path that only shares a prefix with the scope is outside.
		expect(pageBasePath(`${docs}/docs-archive/guide`, "/docs")).toStartWith(
			"_outside/",
		);
	});

	test("matches the scope regardless of path case, as discovery does", () => {
		expect(
			pageBasePath(
				"https://developer.apple.com/documentation/SwiftUI/View",
				"/documentation/swiftui/",
			),
		).toBe(`view-${shortHash("/documentation/SwiftUI/View")}`);
		// A case variant of the scope root is still its own page.
		expect(
			pageBasePath(
				"https://developer.apple.com/Documentation/SwiftUI",
				"/documentation/swiftui/",
			),
		).toBe(`index-${shortHash("/Documentation/SwiftUI")}`);
		expect(
			pageBasePath(
				"https://developer.apple.com/documentation/swiftui",
				"/documentation/swiftui/",
			),
		).toBe("index");
	});
});

describe("stored URLs", () => {
	test("redact credential-like query values and keep everything else", () => {
		expect(
			storedUrl(
				"https://docs.example.com/file?X-Amz-Signature=abc&X-Amz-Credential=def&part=2",
			),
		).toBe(
			"https://docs.example.com/file?X-Amz-Signature=REDACTED&X-Amz-Credential=REDACTED&part=2",
		);
		expect(storedUrl("https://docs.example.com/a?token=1&token=2")).toBe(
			"https://docs.example.com/a?token=REDACTED",
		);
		expect(storedUrl("https://docs.example.com/guide?page=2#top")).toBe(
			"https://docs.example.com/guide?page=2#top",
		);
		expect(storedUrl("not a url")).toBe("not a url");
	});
});
