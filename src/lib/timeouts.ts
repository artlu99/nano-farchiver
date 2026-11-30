type TimeoutOptions = {
	timeoutMs: number;
	timeoutMessage: string;
	warnAfterMs?: number;
	warn?: () => void;
	onTimeout?: () => void | Promise<void>;
};

export const withTimeout = async <T>(
	promise: Promise<T>,
	options: TimeoutOptions,
): Promise<T> => {
	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	let warnId: ReturnType<typeof setTimeout> | undefined;

	try {
		return await new Promise<T>((resolve, reject) => {
			timeoutId = setTimeout(() => {
				if (options.onTimeout) {
					Promise.resolve()
						.then(() => options.onTimeout?.())
						.catch((e) =>
							console.error(e instanceof Error ? e.message : String(e)),
						);
				}
				reject(new Error(options.timeoutMessage));
			}, options.timeoutMs);

			if (options.warnAfterMs !== undefined && options.warn) {
				warnId = setTimeout(options.warn, options.warnAfterMs);
				(warnId as unknown as { unref?: () => void }).unref?.();
			}

			promise.then(resolve, reject);
		});
	} finally {
		if (timeoutId) clearTimeout(timeoutId);
		if (warnId) clearTimeout(warnId);
	}
};

/** How long one upstream HTTP request may take before it is given up on. */
export const REQUEST_DEADLINE_MS = 30_000;

/**
 * `fetch`, with a deadline on every request. Bun's own timeout is six
 * minutes per request — longer than the run lock's lease — so one stalled
 * upstream connection could hold the lock for as long as the retries run.
 * The global fetch is looked up per call, so a test's stub is honoured.
 */
export const fetchWithDeadline = (
	ms: number = REQUEST_DEADLINE_MS,
): typeof fetch => {
	const timed = (input: RequestInfo | URL, init?: RequestInit) => {
		const controller = new AbortController();
		const timer = setTimeout(
			() =>
				controller.abort(
					new DOMException(
						`upstream did not answer within ${ms / 1000} s`,
						"TimeoutError",
					),
				),
			ms,
		);
		(timer as unknown as { unref?: () => void }).unref?.();
		return globalThis
			.fetch(input, { ...init, signal: controller.signal })
			.finally(() => clearTimeout(timer));
	};
	// Bun's `typeof fetch` also declares a preconnect hint; this wrapper has none to give
	return Object.assign(timed, {
		preconnect: () => {},
	}) as typeof fetch;
};
