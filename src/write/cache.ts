import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import type { CachedPage, PageCache } from "../core/cache.ts";
import { readStateFile } from "../core/fs-safety.ts";
import { hashContent } from "../core/hash.ts";
import { parseWith } from "../core/json.ts";
import {
	byteSources,
	pageExtractors,
	pageKinds,
	qualityReasonKinds,
	type Validators,
} from "../core/types.ts";
import { isValidatorValue } from "../fetch/validators.ts";
import { maxIndexBytes, stateDir } from "./layout.ts";

// A folder keeps each page as the crawl read it, so the next crawl into the
// folder can ask the page's server whether it changed, and reuse the page
// when it did not, or when it sends the same bytes again. cache.json maps
// the URL each page was read from to what identifies its source: the
// validators its server sent, and the hash and type of its bytes. Each page
// is a gzipped record in .docsnap/cache/.
export const cacheIndexFile = `${stateDir}/cache.json`;
const cacheDir = `${stateDir}/cache`;
// A record, gzipped or not, larger than any page DocSnap reads is not one
// it wrote.
const maxRecordBytes = 256 * 1024 * 1024;
// Records are tens of kilobytes, and compressing one on the event loop
// costs less than handing it to the thread pool: async zlib retired 2% more
// instructions on a 250-page re-crawl, and ran slower.

const validator = z.string().refine(isValidatorValue);
const validators = z.object({
	etag: validator.exactOptional(),
	lastModified: validator.exactOptional(),
});
const cacheEntry = z.object({
	// The page's URL in the folder index.
	page: z.string(),
	file: z.string().regex(/^[0-9a-f]{16}\.json\.gz$/),
	validators: validators.exactOptional(),
	sourceHash: z.string(),
	contentType: z.string(),
});
export const cacheIndex = z.object({
	docsnap: z.literal(1),
	// How the pages were extracted; another setup reads them again.
	extraction: z.string(),
	// By the URL each page was read from.
	pages: z.record(z.string(), cacheEntry),
});
// Every field a cached page keeps, with its schema. The satisfies clause
// holds this list to CachedPage: a field added to pages, and not left out
// of the cache on purpose, fails to compile here until records keep it.
const cachedPageFields = {
	ok: z.literal(true),
	url: z.string(),
	finalUrl: z.string(),
	status: z.number(),
	redirects: z.array(
		z.object({
			from: z.string(),
			to: z.string(),
			type: z.enum(["http", "refresh", "client"]),
			status: z.number().exactOptional(),
		}),
	),
	canonicalUrl: z.string().exactOptional(),
	aliases: z.array(z.string()).exactOptional(),
	title: z.string().exactOptional(),
	markdown: z.string(),
	links: z.array(z.string()),
	linksTruncated: z.literal(true).exactOptional(),
	sourceHash: z.string(),
	contentHash: z.string(),
	extractor: z.enum(pageExtractors),
	extractorVersion: z.string(),
	sourceUrl: z.string().exactOptional(),
	kind: z.enum(pageKinds).exactOptional(),
	byteSource: z.enum(byteSources).exactOptional(),
	qualityReasons: z.array(z.enum(qualityReasonKinds)),
	warnings: z.array(z.string()).exactOptional(),
	jsonLd: z.array(z.unknown()).exactOptional(),
	data: z.unknown().exactOptional(),
	validators: validators.exactOptional(),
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
	imagesTruncated: z.literal(true).exactOptional(),
} satisfies { [Field in keyof CachedPage["page"]]-?: z.ZodType };

// A cache record: the page as a crawl yielded it, less what belongs to that
// run, and the resources and content type that come with it. Storing
// parses through this schema, so a record holds exactly these fields.
export const cachedPageSchema = z.object({
	page: z.object(cachedPageFields),
	resources: z.object({
		next: z.string().exactOptional(),
		truncated: z.boolean().exactOptional(),
	}),
	contentType: z.string(),
}) satisfies z.ZodType<CachedPage>;

