import { randomUUID } from "node:crypto";
import {
	lstat,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	rmdir,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { InputError, isNotFound } from "../core/errors.ts";
import {
	assertSafeRoot,
	assertTrustedMutationPath,
	realPathIsInside,
	resolveSafeRelativePath,
} from "../core/fs-safety.ts";
import { shortHash } from "../core/hash.ts";
import { parseWith } from "../core/json.ts";
import type { Page, ReadResult } from "../core/types.ts";
import { type Format, formatExtensions, render } from "./formats.ts";
import { pageBasePath, storedUrl } from "./paths.ts";

export const folderIndexName = "docsnap.json";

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

type IndexEntry = z.infer<typeof indexEntry>;
export type FolderIndex = z.infer<typeof folderIndex>;

export type FolderOptions = {
	seedUrl: string;
	// Page paths are the URL path under this prefix.
	scope: string;
	formats?: readonly Format[];
	// Asked once every page is written: only a complete crawl may remove the
	// pages it no longer found.
	complete: () => Promise<boolean>;
};

export type FolderSummary = {
	dir: string;
	pages: number;
	written: number;
	unchanged: number;
	removed: number;
	// Pages from an earlier run kept because this crawl was incomplete.
	kept: number;
	complete: boolean;
};

// Writes pages into a folder as they arrive: one file per page and format,
// plus docsnap.json listing every page and the files it owns. Files are
// replaced atomically and only when their content changed. The folder must
// be empty or a DocSnap folder; files DocSnap did not write are never
// touched.
export async function writeFolder(
	dir: string,
	pages: AsyncIterable<ReadResult>,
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
	const previous = await readFolderIndex(root);
	if (!previous && (await hasEntries(root)))
		throw new InputError(
			`${dir} is not empty and has no ${folderIndexName}`,
			"Choose an empty directory or one DocSnap wrote.",
		);
	await mkdir(root, { recursive: true, mode: 0o755 });
	const formats = options.formats?.length
		? options.formats
		: ["markdown" as const];
	const directories = new Set<string>([root]);
	const entries = new Map<string, IndexEntry>();
	const summary: FolderSummary = {
		dir: root,
		pages: 0,
		written: 0,
		unchanged: 0,
		removed: 0,
		kept: 0,
		complete: false,
	};
	// A run that fails or is cancelled still records what it wrote: the
	// folder stays one DocSnap can write into again, and nothing is removed.
	let failure: { error: unknown } | undefined;
	try {
		for await (const result of pages) {
			if (!result.ok) continue;
			const page = storedPage(result);
			let base = pageBasePath(result.finalUrl, options.scope);
			if (entries.has(base)) base = `${base}-${shortHash(result.finalUrl)}`;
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
				const changed = await writeIfChanged(root, file, content, directories);
				if (changed) summary.written++;
				else summary.unchanged++;
				entry.files.push(file);
			}
			summary.pages++;
		}
	} catch (error) {
		failure = { error };
	}
	summary.complete =
		!failure && (await options.complete()) && summary.pages > 0;
	for (const old of previous?.pages ?? []) {
		const current = entries.get(old.path);
		if (current) {
			// Formats this run no longer writes.
			for (const file of old.files)
				if (!current.files.includes(file)) await removeOwned(root, file);
			continue;
		}
		if (summary.complete) {
			for (const file of old.files) await removeOwned(root, file);
			summary.removed++;
		} else {
			entries.set(old.path, old);
			summary.kept++;
		}
	}
	const index: FolderIndex = {
		docsnap: 1,
		seed: storedUrl(options.seedUrl),
		scope: options.scope,
		pages: [...entries.values()].sort((a, b) =>
			a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
		),
	};
	await writeIfChanged(
		root,
		folderIndexName,
		`${JSON.stringify(index, null, 2)}\n`,
		directories,
	);
	if (failure) throw failure.error;
	return summary;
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

// The page as a folder may keep it: every URL DocSnap records about it has
// credential-like query values redacted, whatever the format.
function storedPage(page: Page): Page {
	const stored: Page = {
		...page,
		url: storedUrl(page.url),
		finalUrl: storedUrl(page.finalUrl),
		links: page.links.map(storedUrl),
		images: page.images.map((image) => ({
			...image,
			url: storedUrl(image.url),
		})),
		redirects: page.redirects.map((hop) => ({
			...hop,
			from: storedUrl(hop.from),
			to: storedUrl(hop.to),
		})),
	};
	if (page.canonicalUrl) stored.canonicalUrl = storedUrl(page.canonicalUrl);
	if (page.sourceUrl) stored.sourceUrl = storedUrl(page.sourceUrl);
	if (page.aliases) stored.aliases = page.aliases.map(storedUrl);
	return stored;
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

async function writeIfChanged(
	root: string,
	file: string,
	content: string | Uint8Array,
	directories: Set<string>,
): Promise<boolean> {
	const target = resolveSafeRelativePath(root, file);
	if (!target) throw new Error(`Refusing to write outside the folder: ${file}`);
	await ensureDirectory(root, dirname(target), directories);
	const bytes =
		typeof content === "string" ? Buffer.from(content) : Buffer.from(content);
	try {
		const existing = await lstat(target);
		if (existing.isSymbolicLink() || !existing.isFile())
			throw new Error(`Refusing to replace a non-file: ${file}`);
		if (
			existing.size === bytes.byteLength &&
			(await readFile(target)).equals(bytes)
		)
			return false;
	} catch (error) {
		if (!isNotFound(error)) throw error;
	}
	const temp = `${target}.${randomUUID()}.tmp`;
	await writeFile(temp, bytes, { flag: "wx", mode: 0o644 });
	try {
		await rename(temp, target);
	} catch (error) {
		await unlink(temp).catch(() => undefined);
		throw error;
	}
	return true;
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

async function hasEntries(root: string) {
	try {
		return (await readdir(root)).some((entry) => entry !== ".DS_Store");
	} catch (error) {
		if (isNotFound(error)) return false;
		throw error;
	}
}
