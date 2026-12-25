import {
	appendFile,
	mkdir,
	readFile,
	realpath,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, parse, relative, resolve } from "node:path";
import { z } from "zod";
import { InputError, isNotFound } from "../core/errors.ts";
import { appendStateFile, readStateTail } from "../core/fs-safety.ts";
import { identityKeys } from "../core/identity.ts";
import { parseWith } from "../core/json.ts";
import { acquireLock } from "../core/lock.ts";
import { type CrawlSummary, crawl } from "../crawl/crawl.ts";
import type { CrawlOptions } from "../settings.ts";
import { type FolderSummary, writeCrawl } from "../write/folder.ts";
import type { Format } from "../write/formats.ts";
import { folderIndexName, readFolderIndex } from "../write/layout.ts";
import { pageBasePath } from "../write/paths.ts";
import { commitIdentity, git } from "./git.ts";

export const defaultArchive = join(homedir(), "docsnap-archive");

export type ArchiveOptions = CrawlOptions & {
	// The git repository to archive into; created on first use.
	repo?: string;
	formats?: readonly Format[];
};

export type ArchiveResult = {
	repo: string;
	// Folder of this crawl inside the repository.
	dir: string;
	commit?: string;
	changes: { added: number; modified: number; deleted: number };
	crawl: CrawlSummary;
	folder: FolderSummary;
};

export type HistoryEntry = { commit: string; date: string; subject: string };

const archiveRun = z.object({
	at: z.string(),
	seed: z.string(),
	// Folder of the crawl inside the repository.
	dir: z.string(),
	commit: z.string().nullable(),
	changes: z.object({
		added: z.number(),
		modified: z.number(),
		deleted: z.number(),
	}),
	pages: z.number(),
	failed: z.number(),
	complete: z.boolean(),
});

// One line of the repository's .docsnap/runs.jsonl.
export type ArchiveRun = z.infer<typeof archiveRun>;

// Crawls a site into its folder of the archive repository and commits what
// changed. Unchanged pages produce no commit; an incomplete crawl never
// deletes pages, so an outage cannot look like every page disappeared.
export async function archive(
	url: string,
	options: ArchiveOptions = {},
): Promise<ArchiveResult> {
	const repo = resolve(options.repo ?? defaultArchive);
	refuseForeignRepository(repo);
	// The lock comes before the repository: two runs creating one would race.
	await mkdir(join(repo, ".docsnap"), { recursive: true });
	const release = await acquireLock(join(repo, ".docsnap", "lock"), {
		// Scheduled runs into one archive take turns.
		waitMs: 600_000,
		holder: repo,
	});
	try {
		await ensureRepository(repo);
		const run = crawl(url, options);
		const { seed, scope } = await run.discovery;
		const dir = join(repo, archiveFolder(seed, scope));
		const folder = await writeCrawl(
			dir,
			run,
			options.formats ? { formats: options.formats } : {},
		);
		const summary = await run.summary;
		const path = relative(repo, dir);
		// A run that read nothing wrote nothing, and has nothing to commit.
		// A .gitignore DocSnap created goes in with the first pages; one the
		// repository already tracks is its owner's to commit.
		const ignore = (
			await git(repo, ["ls-files", "--", ".gitignore"])
		).stdout.trim()
			? []
			: [".gitignore"];
		if (summary.pages > 0)
			await git(repo, ["add", "-A", "--", path, ...ignore]);
		const status = await git(repo, [
			"diff",
			"--cached",
			"--name-status",
			"--",
			path,
		]);
		const changes = countChanges(status.stdout);
		let commit: string | undefined;
		if (changes.added + changes.modified + changes.deleted > 0) {
			await git(repo, [
				...(await commitIdentity(repo)),
				"commit",
				"--quiet",
				"-m",
				commitMessage(seed, folder, summary),
				"--",
				path,
				...ignore,
			]);
			commit = (await git(repo, ["rev-parse", "HEAD"])).stdout.trim();
		}
		const result: ArchiveResult = {
			repo,
			dir,
			changes,
			crawl: summary,
			folder,
			...(commit ? { commit } : {}),
		};
		await logRun(repo, result);
		return result;
	} finally {
		await release();
	}
}

