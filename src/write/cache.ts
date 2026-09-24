import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { isNotFound } from "../core/errors.ts";
import { hashContent } from "../core/hash.ts";
import { type Parsed, parseWith } from "../core/json.ts";
import {
	byteSources,
	type CachedPage,
	type PageCache,
	pageExtractors,
	pageKinds,
	type Validators,
} from "../core/types.ts";
import { isValidatorValue } from "../fetch/fetcher.ts";

// A folder keeps each page as the crawl read it, so the next crawl into the
// folder can ask the page's server whether it changed instead of reading
// it again. .docsnap/cache.json maps the URL each page was read from to the
// validators its server sent and a gzipped record in .docsnap/cache/.
export const cacheIndexFile = ".docsnap/cache.json";
const cacheDir = ".docsnap/cache";
// A record larger than any page DocSnap reads is not one it wrote.
const maxRecordBytes = 256 * 1024 * 1024;

const validator = z.string().refine(isValidatorValue);
const validators = z.object({
	etag: validator.optional(),
	lastModified: validator.optional(),
});
const cacheEntry = z.object({
	// The page's URL in the folder index.
	page: z.string(),
	file: z.string().regex(/^[0-9a-f]{16}\.json\.gz$/),
	validators,
});
export const cacheIndex = z.object({
	docsnap: z.literal(1),
	// How the pages were extracted; another setup reads them again.
	extraction: z.string(),
	// By the URL each page was read from.
	pages: z.record(z.string(), cacheEntry),
});
const cachedPage = z.object({
	page: z.object({
		ok: z.literal(true),
		url: z.string(),
		finalUrl: z.string(),
		status: z.number(),
		redirects: z.array(
			z.object({
				from: z.string(),
				to: z.string(),
				type: z.enum(["http", "refresh", "client"]),
				status: z.number().optional(),
			}),
		),
		canonicalUrl: z.string().optional(),
		aliases: z.array(z.string()).optional(),
		title: z.string().optional(),
		markdown: z.string(),
		links: z.array(z.string()),
		linksTruncated: z.literal(true).optional(),
		sourceHash: z.string(),
		contentHash: z.string(),
		extractor: z.enum(pageExtractors),
		extractorVersion: z.string(),
		sourceUrl: z.string().optional(),
		kind: z.enum(pageKinds).optional(),
		byteSource: z.enum(byteSources).optional(),
		qualityReasons: z.array(z.string()),
		jsonLd: z.array(z.unknown()).optional(),
		data: z.unknown().optional(),
		validators,
		contentTrust: z.literal("unverified_web"),
		sections: z.array(
			z.object({
				heading: z.string(),
				id: z.string(),
				level: z.number(),
				tokens: z.number(),
			}),
		),
		images: z.array(z.object({ url: z.string(), alt: z.string() })),
		imagesTruncated: z.literal(true).optional(),
	}),
	resources: z.object({
		next: z.string().optional(),
		truncated: z.boolean().optional(),
	}),
});

type CacheEntry = Parsed<z.infer<typeof cacheEntry>>;
export type CacheIndex = Parsed<z.infer<typeof cacheIndex>>;

// What a commit does for the cache: records to move into place, records no
// page owns any more, and the index to write, if any page has a record.
export type CachePlan = {
	files: string[];
	removals: string[];
	index?: CacheIndex;
};

export type FolderCache = PageCache & {
	// The plan that keeps the records of the pages the folder will hold,
	// named by their URLs in its index.
	plan(pages: ReadonlySet<string>): CachePlan;
};

// The cache for pages extracted the way extraction describes. Records are
// staged as the crawl stores them and move into place with the pages.
export async function openFolderCache(
	root: string,
	staging: string,
	extraction: string,
): Promise<FolderCache> {
	const previous = await readCacheIndex(root);
	const prior = new Map(
		previous?.extraction === extraction ? Object.entries(previous.pages) : [],
	);
	const recovered = new Set<string>();
	const stored = new Map<string, CacheEntry>();
	const staged: string[] = [];
	const stagingDir = join(staging, cacheDir);
	await mkdir(stagingDir, { recursive: true });
	return {
		validators: (url) => prior.get(url)?.validators,
		recover: async (url) => {
			const entry = prior.get(url);
			const page = entry && (await readRecord(root, url, entry));
			if (page) recovered.add(url);
			return page;
		},
		store: async (cached) => {
			const { validators } = cached.page;
			if (!validators) return;
			const url = cached.page.sourceUrl ?? cached.page.finalUrl;
			const kept = prior.get(url);
			// A record this run reused, with the same validators, stays put.
			if (
				kept &&
				recovered.has(url) &&
				sameValidators(kept.validators, validators)
			) {
				stored.set(url, kept);
				return;
			}
			const file = `${hashContent(url).slice(0, 16)}.json.gz`;
			// The cache is local, so speed matters more than size.
			await writeFile(
				join(stagingDir, file),
				gzipSync(JSON.stringify(cached), { level: 1 }),
			);
			if (!stored.has(url)) staged.push(`${cacheDir}/${file}`);
			stored.set(url, { page: cached.page.finalUrl, file, validators });
		},
		plan: (pages) => {
			const entries = new Map<string, CacheEntry>();
			// Pages an incomplete crawl kept keep their records.
			for (const [url, entry] of prior)
				if (pages.has(entry.page)) entries.set(url, entry);
			for (const [url, entry] of stored) entries.set(url, entry);
			const files = new Set([...entries.values()].map((entry) => entry.file));
			const removals = Object.values(previous?.pages ?? {})
				.filter((entry) => !files.has(entry.file))
				.map((entry) => `${cacheDir}/${entry.file}`);
			if (entries.size === 0)
				return { files: [], removals: [...removals, cacheIndexFile] };
			return {
				files: staged,
				removals: [...new Set(removals)],
				index: {
					docsnap: 1,
					extraction,
					pages: Object.fromEntries(entries),
				},
			};
		},
	};
}

async function readCacheIndex(root: string): Promise<CacheIndex | undefined> {
	const text = await readFile(join(root, cacheIndexFile), "utf8").catch(
		(error: unknown) => {
			if (isNotFound(error)) return undefined;
			throw error;
		},
	);
	if (text === undefined) return undefined;
	// A damaged index only costs the next crawl its reuse.
	try {
		return parseWith(cacheIndex, JSON.parse(text));
	} catch {
		return undefined;
	}
}

// The record, if it is the one the entry's validators describe and its
// Markdown is intact; anything else is read again in full.
async function readRecord(
	root: string,
	url: string,
	entry: CacheEntry,
): Promise<CachedPage | undefined> {
	try {
		const bytes = await readFile(join(root, cacheDir, entry.file));
		const text = gunzipSync(bytes, {
			maxOutputLength: maxRecordBytes,
		}).toString("utf8");
		const cached = parseWith(cachedPage, JSON.parse(text));
		if (
			!cached ||
			(cached.page.sourceUrl ?? cached.page.finalUrl) !== url ||
			!sameValidators(cached.page.validators, entry.validators) ||
			hashContent(cached.page.markdown) !== cached.page.contentHash
		)
			return undefined;
		return cached;
	} catch {
		return undefined;
	}
}

function sameValidators(a: Validators, b: Validators) {
	return a.etag === b.etag && a.lastModified === b.lastModified;
}
