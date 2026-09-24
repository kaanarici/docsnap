import type { ArchiveOptions } from "../archive/archive.ts";
import { InputError } from "../core/errors.ts";
import { maxCrawlPages } from "../core/limits.ts";
import type { RenderMode } from "../core/types.ts";
import type { CrawlOptions, FetchOptions } from "../settings.ts";
import { type Format, formats, isFormat } from "../write/formats.ts";

// When a scheduled archive runs, in local time. Each form is its flag:
// daily "09:00", hourly 15 (the minute), weekly "mon 09:00", or five cron
// fields.
// When a scheduled archive runs, in local time.
export type ScheduleWhen =
	| { kind: "hourly"; minute: number }
	| { kind: "daily"; time: string }
	| { kind: "weekly"; day: string; time: string }
	| { kind: "cron"; expression: string };

export const commands = [
	"read",
	"crawl",
	"map",
	"archive",
	"history",
	"at",
	"schedule",
] as const;
export type Command = (typeof commands)[number];

// What each command's flags set: library options, in the forms a command
// line can express, plus output formats and paths.
export type FetchFlags = Pick<
	FetchOptions,
	"preferMarkdown" | "ocr" | "timeoutMs" | "maxBytes" | "userAgent"
> & { render?: RenderMode };
export type CrawlFlags = FetchFlags &
	Pick<CrawlOptions, "max" | "include" | "exclude" | "concurrency">;
type Output = { formats?: Format[]; out?: string };
export type ReadFlags = FetchFlags &
	Output & { section?: string; fragment?: string };
export type CrawlOutputFlags = CrawlFlags & Output;
export type RepoFlags = Pick<ArchiveOptions, "repo">;
export type ArchiveFlags = CrawlFlags & RepoFlags & { formats?: Format[] };
export type ScheduleFlags = ArchiveFlags & { name?: string };

// A command line, parsed.
export type Invocation =
	| { command: "help"; topic: Command }
	| { command: "version" }
	| { command: "read"; url: string; options: ReadFlags }
	| { command: "crawl"; url: string; options: CrawlOutputFlags }
	| { command: "map"; url: string; options: CrawlFlags }
	| { command: "archive"; url: string; options: ArchiveFlags }
	| { command: "history"; url: string; options: RepoFlags }
	| { command: "at"; url: string; when: string; options: RepoFlags }
	| { command: "schedule"; action: "list" }
	| { command: "schedule"; action: "remove" | "run"; id: string }
	| {
			command: "schedule";
			action: "add";
			url: string;
			when: ScheduleWhen;
			dryRun: boolean;
			options: ScheduleFlags;
	  };

// A flag sets options from the arguments after it: none for a switch, one,
// or two for --weekly. A flag whose value may be left out takes the next
// argument only when it matches optional, and reads "" otherwise.
type Flag<Options> = {
	arity: 0 | 1 | 2;
	optional?: RegExp;
	set: (options: Partial<Options>, text: string, flag: string) => void;
};
type FlagTable<Options> = Readonly<Record<string, Flag<Options>>>;

// A switch: the flag alone sets its option.
const toggle = <Key extends string, Value>(
	key: Key,
	value: Value,
): Flag<Record<Key, Value>> => ({
	arity: 0,
	set: (options) => {
		options[key] = value;
	},
});

// A flag whose argument sets its option; the last use wins.
const value = <Key extends string, Value>(
	key: Key,
	parse: (text: string, flag: string) => Value,
	optional?: RegExp,
): Flag<Record<Key, Value>> => ({
	arity: 1,
	...(optional ? { optional } : {}),
	set: (options, text, flag) => {
		options[key] = parse(text, flag);
	},
});

// A repeatable flag: each use adds its items to the option.
const list = <Key extends string, Item>(
	key: Key,
	parse: (text: string, flag: string) => Item[],
	arity: 0 | 1 | 2 = 1,
): Flag<Record<Key, Item[]>> => ({
	arity,
	set: (options, text, flag) => {
		const items = [...(options[key] ?? []), ...parse(text, flag)];
		options[key] = [...new Set(items)];
	},
});

const text = (value: string) => value;

const renderModes: readonly RenderMode[] = ["auto", "always", "never"];

