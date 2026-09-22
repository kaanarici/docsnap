import { join } from "node:path";
import packageJson from "../package.json";
import { maxGeneratedCapturePages } from "./core/config.ts";
import { InputError } from "./core/input-error.ts";
import type { ReadOptions } from "./core/read.ts";
import { failureCanRetry, type RunSummary } from "./core/types.ts";
import type {
	CaptureOptions,
	CaptureResult,
	MapOptions,
	RefreshOptions,
} from "./index.ts";
import { runFiles } from "./output/files.ts";

const timeoutHelp =
	"--timeout <seconds>       idle timeout per request; default 10, large bodies get more";
const renderHelp =
	"--render                  let local Chrome load app shells no other path could read";

const usage = {
	capture: `Usage:
  docsnap <url> [flags]
  docsnap capture <url> [flags]
  docsnap read <url> [flags]
  docsnap map <url> [flags]
  docsnap refresh <corpus-dir> [flags]

Flags:
  -o, --out <dir>           output dir
  -m, --max <count>         max pages; default 50
  --concurrency <n>         fetch concurrency
  ${timeoutHelp}
  ${renderHelp}
  --clean                   remove output dir before writing
  --prefer-markdown         probe source Markdown before the requested page
  --page                    capture only the supplied page
  --site                    force site discovery for a specific page URL
  --include <path-glob>     keep matching paths; repeatable
  --exclude <path-glob>     skip matching paths; repeatable
  --user-agent <value>      custom User-Agent
  -v, --version             show version
  -h, --help                show help

Run "docsnap read --help", "docsnap map --help", or "docsnap refresh --help" for subcommand flags.`,
	read: `Usage:
  docsnap read <url> [flags]

Returns Markdown on stdout without saving a corpus. Source and warnings go to stderr.

Flags:
  --json                    return content, source metadata, sections, links, and images as JSON
  --section <id>            read one heading and its subsections; IDs appear in --json
  --fragment <id>           read an exact HTML definition, list item, heading, or section
  ${timeoutHelp}
  ${renderHelp}
  --user-agent <value>      custom User-Agent`,
	map: `Usage:
  docsnap map <url> [flags]

Returns bounded site-capture candidates without extracting or writing a corpus.

Flags:
  --prefer-markdown         probe source Markdown before the requested page
  -m, --max <count>         max URLs; default 50, max ${maxGeneratedCapturePages}
  --concurrency <n>         fetch concurrency
  ${timeoutHelp}
  ${renderHelp}
  --include <path-glob>     keep matching paths; repeatable
  --exclude <path-glob>     skip matching paths; repeatable
  --user-agent <value>      custom User-Agent`,
	refresh: `Usage:
  docsnap refresh <corpus-dir> [flags]

Flags:
  -m, --max <count>         override prior page limit
  --concurrency <n>         fetch concurrency
  ${timeoutHelp}
  ${renderHelp}`,
};

type Command = keyof typeof usage;
type Flag = { key: string; kind: "text" | "list" | "count" | "seconds" | "on" };
const flag = (key: string, kind: Flag["kind"] = "on"): Flag => ({ key, kind });
const max = flag("max", "count");
const limits = {
	"-m": max,
	"--max": max,
	"--concurrency": flag("concurrency", "count"),
	"--timeout": flag("timeoutMs", "seconds"),
	"--render": flag("render"),
};
const userAgent = { "--user-agent": flag("userAgent", "text") };
const discovery = {
	...limits,
	...userAgent,
	"--prefer-markdown": flag("preferMarkdown"),
	"--include": flag("include", "list"),
	"--exclude": flag("exclude", "list"),
};
const out = flag("outDir", "text");
const flags: Record<Command, Record<string, Flag>> = {
	capture: {
		...discovery,
		"-o": out,
		"--out": out,
		"--clean": flag("clean"),
		"--page": flag("page"),
		"--site": flag("site"),
	},
	read: {
		...userAgent,
		"--timeout": limits["--timeout"],
		"--render": limits["--render"],
		"--json": flag("json"),
		"--section": flag("section", "text"),
		"--fragment": flag("fragment", "text"),
	},
	map: discovery,
	refresh: limits,
};

export type ParsedArgs =
	| { command: "help"; usage: string }
	| { command: "version" }
	| { command: "capture"; options: CaptureOptions }
	| { command: "read"; options: ReadOptions; json: boolean }
	| { command: "map"; options: MapOptions }
	| { command: "refresh"; options: RefreshOptions };

