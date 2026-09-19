import { type ReadOptions, readPage } from "../core/read.ts";
import { failureCanRetry } from "../core/types.ts";
import { failureResult, writeResult } from "./result.ts";

export async function runRead(
	options: ReadOptions,
	json: boolean,
	signal: AbortSignal,
) {
	const result = await readPage({ ...options, signal });
	signal.throwIfAborted();
	if (json) {
		writeResult(result);
		if (!result.ok) process.exitCode = 1;
		return;
	}
	if (!result.ok) {
		writeResult(
			failureResult({
				code:
					result.status === 429
						? "RATE_LIMITED"
						: result.failureKind.toUpperCase(),
				message: result.error,
				next:
					result.failureKind === "app_shell" && !options.render
						? "Retry with --render to let local Chrome load the page."
						: "Inspect the source URL and reported failure.",
				retryable: result.status === 429 || failureCanRetry(result.failureKind),
				details: result,
			}),
		);
		process.exitCode = 1;
		return;
	}
	process.stderr.write(
		`${JSON.stringify({ contentTrust: result.contentTrust, sourceUrl: result.sourceUrl ?? result.finalUrl, warnings: result.qualityReasons, ...(result.selection ? { selection: result.selection } : {}) })}\n`,
	);
	process.stdout.write(`${result.markdown}\n`);
}
