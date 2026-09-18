import { expect, test } from "bun:test";
import { createRecordIndex } from "../src/core/dedupe.ts";
import { buildSummary } from "../src/report/summary.ts";
import { testConfig, testPage } from "./fixtures.ts";

test("keeps the requested seed record on an identity collision", () => {
	const seedUrl = "https://docs.example.com/";
	const { wasSeed: _, ...page } = testPage("# Category\n\n".repeat(100));
	const category = {
		...page,
		url: `${seedUrl}category`,
		finalUrl: seedUrl,
		source: "nav" as const,
	};
	const seed = {
		...testPage("# Home"),
		url: seedUrl,
		finalUrl: seedUrl,
	};
	const records = createRecordIndex();
	records.add(category);
	records.add(seed);
	const [survivor] = records.values();

	expect(survivor?.ok).toBe(true);
	if (!survivor?.ok) return;
	expect(survivor.url).toBe(seedUrl);
	expect(survivor.source).toBe("seed");
	expect(survivor.wasSeed).toBe(true);
	expect(survivor.aliases).toContain(category.url);
	const output = {
		...survivor,
		outputPath: seed.outputPath,
		rendered: seed.rendered,
		outputHash: seed.outputHash,
		sections: seed.sections,
	};
	const summary = buildSummary(
		[output],
		[output],
		testConfig("unused", { seedUrl }),
	);
	expect(summary.seed.redirected).toBeUndefined();
});

test("merges identities connected by a later redirect without leaving duplicates", () => {
	const index = createRecordIndex();
	const a = {
		...testPage("# A"),
		url: "https://docs.example.com/a",
		finalUrl: "https://docs.example.com/a",
	};
	const b = {
		...testPage("# B"),
		url: "https://docs.example.com/b",
		finalUrl: "https://docs.example.com/b",
	};
	index.add(a);
	index.add(b);
	expect(index.size).toBe(2);
	index.add({ ...b, url: a.url });
	expect(index.size).toBe(1);
	expect(index.values()).toHaveLength(1);
	const record = index.values()[0]!;
	expect(record.ok && record.aliases).toContain(b.url);
	index.add({ ...b });
	expect(index.size).toBe(1);
});
