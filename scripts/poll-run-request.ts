/**
 * Every-minute poller (cron): consume the run-request marker and execute
 * one bounded tick of the archiver pipeline. The marker is consumed BEFORE
 * the run (at-least-once semantics); failures are logged, never retried in
 * a loop — the hourly marker re-arms the schedule anyway. Progress is
 * written to meta/run-status.json for the landing page's live run section.
 *
 * Crontab wraps this in flock -n on logs/doit.lock (mutual exclusion between
 * poller invocations and anything else that honors the file), and the run
 * itself takes the bucket lock in src/lib/runLock.ts — the same one the
 * archiver Worker takes, so the two executors can't run ticks against one
 * bucket. The lock is taken BEFORE the marker is consumed: busy ⇒ the marker
 * is left for the next minute.
 *
 *   * * * * * cd <repo> && flock -n logs/doit.lock bun scripts/poll-run-request.ts
 */
import { createStoreRunContext } from "../src/ctx";
import { runTick } from "../src/jobs/tick";
import { ARCHIVER_FID } from "../src/lib/config";
import { acquireRunLock, releaseRunLock, type RunLock } from "../src/lib/runLock";
import { StatusWriter } from "../src/lib/runStatus";
import { runRequestKey } from "../src/store/indexModel";
import { S3Store, s3ConfigFromEnv } from "../src/store/s3";

const fid = ARCHIVER_FID;
const store = new S3Store(s3ConfigFromEnv());

const main = async (): Promise<number> => {
	const marker = await store.get(runRequestKey);
	if (!marker) return 0; // nothing requested

	let lock: RunLock | "busy";
	try {
		lock = await acquireRunLock(store);
	} catch (error) {
		// an unreachable bucket is not "free" and not "busy": do nothing,
		// loudly — the marker is untouched and the next minute tries again
		console.error(
			`poller could not take the run lock at ${new Date().toISOString()}:`,
			error instanceof Error ? error.message : String(error),
		);
		return 1;
	}
	if (lock === "busy") {
		console.log(
			`run-request seen at ${new Date().toISOString()} but another run holds the lock — leaving the marker`,
		);
		return 0;
	}

	const status = new StatusWriter(store);
	let exitCode = 0;
	try {
		console.log(
			`run-request detected at ${new Date().toISOString()} — consuming marker, running`,
		);
		await store.deleteKey(runRequestKey);

		console.log("run starting (up to 2 attempts for transient upstream errors)");
		for (let attempt = 1; attempt <= 2; attempt++) {
			try {
				// a fresh context per attempt: per-run scratch must not leak between runs
				const result = await runTick(fid, createStoreRunContext(store), {
					onProgress: status.push,
				});
				// process.exit kills in-flight promises — the terminal status is
				// landed by flush() below, after every queued write before it
				console.log(
					`run completed at ${new Date().toISOString()}: ${result.renders} renders, ${result.hydrated} hydrated, ${result.failures} failures`,
				);
				break;
			} catch (error) {
				exitCode = 1;
				console.error(
					`attempt ${attempt} FAILED at ${new Date().toISOString()}:`,
					error instanceof Error ? error.message : String(error),
				);
				if (attempt < 2) {
					console.log("retrying in 30s…");
					await new Promise((r) => setTimeout(r, 30_000));
				} else {
					console.error("run FAILED after 2 attempts — hourly cron will retry");
				}
			}
		}
		return exitCode;
	} finally {
		await status.flush(); // never leave the status object stuck mid-run
		await releaseRunLock(store, lock); // fenced: only if it is still ours
	}
};

process.exit(await main());
