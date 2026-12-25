import { archive, at, history } from "../../archive/archive.ts";
import type { ArchiveFlags, RepoFlags } from "../../command/args.ts";
import { succeed } from "../respond.ts";
import { crawlWarnings, folderWarnings, readNothing } from "./crawl.ts";

export async function runArchive(
	url: string,
	flags: ArchiveFlags,
	signal: AbortSignal,
): Promise<void> {
	const result = await archive(url, { ...flags, signal });
	if (result.crawl.pages === 0) return readNothing(url, result.crawl);
	const { added, changed, moved, removed } = result.folder;
	succeed(
		{
			message: result.commit
				? `Archived ${result.crawl.pages} pages: ${added.length} added, ${changed.length} changed, ${moved.length} moved, ${removed.length} removed.`
				: `Archived ${result.crawl.pages} pages; nothing changed.`,
			next: "Run docsnap history <url> to see a page's versions.",
			warnings: [
				...crawlWarnings(result.crawl),
				...folderWarnings(result.folder),
			],
		},
		result,
	);
}

export async function runHistory(url: string, flags: RepoFlags): Promise<void> {
	const result = await history(url, flags);
	succeed(
		{
			message: `${result.entries.length} archived versions of ${result.path}.`,
			next: "Run docsnap at <url> <date|commit> to read one.",
		},
		result,
	);
}

// Prints the archived page on stdout and where it came from on stderr.
export async function runAt(
	url: string,
	when: string,
	flags: RepoFlags,
): Promise<void> {
	const { path, commit, date, content } = await at(url, when, flags);
	process.stderr.write(`${JSON.stringify({ path, commit, date })}\n`);
	process.stdout.write(content);
}
