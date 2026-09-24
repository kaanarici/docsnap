import { randomUUID } from "node:crypto";
import {
	lstat,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	rmdir,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { z } from "zod";
import { InputError, isNotFound } from "../core/errors.ts";
import {
	assertSafeRoot,
	assertTrustedMutationPath,
	realPathIsInside,
	resolveSafeRelativePath,
} from "../core/fs-safety.ts";
import { shortHash } from "../core/hash.ts";
import { identityKeys, unambiguousIndex } from "../core/identity.ts";
import { parseWith } from "../core/json.ts";
import { acquireLock } from "../core/lock.ts";
import { replaceMarkdownLinks } from "../core/markdown.ts";
import type { OpenPageCache, Page, ReadResult } from "../core/types.ts";
import {
	cacheIndex,
	cacheIndexFile,
	type FolderCache,
	openFolderCache,
} from "./cache.ts";
import { type Format, formatExtensions, render } from "./formats.ts";
import { pageBasePath } from "./paths.ts";

export const folderIndexName = "docsnap.json";
// Run state inside the folder, gone when a run ends: the lock, pages staged
// for the commit, and the commit's journal.
const stateDir = ".docsnap";

const indexEntry = z.object({
	path: z.string(),
	url: z.string(),
	title: z.string().optional(),
	contentHash: z.string(),
	files: z.array(z.string()),
});
const folderIndex = z.object({
	docsnap: z.literal(1),
	seed: z.string(),
	scope: z.string(),
	pages: z.array(indexEntry),
});
// What a commit does, written before it starts so a crash can be replayed:
// move each staged file into place, remove files no page owns any more,
// then write the index and the page cache's index.
const journal = z.object({
	index: folderIndex,
	files: z.array(z.string()),
	removals: z.array(z.string()),
	cache: cacheIndex.optional(),
});

type IndexEntry = z.infer<typeof indexEntry>;
export type FolderIndex = z.infer<typeof folderIndex>;
type Journal = z.infer<typeof journal>;

export type FolderOptions = {
	seedUrl: string;
	// Page paths are the URL path under this prefix.
	scope: string;
	formats?: readonly Format[];
	// Asked once every page is read: only a complete crawl may remove the
	// pages it no longer found.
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
	// Pages from an earlier run kept because this crawl was incomplete.
	kept: number;
	complete: boolean;
};

// A crawl can revalidate the pages the folder holds instead of reading
// them again.
type PageSource = AsyncIterable<ReadResult> & {
	useCache?(open: OpenPageCache): void;
};

// Writes pages into a folder: one file per page and format, and
// docsnap.json, which lists every page and the files it owns. Pages are
// staged as they arrive and committed together when the crawl ends, so the
// folder is always either the last run's or this one's; a commit a crash
// interrupted is finished by the next run. A file is replaced only when its
// content changed. Links between pages in the folder point at each other's
// Markdown files. The folder must be empty or one DocSnap wrote, and files
// DocSnap did not write are never touched. A run that reads nothing leaves
// the folder as it was. A crawl written into the folder asks each page's
// server whether it changed since the last run, and reuses what did not.
export async function writeFolder(
	dir: string,
	pages: PageSource,
	options: FolderOptions,
): Promise<FolderSummary> {
	const root = resolve(dir);
	assertSafeRoot(root, `Refusing to write into ${dir}`);
	// A relative folder is meant to be here; one that climbs out of the
	// current directory is a mistake. Absolute paths are explicit.
	if (
		!isAbsolute(dir) &&
		!(await realPathIsInside(await realpath(process.cwd()), root))
	)
		throw new InputError(
			`Refusing to write outside the current directory: ${dir}`,
			"Pass an absolute path to write the folder elsewhere.",
		);
	if (!(await isDirectoryOrMissing(root)))
		throw new InputError(
			`Output path is not a directory: ${dir}`,
			"Choose a directory path with -o.",
		);
	await assertTrustedMutationPath(root, `Refusing untrusted folder: ${dir}`);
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
	const created = !(await exists(root));
	const state = join(root, stateDir);
	await mkdir(state, { recursive: true, mode: 0o755 });
	const release = await acquireLock(join(state, "lock"), {
		waitMs: 0,
		holder: dir,
	});
	try {
		await replayCommit(root);
		return await writePages(root, pages, options);
	} finally {
		// Staged pages stay while a commit that failed can still be replayed.
		if (!(await exists(journalPath(root))))
			await rm(join(state, "staging"), { recursive: true, force: true });
		await release();
		await rmdir(state).catch(() => undefined);
		if (created) await rmdir(root).catch(() => undefined);
	}
}

async function writePages(
	root: string,
	pages: PageSource,
	options: FolderOptions,
): Promise<FolderSummary> {
	const previous = await readFolderIndex(root);
	const staging = join(root, stateDir, "staging");
	await mkdir(staging, { recursive: true });
	let cache: FolderCache | undefined;
	pages.useCache?.(async (extraction) => {
		cache = await openFolderCache(root, staging, extraction);
		return cache;
	});
	const formats = options.formats?.length
		? options.formats
		: ["markdown" as const];
	const entries = new Map<string, IndexEntry>();
	const staged: string[] = [];
	const summary: FolderSummary = {
		dir: root,
		pages: 0,
		added: [],
		changed: [],
		removed: [],
		unchanged: 0,
		kept: 0,
		complete: false,
	};
	// A run that fails or is cancelled still commits the pages it read, and
	// removes nothing.
	let failure: { error: unknown } | undefined;
	try {
		for await (const page of pages) {
			if (!page.ok) continue;
			let base = pageBasePath(page.finalUrl, options.scope);
			if (entries.has(base)) base = `${base}-${shortHash(page.finalUrl)}`;
			const entry: IndexEntry = {
				path: base,
				url: page.finalUrl,
				...(page.title ? { title: page.title } : {}),
				contentHash: page.contentHash,
				files: [],
			};
			entries.set(base, entry);
			for (const format of formats) {
				const content =
					format === "markdown" ? markdownFile(page) : render(page, format);
				if (content === undefined) continue;
				const file = `${base}${formatExtensions[format]}`;
				await writeStaged(staging, file, content);
				entry.files.push(file);
				staged.push(file);
			}
		}
	} catch (error) {
		failure = { error };
	}
	summary.pages = entries.size;
	if (summary.pages === 0) {
		// Nothing to commit: every earlier page stays as it was.
		summary.kept = previous?.pages.length ?? 0;
		if (failure) throw failure.error;
		return summary;
	}
	summary.complete = !failure && (await options.complete());
	const removals: string[] = [];
	const earlier = new Set<string>();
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
		} else if (summary.complete) {
			removals.push(...old.files);
			summary.removed.push(old.path);
		} else {
			entries.set(old.path, old);
			summary.kept++;
		}
	}
	for (const path of entries.keys())
		if (!earlier.has(path)) summary.added.push(path);
	for (const list of [summary.added, summary.changed, summary.removed])
		list.sort();
	const index: FolderIndex = {
		docsnap: 1,
		seed: options.seedUrl,
		scope: options.scope,
		pages: [...entries.values()].sort((a, b) =>
			a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
		),
	};
	await linkStaged(staging, staged, index);
	const cached = cache?.plan(new Set(index.pages.map((entry) => entry.url)));
	const plan: Journal = {
		index,
		files: [...staged, ...(cached?.files ?? [])],
		removals: [...removals, ...(cached?.removals ?? [])],
		...(cached?.index ? { cache: cached.index } : {}),
	};
	await writeAtomic(journalPath(root), `${JSON.stringify(plan)}\n`);
	await applyCommit(root, plan);
	await unlink(journalPath(root));
	if (failure) throw failure.error;
	return summary;
}

