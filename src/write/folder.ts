import { mkdir, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { OpenPageCache } from "../core/cache.ts";
import { InputError, isNotFound } from "../core/errors.ts";
import {
	assertOutputFolder,
	exists,
	resolveSafeRelativePath,
} from "../core/fs-safety.ts";
import { shortHash } from "../core/hash.ts";
import { acquireLock } from "../core/lock.ts";
import type { Page, ReadResult } from "../core/types.ts";
import type { CrawlRun } from "../crawl/crawl.ts";
import { type FolderCache, openFolderCache } from "./cache.ts";
import { commit, replayCommit } from "./commit.ts";
import { type Format, formatExtensions, formatPage } from "./formats.ts";
import {
	type FolderIndex,
	folderIndexName,
	type IndexEntry,
	journalPath,
	lockPath,
	readFolderIndex,
	stagingDir,
	stateDir,
} from "./layout.ts";
import { linkStaged } from "./local-links.ts";
import { pageBasePath } from "./paths.ts";

export type FolderOptions = {
	seedUrl: string;
	// Page paths are the URL path under this prefix.
	scope: string;
	formats?: readonly Format[];
	// Asked once every page is read: only a complete run removes pages. A run
	// that reads with the folder's cache says which pages are gone; any other
	// stream of pages lists every page there is.
	complete: () => Promise<boolean>;
};

export type FolderSummary = {
	dir: string;
	// Pages this run read.
	pages: number;
	// Paths of pages new to the folder, pages whose content, title, or URL
	// changed, and pages gone from the site; how many were as they were.
	added: string[];
	changed: string[];
	removed: string[];
	unchanged: number;
	// Pages that live at another URL now, by their old path and their new one.
	moved: Array<{ from: string; to: string }>;
	// Paths of pages from an earlier run that this run did not read, and that
	// may still exist: the folder keeps its last copy of them.
	kept: string[];
	// Paths of pages this run read only because the folder held them: they
	// are still there, but the crawl no longer finds them.
	unlinked: string[];
	complete: boolean;
};

// The pages to write. The folder asks for them once, when it is ready for
// them, and hands over its cache for as long as they are read: a crawl
// given it asks each page's server whether the page changed since the last
// run, and reuses what did not. Any other stream of pages can ignore it.
export type FolderPages = (cache: OpenPageCache) => AsyncIterable<ReadResult>;

// Writes pages into a folder: one file per page and format, and
// docsnap.json, which lists every page and the files it owns. Pages are
// staged as they arrive and committed together when the crawl ends, so the
// folder is always either the last run's or this one's; a commit a crash
// interrupted is finished by the next run. A file is replaced only when its
// content changed. Links between pages in the folder point at each other's
// Markdown files. The folder must be empty or one DocSnap wrote for the same
// site and scope, and files DocSnap did not write are never touched. A run
// that reads nothing leaves the folder as it was.
export async function writeFolder(
	dir: string,
	pages: FolderPages,
	options: FolderOptions,
): Promise<FolderSummary> {
	const root = resolve(dir);
	await checkFolder(dir, root);
	const created = !(await exists(root));
	const state = join(root, stateDir);
	await mkdir(state, { recursive: true, mode: 0o755 });
	const release = await acquireLock(lockPath(root), { waitMs: 0, holder: dir });
	try {
		await replayCommit(root);
		const previous = await readFolderIndex(root);
		if (previous) checkSite(dir, previous, options);
		return await writePages(root, previous, pages, options);
	} finally {
		// Staged pages stay while a commit that failed can still be replayed.
		if (!(await exists(journalPath(root))))
			await rm(stagingDir(root), { recursive: true, force: true });
		await release();
		await rmdir(state).catch(() => undefined);
		if (created) await rmdir(root).catch(() => undefined);
	}
}

// Writes a crawl into a folder, as docsnap crawl -o does: the folder holds
// the site and scope the crawl's discovery found, the crawl reads with the
// folder's cache, and the crawl's summary says whether it was complete.
export async function writeCrawl(
	dir: string,
	run: CrawlRun,
	options: Pick<FolderOptions, "formats"> = {},
): Promise<FolderSummary> {
	const { seed, scope } = await run.discovery;
	return writeFolder(dir, (cache) => run.pages({ cache }), {
		...options,
		seedUrl: seed,
		scope,
		complete: async () => (await run.summary).complete,
	});
}

// The folder must be one DocSnap may write output into, and empty or
// DocSnap's own.
async function checkFolder(dir: string, root: string) {
	await assertOutputFolder(dir);
	// A first run's interrupted commit leaves pages before its index; its
	// journal still makes the folder DocSnap's.
	if (
		!(await readFolderIndex(root)) &&
		!(await exists(journalPath(root))) &&
		(await hasEntries(root))
	)
		throw new InputError(
			`${dir} is not empty and has no ${folderIndexName}`,
			"Choose an empty directory or one DocSnap wrote.",
		);
}

// A folder holds one crawl. Another site's, or another scope's, would find
// none of the folder's pages and remove them all.
function checkSite(dir: string, index: FolderIndex, options: FolderOptions) {
	const site = (seed: string, scope: string) =>
		`${URL.canParse(seed) ? new URL(seed).origin : seed}${scope}`;
	const held = site(index.seed, index.scope);
	const wanted = site(options.seedUrl, options.scope);
	if (held !== wanted)
		throw new InputError(
			`${dir} holds a crawl of ${held}, not ${wanted}`,
			"Write each site into a folder of its own: choose another directory with -o, or remove this one first.",
		);
}

async function writePages(
	root: string,
	previous: FolderIndex | undefined,
	pages: FolderPages,
	options: FolderOptions,
): Promise<FolderSummary> {
	const staging = stagingDir(root);
	await mkdir(staging, { recursive: true });
	let cache: FolderCache | undefined;
	const { arrived, failure } = await stagePages(
		pages(async (extraction) => {
			cache = await openFolderCache(
				root,
				staging,
				extraction,
				new Map(
					previous?.pages.map(({ url, contentHash }) => [url, contentHash]),
				),
			);
			return cache;
		}),
		staging,
		options,
	);
	if (arrived.size === 0) {
		// Nothing to commit: every earlier page stays as it was.
		if (failure) throw failure.error;
		return {
			...emptySummary(root),
			kept: (previous?.pages ?? []).map((entry) => entry.path).sort(),
		};
	}
	// A run that failed or was cancelled still commits the pages it read,
	// and removes nothing: earlier pages it did not read stay.
	const complete = !failure && (await options.complete());
	const missing = cache?.missing;
	const kept = new Set(
		previous?.pages.filter(
			({ url }) =>
				!arrived.has(url) && !(complete && (!missing || missing.has(url))),
		),
	);
	const { entries, files } = settlePaths(
		root,
		[...arrived.values()],
		previous,
		kept,
		options.scope,
	);
	const { summary, removals } = compare(
		root,
		previous,
		entries,
		kept,
		complete,
		missing,
	);
	for (const [path, { url }] of entries)
		if (arrived.get(url)?.revisited) summary.unlinked.push(path);
	summary.unlinked.sort();
	const index: FolderIndex = {
		docsnap: 1,
		seed: options.seedUrl,
		scope: options.scope,
		pages: [...entries.values()].sort((a, b) =>
			a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
		),
	};
	await linkStaged(staging, files, index);
	const cached = cache?.plan(new Set(index.pages.map((entry) => entry.url)));
	await commit(root, {
		index,
		files: [
			...files,
			...(cached?.files ?? []).map((file): [string, string] => [file, file]),
		],
		removals: [...removals, ...(cached?.removals ?? [])],
		...(cached?.index ? { cache: cached.index } : {}),
	});
	if (failure) throw failure.error;
	return summary;
}

// A page as this run staged it: what its index entry will say, and each of
// its files by its name in staging and the extension it takes in the folder.
type StagedPage = Omit<IndexEntry, "path" | "files"> & {
	files: Array<{ staged: string; extension: string }>;
	revisited: boolean;
};

// Stages each page's files as the page arrives, under a name of its own:
// where a page lives is settled once every page is known. A URL read twice
// keeps its last read. A failure ends staging but keeps what was staged.
async function stagePages(
	pages: AsyncIterable<ReadResult>,
	staging: string,
	options: FolderOptions,
) {
	const formats = options.formats?.length
		? options.formats
		: ["markdown" as const];
	const arrived = new Map<string, StagedPage>();
	let count = 0;
	try {
		for await (const page of pages) {
			if (!page.ok) continue;
			const name = `pages/${count++}`;
			const files: StagedPage["files"] = [];
			for (const format of formats) {
				const content =
					format === "markdown" ? markdownFile(page) : formatPage(page, format);
				if (content === undefined) continue;
				const extension = formatExtensions[format];
				await writeStaged(staging, `${name}${extension}`, content);
				files.push({ staged: `${name}${extension}`, extension });
			}
			arrived.set(page.finalUrl, {
				url: page.finalUrl,
				...(page.title ? { title: page.title } : {}),
				contentHash: page.contentHash,
				files,
				revisited: page.source === "revisit",
			});
		}
		return { arrived };
	} catch (error) {
		return { arrived, failure: { error } };
	}
}

// Where each page read this run lives. A page keeps the path the folder's
// index gave it. A page new to the folder takes the path its URL maps to,
// and when several map to one path, the lexicographically first URL takes
// it and the others add a hash of their URL. The order pages arrive in is
// network timing and never decides, so a rerun does not swap files. Returns
// the pages' index entries by path, and each staged file with its path.
function settlePaths(
	root: string,
	pages: readonly StagedPage[],
	previous: FolderIndex | undefined,
	kept: ReadonlySet<IndexEntry>,
	scope: string,
) {
	// docsnap.json is the folder's index, so no page is named docsnap.
	const taken = new Set([
		basename(folderIndexName, ".json"),
		...[...kept].map((entry) => entry.path),
	]);
	const earlier = new Map<string, string>();
	for (const entry of previous?.pages ?? [])
		if (!earlier.has(entry.url)) earlier.set(entry.url, entry.path);
	const byUrl = [...pages].sort((a, b) =>
		a.url < b.url ? -1 : a.url > b.url ? 1 : 0,
	);
	const paths = new Map<StagedPage, string>();
	for (const page of byUrl) {
		const path = earlier.get(page.url);
		if (
			path !== undefined &&
			!taken.has(path) &&
			resolveSafeRelativePath(root, path)
		) {
			paths.set(page, path);
			taken.add(path);
		}
	}
	for (const page of byUrl) {
		if (paths.has(page)) continue;
		const base = pageBasePath(page.url, scope);
		let path = base;
		for (let n = 1; taken.has(path); n++)
			path = `${base}-${shortHash(page.url)}${n > 1 ? `-${n}` : ""}`;
		paths.set(page, path);
		taken.add(path);
	}
	const entries = new Map<string, IndexEntry>();
	const files: Array<[string, string]> = [];
	for (const [page, path] of paths) {
		entries.set(path, {
			path,
			url: page.url,
			...(page.title ? { title: page.title } : {}),
			contentHash: page.contentHash,
			files: page.files.map((file) => `${path}${file.extension}`),
		});
		for (const file of page.files)
			files.push([file.staged, `${path}${file.extension}`]);
	}
	return { entries, files };
}

// How this run's pages compare to the folder's: what changed, and the
// files to remove. The earlier pages kept join entries.
function compare(
	root: string,
	previous: FolderIndex | undefined,
	entries: Map<string, IndexEntry>,
	kept: ReadonlySet<IndexEntry>,
	complete: boolean,
	missing: FolderCache["missing"] = new Map(),
) {
	const summary: FolderSummary = {
		...emptySummary(root),
		pages: entries.size,
		complete,
	};
	const removals: string[] = [];
	// Paths pages moved to, and whether one brought its content unchanged.
	const moved = new Map<string, boolean>();
	const earlier = new Set<string>();
	const paths = new Map([...entries].map(([path, { url }]) => [url, path]));
	for (const old of previous?.pages ?? []) {
		earlier.add(old.path);
		const current = entries.get(old.path);
		if (current) {
			// Formats this run no longer writes.
			removals.push(
				...old.files.filter((file) => !current.files.includes(file)),
			);
			if (
				current.contentHash !== old.contentHash ||
				current.title !== old.title ||
				current.url !== old.url
			)
				summary.changed.push(old.path);
			else summary.unchanged++;
		} else if (kept.has(old)) {
			entries.set(old.path, old);
			summary.kept.push(old.path);
		} else {
			removals.push(...old.files);
			const to = paths.get(missing.get(old.url) ?? "");
			if (to === undefined) summary.removed.push(old.path);
			else {
				summary.moved.push({ from: old.path, to });
				const same = entries.get(to)?.contentHash === old.contentHash;
				moved.set(to, same || moved.get(to) === true);
			}
		}
	}
	for (const path of entries.keys())
		if (earlier.has(path)) continue;
		else if (!moved.has(path)) summary.added.push(path);
		else if (!moved.get(path)) summary.changed.push(path);
	for (const list of [
		summary.added,
		summary.changed,
		summary.removed,
		summary.kept,
	])
		list.sort();
	return { summary, removals };
}

const emptySummary = (dir: string): FolderSummary => ({
	dir,
	pages: 0,
	added: [],
	changed: [],
	removed: [],
	unchanged: 0,
	moved: [],
	kept: [],
	unlinked: [],
	complete: false,
});

// Frontmatter names the page and its source; everything that changes on
// every run (capture time) stays out, so an unchanged page stays unchanged.
function markdownFile(page: Page) {
	const fields: Array<[string, string | undefined]> = [
		["title", page.title],
		["url", page.finalUrl],
		[
			"source_url",
			page.sourceUrl && page.sourceUrl !== page.finalUrl
				? page.sourceUrl
				: undefined,
		],
	];
	const frontmatter = fields
		.filter((field): field is [string, string] => field[1] !== undefined)
		.map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
		.join("\n");
	return `---\n${frontmatter}\n---\n\n${page.markdown}\n`;
}

async function writeStaged(
	staging: string,
	file: string,
	content: string | Uint8Array,
) {
	const target = resolveSafeRelativePath(staging, file);
	if (!target) throw new Error(`Refusing to write outside the folder: ${file}`);
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, content);
}

// Anything but DocSnap's own state and Finder's metadata.
async function hasEntries(root: string) {
	try {
		return (await readdir(root)).some(
			(entry) => entry !== ".DS_Store" && entry !== stateDir,
		);
	} catch (error) {
		if (isNotFound(error)) return false;
		throw error;
	}
}
