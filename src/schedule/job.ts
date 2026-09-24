import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { type ArchiveOptions, defaultArchive } from "../archive/archive.ts";
import { parseArgs, type ScheduleWhen } from "../command/args.ts";
import { InputError } from "../core/errors.ts";
import { shortHash } from "../core/hash.ts";
import { parseWith } from "../core/json.ts";
import { runCommand } from "../core/process.ts";
import { publicUrl, resolveCrawlSettings } from "../settings.ts";
import { isFormat } from "../write/formats.ts";
import { type CalendarEntry, calendarFor, cronFor } from "./calendar.ts";
import type { PlistDict } from "./plist.ts";

// What a scheduled archive runs, and when. The command is the job's
// ProgramArguments: bun, the DocSnap CLI, and its archive command.
export type ArchiveJob = {
	url: string;
	repo: string;
	// The calendar as one cron expression, when one yields exactly it.
	cron?: string;
	calendar: CalendarEntry[];
	command: [bun: string, cli: string, ...archive: string[]];
};

// The archive options a job can carry: those its command line expresses.
export type ScheduledArchiveOptions = Pick<
	ArchiveOptions,
	| "repo"
	| "formats"
	| "max"
	| "include"
	| "exclude"
	| "concurrency"
	| "render"
	| "preferMarkdown"
	| "ocr"
	| "timeoutMs"
	| "maxBytes"
	| "userAgent"
>;

// The job that archives url at these times, the id it takes unless the
// schedule is named, and what could break it. Options every run would
// reject fail now instead.
export function archiveJob(
	url: string,
	when: ScheduleWhen,
	options: ScheduledArchiveOptions,
): { job: ArchiveJob; id: string; warnings: string[] } {
	const calendar = calendarFor(when);
	const seed = publicUrl(url);
	resolveCrawlSettings(seed, options);
	const repo = resolve(options.repo ?? defaultArchive);
	const flags = archiveFlags(options);
	const archive = ["archive", seed, "--repo", repo, ...flags];
	// The job runs the CLI, so its arguments must be ones the CLI accepts
	// as an archive, not as a request for help.
	if (parseArgs(archive).command !== "archive")
		throw new InputError(
			`The scheduled command would not archive: ${archive.join(" ")}`,
		);
	const command: ArchiveJob["command"] = [bunPath(), cliEntry(), ...archive];
	const cron = cronFor(calendar);
	return {
		job: { url: seed, repo, ...(cron ? { cron } : {}), calendar, command },
		id: defaultId(seed, repo, flags),
		warnings: transientWarnings(command),
	};
}

// The launchd property list that runs the job under label, logging to log.
export function jobPlist(
	job: ArchiveJob,
	label: string,
	log: string,
): PlistDict {
	return {
		Label: label,
		ProgramArguments: job.command,
		StartCalendarInterval: job.calendar,
		// launchd loads the job at every login; it runs only at its times.
		RunAtLoad: false,
		// launchd throttles the CPU and I/O of background jobs.
		ProcessType: "Background",
		LowPriorityIO: true,
		EnvironmentVariables: { PATH: jobPath(job.command[0]) },
		StandardOutPath: log,
		StandardErrorPath: log,
	};
}

// The script bun runs for the CLI, which a job starts by path: beside this
// module once bundled into dist/, and in src/cli/ in a checkout.
function cliEntry() {
	const entry = [
		new URL("./entry.ts", import.meta.url),
		new URL("../cli/entry.ts", import.meta.url),
	]
		.map((url) => fileURLToPath(url))
		.find((path) => existsSync(path));
	if (!entry)
		throw new Error("Cannot find the DocSnap CLI to run on a schedule");
	return entry;
}

// A readable slug of the URL, and a hash that tells apart archives of the
// same URL into other repositories or with other flags.
function defaultId(seed: string, repo: string, flags: string[]) {
	const { host, pathname } = new URL(seed);
	const slug = `${host}${pathname}`
		.toLowerCase()
		.replace(/[^a-z0-9.]+/g, "-")
		.slice(0, 40)
		.replace(/^[-.]+|[-.]+$/g, "");
	return `${slug}-${shortHash(JSON.stringify([seed, repo, flags]))}`;
}

