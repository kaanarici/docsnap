import { realpathSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
	type ArchiveOptions,
	type ArchiveRun,
	defaultArchive,
	lastRun,
} from "../archive/archive.ts";
import { errorMessage, InputError, isNotFound } from "../core/errors.ts";
import { shortHash } from "../core/hash.ts";
import { parseWith } from "../core/json.ts";
import { publicUrl, resolveCrawlSettings } from "../settings.ts";
import { isFormat } from "../write/formats.ts";
import { parseArgs } from "./args.ts";
import {
	type CalendarEntry,
	calendarFor,
	cronFor,
	type ScheduleWhen,
} from "./calendar.ts";

// The script bun runs for the CLI, from source or from dist; a job starts
// it by path. Scheduling installs the CLI, so it lives beside it.
const cliEntry = fileURLToPath(new URL("./entry.ts", import.meta.url));

// Labels and plist names of DocSnap jobs: dev.docsnap.<id>.
const labelPrefix = "dev.docsnap.";

export type CommandResult = { code: number; stdout: string; stderr: string };
export type Launchctl = (args: string[]) => Promise<CommandResult>;

// Where jobs live and how launchd is reached. Tests pass temporary
// directories and a fake launchctl, so nothing reaches the real launchd.
export type LaunchdOptions = {
	// Default ~/Library/LaunchAgents, which launchd loads at every login.
	launchAgentsDir?: string;
	// Default ~/Library/Logs/docsnap.
	logDir?: string;
	launchctl?: Launchctl;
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

export type ScheduleOptions = ScheduledArchiveOptions &
	LaunchdOptions & {
		// The job id. By default a slug of the URL and a hash of the URL,
		// repository, and flags, so adding the same archive again replaces
		// its schedule.
		name?: string;
	};

// A scheduled archive as launchd runs it.
export type ScheduledArchive = {
	id: string;
	label: string;
	url: string;
	repo: string;
	// The calendar as one cron expression, when one yields exactly it.
	cron?: string;
	calendar: CalendarEntry[];
	// The job's ProgramArguments: bun, the DocSnap CLI, and its archive
	// command.
	command: string[];
	plist: string;
	log: string;
};

export type SchedulePlan = ScheduledArchive & {
	plistXml: string;
	warnings: string[];
};

export type ScheduleStatus = ScheduledArchive & {
	loaded: boolean;
	lastRun?: ArchiveRun;
};

export type ScheduleList = {
	schedules: ScheduleStatus[];
	// DocSnap plists that could not be read; remove deletes them.
	unreadable: Array<{ id: string; plist: string; error: string }>;
};

export type ScheduleRef = {
	id: string;
	label: string;
	plist: string;
	log: string;
};

// The job that adding this schedule installs, without touching launchd or
// the disk.
export function planSchedule(
	url: string,
	when: ScheduleWhen,
	options: ScheduleOptions = {},
): SchedulePlan {
	requireLaunchd();
	const calendar = calendarFor(when);
	const seed = publicUrl(url);
	// Options every run would reject fail now instead.
	resolveCrawlSettings(seed, options);
	const repo = resolve(options.repo ?? defaultArchive);
	const flags = archiveFlags(options);
	const bun = bunPath();
	const command = [bun, cliEntry, "archive", seed, "--repo", repo, ...flags];
	// The job runs the CLI, so its arguments must be ones the CLI accepts
	// as an archive, not as a request for help.
	if (parseArgs(command.slice(2)).command !== "archive")
		throw new InputError(
			`The scheduled command would not archive: ${command.slice(2).join(" ")}`,
		);
	const ref = locate(
		options.name === undefined
			? defaultId(seed, repo, flags)
			: scheduleId(options.name),
		options,
	);
	const cron = cronFor(calendar);
	const job: ScheduledArchive = {
		id: ref.id,
		label: ref.label,
		url: seed,
		repo,
		...(cron ? { cron } : {}),
		calendar,
		command,
		plist: ref.plist,
		log: ref.log,
	};
	return {
		...job,
		plistXml: plistXml(jobPlist(job, bun)),
		warnings: transientWarnings(command),
	};
}

// Writes the job's plist and loads it into launchd, replacing a job with the
// same id.
export async function addSchedule(
	url: string,
	when: ScheduleWhen,
	options: ScheduleOptions = {},
): Promise<SchedulePlan & { replaced: boolean }> {
	const plan = planSchedule(url, when, options);
	const domain = requireLaunchd();
	const { launchctl } = launchd(options);
	const service = `${domain}/${plan.label}`;
	await mkdir(dirname(plan.plist), { recursive: true });
	// launchd creates the log file but not its directory.
	await mkdir(dirname(plan.log), { recursive: true });
	// A label disabled with launchctl disable stays disabled through bootout,
	// and bootstrap refuses it; adding the schedule asks for it to run.
	await succeed(launchctl, ["enable", service]);
	const loaded = await isLoaded(launchctl, service);
	const replaced = loaded || (await exists(plan.plist));
	if (loaded) await bootout(launchctl, service);
	const partial = `${plan.plist}.${process.pid}.tmp`;
	await writeFile(partial, plan.plistXml, { mode: 0o644 });
	await rename(partial, plan.plist);
	const bootstrap = await launchctl(["bootstrap", domain, plan.plist]);
	if (bootstrap.code !== 0) {
		// A plist left behind would load at the next login.
		await rm(plan.plist, { force: true });
		throw new Error(
			`launchctl bootstrap ${domain} ${plan.plist} failed: ${output(bootstrap)}${replaced ? ". The schedule it replaced is gone too." : ""}`,
		);
	}
	return { ...plan, replaced };
}

// The DocSnap jobs in the LaunchAgents directory, whether launchd has them
// loaded, and each one's last logged archive run.
export async function listSchedules(
	options: LaunchdOptions = {},
): Promise<ScheduleList> {
	const domain = requireLaunchd();
	const { launchAgentsDir, launchctl } = launchd(options);
	const list: ScheduleList = { schedules: [], unreadable: [] };
	let names: string[];
	try {
		names = await readdir(launchAgentsDir);
	} catch (error) {
		if (isNotFound(error)) return list;
		throw error;
	}
	for (const name of names.sort()) {
		if (!name.startsWith(labelPrefix) || !name.endsWith(".plist")) continue;
		const id = name.slice(labelPrefix.length, -".plist".length);
		const plist = join(launchAgentsDir, name);
		let job: ScheduledArchive;
		try {
			job = await readJob(id, plist);
		} catch (error) {
			list.unreadable.push({ id, plist, error: errorMessage(error) });
			continue;
		}
		const run = await lastRun(job.repo, job.url);
		list.schedules.push({
			...job,
			loaded: await isLoaded(launchctl, `${domain}/${job.label}`),
			...(run ? { lastRun: run } : {}),
		});
	}
	return list;
}

// Unloads the job and deletes its plist. The archive and the log stay.
export async function removeSchedule(
	id: string,
	options: LaunchdOptions = {},
): Promise<ScheduleRef> {
	const domain = requireLaunchd();
	const ref = locate(scheduleId(id), options);
	const { launchctl } = launchd(options);
	const service = `${domain}/${ref.label}`;
	const loaded = await isLoaded(launchctl, service);
	if (!loaded && !(await exists(ref.plist))) throw notScheduled(ref.id);
	if (loaded) await bootout(launchctl, service);
	await rm(ref.plist, { force: true });
	return ref;
}

// Starts the job now, whatever its calendar says, restarting a run in
// progress. Its output goes to its log.
export async function runScheduleNow(
	id: string,
	options: LaunchdOptions = {},
): Promise<ScheduleRef> {
	const domain = requireLaunchd();
	const ref = locate(scheduleId(id), options);
	const { launchctl } = launchd(options);
	const service = `${domain}/${ref.label}`;
	if (!(await isLoaded(launchctl, service))) {
		if (!(await exists(ref.plist))) throw notScheduled(ref.id);
		throw new InputError(
			`Schedule ${ref.id} is not loaded in launchd`,
			`Load it with launchctl bootstrap ${domain} ${ref.plist}, or add the schedule again.`,
		);
	}
	await succeed(launchctl, ["kickstart", "-k", service]);
	return ref;
}

// Scheduling installs a launchd agent in the logged-in user's session, the
// launchd domain it returns. Other systems have their own schedulers, which
// can run docsnap archive directly.
function requireLaunchd(): string {
	const uid = process.getuid?.();
	if (process.platform !== "darwin" || uid === undefined)
		throw new InputError(
			"docsnap schedule supports macOS launchd only.",
			"Run docsnap archive <url> from cron or a systemd timer instead.",
			"UNSUPPORTED_PLATFORM",
		);
	return `gui/${uid}`;
}

function launchd(options: LaunchdOptions) {
	return {
		launchAgentsDir:
			options.launchAgentsDir ?? join(homedir(), "Library", "LaunchAgents"),
		logDir: options.logDir ?? join(homedir(), "Library", "Logs", "docsnap"),
		launchctl:
			options.launchctl ??
			((args: string[]) => spawnText(["/bin/launchctl", ...args])),
	};
}

function locate(id: string, options: LaunchdOptions): ScheduleRef {
	const { launchAgentsDir, logDir } = launchd(options);
	const label = labelPrefix + id;
	return {
		id,
		label,
		plist: join(launchAgentsDir, `${label}.plist`),
		log: join(logDir, `${id}.log`),
	};
}

// Ids name the job's label, plist, and log, so they stay plain.
function scheduleId(name: string) {
	const id = name.toLowerCase();
	if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id))
		throw new InputError(
			`Invalid schedule id: ${name}`,
			"Use up to 64 letters, digits, dots, dashes, and underscores, starting with a letter or digit.",
		);
	return id;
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