// Points links between this folder's pages at their Markdown files, in the
// staged Markdown, now that every page's path is known. Other links stay
// absolute, as extraction left them.
async function linkStaged(
	staging: string,
	staged: readonly string[],
	index: FolderIndex,
) {
	const targets = unambiguousIndex(
		index.pages.flatMap((entry) => {
			const file = entry.files.find((name) => name.endsWith(".md"));
			return file
				? identityKeys({ url: entry.url }).map((key) => [key, file] as const)
				: [];
		}),
	);
	if (targets.size === 0) return;
	const origins = new Set(
		index.pages.map((entry) => new URL(entry.url).origin),
	);
	// Pages share their navigation, so most links repeat across the folder.
	const found = new Map<string, string | null>();
	const lookup = (url: string) => {
		let target = found.get(url);
		if (target === undefined) {
			target = null;
			if (origins.has(url.slice(0, url.indexOf("/", 8))))
				try {
					for (const key of identityKeys({ url })) {
						target = targets.get(key) ?? null;
						if (target) break;
					}
				} catch {}
			found.set(url, target);
		}
		return target ?? undefined;
	};
	for (const file of staged) {
		if (!file.endsWith(".md")) continue;
		const path = join(staging, file);
		const markdown = await readFile(path, "utf8");
		const linked = localLinks(markdown, file, lookup);
		if (linked !== markdown) await writeFile(path, linked);
	}
}

