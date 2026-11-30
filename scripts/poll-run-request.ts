/**
 * Every-minute poller (cron): consume the run-request marker and execute
 * one bounded tick of the archiver pipeline. The marker is consumed BEFORE
 * the run (at-least-once semantics); failures are logged, never retried in
 * a loop — the hourly marker re-arms the schedule anyway. Progress is
 * written to meta/run-status.json for the landing page's live run section.
 *
 * The run takes the bucket lock in src/lib/runLock.ts — the SAME one the
 * archiver Worker and the manual writers (`bun run doIt`, `purge run`) take,
 * so no two of them can ever write the bucket at once. The lock is taken
 * BEFORE the marker is consumed: busy ⇒ the marker is left for the next
 * minute. (The crontab's `flock -n logs/doit.lock` is a second, host-local
 * guard against overlapping poller invocations; the two never conflict.)
 *
 *   * * * * * cd <repo> && flock -n logs/doit.lock bun scripts/poll-run-request.ts
 */
import { createStoreRunContext, type RunContext } from "../src/ctx";
import { runTick } from "../src/jobs/tick";
import { ARCHIVER_FID } from "../src/lib/config";
import { LOCK_TTL_MS, RunBusyError, withRunLock } from "../src/lib/runLock";
import { StatusWriter } from "../src/lib/runStatus";
import { runRequestKey } from "../src/store/indexModel";
import { S3Store, s3ConfigFromEnv } from "../src/store/s3";
import type { ArchiveStore } from "../src/store/types";

export interface PollerDependencies {
	fid?: number;
	/** The tick. Injectable so the poller's lifecycle can be tested without upstream calls. */
	tick?: typeof runTick;
	/** The pause before the second attempt. */
	sleep?: (ms: number) => Promise<void>;
}

const sleepDefault = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One poll. Returns the process exit code: 0 when there was nothing to do,
 * when another executor holds the lock (the marker stays for the next
 * minute), or when the tick ran; 1 when the tick failed twice, or when the
 * lock could not be taken (fail closed — the marker is untouched) or, after
 * a tick that ran, not released.
 */
export const pollOnce = async (
	store: ArchiveStore,
	deps: PollerDependencies = {},
): Promise<number> => {
	const marker = await store.get(runRequestKey);
	if (!marker) return 0; // nothing requested

	const fid = deps.fid ?? ARCHIVER_FID;
	const tick = deps.tick ?? runTick;
	const sleep = deps.sleep ?? sleepDefault;
	const status = new StatusWriter(store);
	let consumed = false;
	try {
		return await withRunLock(
			store,
			async () => {
				consumed = true;
				try {
					console.log(
						`run-request detected at ${new Date().toISOString()} — consuming marker, running`,
					);
					await store.deleteKey(runRequestKey);

					console.log("run starting (up to 2 attempts for transient upstream errors)");
					let exitCode = 0;
					for (let attempt = 1; attempt <= 2; attempt++) {
						try {
							// a fresh context per attempt: per-run scratch must not leak between runs
							const result = await tick(
								fid,
								createStoreRunContext(store),
								{ onProgress: status.push },
							);
							// process.exit kills in-flight promises — the terminal status is
							// landed by flush() below, after every queued write before it
							console.log(
								`run completed at ${new Date().toISOString()}: ${result.renders} renders, ${result.hydrated} hydrated, ${result.failures} failures`,
							);
							exitCode = 0; // a run that recovered on retry succeeded
							break;
						} catch (error) {
							exitCode = 1;
							console.error(
								`attempt ${attempt} FAILED at ${new Date().toISOString()}:`,
								error instanceof Error ? error.message : String(error),
							);
							if (attempt < 2) {
								console.log("retrying in 30s…");
								await sleep(30_000);
							} else {
								console.error("run FAILED after 2 attempts — hourly cron will retry");
							}
						}
					}
					return exitCode;
				} finally {
					// never leave the status object stuck mid-run — and land the
					// terminal snapshot BEFORE withRunLock releases the lock
					await status.flush();
				}
			},
			{
				onLost: (reason) => {
					// A tick is bounded well inside the lock's TTL, so this only
					// happens to one misconfigured past it — and another executor
					// is writing the bucket now. End the way a crashed tick does:
					// at once, with no further writes.
					console.error(`poller: ${reason}`);
					process.exit(1);
				},
			},
		);
	} catch (error) {
		if (error instanceof RunBusyError) {
			console.log(
				`run-request seen at ${new Date().toISOString()} but another run holds the lock — leaving the marker`,
			);
			return 0;
		}
		const message = error instanceof Error ? error.message : String(error);
		const at = new Date().toISOString();
		if (consumed) {
			// The tick is over and its status has landed; only the release failed.
			console.error(
				`poller: run lock not released at ${at} (it frees by itself within ${LOCK_TTL_MS / 60_000} min):`,
				message,
			);
		} else {
			// an unreachable bucket is not "free" and not "busy": do nothing,
			// loudly — the marker is untouched and the next minute tries again
			console.error(`poller could not take the run lock at ${at}:`, message);
		}
		return 1;
	}
};

if (import.meta.main) {
	process.exit(await pollOnce(new S3Store(s3ConfigFromEnv())));
}
