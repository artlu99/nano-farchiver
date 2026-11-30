import { type RunContext, runtimeContext } from "./ctx";
import { drainMissingCasts, queueLoop } from "./jobs/read";
import { writeLoop } from "./jobs/write";
import { selfHealFromBackups } from "./lib/backup";
import { ARCHIVER_FID } from "./lib/config";
import { getCronFeed, getReplies } from "./lib/neynar";
import { resetTimers, timeAsync, timerReport } from "./lib/timers";

const FID = ARCHIVER_FID;
const FULL_CONVERSATIONS_MODE = true;

/**
 * Manual full run of the writer pipeline: fetch upstream → tag → heal → render → R2.
 * Production executes the bounded tick instead (`scripts/poll-run-request.ts`
 * → jobs/tick.ts, hourly, under the shared bucket lock). This entry point also
 * runs the self-heal from local `backups/` and is NOT lock-aware: wrap manual
 * runs in the poller's `flock` while the poller is active (AGENTS.md).
 */
export const doIt = async (fid: number, ctx: RunContext = runtimeContext()) => {
	await ctx.data.deferCommits();
	try {
		resetTimers();
		const casts = await getCronFeed(fid, ctx);
		const replies = await getReplies(fid, ctx);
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
		await timeAsync("selfHeal", () => selfHealFromBackups("out", ctx));
		await timeAsync("writeLoop", () => writeLoop("out", ctx));
		console.log(`\ntimers:\n${timerReport()}`);
	} finally {
		// Store backend: ~300 in-run index mutations coalesce into one PUT.
		// On a crashed run the flush is skipped — objects remain, the next
		// run re-tags them into the index (self-healing by re-crawl).
		await ctx.data.flushCommits();
	}
};

if (import.meta.main) doIt(FID);