function notScheduled(id: string) {
	return new InputError(
		`No DocSnap schedule ${id}`,
		"Run docsnap schedule list to see schedule ids.",
	);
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
	if (options.render !== undefined)
		flags.push(
			"--render",
			options.render === true
				? "always"
				: options.render === false
					? "never"
					: options.render,
		);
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

function jobPlist(job: ScheduledArchive, bun: string): PlistDict {
	return {
		Label: job.label,
		ProgramArguments: job.command,
		StartCalendarInterval: job.calendar,
		// launchd loads the job at every login; it runs only at its times.
		RunAtLoad: false,
		// launchd throttles the CPU and I/O of background jobs.
		ProcessType: "Background",
		LowPriorityIO: true,
		EnvironmentVariables: { PATH: jobPath(bun) },
		StandardOutPath: job.log,
		StandardErrorPath: job.log,
	};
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
	ProgramArguments: z.array(z.string()),
	StartCalendarInterval: z.union([calendarEntry, z.array(calendarEntry)]),
	StandardOutPath: z.string(),
});

// A job's plist, read through plutil, which parses every plist format.
async function readJob(id: string, plist: string): Promise<ScheduledArchive> {
	const converted = await spawnText([
		"/usr/bin/plutil",
		"-convert",
		"json",
		"-o",
		"-",
		plist,
	]);
	if (converted.code !== 0) throw new Error(output(converted));
	const job = parseWith(jobFile, JSON.parse(converted.stdout));
	if (!job) throw new Error("It is not a DocSnap archive job.");
	const args = parseArgs(job.ProgramArguments.slice(2));
	if (args.command !== "archive")
		throw new Error("It does not run docsnap archive.");
	const { repo } = args.options;
	const calendar = [job.StartCalendarInterval].flat();
	const cron = cronFor(calendar);
	return {
		id,
		label: job.Label,
		url: args.url,
		// launchd runs jobs in /.
		repo: repo === undefined ? defaultArchive : resolve("/", repo),
		...(cron ? { cron } : {}),
		calendar,
		command: job.ProgramArguments,
		plist,
		log: job.StandardOutPath,
	};
}

