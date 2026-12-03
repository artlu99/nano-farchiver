import { createStoreRunContext, type RunContext, runtimeContext } from "./ctx";
import {
	drainMissingCasts,
	queueLoop,
	releaseGoneUpstreamTombstones,
} from "./jobs/read";
import { writeLoop } from "./jobs/write";
import { selfHealFromBackups } from "./lib/backup";
import { ARCHIVER_FID } from "./lib/config";
import { composeFlushFailure, type Thrown } from "./lib/flushFailure";
import { lockedCommand } from "./lib/lockedCommand";
import { getCronFeed, getReplies } from "./lib/neynar";
import { resetTimers, timeAsync, timerReport } from "./lib/timers";
import type { ArchiveStore } from "./store/types";

const FID = ARCHIVER_FID;
const FULL_CONVERSATIONS_MODE = true;

/**
 * The full writer pipeline: fetch upstream → tag → heal → render → bucket.
 * Unlike the tick (jobs/tick.ts) it has no time budget, and it also runs the
 * self-heal from local `backups/`, which the tick cannot see. Production
 * runs the tick (`scripts/poll-run-request.ts`); this is the manual run,
 * and `doItCli` is how it is started — under the bucket lock.
 *
 * When the run and its closing index flush both fail, the error thrown names
 * both (src/lib/flushFailure.ts) — the flush error alone used to hide why
 * the run failed.
 *
 * `onLine` gets one status line per phase.
 */
export const doIt = async (
	fid: number,
	ctx: RunContext = runtimeContext(),
	onLine?: (line: string) => void,
) => {
	await ctx.data.deferCommits();
	// What failed, if anything — the run itself, then its closing flush.
	let runFailure: Thrown | undefined;
	let flushFailure: Thrown | undefined;
	try {
		resetTimers();
		onLine?.("doIt: fetching feeds");
		const casts = await getCronFeed(fid, ctx);
		const replies = await getReplies(fid, ctx);
		const feedSize = casts.casts.length + replies.casts.length;
		// the same rule as the tick's: a cast the feed lists is alive
		await releaseGoneUpstreamTombstones(
			[...casts.casts, ...replies.casts],
			ctx,
		);
		onLine?.(`doIt: tagging ${feedSize} feed cast(s) and their conversations`);
		await timeAsync("queueLoop", () =>
			queueLoop(
				[...casts.casts, ...replies.casts],
				FULL_CONVERSATIONS_MODE,
				3,
				ctx,
			),
		);
		// Drain any queued missing-cast lookups. Bounded to avoid runaway.
		await drainMissingCasts(5, ctx);
		onLine?.("doIt: self-heal from backups/");
		await timeAsync("selfHeal", () => selfHealFromBackups("out", ctx));
		onLine?.("doIt: rendering");
		await timeAsync("writeLoop", () =>
			writeLoop("out", ctx, undefined, (relPath) =>
				onLine?.(`doIt: rendered ${relPath}`),
			),
		);
		onLine?.("doIt: search index");
		// Failure-soft: a search map that lags a run is the feature's own
		// eventually-consistent contract — never a failed archive run.
		try {
			await timeAsync("searchIndex", () => ctx.data.syncSearchIndex());
		} catch (error) {
			console.error(
				"doIt: search index sync failed (self-heals next run):",
				error instanceof Error ? error.message : error,
			);
		}
		console.log(`\ntimers:\n${timerReport()}`);
	} catch (error) {
		// Kept, not rethrown: the flush in the `finally` runs first, and what
		// the run ends with is decided once it has — below.
		runFailure = { error };
	} finally {
		// Store backend: ~300 in-run index mutations coalesce into one PUT. A
		// run that dies outright flushes nothing — objects remain, the next
		// run re-tags them into the index (self-healing by re-crawl).
		// Caught, not thrown: a failed flush must not replace the run's own
		// error when both failed.
		try {
			await ctx.data.flushCommits();
		} catch (error) {
			flushFailure = { error };
		}
	}
	// What the run ends with: its own error, unchanged — unless the flush
	// failed too. The dropped index writes are the bigger loss, so the flush
	// leads there, with the run's error as `cause` (the flush error thrown
	// alone would hide why the run failed).
	if (flushFailure !== undefined) {
		throw runFailure === undefined
			? flushFailure.error
			: composeFlushFailure(flushFailure.error, runFailure.error);
	}
	if (runFailure !== undefined) throw runFailure.error;
	onLine?.("doIt: done");
};

/**
 * `bun run doIt`: the full pipeline under the bucket lock — the SAME lock the
 * poller and the archiver Worker take (src/lib/runLock.ts), renewed for a run
 * of any length, so a manual run and a production tick can never write the
 * bucket at once. Another executor holding it is EXIT_LOCK_BUSY, not a wait.
 * Returns the process exit code.
 */
export const doItCli = (
	options: { store?: ArchiveStore } = {},
): Promise<number> =>
	lockedCommand("doIt", { fid: FID, store: options.store }, (store, line) =>
		doIt(FID, createStoreRunContext(store), line),
	);

if (import.meta.main) process.exitCode = await doItCli();
