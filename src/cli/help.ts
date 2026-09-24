import type { Command } from "../command/args.ts";
import { formats } from "../write/formats.ts";

const fetchHelp = `  --render [auto|always]        read through local Chrome: auto (the bare flag) for pages
                                that serve an empty app shell, always for every page; off by default
  --prefer-markdown             probe a page's Markdown alternate (page.md) first
  --no-ocr                      skip reading text in images and scanned PDF pages
  --timeout <seconds>           idle timeout per request; default 10
  --max-size <MB>               largest response to read; default 32
  --user-agent <value>          custom User-Agent`;
const crawlHelp = `  -m, --max <count>             page limit; default 10000
  --include <path-glob>         keep matching paths; repeatable
  --exclude <path-glob>         skip matching paths; repeatable
  --concurrency <n>             parallel requests; default 16`;

const usage: Record<Command, string> = {
	read: `Usage:
  docsnap <url> [flags]
  docsnap read <url> [flags]

Reads one URL (a page, PDF or other document, image, notebook, data file, or
feed) and prints it. Nothing is saved unless -o is given.

Flags:
  -f, --format <list>           ${formats.join(", ")}; default markdown
  -o, --out <path>              write to a file (one format) or a directory (several)
  --json                        same as --format json
  --section <id>                one heading and its subsections; IDs appear in --json
  --fragment <id>               one exact source element: definition, list item, heading
${fetchHelp}`,
	crawl: `Usage:
  docsnap crawl <url> [flags]

Reads every page under the URL's path: its llms.txt, sitemaps, and every link it finds.
Without -o, prints one JSON page per line as pages arrive. With -o, a rerun into
the same folder asks each page's server whether it changed and reuses what did not.

Flags:
  -o, --out <dir>               write a folder: one file per page and docsnap.json
  -f, --format <list>           files per page with -o; default markdown
${crawlHelp}
${fetchHelp}`,
	map: `Usage:
  docsnap map <url> [flags]

Lists the pages a crawl would start from: the seed, its links, and what its
llms.txt files and sitemaps list. It reads only those indexes, and the
index.md files an llms.txt lists, not the pages.

Flags:
${crawlHelp}
${fetchHelp}`,
	archive: `Usage:
  docsnap archive <url> [flags]

Crawls into a local git repository and commits what changed since the last run.
An incomplete crawl never removes pages.

Flags:
  --repo <dir>                  archive repository; default ~/docsnap-archive
  -f, --format <list>           files per page; default markdown
${crawlHelp}
${fetchHelp}`,
	history: `Usage:
  docsnap history <url> [--repo <dir>]

Lists the archived versions of a page, newest first.`,
	at: `Usage:
  docsnap at <url> <date|commit> [--repo <dir>]

Prints a page as it was archived at a date (for example 2026-09-01) or commit.`,
	schedule: `Usage:
  docsnap schedule add <url> <when> [flags]
  docsnap schedule list
  docsnap schedule remove <id>
  docsnap schedule run <id>

Runs docsnap archive on a schedule as a macOS launchd agent; nothing keeps
running between runs. A run missed while the Mac sleeps happens on wake, and
several missed runs happen once. Times are local. run starts a job now,
restarting it if it is running. remove unloads a job and deletes its plist;
the archive and the log stay. Adding the same URL, repo, and flags again
replaces its schedule.

When (add takes one):
  --daily <HH:MM>               every day
  --hourly [MM]                 every hour at this minute; default 00
  --weekly <day> <HH:MM>        every week; day is mon, tue, ... sun
  --cron "<m h dom mon dow>"    five cron fields: numbers, names, *, lists, ranges, steps

Flags for add:
  --name <id>                   job id; default from the URL, repo, and flags
  --dry-run                     print the launchd plist without installing it
  --repo <dir>                  archive repository; default ~/docsnap-archive
  -f, --format <list>           files per page; default markdown
${crawlHelp}
${fetchHelp}`,
};

const summaries: Record<Command, { description: string; writes: string[] }> = {
	read: {
		description: "Read one URL in any format; the default command.",
		writes: [],
	},
	crawl: {
		description: "Read every page under a URL.",
		writes: ["folder with -o"],
	},
	map: { description: "List the pages a crawl would start from.", writes: [] },
	archive: {
		description: "Crawl into a git repository and commit changes.",
		writes: ["archive repository"],
	},
	history: { description: "List a page's archived versions.", writes: [] },
	at: {
		description: "Print a page as archived at a date or commit.",
		writes: [],
	},
	schedule: {
		description: "Archive a URL on a schedule with macOS launchd.",
		writes: [
			"launchd agent in ~/Library/LaunchAgents",
			"log in ~/Library/Logs/docsnap",
		],
	},
};

// Every command in one response, and the usage of the one asked about.
export function help(topic: Command) {
	return {
		tool: "docsnap",
		commands: Object.entries(summaries).map(([name, summary]) => ({
			name,
			...summary,
		})),
		details: usage[topic],
	};
}