// Rewrites links whose URL lookup finds a Markdown file in the folder as
// relative paths to it; lookup maps an absolute URL to a folder file.
export function localLinks(
	markdown: string,
	from: string,
	lookup: (url: string) => string | undefined,
): string {
	if (!markdown.includes("](")) return markdown;
	return replaceMarkdownLinks(markdown, (link) => {
		// Images are not pages.
		if (markdown[link.start - 1] === "!") return undefined;
		const hash = link.href.indexOf("#");
		const bare = hash < 0 ? link.href : link.href.slice(0, hash);
		const fragment = hash < 0 ? "" : link.href.slice(hash);
		if (!/^https?:\/\//i.test(bare)) return undefined;
		const target = lookup(bare);
		if (!target) return undefined;
		const destination =
			target === from
				? fragment || undefined
				: `${posix.relative(posix.dirname(from), target)}${fragment}`;
		return destination && `[${link.text}](${destination}${link.suffix})`;
	});
}

// Finishes a commit a crash interrupted, from its journal.
async function replayCommit(root: string) {
	let text: string;
	try {
		text = await readFile(journalPath(root), "utf8");
	} catch (error) {
		if (isNotFound(error)) return;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {}
	const plan = parseWith(journal, parsed);
	if (plan) await applyCommit(root, plan);
	await unlink(journalPath(root));
}

// Every step can run again: a staged file already moved is gone, a removed
// file stays removed, and the indexes are rewritten whole. A file that
// already holds the staged bytes is left alone.
async function applyCommit(root: string, plan: Journal) {
	const staging = join(root, stateDir, "staging");
	const directories = new Set<string>([root]);
	for (const file of plan.files) {
		const from = resolveSafeRelativePath(staging, file);
		const target = resolveSafeRelativePath(root, file);
		if (!from || !target)
			throw new Error(`Refusing to write outside the folder: ${file}`);
		if (!(await exists(from))) continue;
		await ensureDirectory(root, dirname(target), directories);
		if (await sameContent(from, target, file)) await unlink(from);
		else await rename(from, target);
	}
	for (const file of plan.removals) await removeOwned(root, file);
	await writeIfChanged(
		join(root, folderIndexName),
		`${JSON.stringify(plan.index, null, 2)}\n`,
	);
	if (plan.cache)
		await writeIfChanged(
			join(root, cacheIndexFile),
			`${JSON.stringify(plan.cache)}\n`,
		);
}

async function writeIfChanged(path: string, content: string) {
	const current = await readFile(path, "utf8").catch(() => undefined);
	if (current !== content) await writeAtomic(path, content);
}

export async function readFolderIndex(
	root: string,
): Promise<FolderIndex | undefined> {
	let text: string;
	try {
		text = await readFile(join(root, folderIndexName), "utf8");
	} catch (error) {
		if (isNotFound(error)) return undefined;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = undefined;
	}
	const index = parseWith(folderIndex, parsed);
	if (!index)
		throw new Error(`${join(root, folderIndexName)} is not a DocSnap index`);
	return index;
}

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

const journalPath = (root: string) => join(root, stateDir, "commit.json");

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

async function writeAtomic(target: string, content: string) {
	const temp = `${target}.${randomUUID()}.tmp`;
	await writeFile(temp, content, { flag: "wx", mode: 0o644 });
	try {
		await rename(temp, target);
	} catch (error) {
		await unlink(temp).catch(() => undefined);
		throw error;
	}
}

// Whether target already holds staged's bytes. A target that is a symlink
// or not a file is never replaced.
async function sameContent(staged: string, target: string, file: string) {
	let existing: Awaited<ReturnType<typeof lstat>>;
	try {
		existing = await lstat(target);
	} catch (error) {
		if (isNotFound(error)) return false;
		throw error;
	}
	if (existing.isSymbolicLink() || !existing.isFile())
		throw new Error(`Refusing to replace a non-file: ${file}`);
	if (existing.size !== (await stat(staged)).size) return false;
	return (await readFile(staged)).equals(await readFile(target));
}

// Creates each missing directory below root, refusing symlinks and files
// in the way so no write can leave the folder.
async function ensureDirectory(
	root: string,
	target: string,
	directories: Set<string>,
) {
	if (directories.has(target)) return;
	const parts = target.slice(root.length).split(sep).filter(Boolean);
	let current = root;
	for (const part of parts) {
		current = join(current, part);
		if (directories.has(current)) continue;
		try {
			const info = await lstat(current);
			if (info.isSymbolicLink() || !info.isDirectory())
				throw new Error(`Refusing to write through ${current}`);
		} catch (error) {
			if (!isNotFound(error)) throw error;
			await mkdir(current, { mode: 0o755 });
		}
		directories.add(current);
	}
}

// Removes a file an earlier run wrote, then any directories it leaves empty.
// A directory replaced by a symlink is never followed out of the folder.
async function removeOwned(root: string, file: string) {
	const target = resolveSafeRelativePath(root, file);
	if (!target) return;
	if (!(await realPathIsInside(await realpath(root), dirname(target))))
		throw new Error(`Refusing to remove ${file} through a link out of ${root}`);
	try {
		const info = await lstat(target);
		if (!info.isFile()) return;
		await unlink(target);
	} catch (error) {
		if (isNotFound(error)) return;
		throw error;
	}
	for (
		let dir = dirname(target);
		dir.startsWith(`${root}${sep}`);
		dir = dirname(dir)
	) {
		try {
			await rmdir(dir);
		} catch {
			return;
		}
	}
}

async function isDirectoryOrMissing(root: string) {
	try {
		return (await stat(root)).isDirectory();
	} catch (error) {
		if (isNotFound(error)) return true;
		throw error;
	}
}

async function exists(path: string) {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (isNotFound(error)) return false;
		throw error;
	}
}

// Anything but DocSnap's own run state and Finder's metadata.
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
