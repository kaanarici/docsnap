import { z } from "zod";
import { resolveSafeRelativePath } from "../core/fs-safety.ts";
import { hashContent } from "../core/hash.ts";
import {
	identityKeyGroups,
	type identityKeys,
	identityUrls,
} from "../core/identity.ts";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
	type Parsed,
	parseJsonValue,
	parseWith,
} from "../core/json.ts";
import type {
	ConditionalRequest,
	PageSuccess,
	PipelineConfig,
} from "../core/types.ts";
import {
	byteSources,
	discoverySources,
	pageExtractors,
	pageKinds,
	redirectHopSchema,
	siteAdapterNames,
} from "../core/types.ts";
import { isCurrentExtractorVersion } from "../extract/versions.ts";
import { corpusGenerator, runFiles } from "./files.ts";
import {
	type CorpusSnapshot,
	corpusLimits,
	readBoundedCorpusFile,
	readCorpusSnapshot,
} from "./read.ts";

// A successful manifest record with everything the next run needs to reuse
// or revalidate the page instead of extracting it again.
const priorPageSchema = z.object({
	ok: z.literal(true),
	url: z.string(),
	finalUrl: z.string(),
	outputPath: z.string(),
	contentHash: z.string(),
	status: z.number(),
	source: z.enum(discoverySources),
	extractor: z.enum(pageExtractors),
	redirects: z.array(redirectHopSchema).default([]),
	qualityReasons: z.array(z.string()).default([]),
	fetchedAt: z.string().optional(),
	wasSeed: z.literal(true).optional(),
	outputHash: z.string().optional(),
	sourceHash: z.string().optional(),
	sourceUrl: z.string().optional(),
	extractorVersion: z.string().optional(),
	canonicalUrl: z.string().optional(),
	title: z.string().optional(),
	etag: z.string().optional(),
	lastModified: z.string().optional(),
	adapter: z.enum(siteAdapterNames).optional(),
	aliases: z.array(z.string()).optional(),
	links: z.array(z.string()).optional(),
	linksTruncated: z.literal(true).optional(),
	kind: z.enum(pageKinds).optional(),
	byteSource: z.enum(byteSources).optional(),
});

export type PriorPage = Parsed<z.output<typeof priorPageSchema>>;

export type PriorState = {
	enabled: boolean;
	reuseGenerated: boolean;
	reason?: "clean" | "missing_manifest" | "invalid_manifest" | "seed_mismatch";
	seedUrl?: string;
	records: PriorPage[];
	outputs: Map<string, CorpusSnapshot>;
	find(input: Parameters<typeof identityKeys>[0]): PriorPage | undefined;
};

type OutputRoot = { outDir: string };

export function resolvePriorOutputPath(
	config: OutputRoot,
	outputPath: string,
): string | undefined {
	return resolveSafeRelativePath(config.outDir, outputPath);
}

export async function loadPrior(config: PipelineConfig): Promise<PriorState> {
	if (config.clean) return disabled("clean");
	try {
		const [text, summaryText] = await Promise.all([
			readBoundedCorpusFile(
				config.outDir,
				runFiles.manifest,
				corpusLimits.manifestBytes,
			),
			readBoundedCorpusFile(
				config.outDir,
				runFiles.summary,
				corpusLimits.summaryBytes,
			),
		]);
		const manifest = parsePriorManifest(text, config);
		const summary = parseJsonValue(summaryText);
		const summarySeed =
			isJsonObject(summary) && isJsonString(summary["seedUrl"])
				? summary["seedUrl"]
				: undefined;
		if (!priorMatchesSummary(summary, manifest.records, summarySeed)) {
			throw new Error("manifest and summary disagree");
		}
		if (summarySeed && summarySeed !== config.seedUrl) {
			return disabled("seed_mismatch", summarySeed);
		}
		return enabled(
			manifest.records,
			isJsonObject(summary) && summary["generator"] === corpusGenerator,
		);
	} catch (error) {
		if (
			error instanceof Error &&
			(error.message === "output_dir does not exist" ||
				error.message.startsWith("Corpus file not found:"))
		) {
			return disabled("missing_manifest");
		}
		return disabled("invalid_manifest");
	}
}

export function conditionalRequestForPrior(
	prior: PriorState,
	input: Parameters<typeof identityKeys>[0],
): ConditionalRequest | undefined {
	if (!prior.enabled || !prior.reuseGenerated) return undefined;
	const record = prior.find(input);
	if (
		!record ||
		!isCurrentExtractorVersion(record.extractorVersion) ||
		record.byteSource === "chrome" ||
		(!record.etag && !record.lastModified)
	) {
		return undefined;
	}
	const request: ConditionalRequest = {
		// An alternate's validators belong to its source, not the HTML URL.
		urls: record.sourceUrl ? [record.sourceUrl] : identityUrls(record),
	};
	if (record.etag) request.etag = record.etag;
	if (record.lastModified) request.lastModified = record.lastModified;
	return request;
}

