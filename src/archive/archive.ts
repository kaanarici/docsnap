import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { z } from "zod";
import { errorCode, InputError, isNotFound } from "../core/errors.ts";
import { identityKeys } from "../core/identity.ts";
import { parseWith } from "../core/json.ts";
import type { CrawlOptions } from "../core/settings.ts";
import { type CrawlSummary, crawl } from "../crawl.ts";
import {
	type FolderSummary,
	folderIndexName,
	readFolderIndex,
	writeFolder,
} from "../write/folder.ts";
import type { Format } from "../write/formats.ts";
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
	// The lock comes first: two runs creating one repository would race.
	const release = await lockArchive(repo);
	try {
		await ensureRepository(repo);
		const run = crawl(url, options);
		const { seed, scope } = await run.discovery;
		const dir = join(repo, archiveFolder(seed, scope));
		const folder = await writeFolder(dir, run, {
			seedUrl: seed,
			scope,
			...(options.formats ? { formats: options.formats } : {}),
			complete: async () => (await run.summary).complete,
		});
		const summary = await run.summary;
		const path = relative(repo, dir);
		await git(repo, ["add", "-A", "--", path]);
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
				"-c",
				"commit.gpgsign=false",
				"commit",
				"--quiet",
				"--no-verify",
				"-m",
				commitMessage(seed, changes, summary),
				"--",
				path,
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

async function ensureRepository(repo: string) {
	await mkdir(repo, { recursive: true });
	const inside = await git(repo, ["rev-parse", "--is-inside-work-tree"], {
		allowFailure: true,
	});
	if (inside.code !== 0) await git(repo, ["init", "--quiet"]);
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

function commitMessage(
	seed: string,
	changes: ArchiveResult["changes"],
	summary: CrawlSummary,
) {
	const counts = `+${changes.added} ~${changes.modified} -${changes.deleted}`;
	const note = summary.complete ? "" : " (incomplete crawl; nothing removed)";
	return `${new URL(seed).host}: ${counts} files from ${summary.pages} pages${note}\n\n${seed}`;
}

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
	await appendFile(runLog(repo), `${JSON.stringify(run)}\n`);
}

// The newest logged run of a seed URL. A run that failed before committing
// is not logged.
export async function lastRun(
	repo: string,
	seed: string,
): Promise<ArchiveRun | undefined> {
	let text: string;
	try {
		text = await readFile(runLog(repo), "utf8");
	} catch (error) {
		if (isNotFound(error)) return undefined;
		throw error;
	}
	for (const line of text.split("\n").reverse()) {
		let run: ArchiveRun | undefined;
		try {
			run = parseWith(archiveRun, JSON.parse(line));
		} catch {
			// A line cut short by a crash mid-append.
			continue;
		}
		if (run?.seed === seed) return run;
	}
	return undefined;
}

// One archive run at a time per repository. A lock left by a process that
// no longer exists is taken over.
async function lockArchive(repo: string) {
	const lock = join(repo, ".docsnap", "lock");
	await mkdir(join(repo, ".docsnap"), { recursive: true });
	for (let attempt = 0; attempt < 1_200; attempt++) {
		try {
			await mkdir(lock);
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
			const pid = Number(
				await readFile(join(lock, "pid"), "utf8").catch(() => "0"),
			);
			if (pid && !processAlive(pid)) {
				await rm(lock, { recursive: true, force: true });
				continue;
			}
			await Bun.sleep(500);
			continue;
		}
		await writeFile(join(lock, "pid"), String(process.pid));
		return () => rm(lock, { recursive: true, force: true });
	}
	throw new Error(`Another DocSnap archive run holds ${lock}`);
}

function processAlive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
}
