import type {
	Cast,
	Conversation,
	FeedResponse,
} from "@neynar/nodejs-sdk/build/api";
import { fetcher } from "itty-fetcher";
import { diff, sift, unique } from "radash";
import invariant from "tiny-invariant";
import { defaultRunContext, type RunContext } from "../ctx";
import {
	filterNonDeletedCastHashes,
	getCastFromHash,
	hasCastInDb,
	markCastsDeleted,
	tagCasts,
} from "../jobs/read";
import { absentHashes, expBackoff, normalizeHash } from "./helpers";
import { fetchWithDeadline, withTimeout } from "./timeouts";
import { timeAsync } from "./timers";

const MAX_SIZE = 10000;

// Within-run API cache (formerly db/cache.db3, then module globals here): the
// maps live on the RunContext — one archiver run = one memory space, and a
// Worker isolate must never serve a later tick a previous tick's snapshot.
// Nothing here is consulted across runs — the persistent archive lives in
// meta/index.json.

const api = fetcher({
	base: "https://haatz.quilibrium.com/v2",
	// never hang a run (src/lib/timeouts.ts)
	fetch: fetchWithDeadline(),
	headers: { "User-Agent": "curl/8.5.0" },
});

/** Verbose dump of an upstream fetch failure — shared by both paginators. */
const logUpstreamFetchError = (context: string, error: unknown): void => {
	console.error(context);
	if (error instanceof Error) {
		console.error("Error message:", error.message);
		console.error("Error stack:", error.stack);
		if ("status" in error) {
			console.error("HTTP status:", (error as { status?: number }).status);
		}
		if ("statusText" in error) {
			console.error(
				"HTTP statusText:",
				(error as { statusText?: string }).statusText,
			);
		}
		if ("response" in error) {
			console.error(
				"Response:",
				JSON.stringify((error as { response?: unknown }).response, null, 2),
			);
		}
	} else {
		console.error("Error object:", error);
		console.error("Error stringified:", JSON.stringify(error, null, 2));
	}
};

/**
 * Wrapper for retry that short-circuits on 400 (Bad Request) errors
 * since these are client errors that won't succeed on retry
 */
const retryWithSkip = async <T>(
	options: { times: number; backoff: (i: number) => number },
	fn: () => Promise<T>,
): Promise<T> => {
	let lastError: unknown;
	for (let i = 0; i < options.times; i++) {
		try {
			return await fn();
		} catch (error) {
			lastError = error;
			// Log the error for debugging
			if (i === 0) {
				// Log first attempt error
				if (error && typeof error === "object" && "status" in error) {
					const status = (error as { status?: number }).status;
					const message =
						"message" in error
							? (error as { message?: string }).message
							: "Unknown error";
					console.error(
						`Request failed (attempt ${i + 1}/${options.times}): HTTP ${status} - ${message}`,
					);
				} else {
					console.error(
						`Request failed (attempt ${i + 1}/${options.times}):`,
						error,
					);
				}
			}

			// Check if it's a 400 error (client error) - don't retry these
			if (
				error &&
				typeof error === "object" &&
				"status" in error &&
				(error as { status?: number }).status === 400
			) {
				console.error(
					"400 Bad Request error detected - skipping retries",
					error,
				);
				throw error;
			}

			// For other errors, wait and retry
			if (i < options.times - 1) {
				const delay = options.backoff(i);
				console.log(
					`Retrying in ${delay}ms (attempt ${i + 2}/${options.times})...`,
				);
				await new Promise((resolve) => setTimeout(resolve, delay));
			}
		}
	}
	console.error(`All ${options.times} retry attempts failed`);
	throw lastError;
};

/**
 * Whether the last walk of a feed reached its end — a settings row per fid
 * and feed: "complete" or "truncated".
 *
 * The short-circuit in `paginateFeedResponse` ("the oldest cast on this page
 * is archived, so every older one is too") is only sound on top of a COMPLETE
 * archive. A walk that is cut short — a later page failing — still lands its
 * first page in the archive, and the next walk would then stop right there:
 * the casts beyond it would never be archived again, not by a tick and not by
 * `bun run doIt`. So a cut-short walk is remembered, and while it is, a walk
 * goes to the end instead of trusting its first page. With no row yet the
 * archive is not trusted either: the first walk goes deep once.
 */
