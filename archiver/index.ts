import { createStoreRunContext, type RunContext } from "../src/ctx";
import { runTick, type TickResult } from "../src/jobs/tick";
import { RunBusyError, withRunLock } from "../src/lib/runLock";
import { readRunStatus, StatusWriter } from "../src/lib/runStatus";
import { runRequestKey } from "../src/store/indexModel";
import { S3Store } from "../src/store/s3";

/**
 * Archiver worker: runs the archive pipeline on Cloudflare.
 *
 *   POST /runs          200 {result} — acquires the run lock and executes one
 *                       bounded tick synchronously; 409 if a run is active.
 *   POST /runs/request  {requested:true} — sets the run-request marker the
 *                       server poller consumes (the production executor).
 *   GET  /runs/status   {running, stale, takenAt, cursorOffset, progress}
 *   scheduled (cron)    same tick (unused: no cron trigger is configured).
 *
 * Single-writer: the bucket lock in src/lib/runLock.ts — the SAME lock the
 * server poller and the manual writers (`bun run doIt`, `purge run`) take —
 * held through `withRunLock`: renewed for a long run, released whatever
 * happens, and a crashed run's lock is taken over once its lease runs out
 * (LOCK_TTL_MS). This worker executes a tick only when ENABLE_TICKS is
 * "1": see the field. The
 * executors used to lock different things (flock on the server, a lock
 * object here) and none knew about the others. Overlapping invocations lose
 * the lock race and no-op. The tick is bounded; a crashed tick loses only
 * the buffered index (objects persist; the next tick re-tags by re-crawl).
 */

export interface Env {
	S3_ENDPOINT: string;
	S3_BUCKET: string;
	S3_REGION?: string;
	S3_ACCESS_KEY_ID: string;
	S3_SECRET_ACCESS_KEY: string;
	ARCHIVER_FID?: string;
	HYDRATE_BUDGET?: string;
	TICK_MS?: string;
	/**
	 * "1" lets this Worker execute ticks (`POST /runs`, `scheduled`). Off by
	 * default: on Workers Free a tick is cut off at the CPU limit before its
	 * cleanup runs, and the bucket lock it has already taken would then
	 * refuse the server poller — the production executor — until it expires.
	 * A stray request must not be able to do that.
	 */
	ENABLE_TICKS?: string;
}

const archiverFid = (env: Env): number => Number(env.ARCHIVER_FID ?? 3319217);

const ticksEnabled = (env: Env): boolean => env.ENABLE_TICKS === "1";

// The S3 client is stateless: one per isolate is fine.
let store: S3Store | undefined;

const getStore = (env: Env): S3Store => {
	store ??= new S3Store({
		endpoint: env.S3_ENDPOINT,
		bucket: env.S3_BUCKET,
		region: env.S3_REGION ?? "auto",
		accessKeyId: env.S3_ACCESS_KEY_ID,
		secretAccessKey: env.S3_SECRET_ACCESS_KEY,
	});
	return store;
};

/**
 * Every tick gets a FRESH RunContext. It is per-run scratch — the
 * missing-cast set, the user cache, the within-run upstream memos, the
 * deferred index buffer — so one context memoised at module level (as this
 * used to be) would hand each request the previous run's state, and was
 * module-level mutable state to boot.
 */
const newContext = (env: Env): RunContext =>
	createStoreRunContext(getStore(env));

const tickOptions = (env: Env, status: StatusWriter) => ({
	hydrateBudget: Number(env.HYDRATE_BUDGET ?? 40),
	tickMs: Number(env.TICK_MS ?? 8 * 60_000) || 8 * 60_000,
	onProgress: status.push,
});

/**
 * One locked tick. The terminal status is landed — inside the lock — and the
 * lock released, whatever happens. RunBusyError when another executor holds
 * the lock: nothing ran.
 */
const runLockedTick = async (env: Env): Promise<TickResult> => {
	const s = getStore(env);
	const status = new StatusWriter(s);
	return withRunLock(s, async () => {
		try {
			return await runTick(
				archiverFid(env),
				newContext(env),
				tickOptions(env, status),
			);
		} finally {
			await status.flush(); // land the terminal status before the lock goes
		}
	});
};

const handleRun = async (env: Env): Promise<Response> => {
	try {
		const result = await runLockedTick(env);
		return Response.json({ queued: true, result });
	} catch (error) {
		if (error instanceof RunBusyError) {
			return Response.json({ queued: false, reason: "busy" }, { status: 409 });
		}
		console.error("tick error:", error);
		return Response.json(
			{
				queued: true,
				error: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 },
		);
	}
};

interface ScheduledEvent {
	cron: string;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (request.method === "POST" && url.pathname === "/runs") {
			if (!ticksEnabled(env)) {
				return Response.json(
					{ queued: false, reason: "executor-disabled" },
					{ status: 501 },
				);
			}
			return handleRun(env);
		}
		// Inverted lockfile (MIGRATION.md §10.7): a tiny marker the server
		// poller watches — one PUT is well inside the free-plan CPU budget.
		if (request.method === "POST" && url.pathname === "/runs/request") {
			await getStore(env).put(
				runRequestKey,
				JSON.stringify({ requestedAt: Date.now() }),
			);
			return Response.json({ requested: true });
		}
		if (request.method === "GET" && url.pathname === "/runs/status") {
			return Response.json(
				await readRunStatus(getStore(env), archiverFid(env)),
			);
		}
		if (url.pathname === "/health") {
			return Response.json({ status: "ok" });
		}
		return new Response("not found", { status: 404 });
	},

	async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
		if (!ticksEnabled(env)) {
			console.log(
				"scheduled tick skipped: this worker does not execute ticks (ENABLE_TICKS)",
			);
			return;
		}
		try {
			const result = await runLockedTick(env);
			console.log(
				`scheduled tick: ${result.renders} renders, ${result.hydrated} hydrated, ${result.failures} failures`,
			);
		} catch (error) {
			if (!(error instanceof RunBusyError)) throw error;
			console.log("scheduled tick: previous run still active — skipping");
		}
	},
};
