/**
 * How a run — the tick (jobs/tick.ts) or `doIt` — reports a failed closing
 * index flush. Both flush their buffered index mutations in a `finally`; an
 * error thrown from there used to replace the run's own error.
 */

/**
 * A caught throw, boxed. "Nothing was thrown" is the absence of the box — it
 * must not be the reason itself being `undefined`, because a rejection
 * reason can be anything, `undefined` included.
 */
export interface Thrown {
	readonly error: unknown;
}

/** An Error's message; anything else's string form. */
export const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/**
 * What a run ends with when its closing index flush failed — `flushCommits`
 * has already dropped the buffered mutations by the time it rejects — and
 * the run itself failed too.
 *
 * The flush failure leads: the dropped index writes are the bigger loss (the
 * objects landed, but nothing points at them until the next run re-tags by
 * re-crawl), and the flush error thrown on its own used to hide why the run
 * failed. The run's own error is kept as `cause`.
 *
 * A run that only failed its flush throws that error unchanged; the callers
 * do that themselves.
 */
export const composeFlushFailure = (
	flushError: unknown,
	runError: unknown,
): Error =>
	new Error(
		`index flush failed and the run's buffered index writes were dropped: ${messageOf(flushError)}. The run itself also failed: ${messageOf(runError)}`,
		{ cause: runError },
	);
