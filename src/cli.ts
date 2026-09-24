import { mkdir, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import packageJson from "../package.json";
import type { ScheduleWhen } from "./archive/calendar.ts";
import type { ScheduleOptions } from "./archive/schedule.ts";
import { errorCode, errorMessage, InputError } from "./core/errors.ts";
import { maxCrawlPages } from "./core/limits.ts";
import type { CrawlOptions, FetchOptions } from "./core/settings.ts";
import { failureCanRetry, type ReadResult } from "./core/types.ts";
import type { ReadOptions } from "./read.ts";
import {
	binaryFormats,
	type Format,
	formatExtensions,
	formats,
	isFormat,
} from "./write/formats.ts";

// The script bun runs for this CLI, from source or from dist; a scheduled
// job starts it by path.
export const cliEntry = fileURLToPath(new URL("./entry.ts", import.meta.url));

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
const formatList = formats.join(", ");

const usage = {
	read: `Usage:
  docsnap <url> [flags]
  docsnap read <url> [flags]

Reads one URL (a page, PDF or other document, image, notebook, data file, or
feed) and prints it. Nothing is saved unless -o is given.

Flags:
  -f, --format <list>           ${formatList}; default markdown
  -o, --out <path>              write to a file (one format) or a directory (several)
  --json                        same as --format json
  --section <id>                one heading and its subsections; IDs appear in --json
  --fragment <id>               one exact source element: definition, list item, heading
${fetchHelp}`,
	crawl: `Usage:
  docsnap crawl <url> [flags]

Reads every page under the URL's path: its llms.txt, sitemaps, and every link it finds.
Without -o, prints one JSON page per line as pages arrive.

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

type Command = keyof typeof usage;
type Kind = "text" | "list" | "count" | "seconds" | "megabytes" | "on" | "off";
type Flag = {
	key: string;
	kind: Kind;
	// Arguments the value spans; --weekly takes a day and a time.
	values?: number;
	// A value that may be left out: what the bare flag means, and which next
	// arguments count as its value.
	optional?: { bare: string; accepts: RegExp };
};
const flag = (
	key: string,
	kind: Kind = "on",
	more: Omit<Flag, "key" | "kind"> = {},
): Flag => ({ key, kind, ...more });

const fetchFlags = {
	// Chrome is opt-in; a bare --render uses it for app shells only.
	"--render": flag("render", "text", {
		optional: { bare: "auto", accepts: /^(?:auto|always|never)$/ },
	}),
	"--prefer-markdown": flag("preferMarkdown"),
	"--no-ocr": flag("ocr", "off"),
	"--timeout": flag("timeoutMs", "seconds"),
	"--max-size": flag("maxBytes", "megabytes"),
	"--user-agent": flag("userAgent", "text"),
};
const crawlFlags = {
	...fetchFlags,
	"-m": flag("max", "count"),
	"--max": flag("max", "count"),
	"--include": flag("include", "list"),
	"--exclude": flag("exclude", "list"),
	"--concurrency": flag("concurrency", "count"),
};
const format = flag("format", "list");
const out = flag("out", "text");
const repo = { "--repo": flag("repo", "text") };
const archiveFlags = {
	...crawlFlags,
	...repo,
	"-f": format,
	"--format": format,
};
const flags: Record<Command, Record<string, Flag>> = {
	read: {
		...fetchFlags,
		"-f": format,
		"--format": format,
		"-o": out,
		"--out": out,
		"--json": flag("json"),
		"--section": flag("section", "text"),
		"--fragment": flag("fragment", "text"),
	},
	crawl: {
		...crawlFlags,
		"-o": out,
		"--out": out,
		"-f": format,
		"--format": format,
	},
	map: crawlFlags,
	archive: archiveFlags,
	history: repo,
	at: repo,
	// schedule add's flags; list, remove, and run take none.
	schedule: {
		...archiveFlags,
		"--daily": flag("daily", "text"),
		"--hourly": flag("hourly", "text", {
			optional: { bare: "0", accepts: /^\d{1,2}$/ },
		}),
		"--weekly": flag("weekly", "text", { values: 2 }),
		"--cron": flag("cron", "text"),
		"--name": flag("name", "text"),
		"--dry-run": flag("dryRun"),
	},
};

const scheduleActions = ["add", "list", "remove", "run"] as const;
type ScheduleAction = (typeof scheduleActions)[number];

type Parsed = { options: Record<string, unknown>; positionals: string[] };

// A schedule command's first positional is its action.
export type ParsedArgs =
	| { command: "help"; topic: Command }
	| { command: "version" }
	| ({ command: Command } & Parsed);

export function parseArgs(argv: string[]): ParsedArgs {
	const named = (Object.keys(usage) as Command[]).find(
		(command) => command === argv[0],
	);
	const command = named ?? "read";
	let args = named ? argv.slice(1) : argv;
	if (args.includes("-h") || args.includes("--help") || args.length === 0)
		return { command: "help", topic: command };
	if (!named && (args[0] === "-v" || args[0] === "--version"))
		return { command: "version" };
	const action = command === "schedule" ? scheduleAction(args[0]!) : undefined;
	if (action) args = args.slice(1);
	const table = action && action !== "add" ? {} : flags[command];
	const options: Record<string, unknown> = {};
	const positionals: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		const spec = table[arg];
		if (!spec) {
			if (arg.startsWith("-") && arg !== "-")
				throw new InputError(
					`Unknown ${action ? `schedule ${action}` : command} argument: ${arg}`,
				);
			positionals.push(arg);
			continue;
		}
		if (spec.kind === "on" || spec.kind === "off") {
			options[spec.key] = spec.kind === "on";
			continue;
		}
		const count = spec.values ?? 1;
		const values = args.slice(index + 1, index + 1 + count);
		if (spec.optional && !spec.optional.accepts.test(values[0] ?? "")) {
			options[spec.key] = spec.optional.bare;
			continue;
		}
		if (values.length < count || values.some((value) => value.startsWith("-")))
			throw new InputError(
				`${arg} requires ${count === 1 ? "a value" : `${count} values`}`,
			);
		index += count;
		options[spec.key] = parseValue(
			spec,
			arg,
			values.join(" "),
			options[spec.key],
		);
	}
	const names = positionalNames(command, action);
	if (positionals.length < names.length)
		throw new InputError(
			`Missing ${names.slice(positionals.length).join(" or ")}`,
			`Run docsnap ${command === "read" ? "" : `${command} `}--help for usage.`,
		);
	if (positionals.length > names.length)
		throw new InputError(`Unexpected argument: ${positionals[names.length]}`);
	return {
		command,
		options,
		positionals: action ? [action, ...positionals] : positionals,
	};
}

function scheduleAction(text: string): ScheduleAction {
	const action = scheduleActions.find((name) => name === text);
	if (!action)
		throw new InputError(
			`Unknown schedule action: ${text}`,
			"Choose add, list, remove, or run. Run docsnap schedule --help for usage.",
		);
	return action;
}

// The positionals a command takes after its flags, named for the error when
// one is missing.
function positionalNames(command: Command, action?: ScheduleAction) {
	if (command === "at") return ["URL", "date"];
	if (action === "list") return [];
	if (action === "remove" || action === "run") return ["schedule id"];
	return ["URL"];
}

function parseValue(spec: Flag, arg: string, value: string, prior: unknown) {
	switch (spec.kind) {
		case "text":
			return value;
		case "list":
			return [
				...((prior as string[] | undefined) ?? []),
				...(spec.key === "format" ? value.split(",") : [value]),
			];
		case "seconds": {
			const seconds = Number(value);
			if (!Number.isFinite(seconds) || seconds < 1 || seconds > 3600)
				throw new InputError(
					`${arg} requires a number of seconds from 1 to 3600`,
				);
			return Math.round(seconds * 1000);
		}
		case "megabytes": {
			const megabytes = Number(value);
			if (!Number.isFinite(megabytes) || megabytes <= 0 || megabytes > 1024)
				throw new InputError(`${arg} requires megabytes from 1 to 1024`);
			return Math.round(megabytes * 1024 * 1024);
		}
		case "count": {
			const count = Number(value);
			if (!Number.isInteger(count) || count < 1)
				throw new InputError(`${arg} requires a positive integer`);
			if (count > maxCrawlPages)
				throw new InputError(`${arg} must be ${maxCrawlPages} or fewer`);
			return count;
		}
		case "on":
			return true;
		case "off":
			return false;
	}
}

function formatsOf(options: Record<string, unknown>): Format[] {
	const wanted = (options["format"] as string[] | undefined) ?? [];
	if (options["json"]) wanted.push("json");
	const unique = [
		...new Set(wanted.map((value) => value.trim()).filter(Boolean)),
	];
	for (const value of unique)
		if (!isFormat(value))
			throw new InputError(
				`Unknown format: ${value}`,
				`Choose from: ${formatList}.`,
			);
	return unique as Format[];
}

type Failure = { code: string; retryable: boolean; details?: unknown };

// Commands that do not stream content print one JSON envelope: results on
// stdout, failures on stderr with a nonzero exit.
function respond(
	outcome: { message: string; next: string; warnings?: string[] },
	result: { data: unknown } | { error: Failure },
) {
	const { message, next, warnings = [] } = outcome;
	if ("data" in result) {
		print({
			ok: true,
			message,
			next,
			data: result.data,
			error: null,
			warnings,
		});
		return;
	}
	print({
		ok: false,
		message,
		next,
		data: null,
		error: result.error,
		warnings,
	});
	process.exitCode ||= 1;
}

function print(value: { ok: boolean } & Record<string, unknown>) {
	(value.ok ? process.stdout : process.stderr).write(
		`${JSON.stringify(value)}\n`,
	);
}

export async function runCli(argv: string[]): Promise<void> {
	process.stdout.on("error", (error) => {
		if (errorCode(error) === "EPIPE") process.exit(0);
		throw error;
	});
	const cancellation = new AbortController();
	const signal = cancellation.signal;
	const onSignal = (name: NodeJS.Signals) => {
		process.exitCode = name === "SIGINT" ? 130 : 143;
		cancellation.abort(new Error(`Cancelled by ${name}.`));
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		const parsed = parseArgs(argv);
		switch (parsed.command) {
			case "help":
				return respond(
					{
						message:
							"DocSnap reads web pages and documents for agents: Markdown, text, HTML, JSON, screenshots, and more.",
						next: "Run docsnap <url>, or a command with --help.",
					},
					{ data: helpData(usage[parsed.topic]) },
				);
			case "version":
				return respond(
					{
						message: `DocSnap ${packageJson.version}.`,
						next: "Run docsnap <url>.",
					},
					{ data: { version: packageJson.version } },
				);
			case "read":
				return await runRead(parsed, signal);
			case "crawl":
				return await runCrawl(parsed, signal);
			case "map":
				return await runMap(parsed, signal);
			case "archive":
				return await runArchive(parsed, signal);
			case "history":
				return await runHistory(parsed);
			case "at":
				return await runAt(parsed);
			case "schedule":
				return await runSchedule(parsed);
		}
	} catch (error) {
		const message = errorMessage(error);
		if (signal.aborted)
			return respond(
				{ message, next: "Retry if it was interrupted before completion." },
				{ error: { code: "CANCELLED", retryable: true } },
			);
		const input = error instanceof InputError;
		respond(
			{
				message,
				next: input
					? error.next
					: "Inspect the error and retry only after its cause is fixed.",
			},
			{
				error: {
					code: input ? error.code : "DOCSNAP_ERROR",
					retryable: false,
				},
			},
		);
		process.exitCode = input ? 2 : 1;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

function fetchOptions(options: Record<string, unknown>, signal: AbortSignal) {
	const { format: _, out: __, json: ___, repo: ____, ...rest } = options;
	return { ...rest, signal } as FetchOptions & CrawlOptions & ReadOptions;
}

// A read prints one format on stdout, or writes every requested format with
// -o. Source metadata goes to stderr.
async function runRead(parsed: Parsed, signal: AbortSignal) {
	const url = parsed.positionals[0]!;
	const wanted = formatsOf(parsed.options);
	const chosen: Format[] = wanted.length ? wanted : ["markdown"];
	const outPath = parsed.options["out"] as string | undefined;
	if (!outPath && chosen.length > 1)
		throw new InputError(
			"Several formats need -o <dir>",
			"Pass one format, or -o with a directory.",
		);
	if (!outPath && chosen.some((value) => binaryFormats.has(value)))
		throw new InputError(
			`${chosen.find((value) => binaryFormats.has(value))} output needs -o <file>`,
		);
	if (
		parsed.options["render"] === "never" &&
		chosen.some((value) => binaryFormats.has(value))
	)
		throw new InputError(
			"Screenshots and PDFs need local Chrome; --render never forbids it",
			"Drop --render never.",
		);
	const { read } = await import("./read.ts");
	const { pageJson, render } = await import("./write/formats.ts");
	const result = await read(url, {
		...fetchOptions(parsed.options, signal),
		...(chosen.includes("raw") ? { raw: true } : {}),
		...(chosen.includes("screenshot") ? { screenshot: true } : {}),
		...(chosen.includes("pdf") ? { pdf: true } : {}),
	});
	signal.throwIfAborted();
	if (!result.ok) {
		if (chosen.length === 1 && chosen[0] === "json" && !outPath) {
			process.stdout.write(`${JSON.stringify(pageJson(result))}\n`);
			process.exitCode = 1;
			return;
		}
		return failRead(result, parsed.options);
	}
	// A screenshot or PDF that could not be captured fails the read; its
	// warning says why.
	const uncaptured = chosen.filter(
		(value) => binaryFormats.has(value) && render(result, value) === undefined,
	);
	if (uncaptured.length)
		throw new Error(
			result.qualityReasons.find((reason) => reason.includes("unavailable")) ??
				`No ${uncaptured.join(" or ")} was captured`,
		);
	process.stderr.write(
		`${JSON.stringify({
			contentTrust: result.contentTrust,
			sourceUrl: result.sourceUrl ?? result.finalUrl,
			...(result.title ? { title: result.title } : {}),
			warnings: result.qualityReasons,
			...(result.selection ? { selection: result.selection } : {}),
		})}\n`,
	);
	if (!outPath) {
		const content = render(result, chosen[0]!);
		if (content === undefined)
			throw new InputError(`The page has no ${chosen[0]} output`);
		// Bytes go to a file or a pipe, never a terminal.
		if (typeof content !== "string" && process.stdout.isTTY)
			throw new InputError(
				`The ${chosen[0]} output is binary`,
				"Pass -o <file>, or redirect stdout to a file.",
			);
		process.stdout.write(content);
		return;
	}
	const written: string[] = [];
	const single = chosen.length === 1 && extname(outPath) !== "";
	for (const value of chosen) {
		const content = render(result, value);
		if (content === undefined) continue;
		const file = single
			? outPath
			: join(
					outPath,
					`${basename(pageName(result.finalUrl))}${formatExtensions[value]}`,
				);
		if (!single) await mkdir(outPath, { recursive: true });
		await writeFile(file, content);
		written.push(file);
	}
	respond(
		{
			message: `Wrote ${written.length} file${written.length === 1 ? "" : "s"}.`,
			next: "Read the files, or run docsnap crawl for the whole site.",
		},
		{ data: { url: result.finalUrl, files: written } },
	);
}

function failRead(
	result: Extract<ReadResult, { ok: false }>,
	options: Record<string, unknown>,
) {
	respond(
		{
			message: result.error,
			next:
				result.failureKind === "app_shell" &&
				(options["render"] ?? "never") === "never"
					? "Retry with --render to let local Chrome load the page."
					: result.failureKind === "blocked"
						? "The site refused automated access. Use its API, docs repository, or llms.txt instead."
						: result.failureKind === "unsupported"
							? "DocSnap reads web pages, documents, and data files; fetch this file with another tool."
							: "Inspect the source URL and reported failure.",
		},
		{
			error: {
				code:
					result.status === 429
						? "RATE_LIMITED"
						: result.failureKind.toUpperCase(),
				retryable: result.status === 429 || failureCanRetry(result.failureKind),
				details: result,
			},
		},
	);
}

function pageName(url: string) {
	const path = new URL(url).pathname.replace(/\/+$/, "");
	const name =
		path
			.split("/")
			.pop()
			?.replace(/\.[^.]+$/, "") || "index";
	return name.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 120) || "page";
}

async function runCrawl(parsed: Parsed, signal: AbortSignal) {
	const url = parsed.positionals[0]!;
	const outDir = parsed.options["out"] as string | undefined;
	const wanted = formatsOf(parsed.options);
	const { crawl } = await import("./crawl.ts");
	const { pageJson } = await import("./write/formats.ts");
	const run = crawl(url, fetchOptions(parsed.options, signal));
	if (!outDir) {
		if (wanted.length)
			throw new InputError(
				"--format needs -o <dir>",
				"Without -o, crawl prints JSON lines.",
			);
		for await (const page of run)
			process.stdout.write(`${JSON.stringify(pageJson(page))}\n`);
		const summary = await run.summary;
		process.stderr.write(`${JSON.stringify(summary)}\n`);
		if (summary.pages === 0) process.exitCode ||= 1;
		return;
	}
	const { writeFolder } = await import("./write/folder.ts");
	const { seed, scope } = await run.discovery;
	const folder = await writeFolder(outDir, run, {
		seedUrl: seed,
		scope,
		formats: wanted,
		complete: async () => (await run.summary).complete,
	});
	const summary = await run.summary;
	if (folder.pages === 0) return readNothing(url, summary);
	respond(
		{
			message: `Read ${folder.pages} pages into ${folder.dir}: ${folderChanges(folder)}.`,
			next: summary.complete
				? "Read or grep the folder; docsnap.json maps files to URLs."
				: "The crawl was incomplete; pages from earlier runs were kept. Rerun to fill gaps.",
			warnings: crawlWarnings(summary),
		},
		{ data: { folder, crawl: summary } },
	);
}

function folderChanges(folder: import("./write/folder.ts").FolderSummary) {
	const parts = [
		`${folder.written} files written`,
		`${folder.unchanged} unchanged`,
	];
	if (folder.removed) parts.push(`${folder.removed} pages removed`);
	if (folder.kept) parts.push(`${folder.kept} earlier pages kept`);
	return parts.join(", ");
}

// A crawl or archive that read no page failed, whatever else it did; it
// changed nothing on disk.
function readNothing(url: string, summary: import("./crawl.ts").CrawlSummary) {
	const seed = summary.seedFailure;
	respond(
		{
			message: `Read no pages from ${url}${seed ? `: ${seed.error}` : "."}`,
			next:
				seed?.failureKind === "app_shell"
					? "Retry with --render to let local Chrome load the pages."
					: seed
						? "Run docsnap <url> to see the failure in full."
						: "Check the URL and the --include and --exclude filters.",
			warnings: crawlWarnings(summary),
		},
		{
			error: {
				code: !seed
					? "EMPTY"
					: seed.status === 429
						? "RATE_LIMITED"
						: seed.failureKind.toUpperCase(),
				retryable: seed
					? seed.status === 429 || failureCanRetry(seed.failureKind)
					: false,
				details: summary,
			},
		},
	);
}

function crawlWarnings(summary: import("./crawl.ts").CrawlSummary) {
	const warnings: string[] = [];
	if (summary.failed) warnings.push(`${summary.failed} pages failed.`);
	if (summary.maxReached)
		warnings.push("Stopped at the page limit; raise --max for more.");
	else if (summary.discoveryTruncated)
		warnings.push(
			"Some listed pages were not tried: an index (llms.txt, a sitemap) could not be read, or it listed more URLs than a crawl follows.",
		);
	if (summary.stopReason === "rate_limited")
		warnings.push(
			`The site rate-limited the crawl${summary.retryAt ? ` until ${summary.retryAt}` : ""}.`,
		);
	if (summary.robots)
		warnings.push(
			`robots.txt at ${summary.robots.origin} could not be read (${summary.robots.unavailable}), so no discovered page was tried. Retry, or raise --timeout.`,
		);
	if (summary.render?.unavailable)
		warnings.push(`Chrome was unavailable: ${summary.render.unavailable}`);
	return warnings;
}

async function runMap(parsed: Parsed, signal: AbortSignal) {
	const { map } = await import("./index.ts");
	const result = await map(
		parsed.positionals[0]!,
		fetchOptions(parsed.options, signal),
	);
	respond(
		{
			message: `Found ${result.urls.length} URLs under ${result.scope}.`,
			next: "Run docsnap crawl to read them, or docsnap <url> for one page.",
		},
		{ data: result },
	);
}

async function runArchive(parsed: Parsed, signal: AbortSignal) {
	const { archive } = await import("./archive/archive.ts");
	const formatsWanted = formatsOf(parsed.options);
	const result = await archive(parsed.positionals[0]!, {
		...fetchOptions(parsed.options, signal),
		...(parsed.options["repo"]
			? { repo: parsed.options["repo"] as string }
			: {}),
		...(formatsWanted.length ? { formats: formatsWanted } : {}),
	});
	if (result.crawl.pages === 0)
		return readNothing(parsed.positionals[0]!, result.crawl);
	const { added, modified, deleted } = result.changes;
	respond(
		{
			message: result.commit
				? `Archived ${result.crawl.pages} pages: ${added} added, ${modified} changed, ${deleted} removed.`
				: `Archived ${result.crawl.pages} pages; nothing changed.`,
			next: "Run docsnap history <url> to see a page's versions.",
			warnings: crawlWarnings(result.crawl),
		},
		{ data: result },
	);
}

async function runHistory(parsed: Parsed) {
	const { history } = await import("./archive/archive.ts");
	const result = await history(parsed.positionals[0]!, repoOption(parsed));
	respond(
		{
			message: `${result.entries.length} archived versions of ${result.path}.`,
			next: "Run docsnap at <url> <date|commit> to read one.",
		},
		{ data: result },
	);
}

async function runAt(parsed: Parsed) {
	const { at } = await import("./archive/archive.ts");
	const [url, when] = parsed.positionals as [string, string];
	const result = await at(url, when, repoOption(parsed));
	process.stderr.write(
		`${JSON.stringify({ path: result.path, commit: result.commit, date: result.date })}\n`,
	);
	process.stdout.write(result.content);
}

function repoOption(parsed: Parsed) {
	const repo = parsed.options["repo"];
	return typeof repo === "string" ? { repo } : {};
}

async function runSchedule(parsed: Parsed) {
	const schedule = await import("./archive/schedule.ts");
	const [action, target = ""] = parsed.positionals;
	switch (action) {
		case "list": {
			const list = await schedule.listSchedules();
			const count = list.schedules.length;
			return respond(
				{
					message: count
						? `${count} DocSnap schedule${count === 1 ? "" : "s"}.`
						: "No DocSnap schedules.",
					next: count
						? "Run docsnap schedule run <id> to archive now, or docsnap schedule remove <id> to stop one."
						: "Add one with docsnap schedule add <url> --daily 09:00.",
					warnings: list.unreadable.map(
						(job) =>
							`Could not read schedule ${job.id}: ${job.error.replace(/[.\s]*$/, ".")} Remove it with docsnap schedule remove ${job.id}.`,
					),
				},
				{ data: list },
			);
		}
		case "remove": {
			const removed = await schedule.removeSchedule(target);
			return respond(
				{
					message: `Removed schedule ${removed.id}.`,
					next: `Its archive and its log, ${removed.log}, were kept.`,
				},
				{ data: removed },
			);
		}
		case "run": {
			const started = await schedule.runScheduleNow(target);
			return respond(
				{
					message: `Started ${started.id}.`,
					next: `Its output goes to ${started.log}; docsnap schedule list shows its last run.`,
				},
				{ data: started },
			);
		}
	}
	const when = scheduleWhen(parsed.options);
	const options = scheduleOptions(parsed.options);
	if (parsed.options["dryRun"]) {
		const plan = schedule.planSchedule(target, when, options);
		return respond(
			{
				message: `Would archive ${plan.url} ${timesOf(plan)} as ${plan.id}. Nothing was installed.`,
				next: "Run the same command without --dry-run to install it.",
				warnings: plan.warnings,
			},
			{ data: plan },
		);
	}
	const job = await schedule.addSchedule(target, when, options);
	respond(
		{
			message: `${job.replaced ? "Replaced" : "Added"} schedule ${job.id}: archives ${job.url} ${timesOf(job)}.`,
			next: `Run docsnap schedule run ${job.id} to archive now; docsnap schedule list shows its last run.`,
			warnings: job.warnings,
		},
		{ data: job },
	);
}

// The schedule flag in the library's form; the library rejects none or
// several.
function scheduleWhen(options: Record<string, unknown>): ScheduleWhen {
	const when: Record<string, unknown> = {};
	for (const key of ["daily", "weekly", "cron"])
		if (options[key] !== undefined) when[key] = options[key];
	if (options["hourly"] !== undefined)
		when["hourly"] = Number(options["hourly"]);
	return when as ScheduleWhen;
}

const scheduleOnly = new Set([
	"daily",
	"hourly",
	"weekly",
	"cron",
	"dryRun",
	"format",
]);

// The job's archive options, plus its name.
function scheduleOptions(options: Record<string, unknown>): ScheduleOptions {
	const wanted = formatsOf(options);
	return {
		...Object.fromEntries(
			Object.entries(options).filter(([key]) => !scheduleOnly.has(key)),
		),
		...(wanted.length ? { formats: wanted } : {}),
	};
}

function timesOf(job: { cron?: string; calendar: unknown[] }) {
	return job.cron
		? `at cron "${job.cron}" (local time)`
		: `at ${job.calendar.length} calendar times (local time)`;
}

function helpData(details: string) {
	const command = (name: string, description: string, writes: string[]) => ({
		name,
		description,
		writes,
	});
	return {
		tool: "docsnap",
		commands: [
			command("read", "Read one URL in any format; the default command.", []),
			command("crawl", "Read every page under a URL.", ["folder with -o"]),
			command("map", "List the pages a crawl would start from.", []),
			command("archive", "Crawl into a git repository and commit changes.", [
				"archive repository",
			]),
			command("history", "List a page's archived versions.", []),
			command("at", "Print a page as archived at a date or commit.", []),
			command("schedule", "Archive a URL on a schedule with macOS launchd.", [
				"launchd agent in ~/Library/LaunchAgents",
				"log in ~/Library/Logs/docsnap",
			]),
		],
		details,
	};
}