// A bare --render means Chrome for app shells only.
const renderMode = (value: string): RenderMode =>
	renderModes.find((mode) => mode === value) ?? "auto";

function seconds(value: string, flag: string) {
	const seconds = Number(value);
	if (!(seconds >= 1 && seconds <= 3600))
		throw new InputError(`${flag} requires a number of seconds from 1 to 3600`);
	return Math.round(seconds * 1000);
}

function megabytes(value: string, flag: string) {
	const megabytes = Number(value);
	if (!(megabytes > 0 && megabytes <= 1024))
		throw new InputError(`${flag} requires megabytes from 1 to 1024`);
	return Math.round(megabytes * 1024 * 1024);
}

function count(value: string, flag: string) {
	const count = Number(value);
	if (!Number.isInteger(count) || count < 1)
		throw new InputError(`${flag} requires a positive integer`);
	if (count > maxCrawlPages)
		throw new InputError(`${flag} must be ${maxCrawlPages} or fewer`);
	return count;
}

function formatList(value: string): Format[] {
	return value
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean)
		.map((name) => {
			if (!isFormat(name))
				throw new InputError(
					`Unknown format: ${name}`,
					`Choose from: ${formats.join(", ")}.`,
				);
			return name;
		});
}

const fetchFlags: FlagTable<FetchFlags> = {
	"--render": value("render", renderMode, /^(?:auto|always|never)$/),
	"--prefer-markdown": toggle("preferMarkdown", true),
	"--no-ocr": toggle("ocr", false),
	"--timeout": value("timeoutMs", seconds),
	"--max-size": value("maxBytes", megabytes),
	"--user-agent": value("userAgent", text),
};
const max = value("max", count);
const crawlFlags: FlagTable<CrawlFlags> = {
	...fetchFlags,
	"-m": max,
	"--max": max,
	"--include": list("include", (glob) => [glob]),
	"--exclude": list("exclude", (glob) => [glob]),
	"--concurrency": value("concurrency", count),
};
const format = list("formats", formatList);
const out = value("out", text);
const repo = value("repo", text);
const readFlags: FlagTable<ReadFlags> = {
	...fetchFlags,
	"-f": format,
	"--format": format,
	"--json": list("formats", (): Format[] => ["json"], 0),
	"-o": out,
	"--out": out,
	"--section": value("section", text),
	"--fragment": value("fragment", text),
};
const crawlOutputFlags: FlagTable<CrawlOutputFlags> = {
	...crawlFlags,
	"-f": format,
	"--format": format,
	"-o": out,
	"--out": out,
};
const archiveFlags: FlagTable<ArchiveFlags> = {
	...crawlFlags,
	"-f": format,
	"--format": format,
	"--repo": repo,
};
const repoFlags: FlagTable<RepoFlags> = { "--repo": repo };
// Each schedule flag adds a schedule; add takes exactly one.
const schedule = (parse: (text: string) => ScheduleWhen) =>
	list("when", (text) => [parse(text)]);
const scheduleFlags: FlagTable<
	ScheduleFlags & { when?: ScheduleWhen[]; dryRun?: boolean }
> = {
	...archiveFlags,
	"--daily": schedule((time) => ({ kind: "daily", time })),
	"--hourly": {
		...schedule((minute) => ({
			kind: "hourly",
			minute: minute ? Number(minute) : 0,
		})),
		optional: /^\d{1,2}$/,
	},
	"--weekly": { ...schedule(weekly), arity: 2 },
	"--cron": schedule((expression) => ({ kind: "cron", expression })),
	"--name": value("name", text),
	"--dry-run": toggle("dryRun", true),
};

export function parseArgs(argv: readonly string[]): Invocation {
	const named = commands.find((command) => command === argv[0]);
	const command = named ?? "read";
	const args = named ? argv.slice(1) : argv;
	if (args.length === 0 || args.includes("-h") || args.includes("--help"))
		return { command: "help", topic: command };
	if (!named && (args[0] === "-v" || args[0] === "--version"))
		return { command: "version" };
	const line: CommandLine = { command, args };
	switch (command) {
		case "read": {
			const { options, positionals } = parse(line, readFlags, ["URL"]);
			return { command, url: positionals[0], options };
		}
		case "crawl": {
			const { options, positionals } = parse(line, crawlOutputFlags, ["URL"]);
			return { command, url: positionals[0], options };
		}
		case "map": {
			const { options, positionals } = parse(line, crawlFlags, ["URL"]);
			return { command, url: positionals[0], options };
		}
		case "archive": {
			const { options, positionals } = parse(line, archiveFlags, ["URL"]);
			return { command, url: positionals[0], options };
		}
		case "history": {
			const { options, positionals } = parse(line, repoFlags, ["URL"]);
			return { command, url: positionals[0], options };
		}
		case "at": {
			const { options, positionals } = parse(line, repoFlags, ["URL", "date"]);
			const [url, when] = positionals;
			return { command, url, when, options };
		}
		case "schedule":
			return parseSchedule(args);
	}
}