type CacheEntry = z.infer<typeof cacheEntry>;
export type CacheIndex = z.infer<typeof cacheIndex>;

// What a commit does for the cache: records to move into place, records no
// page owns any more, and the index to write, if any page has a record.
export type CachePlan = {
	files: string[];
	removals: string[];
	index?: CacheIndex;
};

export type FolderCache = PageCache & {
	// Pages the crawl said are gone, by URL, with where each moved.
	readonly missing: ReadonlyMap<string, string | undefined>;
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
	pages: ReadonlyMap<string, string>,
): Promise<FolderCache> {
	const previous = await readCacheIndex(root);
	const prior = new Map(
		previous?.extraction === extraction ? Object.entries(previous.pages) : [],
	);
	const reused = new Set<string>();
	const stored = new Map<string, CacheEntry>();
	const staged: string[] = [];
	const missing = new Map<string, string | undefined>();
	const stagingDir = join(staging, cacheDir);
	await mkdir(stagingDir, { recursive: true });
	const recover = async (
		url: string,
		matches: (entry: CacheEntry, cached: CachedPage) => boolean,
	) => {
		const entry = prior.get(url);
		const cached = entry && (await readRecord(root, url, entry));
		if (!entry || !cached || !matches(entry, cached)) return undefined;
		reused.add(url);
		return cached;
	};
	return {
		pages,
		missing,
		gone: (url, movedTo) => void missing.set(url, movedTo),
		validators: (url) => prior.get(url)?.validators,
		revalidated: (url) =>
			recover(url, (entry, cached) =>
				sameValidators(entry.validators, cached.page.validators),
			),
		identical: (url, source) =>
			// The index answers most misses without reading the record.
			prior.get(url)?.sourceHash === source.sourceHash
				? recover(
						url,
						(entry, cached) =>
							entry.contentType === source.contentType &&
							cached.contentType === source.contentType &&
							cached.page.sourceHash === source.sourceHash,
					)
				: Promise.resolve(undefined),
		store: async (given) => {
			// Only what the schema names is kept.
			const cached = parseWith(cachedPageSchema, given);
			if (!cached) return;
			const { page, contentType } = cached;
			const url = page.sourceUrl ?? page.finalUrl;
			const kept = prior.get(url);
			// A record this run reused, with the same validators, stays put.
			if (
				kept &&
				reused.has(url) &&
				sameValidators(kept.validators, page.validators)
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
			stored.set(url, {
				page: page.finalUrl,
				file,
				...(page.validators ? { validators: page.validators } : {}),
				sourceHash: page.sourceHash,
				contentType,
			});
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
	// A damaged index, or a link or a huge file in its place, only costs the
	// next crawl its reuse.
	try {
		const bytes = await readStateFile(
			join(root, cacheIndexFile),
			maxIndexBytes,
		);
		return bytes && parseWith(cacheIndex, JSON.parse(bytes.toString("utf8")));
	} catch {
		return undefined;
	}
}

// The record, if it is the one the entry describes and its Markdown is
// intact; anything else is read again in full.
async function readRecord(
	root: string,
	url: string,
	entry: CacheEntry,
): Promise<CachedPage | undefined> {
	try {
		const bytes = await readStateFile(
			join(root, cacheDir, entry.file),
			maxRecordBytes,
		);
		if (!bytes) return undefined;
		const text = gunzipSync(bytes, {
			maxOutputLength: maxRecordBytes,
		}).toString("utf8");
		const cached = parseWith(cachedPageSchema, JSON.parse(text));
		if (
			!cached ||
			(cached.page.sourceUrl ?? cached.page.finalUrl) !== url ||
			cached.page.sourceHash !== entry.sourceHash ||
			hashContent(cached.page.markdown) !== cached.page.contentHash
		)
			return undefined;
		return cached;
	} catch {
		return undefined;
	}
}

function sameValidators(a?: Validators, b?: Validators) {
	return a?.etag === b?.etag && a?.lastModified === b?.lastModified;
}