// Commits that touched a page, newest first.
export async function history(
	url: string,
	options: { repo?: string } = {},
): Promise<{ path: string; entries: HistoryEntry[] }> {
	const repo = resolve(options.repo ?? defaultArchive);
	const path = await archivedPath(repo, url);
	const log = await git(repo, ["log", "--format=%H%x1f%cI%x1f%s", "--", path]);
	const entries = log.stdout
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [commit = "", date = "", subject = ""] = line.split("\x1f");
			return { commit, date, subject };
		});
	return { path, entries };
}

// A page as it was archived at a date (the last commit before it) or at a
// commit.
export async function at(
	url: string,
	when: string,
	options: { repo?: string } = {},
): Promise<{ path: string; commit: string; date: string; content: string }> {
	const repo = resolve(options.repo ?? defaultArchive);
	const path = await archivedPath(repo, url);
	const commit = /^[0-9a-f]{7,40}$/i.test(when)
		? when
		: (
				await git(repo, [
					"rev-list",
					"-1",
					`--before=${when}`,
					"HEAD",
					"--",
					path,
				])
			).stdout.trim();
	if (!commit)
		throw new InputError(
			`No archived version of ${url} at or before ${when}`,
			"Run docsnap history to list archived versions.",
		);
	const shown = await git(repo, ["show", `${commit}:${path}`], {
		allowFailure: true,
	});
	if (shown.code !== 0)
		throw new InputError(
			`${url} was not archived in ${commit}`,
			"Run docsnap history to list archived versions.",
		);
	const date = (
		await git(repo, ["show", "-s", "--format=%cI", commit])
	).stdout.trim();
	return { path, commit, date, content: shown.stdout };
}

// host/scope, e.g. react.dev/reference for https://react.dev/reference/react.
export function archiveFolder(seed: string, scope: string) {
	const { host } = new URL(seed);
	const scopePath = scope.split("/").filter(Boolean).join("/");
	return join(host.replace(/[^a-z0-9.-]/gi, "_"), scopePath);
}

// The archive is a repository of its own, even inside another project's
// work tree: it never commits into someone else's history.
async function ensureRepository(repo: string) {
	await mkdir(repo, { recursive: true });
	const top = await git(repo, ["rev-parse", "--show-toplevel"], {
		allowFailure: true,
	});
	if (
		top.code !== 0 ||
		(await realpath(top.stdout.trim())) !== (await realpath(repo))
	)
		// No template: a new archive starts with no hooks to run.
		await git(repo, ["init", "--quiet", "--template="]);
	const ignore = join(repo, ".gitignore");
	try {
		const text = await readFile(ignore, "utf8");
		if (!text.split("\n").includes(".docsnap/"))
			await appendFile(ignore, `${text.endsWith("\n") ? "" : "\n"}.docsnap/\n`);
	} catch (error) {
		if (!isNotFound(error)) throw error;
		await writeFile(ignore, ".docsnap/\n");
	}
}

// Finds the file an archived page lives in: from the current indexes, or,
// for a page since removed, from where its path would have been.
async function archivedPath(repo: string, url: string): Promise<string> {
	const keys = new Set(identityKeys({ url }));
	const host = new URL(url).host.replace(/[^a-z0-9.-]/gi, "_");
	const candidates: string[] = [];
	const glob = new Bun.Glob(`${host}/**/${folderIndexName}`);
	for await (const found of glob.scan({ cwd: repo, onlyFiles: true })) {
		const folder = join(repo, found, "..");
		const index = await readFolderIndex(folder).catch(() => undefined);
		if (!index) continue;
		const match = index.pages.find((page) =>
			identityKeys({ url: page.url }).some((key) => keys.has(key)),
		);
		const base = match?.path ?? pageBasePath(url, index.scope);
		const file = match?.files.find((name) => name.endsWith(".md"));
		const path = relative(repo, join(folder, file ?? `${base}.md`));
		if (match) return path;
		candidates.push(path);
	}
	for (const path of candidates) {
		const log = await git(repo, ["log", "-1", "--format=%H", "--", path]);
		if (log.stdout.trim()) return path;
	}
	throw new InputError(
		`${url} is not in the archive at ${repo}`,
		"Archive it first with docsnap archive.",
	);
}

