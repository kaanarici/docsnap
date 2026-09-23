import { mkdir, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import packageJson from "../package.json";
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

const fetchHelp = `  --render [auto|always|never]  use local Chrome for app shells (auto, the default), every page, or never
  --prefer-markdown             probe a page's Markdown alternate (page.md) first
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

Reads one page, PDF, or document and prints it. Nothing is saved unless -o is given.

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

Lists the pages a crawl would start from (seed, llms.txt, sitemaps, seed links)
without reading them.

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
};

type Command = keyof typeof usage;
type Kind = "text" | "list" | "count" | "seconds" | "megabytes" | "on";
type Flag = { key: string; kind: Kind };
const flag = (key: string, kind: Kind = "on"): Flag => ({ key, kind });

const fetchFlags = {
	"--render": flag("render", "text"),
	"--prefer-markdown": flag("preferMarkdown"),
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
	archive: { ...crawlFlags, ...repo, "-f": format, "--format": format },
	history: repo,
	at: repo,
};

type Parsed = { options: Record<string, unknown>; positionals: string[] };

export type ParsedArgs =
	| { command: "help"; topic: Command }
	| { command: "version" }
	| ({ command: Command } & Parsed);

export function parseArgs(argv: string[]): ParsedArgs {
	const named = (Object.keys(usage) as Command[]).find(
		(command) => command === argv[0],
	);
	const command = named ?? "read";
	const args = named ? argv.slice(1) : argv;
	if (args.includes("-h") || args.includes("--help") || args.length === 0)
		return { command: "help", topic: command };
	if (!named && (args[0] === "-v" || args[0] === "--version"))
		return { command: "version" };
	const options: Record<string, unknown> = {};
	const positionals: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		const spec = flags[command][arg];
		if (!spec) {
			if (arg.startsWith("-") && arg !== "-")
				throw new InputError(`Unknown ${command} argument: ${arg}`);
			positionals.push(arg);
			continue;
		}
		if (spec.kind === "on") {
			options[spec.key] = true;
			continue;
		}
		const value = args[index + 1];
		// A bare --render means Chrome for every page.
		if (
			arg === "--render" &&
			!["auto", "always", "never"].includes(value ?? "")
		) {
			options["render"] = "always";
			continue;
		}
		if (value === undefined || value.startsWith("-"))
			throw new InputError(`${arg} requires a value`);
		index++;
		options[spec.key] = parseValue(spec, arg, value, options[spec.key]);
	}
	const expected = command === "at" ? 2 : 1;
	if (positionals.length < expected)
		throw new InputError(
			command === "at" ? "Missing URL or date" : "Missing URL",
			`Run docsnap ${command === "read" ? "" : `${command} `}--help for usage.`,
		);
	if (positionals.length > expected)
		throw new InputError(`Unexpected argument: ${positionals[expected]}`);
	return { command, options, positionals };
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
					code: input ? "INVALID_ARGUMENT" : "DOCSNAP_ERROR",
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
				result.failureKind === "app_shell" && options["render"] === "never"
					? "Retry without --render never to let local Chrome load the page."
					: result.failureKind === "blocked"
						? "The site refused automated access. Use its API, docs repository, or llms.txt instead."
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
		process.stderr.write(`${JSON.stringify(await run.summary)}\n`);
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
	respond(
		{
			message: `Wrote ${folder.pages} pages to ${folder.dir}.`,
			next: summary.complete
				? "Read or grep the folder; docsnap.json maps files to URLs."
				: "The crawl was incomplete; pages from earlier runs were kept. Rerun to fill gaps.",
			warnings: crawlWarnings(summary),
		},
		{ data: { folder, crawl: summary } },
	);
}

function crawlWarnings(summary: import("./crawl.ts").CrawlSummary) {
	const warnings: string[] = [];
	if (summary.failed) warnings.push(`${summary.failed} pages failed.`);
	if (summary.maxReached)
		warnings.push("Stopped at the page limit; raise --max for more.");
	else if (summary.discoveryTruncated)
		warnings.push(
			"Discovery reached its URL limit; some pages were not tried.",
		);
	if (summary.stopReason === "rate_limited")
		warnings.push(
			`The site rate-limited the crawl${summary.retryAt ? ` until ${summary.retryAt}` : ""}.`,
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
		],
		details,
	};
}
