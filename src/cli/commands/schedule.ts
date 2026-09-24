import type { Invocation } from "../../command/args.ts";
import {
	addSchedule,
	listSchedules,
	planSchedule,
	removeSchedule,
	runScheduleNow,
	type ScheduledArchive,
} from "../../schedule/launchd.ts";
import { succeed } from "../respond.ts";

export async function runSchedule(
	invocation: Extract<Invocation, { command: "schedule" }>,
): Promise<void> {
	switch (invocation.action) {
		case "list": {
			const list = await listSchedules();
			const count = list.schedules.length;
			return succeed(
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
				list,
			);
		}
		case "remove": {
			const removed = await removeSchedule(invocation.id);
			return succeed(
				{
					message: `Removed schedule ${removed.id}.`,
					next: `Its archive and its log, ${removed.log}, were kept.`,
				},
				removed,
			);
		}
		case "run": {
			const started = await runScheduleNow(invocation.id);
			return succeed(
				{
					message: `Started ${started.id}.`,
					next: `Its output goes to ${started.log}; docsnap schedule list shows its last run.`,
				},
				started,
			);
		}
		case "add": {
			const { url, when, options } = invocation;
			if (invocation.dryRun) {
				const plan = planSchedule(url, when, options);
				return succeed(
					{
						message: `Would archive ${plan.url} ${times(plan)} as ${plan.id}. Nothing was installed.`,
						next: "Run the same command without --dry-run to install it.",
						warnings: plan.warnings,
					},
					plan,
				);
			}
			const job = await addSchedule(url, when, options);
			return succeed(
				{
					message: `${job.replaced ? "Replaced" : "Added"} schedule ${job.id}: archives ${job.url} ${times(job)}.`,
					next: `Run docsnap schedule run ${job.id} to archive now; docsnap schedule list shows its last run.`,
					warnings: job.warnings,
				},
				job,
			);
		}
	}
}

function times(job: Pick<ScheduledArchive, "cron" | "calendar">) {
	return job.cron
		? `at cron "${job.cron}" (local time)`
		: `at ${job.calendar.length} calendar times (local time)`;
}
