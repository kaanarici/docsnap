import packageJson from "../../package.json";
import { type Invocation, parseArgs } from "../command/args.ts";
import { errorCode, errorMessage, InputError } from "../core/errors.ts";
import { help } from "./help.ts";
import { fail, succeed } from "./respond.ts";

export async function runCli(argv: readonly string[]): Promise<void> {
	process.stdout.on("error", (error) => {
		if (errorCode(error) === "EPIPE") process.exit(0);
		throw error;
	});
	const cancellation = new AbortController();
	const { signal } = cancellation;
	const onSignal = (name: NodeJS.Signals) => {
		process.exitCode = name === "SIGINT" ? 130 : 143;
		cancellation.abort(new Error(`Cancelled by ${name}.`));
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		await dispatch(parseArgs(argv), signal);
	} catch (error) {
		const message = errorMessage(error);
		if (signal.aborted)
			return fail(
				{ message, next: "Retry if it was interrupted before completion." },
				{ code: "CANCELLED", retryable: true },
			);
		if (error instanceof InputError)
			return fail(
				{ message, next: error.next },
				{ code: error.code, retryable: false },
				2,
			);
		fail(
			{
				message,
				next: "Inspect the error and retry only after its cause is fixed.",
			},
			{ code: "DOCSNAP_ERROR", retryable: false },
		);
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

// Each command loads only the modules it needs.
async function dispatch(invocation: Invocation, signal: AbortSignal) {
	switch (invocation.command) {
		case "help":
			return succeed(
				{
					message:
						"DocSnap reads web pages and documents for agents: Markdown, text, HTML, JSON, screenshots, and more.",
					next: "Run docsnap <url>, or a command with --help.",
				},
				help(invocation.topic),
			);
		case "version":
			return succeed(
				{
					message: `DocSnap ${packageJson.version}.`,
					next: "Run docsnap <url>.",
				},
				{ version: packageJson.version },
			);
		case "read": {
			const { runRead } = await import("./commands/read.ts");
			return runRead(invocation.url, invocation.options, signal);
		}
		case "crawl": {
			const { runCrawl } = await import("./commands/crawl.ts");
			return runCrawl(invocation.url, invocation.options, signal);
		}
		case "map": {
			const { runMap } = await import("./commands/crawl.ts");
			return runMap(invocation.url, invocation.options, signal);
		}
		case "archive": {
			const { runArchive } = await import("./commands/archive.ts");
			return runArchive(invocation.url, invocation.options, signal);
		}
		case "history": {
			const { runHistory } = await import("./commands/archive.ts");
			return runHistory(invocation.url, invocation.options);
		}
		case "at": {
			const { runAt } = await import("./commands/archive.ts");
			return runAt(invocation.url, invocation.when, invocation.options);
		}
		case "schedule": {
			const { runSchedule } = await import("./commands/schedule.ts");
			return runSchedule(invocation);
		}
	}
}
