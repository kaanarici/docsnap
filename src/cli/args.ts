import { maxGeneratedCapturePages } from "../core/config.ts";
import { InputError } from "../core/input-error.ts";
import type { ReadOptions } from "../core/read.ts";
import type { CaptureOptions, MapOptions, RefreshOptions } from "../index.ts";

const timeoutFlagHelp =
	"--timeout <seconds>       idle timeout per request; default 10, large bodies get more";
const renderFlagHelp =
	"--render                  let local Chrome load app shells no other path could read";

const usage = `Usage:
  docsnap <url> [flags]
  docsnap capture <url> [flags]
  docsnap read <url> [flags]
  docsnap map <url> [flags]
  docsnap refresh <corpus-dir> [flags]

Flags:
  -o, --out <dir>           output dir
  -m, --max <count>         max pages; default 50
  --concurrency <n>         fetch concurrency
  ${timeoutFlagHelp}
  ${renderFlagHelp}
  --clean                   remove output dir before writing
  --prefer-markdown         probe source Markdown before the requested page
  --page                    capture only the supplied page
  --site                    force site discovery for a specific page URL
  --include <path-glob>     keep matching paths; repeatable
  --exclude <path-glob>     skip matching paths; repeatable
  --user-agent <value>      custom User-Agent
  -v, --version             show version
  -h, --help                show help

Run "docsnap read --help", "docsnap map --help", or "docsnap refresh --help" for subcommand flags.`;

const readUsage = `Usage:
  docsnap read <url> [flags]

Returns Markdown on stdout without saving a corpus. Source and warnings go to stderr.

Flags:
  --json                    return content, source metadata, sections, links, and images as JSON
  --section <id>            read one heading and its subsections; IDs appear in --json
  --fragment <id>           read an exact HTML definition, list item, heading, or section
  ${timeoutFlagHelp}
  ${renderFlagHelp}
  --user-agent <value>      custom User-Agent`;

const mapUsage = `Usage:
  docsnap map <url> [flags]

Returns bounded site-capture candidates without extracting or writing a corpus.

Flags:
  --prefer-markdown         probe source Markdown before the requested page
  -m, --max <count>         max URLs; default 50, max ${maxGeneratedCapturePages}
  --concurrency <n>         fetch concurrency
  ${timeoutFlagHelp}
  ${renderFlagHelp}
  --include <path-glob>     keep matching paths; repeatable
  --exclude <path-glob>     skip matching paths; repeatable
  --user-agent <value>      custom User-Agent`;

const refreshUsage = `Usage:
  docsnap refresh <corpus-dir> [flags]

Flags:
  -m, --max <count>         override prior page limit
  --concurrency <n>         fetch concurrency
  ${timeoutFlagHelp}
  ${renderFlagHelp}`;

type ParsedArgs =
	| { kind: "run"; run: CaptureOptions }
	| { kind: "read"; read: ReadOptions; json: boolean }
	| { kind: "map"; map: MapOptions }
	| { kind: "refresh"; refresh: RefreshOptions }
	| { kind: "help"; help: string }
	| { kind: "version"; version: true };

export function parseArgs(argv: string[]): ParsedArgs {
	if (argv[0] === "read") return parseReadArgs(argv.slice(1));
	if (argv[0] === "map") return parseMapArgs(argv.slice(1));
	if (argv[0] === "refresh") return parseRefreshArgs(argv.slice(1));
	if (argv.length === 0 || argv.includes("-h") || argv.includes("--help"))
		return { kind: "help", help: usage };
	if (argv.includes("-v") || argv.includes("--version"))
		return { kind: "version", version: true };

	const run: CaptureOptions = { url: "" };

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (!arg.startsWith("-") && !run.url) {
			run.url = arg;
			continue;
		}
		if (arg === "-o" || arg === "--out") {
			run.outDir = readValue(argv, ++i, arg);
		} else if (arg === "-m" || arg === "--max") {
			run.max = readInt(argv, ++i, arg);
		} else if (arg === "--concurrency") {
			run.concurrency = readInt(argv, ++i, arg);
		} else if (arg === "--timeout") {
			run.timeoutMs = readTimeoutMs(argv, ++i, arg);
		} else if (arg === "--include") {
			run.include = [...(run.include ?? []), readValue(argv, ++i, arg)];
		} else if (arg === "--exclude") {
			run.exclude = [...(run.exclude ?? []), readValue(argv, ++i, arg)];
		} else if (arg === "--clean") run.clean = true;
		else if (arg === "--render") run.render = true;
		else if (arg === "--prefer-markdown") run.preferMarkdown = true;
		else if (arg === "--page") run.page = true;
		else if (arg === "--site") run.site = true;
		else if (arg === "--user-agent") run.userAgent = readValue(argv, ++i, arg);
		else throw new InputError(`Unknown argument: ${arg}`);
	}

	if (!run.url)
		throw new InputError(
			"Missing URL",
			"Pass a public URL, for example: docsnap https://react.dev/reference",
		);
	if (run.page && run.site) throw new InputError("--page and --site conflict");
	if (run.page && (run.include?.length || run.exclude?.length))
		throw new InputError("--page cannot be combined with path filters");
	return { kind: "run", run };
}