function countChanges(nameStatus: string) {
	const changes = { added: 0, modified: 0, deleted: 0 };
	for (const line of nameStatus.split("\n")) {
		const status = line[0];
		if (status === "A") changes.added++;
		else if (status === "M" || status === "R") changes.modified++;
		else if (status === "D") changes.deleted++;
	}
	return changes;
}

// The subject counts pages; the body names them, so git log shows what
// changed without a diff.
function commitMessage(
	seed: string,
	folder: FolderSummary,
	summary: CrawlSummary,
) {
	const { added, changed, moved, removed, kept } = folder;
	const note = summary.complete ? "" : "; incomplete crawl, nothing removed";
	const moves = moved.length ? `${moved.length} moved, ` : "";
	const subject = `${new URL(seed).host}: ${added.length} added, ${changed.length} changed, ${moves}${removed.length} removed of ${summary.pages} pages${note}`;
	const lists = (
		[
			["Added", added],
			["Changed", changed],
			["Moved", moved.map(({ from, to }) => `${from} -> ${to}`)],
			["Removed", removed],
			["Kept, not read this time", summary.complete ? kept : []],
		] as const
	)
		.filter(([, paths]) => paths.length)
		.map(([label, paths]) =>
			[
				`${label}:`,
				...paths.slice(0, listedPaths).map((path) => `  ${path}`),
				...(paths.length > listedPaths
					? [`  and ${paths.length - listedPaths} more`]
					: []),
			].join("\n"),
		);
	return [subject, seed, ...lists].join("\n\n");
}

// Pages a commit message names, per list.
const listedPaths = 50;

const runLog = (repo: string) => join(repo, ".docsnap", "runs.jsonl");

async function logRun(repo: string, result: ArchiveResult) {
	await mkdir(join(repo, ".docsnap"), { recursive: true });
	const run: ArchiveRun = {
		at: new Date().toISOString(),
		seed: result.crawl.seedUrl,
		dir: relative(repo, result.dir),
		commit: result.commit ?? null,
		changes: result.changes,
		pages: result.crawl.pages,
		failed: result.crawl.failed,
		complete: result.crawl.complete,
	};
	await appendStateFile(runLog(repo), `${JSON.stringify(run)}\n`);
}

// The log's newest runs, where a seed's last run is looked for: thousands
// of runs, a year of hourly archives of one site.
const recentRunBytes = 4 * 2 ** 20;

// The newest logged run of a seed URL among the log's recent runs. A run
// that failed before committing is not logged.
export async function lastRun(
	repo: string,
	seed: string,
): Promise<ArchiveRun | undefined> {
	const recent = await readStateTail(runLog(repo), recentRunBytes);
	if (!recent) return undefined;
	for (const line of recent.toString("utf8").split("\n").reverse()) {
		let run: ArchiveRun | undefined;
		try {
			run = parseWith(archiveRun, JSON.parse(line));
		} catch {
			// A line cut short: by a crash mid-append, or where the recent
			// runs begin.
			continue;
		}
		if (run?.seed === seed) return run;
	}
	return undefined;
}

// The home directory or the file system root would become a repository.
function refuseForeignRepository(repo: string) {
	if (repo === homedir() || repo === parse(repo).root)
		throw new InputError(
			`Refusing to archive into ${repo}`,
			"Pass --repo with a directory of its own.",
		);
}
