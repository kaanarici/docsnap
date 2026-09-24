import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type ArchiveRun, lastRun } from "../archive/archive.ts";
import type { ScheduleWhen } from "../command/args.ts";
import { errorMessage, InputError, isNotFound } from "../core/errors.ts";
import { exists } from "../core/fs-safety.ts";
import { type CommandResult, runCommand } from "../core/process.ts";
import {
	type ArchiveJob,
	archiveJob,
	jobPlist,
	readJob,
	type ScheduledArchiveOptions,
} from "./job.ts";
import { plistXml } from "./plist.ts";

// Labels and plist names of DocSnap jobs: dev.docsnap.<id>.
const labelPrefix = "dev.docsnap.";

export type { CommandResult };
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

export type ScheduleOptions = ScheduledArchiveOptions &
	LaunchdOptions & {
		// The job id. By default a slug of the URL and a hash of the URL,
		// repository, and flags, so adding the same archive again replaces
		// its schedule.
		name?: string;
	};

// A scheduled archive as launchd runs it: the job, and where launchd and
// its log keep it.
export type ScheduledArchive = ArchiveJob & ScheduleRef;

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
	const { job, id, warnings } = archiveJob(url, when, options);
	const ref = locate(
		options.name === undefined ? id : scheduleId(options.name),
		options,
	);
	return {
		...ref,
		...job,
		plistXml: plistXml(jobPlist(job, ref.label, ref.log)),
		warnings,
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
			job = { id, plist, ...(await readJob(plist)) };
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
			((args: string[]) => runCommand(["/bin/launchctl", ...args])),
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

function notScheduled(id: string) {
	return new InputError(
		`No DocSnap schedule ${id}`,
		"Run docsnap schedule list to see schedule ids.",
	);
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
