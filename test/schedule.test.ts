import { expect, onTestFinished, test } from "bun:test";
import { realpathSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, type ScheduleWhen } from "../src/command/args.ts";
import { InputError } from "../src/core/errors.ts";
import {
	calendarFor,
	cronFor,
	maxCalendarEntries,
} from "../src/schedule/calendar.ts";
import {
	addSchedule,
	type CommandResult,
	type Launchctl,
	listSchedules,
	planSchedule,
	removeSchedule,
	runScheduleNow,
} from "../src/schedule/launchd.ts";

const macOS = process.platform === "darwin";
const entry = fileURLToPath(new URL("../src/cli/entry.ts", import.meta.url));
const url = "https://docs.example.com/guide";
const domain = `gui/${process.getuid?.()}`;

// Stands in for launchctl and tracks which labels are loaded, so no test
// reaches the real launchd. A verb in `results` returns that result instead.
function fakeLaunchctl() {
	const loaded = new Set<string>();
	const calls: string[][] = [];
	const results: Record<string, CommandResult> = {};
	const ok = { code: 0, stdout: "", stderr: "" };
	const missing = { code: 113, stdout: "", stderr: "Could not find service" };
	const launchctl: Launchctl = async (args) => {
		calls.push(args);
		const [verb = "", ...rest] = args;
		const result = results[verb];
		if (result) return result;
		const target = rest.at(-1) ?? "";
		switch (verb) {
			case "print":
			case "kickstart":
				return loaded.has(target) ? ok : missing;
			case "enable":
				return ok;
			case "bootstrap":
				loaded.add(`${rest[0]}/${basename(target, ".plist")}`);
				return ok;
			case "bootout":
				loaded.delete(target);
				return ok;
		}
		throw new Error(`Unexpected launchctl ${args.join(" ")}`);
	};
	return { launchctl, calls, loaded, results };
}

