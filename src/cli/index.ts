import packageJson from "../../package.json";
import { InputError } from "../core/input-error.ts";
import { parseArgs } from "./args.ts";
import { helpData } from "./help.ts";
import { failureResult, successResult, writeResult } from "./result.ts";

let outputGuardInstalled = false;

export async function runCli(argv: string[]): Promise<void> {
	installOutputGuard();
	const cancellation = new AbortController();
	const onSignal = (signal: NodeJS.Signals) => {
		process.exitCode = signal === "SIGINT" ? 130 : 143;
		cancellation.abort(new Error(`Capture cancelled by ${signal}.`));
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		const parsed = parseArgs(argv[0] === "capture" ? argv.slice(1) : argv);
		if (parsed.kind === "help") {
			writeResult(
				successResult(
					helpData(parsed.help),
					"DocSnap turns public web pages into local Markdown for coding agents.",
					"Run docsnap with a public URL. Use map to inspect candidates or refresh to update an existing corpus.",
				),
			);
			return;
		}
		if (parsed.kind === "version") {
			writeResult(
				successResult(
					{ version: packageJson.version },
					`DocSnap ${packageJson.version}.`,
					"Run docsnap with a public URL to capture Markdown.",
				),
			);
			return;
		}
		if (parsed.kind === "map") {
			const { runMap } = await import("./map.ts");
			await runMap(parsed.map, cancellation.signal);
			return;
		}
		if (parsed.kind === "read") {
			const { runRead } = await import("./read.ts");
			await runRead(parsed.read, parsed.json, cancellation.signal);
			return;
		}
		const { runCapture, runRefresh } = await import("./capture.ts");
		if (parsed.kind === "refresh") {
			await runRefresh(parsed.refresh, cancellation.signal);
			return;
		}
		await runCapture(parsed.run, cancellation.signal);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (cancellation.signal.aborted) {
			writeResult(
				failureResult({
					code: "CANCELLED",
					message,
					next: "Retry the capture if it was interrupted before completion.",
					retryable: true,
				}),
			);
			return;
		}
		const inputError = error instanceof InputError;
		writeResult(
			failureResult({
				code: inputError ? "INVALID_ARGUMENT" : "DOCSNAP_ERROR",
				message,
				next: inputError
					? error.next
					: "Inspect the error and retry only after its cause is fixed.",
				retryable: false,
			}),
		);
		process.exitCode = inputError ? 2 : 1;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

function installOutputGuard() {
	if (outputGuardInstalled) return;
	outputGuardInstalled = true;
	process.stdout.on("error", (error) => {
		if ("code" in error && error.code === "EPIPE") process.exit(0);
		throw error;
	});
}