async function isLoaded(launchctl: Launchctl, service: string) {
	return (await launchctl(["print", service])).code === 0;
}

// bootout can return while launchd is still stopping the job (EINPROGRESS),
// and loading the label again before it is gone fails.
async function bootout(launchctl: Launchctl, service: string) {
	const result = await launchctl(["bootout", service]);
	const inProgress = 36;
	for (let waited = 0; await isLoaded(launchctl, service); waited += 100) {
		if ((result.code !== 0 && result.code !== inProgress) || waited >= 10_000)
			throw new Error(`launchctl bootout ${service} failed: ${output(result)}`);
		await Bun.sleep(100);
	}
}

async function succeed(launchctl: Launchctl, args: string[]) {
	const result = await launchctl(args);
	if (result.code !== 0)
		throw new Error(`launchctl ${args.join(" ")} failed: ${output(result)}`);
}

const output = (result: CommandResult) =>
	result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;

async function spawnText(argv: string[]): Promise<CommandResult> {
	const child = Bun.spawn(argv, {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, stdout, stderr };
}

async function exists(path: string) {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (isNotFound(error)) return false;
		throw error;
	}
}

type PlistValue = string | number | boolean | PlistValue[] | PlistDict;
type PlistDict = { [key: string]: PlistValue };

// An XML property list of strings, integers, booleans, arrays, and
// dictionaries: all a launchd job needs.
function plistXml(root: PlistDict) {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${plistValue(root, "")}
</plist>
`;
}

function plistValue(value: PlistValue, indent: string): string {
	if (typeof value === "string")
		return `${indent}<string>${xmlText(value)}</string>`;
	if (typeof value === "number") return `${indent}<integer>${value}</integer>`;
	if (typeof value === "boolean") return `${indent}<${value}/>`;
	const inner = `${indent}\t`;
	if (Array.isArray(value))
		return [
			`${indent}<array>`,
			...value.map((item) => plistValue(item, inner)),
			`${indent}</array>`,
		].join("\n");
	return [
		`${indent}<dict>`,
		...Object.entries(value).flatMap(([key, item]) => [
			`${inner}<key>${xmlText(key)}</key>`,
			plistValue(item, inner),
		]),
		`${indent}</dict>`,
	].join("\n");
}

function xmlText(text: string) {
	// XML 1.0 cannot carry these control characters, even escaped.
	for (const character of text) {
		const code = character.charCodeAt(0);
		if (code < 32 && code !== 9 && code !== 10 && code !== 13)
			throw new InputError(
				`Cannot write ${JSON.stringify(text)} into a launchd plist`,
			);
	}
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}
