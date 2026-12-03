import type { Cast } from "@neynar/nodejs-sdk/build/api";
import type { RunContext } from "../ctx";
import {
	composeFlushFailure,
	messageOf,
	type Thrown,
} from "../lib/flushFailure";
import { normalizeHash } from "../lib/helpers";
import { getCronFeed, getReplies } from "../lib/neynar";
import {
	drainMissingCasts,
	hasCastInDb,
	processQueuedCast,
	releaseGoneUpstreamTombstones,
	tagCasts,
} from "./read";
import { writeLoop } from "./write";

/**
 * One bounded archiver tick (MIGRATION.md §6.1): the pipeline sliced into a
 * Worker-sized unit with a continuation cursor. Steady state (a couple of
 * new casts) completes in one tick; a deep refresh spans several.
 *
 * Priority order:
 *   1. hydrate conversations for UNKNOWN casts first (new content)
 *   2. tag every feed cast (cheap, idempotent)
 *   3. rotation sweep over the fid's ARCHIVED casts from the cursor
 *      (freshness: every archived cast re-reads its conversations once per
 *      ~budget ticks). The feed itself stops at the first archived page, so
 *      the sweep is what keeps old threads current.
 *   4. missing-cast drain, renders (skip-if-rendered makes this near-free
 *      in steady state)
 * All index mutations are deferred and flushed as ONE PUT at the end; a
 * crashed tick loses only the buffered index (objects persist; the next
 * tick re-tags by re-crawl). The sweep cursor is persisted only after that
 * flush landed: a failed flush drops the buffered index, and a cursor
 * already past it would skip those casts for a whole rotation.
 *
 * However the tick fails — itself, the flush, the cursor write — it always
 * ends with its terminal progress event (running:false), and when the tick
 * and its flush both fail, the one error it throws names both.
 *
 * Self-heal from backups/ is NOT part of the tick — Workers cannot see
 * local backups/; run `bun run doIt` locally for that (no-op unless a
 * manifest entry is missing).
 */
export interface TickOptions {
	/** Max feed casts whose conversations are hydrated this tick. */
	hydrateBudget?: number;
	/** Wall-clock budget for the tick (ms). Default 8 min. */
	tickMs?: number;
	/** Render cutoff: castsLoop stops starting new renders past this time. */
	renderDeadline?: number;
	/** Progress sink — called on phase changes and per-cast updates. */
	onProgress?: (progress: TickProgress) => void;
}

export type TickPhase =
	| "feeds"
	| "hydrate"
	| "sweep"
	| "drain"
	| "render"
	| "search"
	| "idle";

export interface TickProgress {
	running: boolean;
	fid: number;
	phase: TickPhase;
	startedAt: number;
	updatedAt: number;
	completedAt?: number;
	error?: string;
	hydrateBudget: number;
	hydrated: number;
	unknown: number;
	offset: number;
	renders: number;
	scanned: number;
	failures: number;
	lastLine: string;
}

export interface TickResult {
	feedCasts: number;
	unknown: number;
	hydrated: number;
	/** Cursor position into the fid's archived-cast list for the rotation sweep. */
	offset: number;
	renders: number;
	scanned: number;
	failures: number;
}

/** Rotation-sweep cursor position, persisted as a settings row (tick_cursor:<fid>). */
export const tickCursorKey = (fid: number): string => `tick_cursor:${fid}`;

/**
 * The sweep's work list: the fid's archived, non-tombstoned cast hashes in
 * archive order (what the full feed used to give us before the
 * short-circuit — purged casts drop out exactly as they left the feed).
 */
const sweepCandidates = async (
	fid: number,
	feed: Cast[],
	ctx: RunContext,
): Promise<string[]> => {
	const tombstoned = new Set(
		(await ctx.data.listDeleted()).map((entry) => normalizeHash(entry.hash)),
	);
	const inFeed = new Set(feed.map((cast) => normalizeHash(cast.hash)));
	const archived = new Set(await ctx.data.listCastHashesByFid(fid));
	// feed casts are archived by step 1 (tagCasts(all)); a feed cast the index
	// somehow lacks is still swept, straight from the feed object
	for (const hash of inFeed) archived.add(hash);
	return [...archived].filter((hash) => !tombstoned.has(hash));
};

