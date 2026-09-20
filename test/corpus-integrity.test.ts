import { describe, expect, test } from "bun:test";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildRefreshConfig } from "../src/core/config.ts";
import { runFiles } from "../src/output/files.ts";
import { rewriteLocalLinks } from "../src/output/links.ts";
import { conditionalRequestForPrior, loadPrior } from "../src/output/prior.ts";
import { corpusLimits } from "../src/output/read.ts";
import {
	buildSummary,
	corpusHash,
	readRefreshSummary,
} from "../src/report/summary.ts";
import {
	tempDir,
	testConfig,
	testFailure,
	testPage,
	writeRunMetadata,
	writeValidCorpus,
} from "./fixtures.ts";

describe("corpus integrity", () => {
	test("keeps page frontmatter to provenance fields", () => {
		const page = testPage();
		expect(page.rendered).toContain('url: "https://docs.example.com/guide"');
		expect(page.rendered).toContain(`source_hash: "${page.sourceHash}"`);
		expect(page.rendered).toContain('captured_at: "2026-01-01T00:00:00.000Z"');
		expect(page.rendered).toMatch(/^docsnap: "\d+\.\d+\.\d+"$/m);
		expect(page.rendered).not.toContain("source_url:");
		expect(page.rendered).not.toContain("contentHash:");
		expect(page.rendered).not.toContain("extractor:");
		expect(page.rendered).not.toContain("redirects:");
	});

	test("keeps contentHash independent of link rewriting", () => {
		const page = testPage(
			"# Guide\n\nSee [next](https://docs.example.com/next) and [gone](./gone.md#top).",
		);
		const rewritten = rewriteLocalLinks(
			page,
			new Map([["https://docs.example.com/next", "next.md"]]),
			new Map([["gone.md", "https://docs.example.com/gone"]]),
		);
		expect(rewritten.markdown).toContain("[next](./next.md)");
		expect(rewritten.markdown).toContain(
			"[gone](https://docs.example.com/gone#top)",
		);
		expect(rewritten.contentHash).toBe(page.contentHash);
		expect(rewritten.sourceHash).toBe(page.sourceHash);
	});

	test("hashes the corpus over every output hash in path order", () => {
		const first = testPage("# One");
		const second = { ...testPage("# Two"), outputPath: "two.md" };
		const forward = corpusHash([first, second]);
		expect(forward).toMatch(/^[0-9a-f]{64}$/);
		expect(corpusHash([second, first])).toBe(forward);
		expect(
			corpusHash([first, { ...second, outputHash: "0".repeat(64) }]),
		).not.toBe(forward);
		const summary = buildSummary(
			[first, second],
			[first, second],
			testConfig("unused", { max: 2 }),
		);
		expect(summary.corpusHash).toBe(forward);
	});

	test("bounds summary failure examples", () => {
		const failures = Array.from({ length: 25 }, (_, index) =>
			testFailure({
				url: `https://docs.example.com/${index}`,
				finalUrl: `https://docs.example.com/${index}`,
				status: 429,
				error: "HTTP 429",
				failureKind: "blocked",
			}),
		);
		const summary = buildSummary(
			failures,
			[],
			testConfig("unused", { pageOnly: false, max: 25 }),
		);
		expect(summary.errors).toHaveLength(3);
		expect(summary.errorsOmitted).toBe(22);
	});

	test("keeps a successfully redirected seed successful", () => {
		const seedUrl = "https://docs.example.com/start";
		const finalUrl = "https://docs.example.com/guide";
		const page = {
			...testPage(),
			url: seedUrl,
			finalUrl,
			redirects: [
				{ from: seedUrl, to: finalUrl, type: "http" as const, status: 301 },
			],
		};
		const summary = buildSummary(
			[page],
			[page],
			testConfig("unused", { seedUrl }),
		);
		expect(summary.ok).toBe(true);
		expect(summary.seed).toMatchObject({
			included: true,
			redirected: true,
			url: seedUrl,
			finalUrl,
		});
	});

	test("keeps manifest resource indexes public", async () => {
		const root = await tempDir("manifest-public-urls");
		const { summary } = await writeValidCorpus(root);
		const page = {
			...testPage(),
			links: ["https://docs.example.com/public", "http://localhost:3000/"],
		};
		await writeRunMetadata([page], summary, testConfig(root));
		const entry = JSON.parse(
			(await readFile(join(root, runFiles.manifest), "utf8")).trim(),
		);
		expect(entry.links).toEqual(["https://docs.example.com/public"]);
	});

	test("keeps every discovered link so a prior page can be revalidated", async () => {
		const root = await tempDir("prior-links");
		const links = Array.from(
			{ length: 500 },
			(_, index) => `https://docs.example.com/${index}/${"x".repeat(80)}`,
		);
		const page = { ...testPage(), etag: '"v1"', links };
		const config = testConfig(root);
		const summary = buildSummary([page], [page], config);
		await writeRunMetadata([page], summary, config);
		const prior = await loadPrior(config);
		expect(prior.enabled).toBe(true);
		expect(prior.records[0]?.links).toHaveLength(500);
		expect(conditionalRequestForPrior(prior, { url: page.url })).toMatchObject({
			etag: '"v1"',
		});
		const entry = JSON.parse(
			(await readFile(join(root, runFiles.manifest), "utf8")).trim(),
		);
		expect(entry.links).toHaveLength(500);
		expect(entry.sections).toEqual([
			{ heading: "Guide", id: "guide", level: 1, tokens: expect.any(Number) },
		]);
	});

	test("does not conditionally reuse output from an older extractor", async () => {
		const root = await tempDir("prior-extractor-version");
		const page = {
			...testPage(),
			etag: '"v1"',
			extractorVersion: "docsnap@1.0.0 pdf-inspector@1.17.0",
		};
		const config = testConfig(root);
		await writeRunMetadata(
			[page],
			buildSummary([page], [page], config),
			config,
		);
		const prior = await loadPrior(config);
		expect(
			conditionalRequestForPrior(prior, { url: page.url }),
		).toBeUndefined();
	});

	test("keeps maximum-run manifests inside the read limit", async () => {
		const root = await tempDir("manifest-limit");
		const links = Array.from(
			{ length: 160 },
			(_, index) => `https://docs.example.com/${index}/${"x".repeat(80)}`,
		);
		const records = Array.from({ length: 2_000 }, (_, index) => ({
			...testPage(),
			url: `https://docs.example.com/${index}`,
			finalUrl: `https://docs.example.com/${index}`,
			outputPath: `${index}.md`,
			links,
		}));
		const { summary } = await writeValidCorpus(root);
		await writeRunMetadata(records, summary, testConfig(root, { max: 2_000 }));
		expect(
			(await stat(join(root, runFiles.manifest))).size,
		).toBeLessThanOrEqual(corpusLimits.manifestBytes);
		const entry = JSON.parse(
			(await readFile(join(root, runFiles.manifest), "utf8")).split("\n")[0] ??
				"{}",
		);
		expect(entry.links).toHaveLength(links.length);
		expect(entry.linksTruncated).toBeUndefined();
	});

	test("bounds prior metadata before parsing", async () => {
		const root = await tempDir("prior-summary-limit");
		const { config } = await writeValidCorpus(root);
		await writeFile(
			join(root, runFiles.summary),
			"x".repeat(corpusLimits.summaryBytes + 1),
		);
		await expect(loadPrior(config)).resolves.toMatchObject({
			enabled: false,
			reason: "invalid_manifest",
		});
	});

	test("does not reuse a corpus captured from a different seed", async () => {
		const root = await tempDir("prior-seed-mismatch");
		const { summary } = await writeValidCorpus(root);
		await expect(
			loadPrior(
				testConfig(root, { seedUrl: "https://docs.example.com/other" }),
			),
		).resolves.toMatchObject({
			enabled: false,
			reason: "seed_mismatch",
			seedUrl: summary.seedUrl,
		});
	});

	test("reads only the fields refresh needs", async () => {
		const root = await tempDir("refresh-summary");
		const { summary } = await writeValidCorpus(root);
		summary.include = ["/docs/**"];
		summary.exclude = ["/docs/internal/**"];
		summary.renderRequested = true;
		await writeFile(join(root, runFiles.summary), JSON.stringify(summary));
		const prior = await readRefreshSummary(root);
		expect(prior).toEqual({
			seedUrl: summary.seedUrl,
			max: summary.max,
			maxExplicit: true,
			captureMode: summary.captureMode,
			preferMarkdown: false,
			userAgent: summary.userAgent,
			include: ["/docs/**"],
			exclude: ["/docs/internal/**"],
			renderRequested: true,
		});
		expect(
			buildRefreshConfig(prior, { outDir: root, max: undefined })
				.preferMarkdown,
		).toBe(false);
		const { preferMarkdown: _preference, ...legacy } = prior;
		expect(
			buildRefreshConfig(legacy, { outDir: root, max: undefined })
				.preferMarkdown,
		).toBe(true);
		expect(
			buildRefreshConfig(
				{ ...prior, preferMarkdown: true },
				{ outDir: root, max: undefined },
			).preferMarkdown,
		).toBe(true);
		expect(
			buildRefreshConfig(prior, { outDir: root, max: undefined }),
		).toMatchObject({
			include: ["/docs/**"],
			exclude: ["/docs/internal/**"],
			render: true,
			maxExplicit: true,
		});
	});

	test("rejects invalid refresh metadata", async () => {
		const root = await tempDir("refresh-summary-invalid");
		const { summary } = await writeValidCorpus(root);
		await writeFile(
			join(root, runFiles.summary),
			JSON.stringify({ ...summary, max: 2_001 }),
		);
		await expect(readRefreshSummary(root)).rejects.toThrow(
			"Invalid summary.json in corpus",
		);
	});
});