export function parseArgs(argv: string[]): ParsedArgs {
	const named = (["capture", "read", "map", "refresh"] as const).find(
		(command) => command === argv[0],
	);
	const command = named ?? "capture";
	const args = named ? argv.slice(1) : argv;
	if (
		args.includes("-h") ||
		args.includes("--help") ||
		(command === "capture" && args.length === 0)
	)
		return { command: "help", usage: usage[command] };
	if (
		command === "capture" &&
		(args.includes("-v") || args.includes("--version"))
	)
		return { command: "version" };

	const label = command === "capture" ? "" : `${command} `;
	const options: Record<string, unknown> = {};
	let positional: string | undefined;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		const spec = flags[command][arg];
		if (!spec) {
			if (arg.startsWith("-") || positional !== undefined)
				throw new InputError(`Unknown ${label}argument: ${arg}`);
			positional = arg;
			continue;
		}
		if (spec.kind === "on") {
			options[spec.key] = true;
			continue;
		}
		const value = args[++index];
		if (!value || value.startsWith("-"))
			throw new InputError(`${arg} requires a value`);
		options[spec.key] =
			spec.kind === "text"
				? value
				: spec.kind === "list"
					? [...((options[spec.key] as string[]) ?? []), value]
					: spec.kind === "seconds"
						? seconds(arg, value)
						: count(arg, value, spec === max);
	}

	if (!positional)
		throw command === "refresh"
			? new InputError(
					"Missing corpus directory",
					"Pass a corpus directory, for example: docsnap refresh docsnap/react-dev-reference",
				)
			: new InputError(
					"Missing URL",
					`Pass a public URL, for example: docsnap ${label}${command === "map" ? "https://react.dev" : "https://react.dev/reference"}`,
				);
	if (command === "refresh")
		return { command, options: { ...options, outDir: positional } };
	const url = { ...options, url: positional };
	if (command === "read") {
		const { json, ...read } = url as ReadOptions & { json?: boolean };
		if (read.section !== undefined && read.fragment !== undefined)
			throw new InputError("--section and --fragment are mutually exclusive");
		return { command, options: read, json: json === true };
	}
	if (command === "map") return { command, options: url as MapOptions };
	const run = url as CaptureOptions;
	if (run.page && run.site) throw new InputError("--page and --site conflict");
	if (run.page && (run.include || run.exclude))
		throw new InputError("--page cannot be combined with path filters");
	return { command, options: run };
}

function seconds(flag: string, value: string) {
	const seconds = Number(value);
	if (!Number.isFinite(seconds) || seconds < 1 || seconds > 3600)
		throw new InputError(`${flag} requires a number of seconds from 1 to 3600`);
	return Math.round(seconds * 1000);
}

function count(flag: string, value: string, bounded: boolean) {
	const count = Number(value);
	if (!Number.isInteger(count) || count < 1)
		throw new InputError(`${flag} requires a positive integer`);
	if (bounded && count > maxGeneratedCapturePages)
		throw new InputError(
			`${flag} must be ${maxGeneratedCapturePages} or fewer`,
		);
	return count;
}

type Failure = { code: string; retryable: boolean; details?: unknown };

// Every command but a successful read prints one JSON envelope: results on
// stdout, failures on stderr with a nonzero exit.
function respond(
	outcome: { message: string; next: string; warnings?: string[] },
	result: { data: unknown } | { error: Failure },
) {
	const { message, next, warnings = [] } = outcome;
	if ("data" in result) {
		const { data } = result;
		write({ ok: true, message, next, data, error: null, warnings });
		return;
	}
	write({
		ok: false,
		message,
		next,
		data: null,
		error: result.error,
		warnings,
	});
	process.exitCode ||= 1;
}

function write(value: object) {
	const stream =
		"ok" in value && value.ok === false ? process.stderr : process.stdout;
	stream.write(`${JSON.stringify(value)}\n`);
}