export const feedWalkKey = (feed: string, fid: number): string =>
	`feed_walk_${feed}:${fid}`;
const FEED_WALK_TRUNCATED = "truncated";
const FEED_WALK_COMPLETE = "complete";

const recordFeedWalk = async (
	ctx: RunContext,
	key: string,
	complete: boolean,
): Promise<void> => {
	const value = complete ? FEED_WALK_COMPLETE : FEED_WALK_TRUNCATED;
	if ((await ctx.data.getSetting(key)) === value) return;
	try {
		await ctx.data.setSetting(key, value);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		if (complete) {
			// Harmless: the row still says truncated, so the next run walks
			// the whole feed once more than it needs to.
			console.warn(
				`feed walk marker not saved (${reason}) — the next run walks the whole feed again`,
			);
			return;
		}
		// A cut-short walk MUST leave its marker: without it the next walk
		// stops at the first page — archived by now — and never reaches the
		// rest. Fail here, while nothing of this walk has been archived.
		throw new Error(
			`feed walk was cut short and that could not be recorded (${reason})`,
			{ cause: error },
		);
	}
};

/**
 * Helper function to paginate through Neynar API responses using cursor-based pagination
 * Collects all pages up to MAX_SIZE and returns a combined FeedResponse
 */
const paginateFeedResponse = async (
	url: string,
	feed: string,
	fid: number,
	limit: number,
	baseParams: Record<string, string | number | boolean>,
	ctx: RunContext = defaultRunContext(),
): Promise<FeedResponse> => {
	const allCasts: Cast[] = [];
	let cursor: string | undefined;
	let hasMore = true;
	let firstResponse: FeedResponse | undefined;
	const walkKey = feedWalkKey(feed, fid);
	// Only a walk on top of a complete archive may stop at known territory
	// (see feedWalkKey).
	const mayStopEarly =
		(await ctx.data.getSetting(walkKey)) === FEED_WALK_COMPLETE;
	// Set when the walk ends because the feed does, or because it reached
	// archived territory it may trust — as opposed to a page failing or
	// answering something that is not a feed.
	let reachedEnd = false;
	let askedAgainForEmptyPage = false;

	while (hasMore && allCasts.length < MAX_SIZE) {
		const fetchPage = async () => {
			const params: Record<string, string | number | boolean> = {
				...baseParams,
				limit,
			};
			if (cursor) {
				params.cursor = cursor;
			}
			return api.get<FeedResponse>(url, { query: params });
		};

		try {
			const res = await retryWithSkip(
				{ times: 3, backoff: expBackoff },
				fetchPage,
			);

			// Store first response as template for structure
			if (!firstResponse) {
				firstResponse = res;
			}

			// Only a recognised page may be read as the end of the feed. A 200
			// whose body has no casts array proves nothing (as in getCasts
			// below): read as "the feed ends here", it would be recorded as a
			// complete walk, and every later one would stop at its first page.
			if (!Array.isArray(res.casts)) {
				console.warn(
					`WARNING: feed page has no casts array — walk not complete. Response keys: ${Object.keys(res).join(", ")}`,
				);
				break;
			}
			if (res.casts.length === 0) {
				// An empty page right after a full one can be an anomaly (an
				// expired cursor): ask for the same page once more before
				// believing it. A walk that asked for nothing yet is just empty.
				if (allCasts.length > 0 && !askedAgainForEmptyPage) {
					askedAgainForEmptyPage = true;
					console.warn("WARNING: empty page after a full one — asking again");
					continue;
				}
				console.warn(
					`WARNING: Response has no casts! Response keys: ${Object.keys(res).join(", ")}`,
				);
				hasMore = false;
				reachedEnd = true;
				break;
			}

			allCasts.push(...res.casts);

			// Short-circuit for incremental runs: if the oldest cast on this
			// page is already in the archive, all subsequent pages will be
			// older and known. This has to LEAVE the loop — the `hasMore = …`
			// below used to overwrite the flag, so the "stop" only logged.
			// Trusted only on top of a complete archive (see feedWalkKey).
			if (mayStopEarly) {
				const lastCastOnPage = res.casts.at(-1);
				if (lastCastOnPage && (await hasCastInDb(lastCastOnPage.hash, ctx))) {
					console.log(
						`Stopping pagination: oldest cast on page (${lastCastOnPage.hash.slice(0, 10)}...) already in queue`,
					);
					reachedEnd = true;
					break;
				}
			}

			// Check if there's a next page
			const previousCursor = cursor;
			const newCursor = res.next?.cursor ?? undefined;
			cursor = newCursor;
			hasMore = !!cursor && res.casts.length === limit;
			// A full page with no next cursor is the end of the feed too.
			if (!newCursor) {
				hasMore = false;
				reachedEnd = true;
			}

			// Stop if we got fewer than requested (last page)
			if (res.casts.length < limit) {
				hasMore = false;
				reachedEnd = true;
				console.log(
					`Stopping pagination: got ${res.casts.length} casts (less than ${limit})`,
				);
			}

			// Safety check: if cursor didn't change, we might be stuck in a loop
			if (previousCursor && cursor && previousCursor === cursor) {
				console.warn(
					`WARNING: Cursor didn't change! Previous: ${previousCursor.substring(0, 50)}, New: ${cursor.substring(0, 50)}`,
				);
				hasMore = false; // Stop to avoid infinite loop
				reachedEnd = true;
			}
		} catch (error) {
			logUpstreamFetchError(
				`Error fetching paginated page (url: ${url}, cursor: ${cursor})`,
				error,
			);
			// Gracefully return what we have so far. The walk is NOT complete:
			// recorded below, so that the next one does not trust its first page.
			break;
		}
	}

	// Return a FeedResponse with all casts combined
	// Use the structure from the first response, but replace casts with all collected casts
	if (!firstResponse) {
		throw new Error("No response received from API");
	}
	// MAX_SIZE is everything a walk can ever return: at that point the archive
	// is as complete as the short-circuit needs it to be.
	if (allCasts.length >= MAX_SIZE) reachedEnd = true;
	await recordFeedWalk(ctx, walkKey, reachedEnd);

	return {
		...firstResponse,
		casts: allCasts,
		next: null, // No more pages since we collected them all
	} as unknown as FeedResponse;
};