/** A sweep item the feed didn't carry this tick: its archived object. */
const archivedCast = async (
	hash: string,
	fid: number,
	ctx: RunContext,
): Promise<Cast | undefined> => {
	const data = await ctx.data.getCastData(hash, fid);
	if (data === undefined) return undefined;
	try {
		return JSON.parse(data) as Cast;
	} catch {
		return undefined;
	}
};

export const runTick = async (
	fid: number,
	ctx: RunContext,
	options?: TickOptions,
): Promise<TickResult> => {
	const hydrateBudget = options?.hydrateBudget ?? 40;
	const deadline = Date.now() + (options?.tickMs ?? 8 * 60_000);
	const renderDeadline = options?.renderDeadline;
	const onProgress = options?.onProgress;
	const startedAt = Date.now();

	// Reads the live closure counters — call sites pass only phase + lastLine.
	const progress = (phase: TickPhase, lastLine = ""): void => {
		if (!onProgress) return;
		onProgress({
			running: true,
			fid,
			phase,
			startedAt,
			updatedAt: Date.now(),
			hydrateBudget,
			hydrated,
			unknown,
			offset,
			renders,
			scanned,
			failures,
			lastLine,
		});
	};

	let all: Cast[] = [];
	let unknown = 0;
	let hydrated = 0;
	let failures = 0;
	let offset = 0;
	let renders = 0;
	let scanned = 0;
	// The sweep loop ran to its end, so the cursor is due. It is not written
	// where the loop ends: it moves in the `finally`, after the index flush.
	let sweepFinished = false;
	// What failed, if anything — the tick itself, then its two closing writes.
	let runFailure: Thrown | undefined;
	let flushFailure: Thrown | undefined;
	let cursorFailure: Thrown | undefined;
	try {
		await ctx.data.deferCommits();
		const casts = await getCronFeed(fid, ctx);
		const replies = await getReplies(fid, ctx);
		all = [...casts.casts, ...replies.casts];
		const feedByHash = new Map(
			all.map((cast) => [normalizeHash(cast.hash), cast]),
		);
		progress("feeds", `feeds: ${all.length} casts in feed`);

		// Identify unknown casts BEFORE tagging (tagging makes them known).
		const unknownCasts: Cast[] = [];
		for (const cast of all) {
			if (!(await hasCastInDb(cast.hash, ctx))) unknownCasts.push(cast);
		}
		unknown = unknownCasts.length;

		// A cast the feed still lists is alive, whatever a by-hash lookup
		// once answered: drop a "not found upstream" tombstone before tagging.
		await releaseGoneUpstreamTombstones(all, ctx);
		await tagCasts(all, ctx);
		progress("hydrate", `tagged ${all.length} casts, ${unknown} new`);

		// 1. unknown-first hydration (new content beats the freshness sweep)
		for (const cast of unknownCasts) {
			if (hydrated >= hydrateBudget || Date.now() > deadline) break;
			hydrated += 1;
			progress("hydrate", `conversation for ${cast.hash.slice(0, 10)}`);
			try {
				await processQueuedCast(cast, true, ctx);
			} catch (error) {
				failures += 1;
				progress("hydrate", `failed: ${cast.hash.slice(0, 10)}`);
				console.error(
					`tick: hydration failed for ${cast.hash}:`,
					error instanceof Error ? error.message : error,
				);
			}
		}

		// 2. rotation sweep over the fid's ARCHIVED casts from the cursor
		//    position (freshness: every archived cast re-reads its
		//    conversations once per ~budget ticks). Anchored on the archive,
		//    not the feed: the feed short-circuit returns ~one page in steady
		//    state, which would shrink the rotation to recent casts and never
		//    revisit old ones. Archive order appends, so the cursor keeps
		//    pointing at the same casts as the feed moves underneath it.
		const sweepList = await sweepCandidates(fid, all, ctx);
		const cursorRaw = await ctx.data.getSetting(tickCursorKey(fid));
		const listLen = Math.max(1, sweepList.length);
		offset = cursorRaw !== undefined ? Number(cursorRaw) || 0 : 0;
		let swept = 0;
		progress("sweep", `sweep from offset ${offset}`);
		while (
			hydrated < hydrateBudget &&
			Date.now() <= deadline &&
			swept < sweepList.length
		) {
			const hash = sweepList[offset % listLen] as string;
			offset = (offset + 1) % listLen;
			swept += 1;
			const cast = feedByHash.get(hash) ?? (await archivedCast(hash, fid, ctx));
			if (!cast) continue; // index entry without an object — nothing to hydrate
			hydrated += 1;
			progress("sweep", `sweep ${swept}/${sweepList.length}`);
			try {
				await processQueuedCast(cast, true, ctx);
			} catch (error) {
				failures += 1;
				progress("sweep", `failed: ${hash.slice(0, 10)}`);
				console.error(
					`tick: sweep failed for ${hash}:`,
					error instanceof Error ? error.message : error,
				);
			}
		}

		sweepFinished = true;

		progress("drain", "draining missing casts");
		await drainMissingCasts(2, ctx);

		progress("render", "rendering");
		const renderResult = await writeLoop(
			"out",
			ctx,
			renderDeadline,
			(line: string) => progress("render", line),
		);
		renders = renderResult.written;
		scanned = renderResult.scanned;

		// The full-text search map, bounded like every tick phase: a backfill
		// that doesn't fit continues next tick, and a failed sync is logged —
		// never a tick failure (the map self-heals on a later run).
		if (Date.now() <= deadline) {
			progress("search", "syncing search text");
			try {
				const sync = await ctx.data.syncSearchIndex({ cap: 200 });
				if (sync.fetched > 0 || sync.skipped > 0) {
					progress(
						"search",
						`search text: ${sync.fetched} added${
							sync.skipped > 0 ? `, ${sync.skipped} next tick` : ""
						}`,
					);
				}
			} catch (error) {
				console.error(
					"tick: search index sync failed (self-heals next tick):",
					error instanceof Error ? error.message : error,
				);
			}
		}
	} catch (error) {
		// Kept, not rethrown: the closing writes in the `finally` run first,
		// and what the tick ends with is decided once they have — below.
		runFailure = { error };
	} finally {
		// Caught, not thrown: a throw from here would skip the terminal event
		// below, and when the tick failed too, the flush error on its own must
		// not replace the tick's.
		try {
			await ctx.data.flushCommits();
		} catch (error) {
			flushFailure = { error };
		}

		// The cursor moves only once this tick's index mutations are in the
		// bucket. flushCommits has already dropped them when it rejects: a
		// cursor advanced past that window would skip its casts for a whole
		// rotation. Left where it is, the next tick re-sweeps the window and
		// regenerates them. The other way round is safe — a cursor PUT that
		// fails after a good flush only makes the next tick repeat it.
		if (sweepFinished && flushFailure === undefined) {
			try {
				await ctx.data.setSetting(tickCursorKey(fid), String(offset));
			} catch (error) {
				cursorFailure = { error };
			}
		}

		// Terminal event — the tick's last act, whatever failed above.
		// Without an explicit running:false write, the last mid-run snapshot
		// (a render/sweep line, no completedAt, no "failed:" line) is all
		// meta/run-status.json ever shows of this tick. It names the tick's
		// own error when there is one, else the closing failure.
		if (onProgress) {
			const completedAt = Date.now();
			const failure = runFailure ?? flushFailure ?? cursorFailure;
			const message =
				failure === undefined ? undefined : messageOf(failure.error);
			onProgress({
				running: false,
				fid,
				phase: "idle",
				startedAt,
				updatedAt: completedAt,
				completedAt,
				hydrateBudget,
				hydrated,
				unknown,
				offset,
				renders,
				scanned,
				failures,
				lastLine: message === undefined ? "done" : `failed: ${message}`,
				...(message === undefined ? {} : { error: message }),
			});
		}
	}

	// What the tick ends with: its own error, unchanged — unless the flush
	// failed too. The dropped index writes are the bigger loss, so the flush
	// leads there, with the tick's error as `cause` (the flush error thrown
	// alone would hide why the tick failed).
	if (flushFailure !== undefined) {
		throw runFailure === undefined
			? flushFailure.error
			: composeFlushFailure(flushFailure.error, runFailure.error);
	}
	if (runFailure !== undefined) {
		// A cursor that did not persist only makes the next tick repeat this
		// window, so it must not replace the tick's own error — but it is
		// reported, not dropped.
		if (cursorFailure !== undefined) {
			console.error(
				"tick: sweep cursor not persisted — the next tick repeats this window:",
				messageOf(cursorFailure.error),
			);
		}
		throw runFailure.error;
	}
	if (cursorFailure !== undefined) throw cursorFailure.error;

	return {
		feedCasts: all.length,
		unknown,
		hydrated,
		offset,
		renders,
		scanned,
		failures,
	};
};