// The archive flags that reproduce these options on the job's command line.
function archiveFlags(options: ScheduledArchiveOptions): string[] {
	const flags: string[] = [];
	if (options.formats?.length) {
		const unknown = options.formats.find((format) => !isFormat(format));
		if (unknown) throw new InputError(`Unknown format: ${unknown}`);
		flags.push("--format", options.formats.join(","));
	}
	if (options.max !== undefined) flags.push("--max", String(options.max));
	for (const glob of options.include ?? []) flags.push("--include", glob);
	for (const glob of options.exclude ?? []) flags.push("--exclude", glob);
	if (options.concurrency !== undefined)
		flags.push("--concurrency", String(options.concurrency));
	if (options.render !== undefined) flags.push("--render", options.render);
	if (options.preferMarkdown) flags.push("--prefer-markdown");
	if (options.ocr === false) flags.push("--no-ocr");
	if (options.timeoutMs !== undefined)
		flags.push("--timeout", String(options.timeoutMs / 1000));
	if (options.maxBytes !== undefined)
		flags.push("--max-size", String(options.maxBytes / 1024 / 1024));
	if (options.userAgent !== undefined)
		flags.push("--user-agent", options.userAgent);
	return flags;
}

// The bun that runs the job. process.execPath resolves symlinks, so for a
// Homebrew bun it names a versioned Cellar path that upgrades delete; the
// PATH entry for the same binary stays put.
function bunPath() {
	const onPath = Bun.which("bun");
	return onPath && realpathSync(onPath) === realpathSync(process.execPath)
		? onPath
		: process.execPath;
}

// launchd starts jobs with PATH=/usr/bin:/bin:/usr/sbin:/sbin; the archive
// needs the git and bun this command found.
function jobPath(bun: string) {
	const git = Bun.which("git");
	const dirs = [
		dirname(bun),
		...(git ? [dirname(git)] : []),
		"/usr/bin",
		"/bin",
		"/usr/sbin",
		"/sbin",
	];
	return [...new Set(dirs)].join(":");
}

// bunx runs packages from the temporary directory, which macOS cleans.
function transientWarnings(command: string[]) {
	const temporary = [tmpdir(), realpathSync(tmpdir())].map((dir) => dir + sep);
	return command
		.slice(0, 2)
		.some((path) => temporary.some((dir) => path.startsWith(dir)))
		? [
				"DocSnap is running from a temporary directory (bunx?) that macOS cleans, which would break this schedule. Install it with bun add -g docsnap and add the schedule again.",
			]
		: [];
}

const calendarEntry = z.object({
	Month: z.number().int().exactOptional(),
	Day: z.number().int().exactOptional(),
	Weekday: z.number().int().exactOptional(),
	Hour: z.number().int().exactOptional(),
	Minute: z.number().int().exactOptional(),
}) satisfies z.ZodType<CalendarEntry>;
const jobFile = z.object({
	Label: z.string(),
	ProgramArguments: z.tuple([z.string(), z.string()], z.string()),
	StartCalendarInterval: z.union([calendarEntry, z.array(calendarEntry)]),
	StandardOutPath: z.string(),
});

// A job's plist, read through plutil, which parses every plist format: the
// job, and the label and log launchd knows it by.
export async function readJob(
	plist: string,
): Promise<ArchiveJob & { label: string; log: string }> {
	const converted = await runCommand([
		"/usr/bin/plutil",
		"-convert",
		"json",
		"-o",
		"-",
		plist,
	]);
	if (converted.code !== 0)
		throw new Error(
			converted.stderr.trim() || `plutil exited ${converted.code}`,
		);
	const job = parseWith(jobFile, JSON.parse(converted.stdout));
	if (!job) throw new Error("It is not a DocSnap archive job.");
	const args = parseArgs(job.ProgramArguments.slice(2));
	if (args.command !== "archive")
		throw new Error("It does not run docsnap archive.");
	const { url } = args;
	const { repo } = args.options;
	const calendar = [job.StartCalendarInterval].flat();
	const cron = cronFor(calendar);
	return {
		label: job.Label,
		url,
		// launchd runs jobs in /.
		repo: repo === undefined ? defaultArchive : resolve("/", repo),
		...(cron ? { cron } : {}),
		calendar,
		command: job.ProgramArguments,
		log: job.StandardOutPath,
	};
}