/**
 * Cached, fully-paginated feed fetch. The per-fid cache is a within-run
 * memo: the first caller pays the pagination, everyone else parses JSON.
 */
const cachedPaginatedFeed = async (
	cache: Map<number, string>,
	fid: number,
	feed: string,
	url: string,
	limit: number,
	baseParams: Record<string, string | number | boolean>,
	ctx: RunContext,
): Promise<FeedResponse> => {
	const cached = cache.get(fid);
	if (cached) {
		return JSON.parse(cached) as FeedResponse;
	}
	const res = await paginateFeedResponse(
		url,
		feed,
		fid,
		limit,
		baseParams,
		ctx,
	);
	cache.set(fid, JSON.stringify(res));
	return res;
};

export const getCronFeed = (
	fid: number,
	ctx: RunContext = defaultRunContext(),
): Promise<FeedResponse> =>
	cachedPaginatedFeed(
		ctx.feedCache,
		fid,
		"casts",
		"/farcaster/feed/user/casts/",
		150,
		{ include_replies: false, fid },
		ctx,
	);

export const getReplies = (
	fid: number,
	ctx: RunContext = defaultRunContext(),
): Promise<FeedResponse> =>
	cachedPaginatedFeed(
		ctx.repliesCache,
		fid,
		"replies",
		"/farcaster/feed/user/replies_and_recasts/",
		50,
		{ filter: "replies", fid },
		ctx,
	);

/**
 * Helper function to paginate through Conversation responses
 * Merges nested arrays (direct_replies, chronological_parent_casts) across pages
 */
