export async function awaitWithSignal<T>(
	promise: Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	if (!signal) return promise;
	signal.throwIfAborted();
	let rejectAbort: (cause?: unknown) => void = () => {};
	const aborted = new Promise<never>((_, reject) => {
		rejectAbort = reject;
	});
	const onAbort = () => rejectAbort(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([promise, aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

// Runs each task once fewer than its limit are running; a task still
// waiting gives up when its signal aborts.
export function limiter() {
	let active = 0;
	const waiters: Array<() => void> = [];
	return async <T>(
		limit: number,
		signal: AbortSignal,
		task: () => Promise<T>,
	): Promise<T> => {
		while (active >= limit) {
			await awaitWithSignal(
				new Promise<void>((resolve) => waiters.push(resolve)),
				signal,
			);
		}
		active++;
		try {
			return await task();
		} finally {
			active--;
			for (const resolve of waiters.splice(0)) resolve();
		}
	};
}