function parseReadArgs(argv: string[]): ParsedArgs {
	if (argv.includes("-h") || argv.includes("--help"))
		return { kind: "help", help: readUsage };
	const read: ReadOptions = { url: "" };
	let json = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--json") json = true;
		else if (arg === "--section") read.section = readValue(argv, ++i, arg);
		else if (arg === "--fragment") read.fragment = readValue(argv, ++i, arg);
		else if (arg === "--timeout")
			read.timeoutMs = readTimeoutMs(argv, ++i, arg);
		else if (arg === "--user-agent") read.userAgent = readValue(argv, ++i, arg);
		else if (arg === "--render") read.render = true;
		else if (!arg.startsWith("-") && !read.url) read.url = arg;
		else throw new InputError(`Unknown read argument: ${arg}`);
	}
	if (!read.url)
		throw new InputError(
			"Missing URL",
			"Pass a public URL, for example: docsnap read https://react.dev/reference",
		);
	if (read.section !== undefined && read.fragment !== undefined)
		throw new InputError("--section and --fragment are mutually exclusive");
	return { kind: "read", read, json };
}

function parseMapArgs(argv: string[]): ParsedArgs {
	if (argv.includes("-h") || argv.includes("--help")) {
		return { kind: "help", help: mapUsage };
	}
	const config: MapOptions = { url: "" };
	const positional: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "-m" || arg === "--max") {
			config.max = readInt(argv, ++i, arg, maxGeneratedCapturePages);
		} else if (arg === "--concurrency")
			config.concurrency = readInt(argv, ++i, arg);
		else if (arg === "--timeout")
			config.timeoutMs = readTimeoutMs(argv, ++i, arg);
		else if (arg === "--include")
			config.include = [...(config.include ?? []), readValue(argv, ++i, arg)];
		else if (arg === "--exclude")
			config.exclude = [...(config.exclude ?? []), readValue(argv, ++i, arg)];
		else if (arg === "--render") config.render = true;
		else if (arg === "--prefer-markdown") config.preferMarkdown = true;
		else if (arg === "--user-agent")
			config.userAgent = readValue(argv, ++i, arg);
		else if (arg.startsWith("-"))
			throw new InputError(`Unknown map argument: ${arg}`);
		else positional.push(arg);
	}
	config.url = positional[0] ?? "";
	if (!config.url)
		throw new InputError(
			"Missing URL",
			"Pass a public URL, for example: docsnap map https://react.dev",
		);
	if (positional.length > 1)
		throw new InputError(`Unexpected map argument: ${positional[1]}`);
	return { kind: "map", map: config };
}

function parseRefreshArgs(argv: string[]): ParsedArgs {
	if (argv.includes("-h") || argv.includes("--help")) {
		return { kind: "help", help: refreshUsage };
	}
	const refresh: RefreshOptions = { outDir: "" };
	const positional: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "-m" || arg === "--max") refresh.max = readInt(argv, ++i, arg);
		else if (arg === "--concurrency")
			refresh.concurrency = readInt(argv, ++i, arg);
		else if (arg === "--timeout")
			refresh.timeoutMs = readTimeoutMs(argv, ++i, arg);
		else if (arg === "--render") refresh.render = true;
		else if (arg.startsWith("-"))
			throw new InputError(`Unknown refresh argument: ${arg}`);
		else positional.push(arg);
	}
	refresh.outDir = positional[0] ?? "";
	if (!refresh.outDir) {
		throw new InputError(
			"Missing corpus directory",
			"Pass a corpus directory, for example: docsnap refresh docsnap/react-dev-reference",
		);
	}
	if (positional.length > 1) {
		throw new InputError(`Unexpected refresh argument: ${positional[1]}`);
	}
	return { kind: "refresh", refresh };
}

function readValue(argv: string[], index: number, flag: string) {
	const value = argv[index];
	if (!value || value.startsWith("-"))
		throw new InputError(`${flag} requires a value`);
	return value;
}

function readTimeoutMs(argv: string[], index: number, flag: string) {
	const seconds = Number(readValue(argv, index, flag));
	if (!Number.isFinite(seconds) || seconds < 1 || seconds > 3600)
		throw new InputError(`${flag} requires a number of seconds from 1 to 3600`);
	return Math.round(seconds * 1000);
}

function readInt(argv: string[], index: number, flag: string, max?: number) {
	const value = Number(readValue(argv, index, flag));
	if (!Number.isInteger(value) || value < 1)
		throw new InputError(`${flag} requires a positive integer`);
	if (max !== undefined && value > max)
		throw new InputError(`${flag} must be ${max} or fewer`);
	return value;
}