const paginateConversation = async (
	url: string,
	baseParams: Record<string, string | number | boolean>,
): Promise<Conversation> => {
	const limit = 50;
	let mergedConversation: Conversation | undefined;
	let cursor: string | undefined;
	let hasMore = true;

	while (hasMore) {
		const fetchPage = async () => {
			const params: Record<string, string | number | boolean> = {
				...baseParams,
				limit,
			};
			if (cursor) {
				params.cursor = cursor;
			}
			return api.get<Conversation>(url, { query: params });
		};

		try {
			const res = await retryWithSkip(
				{ times: 5, backoff: expBackoff },
				fetchPage,
			);

			if (!mergedConversation) {
				// First page - use as base
				// It must BE a conversation: a 200 with another shape would
				// otherwise come back as one.
				if (!res?.conversation?.cast) {
					throw new Error(
						`gateway response has no conversation (keys: ${Object.keys(res ?? {}).join(", ")})`,
					);
				}
				mergedConversation = res;
			} else {
				// Merge subsequent pages into the first response
				// Merge direct_replies
				if (res.conversation.cast.direct_replies) {
					mergedConversation.conversation.cast.direct_replies = [
						...(mergedConversation.conversation.cast.direct_replies || []),
						...res.conversation.cast.direct_replies,
					];
				}

				// Merge chronological_parent_casts
				if (res.conversation.chronological_parent_casts) {
					mergedConversation.conversation.chronological_parent_casts = [
						...(mergedConversation.conversation.chronological_parent_casts ||
							[]),
						...res.conversation.chronological_parent_casts,
					];
				}
			}

			// Check if there's a next page
			cursor = res.next?.cursor ?? undefined;
			hasMore = !!cursor;

			// Stop if we got fewer than requested (last page)
			// For conversations, we check if we got a full page of replies
			const replyCount = res.conversation.cast.direct_replies?.length || 0;
			if (replyCount < limit) {
				hasMore = false;
			}
		} catch (error) {
			logUpstreamFetchError(
				`Error fetching paginated conversation page (url: ${url}, cursor: ${cursor})`,
				error,
			);
			// Gracefully return what we have so far
			break;
		}
	}

	// Clear the next cursor since we've collected all pages
	if (mergedConversation) {
		mergedConversation.next = undefined;
	}

	if (!mergedConversation) {
		throw new Error("Failed to fetch conversation");
	}

	return mergedConversation;
};

export const getConversation = async (
	hash: string,
	ctx: RunContext = defaultRunContext(),
): Promise<Conversation> => {
	// Check cache first
	const cached = ctx.conversationCache.get(hash);
	if (cached) {
		return JSON.parse(cached) as Conversation;
	}

	// A request for this conversation may already be in flight (a root
	// cast's thread and its replies are one conversation; casts processed
	// concurrently share parents): share it instead of asking again.
	const inFlight = ctx.conversationInFlight.get(hash);
	if (inFlight) return inFlight;

	const fetching = timeAsync("conversation", () =>
		paginateConversation("/farcaster/cast/conversation/", {
			reply_depth: 5,
			include_chronological_parent_casts: true,
			identifier: hash,
			type: "hash",
		}),
	)
		.then((res) => {
			// Cache the complete paginated result
			ctx.conversationCache.set(hash, JSON.stringify(res));
			return res;
		})
		.finally(() => {
			ctx.conversationInFlight.delete(hash);
		});
	ctx.conversationInFlight.set(hash, fetching);
	return fetching;
};

/**
 * Independent second source for "is this cast still upstream?" — the Neynar
 * casts endpoint, bypassing the archive (getCasts answers from the archive
 * for anything already stored). true / false / null (unreachable, or a
 * response shape we don't recognize). Nothing may write a "gone" tombstone
 * on the strength of one endpoint's 404 alone.
 */
export const castExistsUpstream = async (
	hash: string,
): Promise<boolean | null> => {
	const target = normalizeHash(hash);
	try {
		const res = await withTimeout(
			api.get<
				| { result?: { casts?: unknown } }
				| { casts?: unknown }
				| Record<string, unknown>
			>(`/farcaster/casts/?casts=${target}`),
			{
				timeoutMs: 5000,
				timeoutMessage: "Timed out waiting for response (5s)",
			},
		);
		const casts =
			res && typeof res === "object" && "result" in res
				? (res as { result?: { casts?: unknown } }).result?.casts
				: (res as { casts?: unknown }).casts;
		if (!Array.isArray(casts)) return null;
		return casts.some(
			(cast) =>
				!!cast &&
				typeof cast === "object" &&
				typeof (cast as Cast).hash === "string" &&
				normalizeHash((cast as Cast).hash) === target,
		);
	} catch {
		return null;
	}
};