export async function recoverPriorPage(
	config: PipelineConfig,
	prior: PriorPage,
	updates: {
		etag?: string;
		lastModified?: string;
		fetchedAt?: string;
	},
	outputs: Map<string, CorpusSnapshot>,
): Promise<PageSuccess | undefined> {
	// The file holds Markdown after link rewriting, so only outputHash can
	// verify it; contentHash and sourceHash are carried from the manifest.
	const { outputHash, sourceHash, extractorVersion } = prior;
	if (
		!outputHash ||
		!sourceHash ||
		!isCurrentExtractorVersion(extractorVersion)
	)
		return undefined;
	const rendered = await readPriorOutput(config, prior.outputPath, outputs);
	if (!rendered) return undefined;
	const markdown = markdownFromRendered(rendered);
	if (hashContent(markdown) !== outputHash) return undefined;
	const {
		outputHash: _outputHash,
		sourceHash: _sourceHash,
		extractorVersion: _extractorVersion,
		...record
	} = prior;
	const recovered: PageSuccess = {
		...record,
		sourceHash,
		extractorVersion: extractorVersion!,
		links: record.links ?? [],
		markdown,
		fetchedAt:
			record.fetchedAt ?? updates.fetchedAt ?? new Date().toISOString(),
	};
	if (updates.etag) recovered.etag = updates.etag;
	if (updates.lastModified) recovered.lastModified = updates.lastModified;
	return recovered;
}

export async function readPriorOutput(
	config: OutputRoot,
	outputPath: string,
	outputs?: Map<string, CorpusSnapshot>,
): Promise<string | undefined> {
	try {
		const existing = outputs?.get(outputPath);
		if (existing && (await existing.isCurrent())) return existing.text;
		outputs?.delete(outputPath);
		const snapshot = await readCorpusSnapshot(
			config.outDir,
			outputPath,
			corpusLimits.pageBytes,
		);
		outputs?.set(outputPath, snapshot);
		return snapshot.text;
	} catch {
		return undefined;
	}
}

function enabled(records: PriorPage[], reuseGenerated: boolean): PriorState {
	const index = buildIndex(records);
	return {
		enabled: true,
		reuseGenerated,
		records,
		outputs: new Map(),
		find: (input) => findPrior(index, input),
	};
}

function disabled(
	reason: NonNullable<PriorState["reason"]>,
	seedUrl?: string,
): PriorState {
	const prior: PriorState = {
		enabled: false,
		reuseGenerated: false,
		reason,
		records: [],
		outputs: new Map(),
		find: () => undefined,
	};
	if (seedUrl) prior.seedUrl = seedUrl;
	return prior;
}

function parsePriorManifest(text: string, config: PipelineConfig) {
	const lines = text.split(/\n/).filter((line) => line.trim());
	const pages: PriorPage[] = [];
	const outputPaths = new Set<string>();
	for (const line of lines) {
		const value = parseJsonValue(line);
		const record = parseReusablePrior(value, config);
		if (!record) continue;
		if (outputPaths.has(record.outputPath)) {
			throw new Error("duplicate manifest output path");
		}
		outputPaths.add(record.outputPath);
		pages.push(record);
	}
	return { records: pages };
}

function priorMatchesSummary(
	summary: JsonValue,
	records: PriorPage[],
	seedUrl: string | undefined,
): boolean {
	if (
		!isJsonObject(summary) ||
		!isJsonNumber(summary["written"]) ||
		summary["written"] !== records.length ||
		!seedUrl ||
		summary["seedUrl"] !== seedUrl
	)
		return false;
	const seed = summary["seed"];
	const seedPath = isJsonObject(seed) ? seed["outputPath"] : undefined;
	return (
		!isJsonString(seedPath) ||
		records.some((record) => record.outputPath === seedPath)
	);
}

function parseReusablePrior(
	value: JsonValue,
	config: OutputRoot,
): PriorPage | undefined {
	const record = parseWith(priorPageSchema, value);
	if (
		!record ||
		resolveSafeRelativePath(config.outDir, record.outputPath) === undefined
	) {
		return undefined;
	}
	return record;
}

function buildIndex(records: PriorPage[]) {
	const exact = new Map<string, PriorPage>();
	const route = new Map<string, PriorPage>();
	const ambiguousExact = new Set<string>();
	const ambiguousRoute = new Set<string>();
	for (const record of records) {
		const keys = identityKeyGroups(record);
		for (const key of keys.exact) indexPage(exact, ambiguousExact, key, record);
		for (const key of keys.route) indexPage(route, ambiguousRoute, key, record);
	}
	return { exact, route };
}

function indexPage(
	index: Map<string, PriorPage>,
	ambiguous: Set<string>,
	key: string,
	record: PriorPage,
) {
	if (ambiguous.has(key)) return;
	const existing = index.get(key);
	if (!existing) index.set(key, record);
	else if (existing !== record) {
		index.delete(key);
		ambiguous.add(key);
	}
}

function findPrior(
	index: ReturnType<typeof buildIndex>,
	input: Parameters<typeof identityKeys>[0],
): PriorPage | undefined {
	const keys = identityKeyGroups(input);
	for (const key of keys.exact) {
		const record = index.exact.get(key);
		if (record) return record;
	}
	for (const key of keys.route) {
		const record = index.route.get(key);
		if (record) return record;
	}
	return undefined;
}

function markdownFromRendered(rendered: string): string {
	let markdown = rendered;
	if (!rendered.startsWith("---\n")) {
		return rendered.endsWith("\n") ? rendered.slice(0, -1) : rendered;
	}
	const end = rendered.indexOf("\n---\n", 4);
	if (end >= 0) markdown = rendered.slice(end + 5);
	return markdown.endsWith("\n") ? markdown.slice(0, -1) : markdown;
}
