import type { CrawlFlags, CrawlOutputFlags } from "../../command/args.ts";
import { InputError } from "../../core/errors.ts";
import { type CrawlSummary, crawl } from "../../crawl/crawl.ts";
import { map } from "../../crawl/map.ts";
import { type FolderSummary, writeCrawl } from "../../write/folder.ts";
import { pageJson } from "../../write/formats.ts";
import { fail, pageFailure, succeed } from "../respond.ts";

// Without -o, a crawl prints one JSON page per line as pages arrive and its
// summary on stderr; with -o, it writes a folder.
export async function runCrawl(
	url: string,
	flags: CrawlOutputFlags,
	signal: AbortSignal,
): Promise<void> {
	const { formats, out, ...options } = flags;
	if (!out && formats?.length)
		throw new InputError(
			"--format needs -o <dir>",
			"Without -o, crawl prints JSON lines.",
		);
	const run = crawl(url, { ...options, signal });
	if (!out) {
		for await (const page of run)
			process.stdout.write(`${JSON.stringify(pageJson(page))}\n`);
		const summary = await run.summary;
		process.stderr.write(`${JSON.stringify(summary)}\n`);
		if (summary.pages === 0) process.exitCode ||= 1;
		return;
	}
	const folder = await writeCrawl(out, run, formats ? { formats } : {});
	const summary = await run.summary;
	if (folder.pages === 0) return readNothing(url, summary);
	succeed(
		{
			message: `Read ${folder.pages} pages into ${folder.dir}: ${folderChanges(folder)}.`,
			next: summary.complete
				? "Read or grep the folder; docsnap.json maps files to URLs."
				: "The crawl was incomplete; pages from earlier runs were kept. Rerun to fill gaps.",
			warnings: [...crawlWarnings(summary), ...folderWarnings(folder)],
		},
		{ folder: folderReport(folder), crawl: summary },
	);
}

export async function runMap(
	url: string,
	flags: CrawlFlags,
	signal: AbortSignal,
): Promise<void> {
	const result = await map(url, { ...flags, signal });
	succeed(
		{
			message: `Found ${result.urls.length} URLs under ${result.scope}.`,
			next: "Run docsnap crawl to read them, or docsnap <url> for one page.",
		},
		result,
	);
}

function folderChanges(folder: FolderSummary) {
	const counts: Array<[number, string]> = [
		[folder.added.length, "added"],
		[folder.changed.length, "changed"],
		[folder.unchanged, "unchanged"],
		[folder.moved.length, "moved"],
		[folder.removed.length, "removed"],
		[folder.kept.length, "kept unread"],
		[folder.unlinked.length, "no longer linked"],
	];
	return counts
		.filter(([count]) => count > 0)
		.map(([count, label]) => `${count} ${label}`)
		.join(", ");
}

// Pages whose copies may no longer match the site.
export function folderWarnings({ kept, complete }: FolderSummary): string[] {
	return complete && kept.length
		? [
				`${kept.length === 1 ? "1 earlier page" : `${kept.length} earlier pages`} could not be read this time. The folder keeps the last copy of each, listed under kept.`,
			]
		: [];
}

// Paths of what changed, up to this many of each kind; docsnap.json lists
// every page.
const listedChanges = 100;

function folderReport(folder: FolderSummary) {
	const { added, changed, moved, removed, kept, unlinked } = folder;
	const lists = { added, changed, moved, removed, kept, unlinked };
	const each = <T>(of: (list: readonly unknown[]) => T) =>
		Object.fromEntries(
			Object.entries(lists).map(([name, list]) => [name, of(list)]),
		);
	return {
		...folder,
		...each((list) => list.slice(0, listedChanges)),
		counts: each((list) => list.length),
	};
}

// A crawl or archive that read no page failed, whatever else it did; it
// changed nothing on disk.
export function readNothing(url: string, summary: CrawlSummary): void {
	const seed = summary.seedFailure;
	const outcome = {
		message: `Read no pages from ${url}${seed ? `: ${seed.error}` : "."}`,
		next:
			seed?.failureKind === "app_shell"
				? "Retry with --render to let local Chrome load the pages."
				: seed
					? "Run docsnap <url> to see the failure in full."
					: "Check the URL and the --include and --exclude filters.",
		warnings: crawlWarnings(summary),
	};
	fail(
		outcome,
		seed
			? pageFailure(seed, summary)
			: { code: "EMPTY", retryable: false, details: summary },
	);
}

export function crawlWarnings(summary: CrawlSummary): string[] {
	const warnings: string[] = [];
	if (summary.failed) warnings.push(`${summary.failed} pages failed.`);
	if (summary.maxReached)
		warnings.push("Stopped at the page limit; raise --max for more.");
	else if (summary.discoveryTruncated)
		warnings.push(
			"Some listed pages were not tried: an index (llms.txt, a sitemap) could not be read, or it listed more URLs than a crawl follows.",
		);
	if (summary.rateLimited)
		warnings.push(
			`The site rate-limited the crawl${summary.rateLimited.retryAt ? ` until ${summary.rateLimited.retryAt}` : ""}.`,
		);
	if (summary.robots)
		warnings.push(
			`robots.txt at ${summary.robots.origin} could not be read (${summary.robots.unavailable}), so no discovered page was tried. Retry, or raise --timeout.`,
		);
	if (summary.render?.unavailable)
		warnings.push(`Chrome was unavailable: ${summary.render.unavailable}`);
	for (const [plugin, pages] of Object.entries(summary.pluginFailures ?? {}))
		warnings.push(
			`Plugin ${plugin} failed on ${pages === 1 ? "1 page, which was" : `${pages} pages, which were`} read without it.`,
		);
	return warnings;
}