/**
 * Fetch casts by hash. `ctx` decides where the results land — cache checks,
 * tombstones, and (critically) the fetched rows themselves all go through
 * `ctx.data`. Never rely on the implicit default here: the prod run context is
 * the bucket, and tagging into the SQLite default instead leaves the bucket
 * index permanently missing rows (the "[parent unavailable]" timeline bug).
 */
export const getCasts = async (
	hashes: string[],
	ctx: RunContext = defaultRunContext(),
): Promise<Cast[]> => {
	invariant(hashes.length > 0, "hashes is empty");
	invariant(hashes.length <= 25, "hashes can't be more than 25 at a time");

	// check cache for each hash
	const cachedCasts = sift(
		await Promise.all(
			hashes.map((hash) => getCastFromHash(hash, undefined, ctx)),
		),
	);
	const seenHashes = unique(cachedCasts.map((cast) => cast.hash));
	const unseenHashes = diff(hashes, seenHashes);

	if (unseenHashes.length > 0) {
		const fetchHashes = await filterNonDeletedCastHashes(unseenHashes, ctx);
		if (fetchHashes.length === 0) return cachedCasts;
		try {
			const res = await timeAsync("casts", () =>
				withTimeout(
					api.get<
						| { result: { casts: Cast[] } }
						| { casts: Cast[] }
						| Record<string, unknown>
					>(`/farcaster/casts/?casts=${fetchHashes.join(",")}`),
					{
						timeoutMs: 5000, // 5 seconds
						timeoutMessage: "Timed out waiting for response (5s)",
						warnAfterMs: 3000, // 3 seconds
						warn: () => {
							for (const hash of fetchHashes) {
								console.log(`still waiting for response for hash ${hash}`);
							}
						},
						onTimeout: () => {
							// Timeout is not proof a cast is gone — leave it missing
							// so later rounds (or runs) retry instead of deleting.
							console.log(
								`casts request timed out; ${fetchHashes.length} hash(es) left for retry`,
							);
						},
					},
				),
			);
			// Only a recognized success shape may be read as "upstream answered".
			// A 200 without a casts array (proxy error envelope, upstream shape
			// drift) proves nothing: reading it as "every hash omitted" would
			// tombstone the whole batch "not found upstream" — a reason no
			// resume rule ever releases. Leave the hashes missing instead.
			const rawCasts =
				res && typeof res === "object" && "result" in res
					? (res as { result?: { casts?: unknown } }).result?.casts
					: (res as { casts?: unknown }).casts;
			if (!Array.isArray(rawCasts)) {
				console.error(
					`casts response has no casts array — leaving ${fetchHashes.length} hash(es) for retry`,
				);
				return cachedCasts;
			}
			const fetchedCasts = rawCasts.filter(
				(cast): cast is Cast =>
					!!cast &&
					typeof cast === "object" &&
					typeof (cast as Cast).hash === "string",
			);
			// A successful response that omits a hash is upstream confirming
			// the cast no longer exists — record it as deleted.
			const absent = absentHashes(fetchHashes, fetchedCasts);
			// A hash the archive gained while the request was in flight (a
			// conversation tagged it) is not absent: the answer contradicts
			// what this run just saw, and a tombstone would hide a live cast.
			const stillAbsent: string[] = [];
			for (const hash of absent) {
				if (!(await ctx.data.hasCast(hash))) stillAbsent.push(hash);
			}
			if (stillAbsent.length > 0) {
				await markCastsDeleted(
					stillAbsent,
					"not found upstream",
					Date.now(),
					ctx,
				);
				// Remembered for this run: self-heal (src/lib/backup.ts) must
				// not rebuild a cast on a tombstone written moments earlier by
				// the same run.
				for (const hash of stillAbsent)
					ctx.goneUpstreamThisRun.add(normalizeHash(hash));
			}
			// update cache for unseen hashes
			await tagCasts(fetchedCasts, ctx);
			return [...cachedCasts, ...fetchedCasts];
		} catch (error: unknown) {
			console.error(
				"Error getting casts",
				(error as { statusText?: string })?.statusText ??
					(error as Error)?.message,
			);
			return cachedCasts;
		}
	}
	return cachedCasts;
};