function parseSchedule(args: readonly string[]): Invocation {
	const [action = "", ...rest] = args;
	const line: CommandLine = { command: "schedule", action, args: rest };
	switch (action) {
		case "add": {
			const { options, positionals } = parse(line, scheduleFlags, ["URL"]);
			const { when = [], dryRun = false, ...archive } = options;
			return {
				command: "schedule",
				action,
				url: positionals[0],
				when: oneSchedule(when),
				dryRun,
				options: archive,
			};
		}
		case "list":
			parse(line, {}, []);
			return { command: "schedule", action };
		case "remove":
		case "run": {
			const { positionals } = parse(line, {}, ["schedule id"]);
			return { command: "schedule", action, id: positionals[0] };
		}
	}
	throw new InputError(
		`Unknown schedule action: ${action}`,
		"Choose add, list, remove, or run. Run docsnap schedule --help for usage.",
	);
}

// --weekly's two values: a day and a time.
function weekly(text: string): ScheduleWhen {
	const [day = "", time = "", ...extra] = text.trim().split(/\s+/);
	if (extra.length)
		throw new InputError(
			`--weekly takes a day and a time, such as mon 09:00, not "${text}"`,
		);
	return { kind: "weekly", day, time };
}

function oneSchedule(given: ScheduleWhen[]): ScheduleWhen {
	const [when] = given;
	if (!when || given.length > 1)
		throw new InputError(
			"Choose one schedule: --daily, --hourly, --weekly, or --cron",
			"For example: docsnap schedule add <url> --daily 09:00",
		);
	return when;
}

type CommandLine = {
	command: Command;
	action?: string;
	args: readonly string[];
};
type Positionals<Names extends readonly string[]> = {
	readonly [Index in keyof Names]: string;
};

// Reads a command's flags into its options. Every other argument is a
// positional, and the command takes exactly one for each name.
function parse<Options, const Names extends readonly string[]>(
	{ command, action, args }: CommandLine,
	flags: FlagTable<Options>,
	names: Names,
): { options: Partial<Options>; positionals: Positionals<Names> } {
	const options: Partial<Options> = {};
	const positionals: string[] = [];
	const rest = [...args];
	for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
		// A lone dash is a positional.
		const dashed = arg.startsWith("-") && arg !== "-";
		const flag = dashed ? flags[arg] : undefined;
		if (!flag) {
			if (dashed)
				throw new InputError(
					`Unknown ${action ? `${command} ${action}` : command} argument: ${arg}`,
				);
			positionals.push(arg);
			continue;
		}
		const values = rest.slice(0, flag.arity);
		if (flag.optional && !flag.optional.test(values[0] ?? "")) {
			flag.set(options, "", arg);
			continue;
		}
		if (
			values.length < flag.arity ||
			values.some((value) => value.startsWith("-"))
		)
			throw new InputError(
				`${arg} requires ${flag.arity === 1 ? "a value" : `${flag.arity} values`}`,
			);
		rest.splice(0, flag.arity);
		flag.set(options, values.join(" "), arg);
	}
	if (positionals.length < names.length)
		throw new InputError(
			`Missing ${names.slice(positionals.length).join(" or ")}`,
			`Run docsnap ${command === "read" ? "" : `${command} `}--help for usage.`,
		);
	if (!onePerName(positionals, names))
		throw new InputError(`Unexpected argument: ${positionals[names.length]}`);
	return { options, positionals };
}

function onePerName<const Names extends readonly string[]>(
	values: readonly string[],
	names: Names,
): values is Positionals<Names> {
	return values.length === names.length;
}
