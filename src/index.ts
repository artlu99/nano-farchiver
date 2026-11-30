import { type RunContext, createStoreRunContext, runtimeContext } from "./ctx";
import { drainMissingCasts, queueLoop } from "./jobs/read";
import { writeLoop } from "./jobs/write";
import { selfHealFromBackups } from "./lib/backup";
import { ARCHIVER_FID } from "./lib/config";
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
 * `onLine` gets one status line per phase.
 */
export const doIt = async (
  fid: number,
  ctx: RunContext = runtimeContext(),
  onLine?: (line: string) => void,
) => {
  await ctx.data.deferCommits();
  try {
    resetTimers();
    onLine?.("doIt: fetching feeds");
    const casts = await getCronFeed(fid, ctx);
    const replies = await getReplies(fid, ctx);
    const feedSize = casts.casts.length + replies.casts.length;
    onLine?.(`doIt: tagging ${feedSize} feed cast(s) and their conversations`);
    await timeAsync("queueLoop", () =>
      queueLoop([...casts.casts, ...replies.casts], FULL_CONVERSATIONS_MODE, 3, ctx),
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
    console.log(`\ntimers:\n${timerReport()}`);
  } finally {
    // Store backend: ~300 in-run index mutations coalesce into one PUT.
    // On a crashed run the flush is skipped — objects remain, the next
    // run re-tags them into the index (self-healing by re-crawl).
    await ctx.data.flushCommits();
  }
  onLine?.("doIt: done");
};

/**
 * `bun run doIt`: the full pipeline under the bucket lock — the SAME lock the
 * poller and the archiver Worker take (src/lib/runLock.ts), renewed for a run
 * of any length, so a manual run and a production tick can never write the
 * bucket at once. Another executor holding it is EXIT_LOCK_BUSY, not a wait.
 * Returns the process exit code.
 */
export const doItCli = (options: { store?: ArchiveStore } = {}): Promise<number> =>
  lockedCommand(
    "doIt",
    { fid: FID, store: options.store },
    (store, line) => doIt(FID, createStoreRunContext(store), line),
  );

if (import.meta.main) process.exitCode = await doItCli();