async function sandbox() {
	const root = await mkdtemp(join(tmpdir(), "docsnap-schedule-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const fake = fakeLaunchctl();
	return {
		root,
		fake,
		repo: join(root, "archive"),
		system: {
			launchAgentsDir: join(root, "LaunchAgents"),
			logDir: join(root, "Logs"),
			launchctl: fake.launchctl,
		},
	};
}

async function plutil(args: string[]) {
	const child = Bun.spawn(["/usr/bin/plutil", ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(stderr || stdout);
	return stdout;
}

const plistJson = async (file: string) =>
	JSON.parse(await plutil(["-convert", "json", "-o", "-", file]));

const exists = (path: string) =>
	stat(path).then(
		() => true,
		() => false,
	);

async function runCli(args: string[]) {
	const child = Bun.spawn([process.execPath, entry, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

function rejection(when: ScheduleWhen) {
	try {
		calendarFor(when);
	} catch (error) {
		expect(error).toBeInstanceOf(InputError);
		return (error as Error).message;
	}
	throw new Error(`Accepted ${JSON.stringify(when)}`);
}

test("daily, hourly, and weekly times are one launchd calendar entry", () => {
	expect(calendarFor({ kind: "daily", time: "09:30" })).toEqual([
		{ Hour: 9, Minute: 30 },
	]);
	expect(calendarFor({ kind: "hourly", minute: 0 })).toEqual([{ Minute: 0 }]);
	expect(calendarFor({ kind: "hourly", minute: 45 })).toEqual([{ Minute: 45 }]);
	expect(calendarFor({ kind: "weekly", day: "mon", time: "18:05" })).toEqual([
		{ Weekday: 1, Hour: 18, Minute: 5 },
	]);
	expect(calendarFor({ kind: "weekly", day: "Sunday", time: "7:00" })).toEqual([
		{ Weekday: 0, Hour: 7, Minute: 0 },
	]);
});

test("cron lists, ranges, steps, and names expand to calendar entries, and wildcards stay unset", () => {
	const workHours = calendarFor({
		kind: "cron",
		expression: "*/15 9-17 * * mon-fri",
	});
	expect(workHours).toHaveLength(4 * 9 * 5);
	expect(workHours[0]).toEqual({ Weekday: 1, Hour: 9, Minute: 0 });
	expect(workHours.at(-1)).toEqual({ Weekday: 5, Hour: 17, Minute: 45 });
	expect(calendarFor({ kind: "cron", expression: "30 6 * JAN,jul *" })).toEqual(
		[
			{ Month: 1, Hour: 6, Minute: 30 },
			{ Month: 7, Hour: 6, Minute: 30 },
		],
	);
	expect(calendarFor({ kind: "cron", expression: "5/20 * * * *" })).toEqual([
		{ Minute: 5 },
		{ Minute: 25 },
		{ Minute: 45 },
	]);
	expect(calendarFor({ kind: "cron", expression: "0 12 */10 * *" })).toEqual(
		[1, 11, 21, 31].map((Day) => ({ Day, Hour: 12, Minute: 0 })),
	);
	// 7 is Sunday, as 0 is.
	expect(calendarFor({ kind: "cron", expression: "0 0 * * 0,7" })).toEqual([
		{ Weekday: 0, Hour: 0, Minute: 0 },
	]);
	expect(calendarFor({ kind: "cron", expression: "@weekly" })).toEqual([
		{ Weekday: 0, Hour: 0, Minute: 0 },
	]);
	expect(calendarFor({ kind: "cron", expression: "* * * * *" })).toEqual([{}]);
});

test("a cron day of month and weekday that are both restricted run on either day, as in crontab", () => {
	expect(calendarFor({ kind: "cron", expression: "0 9 1,15 * mon" })).toEqual([
		{ Day: 1, Hour: 9, Minute: 0 },
		{ Day: 15, Hour: 9, Minute: 0 },
		{ Weekday: 1, Hour: 9, Minute: 0 },
	]);
	expect(calendarFor({ kind: "cron", expression: "0 9 1-31 * mon" })).toEqual([
		{ Hour: 9, Minute: 0 },
	]);
});

test("rejects schedules launchd cannot express", () => {
	// A "*" day field makes cron require both days to match; launchd
	// matches either.
	expect(rejection({ kind: "cron", expression: "0 9 */2 * mon" })).toContain(
		"both its day of month and its weekday",
	);
	expect(rejection({ kind: "cron", expression: "@reboot" })).toContain(
		"not a calendar time",
	);
	expect(rejection({ kind: "cron", expression: "*/5 9-17 * * 1-5" })).toContain(
		`needs 540 launchd calendar entries; DocSnap writes at most ${maxCalendarEntries}`,
	);
	expect(rejection({ kind: "cron", expression: "0 0 * * * *" })).toContain(
		"five fields",
	);
	for (const cron of [
		"0 0 L * *",
		"0 0 * * 1#2",
		"0 0 ? * *",
		"60 * * * *",
		"5-1 * * * *",
		"*/0 * * * *",
		"0 0 * * constructor",
	])
		expect(rejection({ kind: "cron", expression: cron })).toStartWith(
			"Invalid cron",
		);
	expect(rejection({ kind: "daily", time: "24:00" })).toContain(
		"--daily takes a 24-hour time",
	);
	expect(rejection({ kind: "hourly", minute: 60 })).toContain(
		"--hourly takes a minute",
	);
	expect(
		rejection({ kind: "weekly", day: "someday", time: "09:00" }),
	).toContain("--weekly takes a day and a time");
});

test("cronFor writes a calendar back as the cron fields that yield it", () => {
	for (const cron of [
		"0 9 * * *",
		"15 * * * *",
		"0,15,30,45 9-17 * * 1-5",
		"0 9 1,15 * 1",
		"30 6 * 1,7 *",
		"* * * * *",
	])
		expect(cronFor(calendarFor({ kind: "cron", expression: cron }))).toBe(cron);
	// No one expression yields only 09:00 and 17:30.
	expect(
		cronFor([
			{ Hour: 9, Minute: 0 },
			{ Hour: 17, Minute: 30 },
		]),
	).toBeUndefined();
});

test.skipIf(macOS)("scheduling says it needs macOS launchd", async () => {
	expect(() => planSchedule(url, { kind: "daily", time: "09:00" })).toThrow(
		"docsnap schedule supports macOS launchd only.",
	);
	await expect(listSchedules()).rejects.toMatchObject({
		code: "UNSUPPORTED_PLATFORM",
	});
});

test.skipIf(!macOS)(
	"adding a schedule loads a background agent that archives at its times",
	async () => {
		const { fake, repo, system } = await sandbox();
		const job = await addSchedule(
			url,
			{ kind: "weekly", day: "mon", time: "09:00" },
			{
				...system,
				repo,
				formats: ["markdown", "html"],
				max: 50,
				include: ["/guide/**"],
				render: "never",
				timeoutMs: 30_000,
			},
		);
		const label = `dev.docsnap.${job.id}`;
		expect(job.id).toMatch(/^docs\.example\.com-guide-[0-9a-f]{8}$/);
		expect(job).toMatchObject({
			label,
			url,
			repo,
			cron: "0 9 * * 1",
			replaced: false,
			plist: join(system.launchAgentsDir, `${label}.plist`),
			log: join(system.logDir, `${job.id}.log`),
		});
		expect(fake.calls).toEqual([
			["enable", `${domain}/${label}`],
			["print", `${domain}/${label}`],
			["bootstrap", domain, job.plist],
		]);
		// launchd refuses agents that others can write.
		expect((await stat(job.plist)).mode & 0o022).toBe(0);
		// launchd creates the log file, not its directory.
		expect(await exists(system.logDir)).toBe(true);
		expect(await plutil(["-lint", job.plist])).toContain("OK");
		const plist = await plistJson(job.plist);
		const [bun, ...args] = plist.ProgramArguments;
		// This bun, possibly through a symlink that outlives upgrades.
		expect(realpathSync(bun)).toBe(realpathSync(process.execPath));
		expect(plist).toEqual({
			Label: label,
			ProgramArguments: [
				bun,
				entry,
				"archive",
				url,
				"--repo",
				repo,
				"--format",
				"markdown,html",
				"--max",
				"50",
				"--include",
				"/guide/**",
				"--render",
				"never",
				"--timeout",
				"30",
			],
			StartCalendarInterval: [{ Weekday: 1, Hour: 9, Minute: 0 }],
			RunAtLoad: false,
			ProcessType: "Background",
			LowPriorityIO: true,
			EnvironmentVariables: { PATH: expect.any(String) },
			StandardOutPath: job.log,
			StandardErrorPath: job.log,
		});
		const path = plist.EnvironmentVariables.PATH.split(":");
		expect(path).toContain(dirname(bun));
		const git = Bun.which("git");
		if (git) expect(path).toContain(dirname(git));
		// The job's command line gives the archive the options it was added with.
		expect(parseArgs(args.slice(1))).toEqual({
			command: "archive",
			url,
			options: {
				repo,
				formats: ["markdown", "html"],
				max: 50,
				include: ["/guide/**"],
				render: "never",
				timeoutMs: 30_000,
			},
		});
	},
);

test.skipIf(!macOS)(
	"every schedule form writes a plist that plutil accepts",
	async () => {
		const { root, repo, system } = await sandbox();
		const userAgent = "docsnap <test> & co";
		for (const when of [
			{ kind: "daily", time: "23:59" },
			{ kind: "hourly", minute: 0 },
			{ kind: "weekly", day: "sun", time: "00:00" },
			{ kind: "cron", expression: "* * * * *" },
			{ kind: "cron", expression: "0 9 1,15 * mon" },
			{ kind: "cron", expression: "*/15 9-17 * * 1-5" },
		] as ScheduleWhen[]) {
			const plan = planSchedule(url, when, { ...system, repo, userAgent });
			const file = join(root, "plan.plist");
			await writeFile(file, plan.plistXml);
			expect(await plutil(["-lint", file])).toContain("OK");
			const plist = await plistJson(file);
			expect(plist.StartCalendarInterval).toEqual(calendarFor(when));
			expect(plist.ProgramArguments.at(-1)).toBe(userAgent);
		}
		// Planning touches neither launchd nor the disk.
		expect(await exists(system.launchAgentsDir)).toBe(false);
	},
);

test.skipIf(!macOS)(
	"adding the same archive again replaces its schedule in place",
	async () => {
		const { fake, repo, system } = await sandbox();
		const first = await addSchedule(
			url,
			{ kind: "daily", time: "09:00" },
			{ ...system, repo },
		);
		fake.calls.length = 0;
		const second = await addSchedule(
			url,
			{ kind: "hourly", minute: 30 },
			{ ...system, repo },
		);
		expect(second).toMatchObject({ id: first.id, replaced: true });
		expect(fake.calls.map(([verb]) => verb)).toEqual([
			"enable",
			"print",
			"bootout",
			"print",
			"bootstrap",
		]);
		expect((await plistJson(second.plist)).StartCalendarInterval).toEqual([
			{ Minute: 30 },
		]);
		// Other flags or a name make another job.
		const other = await addSchedule(
			url,
			{ kind: "daily", time: "09:00" },
			{ ...system, repo, max: 10 },
		);
		expect(other.id).not.toBe(first.id);
		const named = await addSchedule(
			url,
			{ kind: "daily", time: "09:00" },
			{ ...system, repo, name: "Guide" },
		);
		expect(named.id).toBe("guide");
		expect(await readdir(system.launchAgentsDir)).toHaveLength(3);
	},
);

test.skipIf(!macOS)(
	"options every run would reject fail before anything is installed",
	async () => {
		const { fake, repo, system } = await sandbox();
		const cases: Array<[string, ScheduleWhen, object, string]> = [
			[
				url,
				{ kind: "daily", time: "09:00" },
				{ include: ["guide/**"] },
				"--include requires",
			],
			// Valid for the library, but not as a --timeout on the job's command
			// line.
			[
				url,
				{ kind: "daily", time: "09:00" },
				{ timeoutMs: 500 },
				"--timeout requires a number of seconds from 1 to 3600",
			],
			// A job run as `archive <url> --user-agent --help` would print help.
			[
				url,
				{ kind: "daily", time: "09:00" },
				{ userAgent: "--help" },
				"The scheduled command would not archive",
			],
			[
				url,
				{ kind: "daily", time: "09:00" },
				{ name: "../escape" },
				"Invalid schedule id",
			],
			[
				url,
				{ kind: "cron", expression: "0 9 */2 * 1" },
				{},
				"launchd cannot express",
			],
			[
				"http://localhost:8080/",
				{ kind: "daily", time: "09:00" },
				{},
				"Unsafe URL",
			],
		];
		for (const [target, when, options, message] of cases)
			await expect(
				addSchedule(target, when, { ...system, repo, ...options }),
			).rejects.toThrow(message);
		expect(fake.calls).toEqual([]);
		expect(await exists(system.launchAgentsDir)).toBe(false);
	},
);

test.skipIf(!macOS)(
	"a job launchd refuses to load leaves no plist behind",
	async () => {
		const { fake, repo, system } = await sandbox();
		fake.results["bootstrap"] = {
			code: 5,
			stdout: "",
			stderr: "Bootstrap failed: 5: Input/output error",
		};
		await expect(
			addSchedule(url, { kind: "daily", time: "09:00" }, { ...system, repo }),
		).rejects.toThrow("Bootstrap failed: 5: Input/output error");
		expect(await readdir(system.launchAgentsDir)).toEqual([]);
	},
);

test.skipIf(!macOS)(
	"lists each job with its schedule, whether it is loaded, and its last archive run",
	async () => {
		const { fake, repo, system } = await sandbox();
		const job = await addSchedule(
			url,
			{ kind: "cron", expression: "0 9 * * 1-5" },
			{ ...system, repo },
		);
		const run = {
			at: "2026-09-22T09:00:03.000Z",
			seed: url,
			dir: "docs.example.com/guide",
			commit: "0123abc",
			changes: { added: 1, modified: 2, deleted: 0 },
			pages: 12,
			failed: 0,
			complete: true,
		};
		const otherSite = { ...run, seed: "https://other.example.com/" };
		await mkdir(join(repo, ".docsnap"), { recursive: true });
		await writeFile(
			join(repo, ".docsnap", "runs.jsonl"),
			`${JSON.stringify({ ...run, at: "2026-09-21T09:00:00.000Z" })}\n${JSON.stringify(run)}\n${JSON.stringify(otherSite)}\n{"at":`,
		);
		await writeFile(
			join(system.launchAgentsDir, "dev.docsnap.broken.plist"),
			"not a plist",
		);
		await writeFile(
			join(system.launchAgentsDir, "com.example.agent.plist"),
			"not DocSnap's",
		);
		const list = await listSchedules(system);
		expect(list.schedules).toEqual([
			{
				id: job.id,
				label: job.label,
				url,
				repo,
				cron: "0 9 * * 1-5",
				calendar: [1, 2, 3, 4, 5].map((Weekday) => ({
					Weekday,
					Hour: 9,
					Minute: 0,
				})),
				command: job.command,
				plist: job.plist,
				log: job.log,
				loaded: true,
				lastRun: run,
			},
		]);
		expect(list.unreadable).toEqual([
			{
				id: "broken",
				plist: join(system.launchAgentsDir, "dev.docsnap.broken.plist"),
				error: expect.any(String),
			},
		]);
		fake.loaded.clear();
		expect((await listSchedules(system)).schedules[0]?.loaded).toBe(false);
	},
);

test.skipIf(!macOS)(
	"removing a schedule unloads it and deletes its plist, keeping the log",
	async () => {
		const { fake, repo, system } = await sandbox();
		const job = await addSchedule(
			url,
			{ kind: "daily", time: "09:00" },
			{ ...system, repo },
		);
		await writeFile(job.log, "an earlier run\n");
		fake.calls.length = 0;
		expect(await removeSchedule(job.id, system)).toEqual({
			id: job.id,
			label: job.label,
			plist: job.plist,
			log: job.log,
		});
		expect(fake.calls.map(([verb]) => verb)).toEqual([
			"print",
			"bootout",
			"print",
		]);
		expect(await exists(job.plist)).toBe(false);
		expect(await readFile(job.log, "utf8")).toBe("an earlier run\n");
		expect((await listSchedules(system)).schedules).toEqual([]);
		await expect(removeSchedule(job.id, system)).rejects.toThrow(
			`No DocSnap schedule ${job.id}`,
		);
		await expect(removeSchedule("../escape", system)).rejects.toThrow(
			"Invalid schedule id",
		);
	},
);

test.skipIf(!macOS)(
	"running a schedule now kickstarts its loaded job",
	async () => {
		const { fake, repo, system } = await sandbox();
		const job = await addSchedule(
			url,
			{ kind: "daily", time: "09:00" },
			{ ...system, repo },
		);
		fake.calls.length = 0;
		expect(await runScheduleNow(job.id, system)).toMatchObject({
			id: job.id,
			log: job.log,
		});
		expect(fake.calls).toEqual([
			["print", `${domain}/${job.label}`],
			["kickstart", "-k", `${domain}/${job.label}`],
		]);
		fake.loaded.clear();
		await expect(runScheduleNow(job.id, system)).rejects.toThrow(
			`Schedule ${job.id} is not loaded in launchd`,
		);
		await expect(runScheduleNow("missing", system)).rejects.toThrow(
			"No DocSnap schedule missing",
		);
	},
);

test("parses schedule actions, their arguments, and the add flags", () => {
	expect(
		parseArgs(["schedule", "add", url, "--daily", "09:00", "-m", "50"]),
	).toEqual({
		command: "schedule",
		action: "add",
		url,
		when: { kind: "daily", time: "09:00" },
		dryRun: false,
		options: { max: 50 },
	});
	expect(parseArgs(["schedule", "add", "--hourly", url])).toMatchObject({
		url,
		when: { kind: "hourly", minute: 0 },
	});
	expect(
		parseArgs(["schedule", "add", url, "--hourly", "30", "--dry-run"]),
	).toMatchObject({ when: { kind: "hourly", minute: 30 }, dryRun: true });
	expect(
		parseArgs(["schedule", "add", url, "--weekly", "mon", "09:00"]),
	).toMatchObject({ when: { kind: "weekly", day: "mon", time: "09:00" } });
	expect(
		parseArgs(["schedule", "add", url, "--cron", "0 9 * * 1-5", "--name", "x"]),
	).toMatchObject({
		when: { kind: "cron", expression: "0 9 * * 1-5" },
		options: { name: "x" },
	});
	expect(parseArgs(["schedule", "list"])).toEqual({
		command: "schedule",
		action: "list",
	});
	expect(parseArgs(["schedule", "remove", "docs"])).toEqual({
		command: "schedule",
		action: "remove",
		id: "docs",
	});
	expect(parseArgs(["schedule", "run", "docs"])).toEqual({
		command: "schedule",
		action: "run",
		id: "docs",
	});
	expect(parseArgs(["schedule"])).toEqual({
		command: "help",
		topic: "schedule",
	});
	// A bare --render means Chrome for app shells.
	expect(parseArgs(["archive", url, "--render", "-m", "5"])).toMatchObject({
		options: { render: "auto", max: 5 },
	});
	expect(parseArgs(["archive", url, "--render", "never"])).toMatchObject({
		options: { render: "never" },
	});
});

test("rejects schedule arguments that do not fit the action", () => {
	expect(() => parseArgs(["schedule", "pause", "docs"])).toThrow(
		"Unknown schedule action: pause",
	);
	expect(() => parseArgs(["schedule", "list", "--daily", "09:00"])).toThrow(
		"Unknown schedule list argument: --daily",
	);
	expect(() => parseArgs(["schedule", "list", "docs"])).toThrow(
		"Unexpected argument: docs",
	);
	expect(() => parseArgs(["schedule", "run"])).toThrow("Missing schedule id");
	expect(() => parseArgs(["schedule", "add", "--daily", "09:00"])).toThrow(
		"Missing URL",
	);
	expect(() => parseArgs(["schedule", "add", url, "--weekly", "mon"])).toThrow(
		"--weekly requires 2 values",
	);
	expect(() => parseArgs(["schedule", "add", url])).toThrow(
		"Choose one schedule",
	);
	expect(() =>
		parseArgs(["schedule", "add", url, "--daily", "09:00", "--hourly"]),
	).toThrow("Choose one schedule");
});

test("the CLI rejects an unknown schedule action", async () => {
	const result = await runCli(["schedule", "pause", "docs"]);
	expect(result.exitCode).toBe(2);
	expect(JSON.parse(result.stderr)).toMatchObject({
		ok: false,
		message: "Unknown schedule action: pause",
		error: { code: "INVALID_ARGUMENT" },
	});
});

test.skipIf(macOS)("the CLI says scheduling needs macOS launchd", async () => {
	const result = await runCli(["schedule", "list"]);
	expect(result.exitCode).toBe(2);
	expect(JSON.parse(result.stderr)).toMatchObject({
		ok: false,
		message: "docsnap schedule supports macOS launchd only.",
		next: "Run docsnap archive <url> from cron or a systemd timer instead.",
		error: { code: "UNSUPPORTED_PLATFORM" },
	});
});

// CLI runs of add always pass --dry-run, so they never install a real job.
test.skipIf(!macOS)(
	"the CLI previews a job with --dry-run and installs nothing",
	async () => {
		const { root, repo } = await sandbox();
		const result = await runCli([
			"schedule",
			"add",
			url,
			"--hourly",
			"15",
			"--repo",
			repo,
			"-m",
			"20",
			"--dry-run",
		]);
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout);
		expect(envelope).toMatchObject({
			ok: true,
			message: expect.stringContaining("Nothing was installed."),
			data: {
				url,
				repo,
				cron: "15 * * * *",
			},
		});
		const [bun, ...args] = envelope.data.command;
		expect(realpathSync(bun)).toBe(realpathSync(process.execPath));
		expect(args).toEqual([
			entry,
			"archive",
			url,
			"--repo",
			repo,
			"--max",
			"20",
		]);
		const file = join(root, "preview.plist");
		await writeFile(file, envelope.data.plistXml);
		expect(await plutil(["-lint", file])).toContain("OK");
		expect(await exists(envelope.data.plist)).toBe(false);
	},
);

test.skipIf(!macOS)(
	"the CLI reports a schedule launchd cannot express",
	async () => {
		const result = await runCli([
			"schedule",
			"add",
			url,
			"--cron",
			"0 9 */2 * mon",
			"--dry-run",
		]);
		expect(result.exitCode).toBe(2);
		expect(JSON.parse(result.stderr)).toMatchObject({
			ok: false,
			message: expect.stringContaining("launchd cannot express"),
			error: { code: "INVALID_ARGUMENT" },
		});
	},
);