export async function runCli(argv: string[]): Promise<void> {
	process.stdout.on("error", (error) => {
		if ("code" in error && error.code === "EPIPE") process.exit(0);
		throw error;
	});
	const cancellation = new AbortController();
	const signal = cancellation.signal;
	const onSignal = (name: NodeJS.Signals) => {
		process.exitCode = name === "SIGINT" ? 130 : 143;
		cancellation.abort(new Error(`Capture cancelled by ${name}.`));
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
							"DocSnap turns public web pages into local Markdown for coding agents.",
						next: "Run docsnap with a public URL. Use map to inspect candidates or refresh to update an existing corpus.",
					},
					{ data: helpData(parsed.usage) },
				);
			case "version":
				return respond(
					{
						message: `DocSnap ${packageJson.version}.`,
						next: "Run docsnap with a public URL to capture Markdown.",
					},
					{ data: { version: packageJson.version } },
				);
			case "read":
				return await runRead(parsed.options, parsed.json, signal);
			case "map": {
				const { map } = await import("./index.ts");
				const { ok, message, next, warnings, error, ...data } = await map({
					...parsed.options,
					signal,
				});
				signal.throwIfAborted();
				return respond(
					ok ? { message, next, warnings } : { message, next },
					ok
						? { data }
						: {
								error: {
									code: error?.code ?? "MAP_FAILED",
									retryable: error?.retryable ?? false,
									details: data,
								},
							},
				);
			}
			default: {
				const { capture, refresh } = await import("./index.ts");
				const result =
					parsed.command === "refresh"
						? await refresh({ ...parsed.options, signal })
						: await capture({ ...parsed.options, signal });
				signal.throwIfAborted();
				return respondCapture(result);
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (signal.aborted)
			return respond(
				{
					message,
					next: "Retry the capture if it was interrupted before completion.",
				},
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

// Text reads print Markdown on stdout and one line of source metadata on
// stderr; --json prints the ReadResult itself.
async function runRead(
	options: ReadOptions,
	json: boolean,
	signal: AbortSignal,
) {
	const { readPage } = await import("./core/read.ts");
	const result = await readPage({ ...options, signal });
	signal.throwIfAborted();
	if (json) {
		write(result);
		if (!result.ok) process.exitCode = 1;
		return;
	}
	if (!result.ok)
		return respond(
			{
				message: result.error,
				next:
					result.failureKind === "app_shell" && !options.render
						? "Retry with --render to let local Chrome load the page."
						: "Inspect the source URL and reported failure.",
			},
			{
				error: {
					code:
						result.status === 429
							? "RATE_LIMITED"
							: result.failureKind.toUpperCase(),
					retryable:
						result.status === 429 || failureCanRetry(result.failureKind),
					details: result,
				},
			},
		);
	process.stderr.write(
		`${JSON.stringify({ contentTrust: result.contentTrust, sourceUrl: result.sourceUrl ?? result.finalUrl, warnings: result.qualityReasons, ...(result.selection ? { selection: result.selection } : {}) })}\n`,
	);
	process.stdout.write(`${result.markdown}\n`);
}

function respondCapture(result: CaptureResult) {
	const data = captureData(result.summary);
	respond(
		result,
		result.ok
			? { data }
			: {
					error: {
						code: result.error?.code ?? "CAPTURE_FAILED",
						retryable: result.error?.retryable ?? false,
						details: data,
					},
				},
	);
}

function captureData(summary: RunSummary) {
	const refresh = summary.refresh?.enabled ? summary.refresh : undefined;
	return {
		seedUrl: summary.seedUrl,
		outputDir: summary.outDir,
		contentTrust: summary.contentTrust,
		written: summary.written,
		failed: summary.failed,
		lowQuality: summary.lowQuality,
		qualityWarnings: summary.qualityWarnings || undefined,
		maxReached: summary.maxReached,
		discoveryTruncated: summary.discoveryTruncated || undefined,
		stopReason: summary.stopReason,
		retryAt: summary.retryAt,
		byFailureKind:
			Object.keys(summary.byFailureKind).length > 0
				? summary.byFailureKind
				: undefined,
		errors: summary.errors.length ? summary.errors : undefined,
		errorsOmitted: summary.errorsOmitted,
		changes: refresh && {
			new: refresh.new,
			changed: refresh.changed,
			unchanged: refresh.unchanged,
			removed: refresh.removed,
			pages: refresh.changedPages.map((page) => ({
				change: page.change,
				path: page.outputPath ?? page.previousOutputPath,
			})),
		},
		paths: {
			summary: join(summary.outDir, runFiles.summary),
			manifest: join(summary.outDir, runFiles.manifest),
		},
	};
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
			command("read", "Read one page without saving a corpus.", []),
			command("capture", "Capture one page or a site.", ["local corpus"]),
			command(
				"map",
				"Discover capture candidates without writing a corpus.",
				[],
			),
			command("refresh", "Recapture an existing corpus from its stored URL.", [
				"local corpus",
			]),
		],
		details,
	};
}
