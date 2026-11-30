import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Cast } from "@neynar/nodejs-sdk/build/api";
import { createStoreRunContext, type RunContext } from "../ctx";
import { tagCasts } from "../jobs/read";
import { loadIndex } from "../store/indexModel";
import { MemoryStore } from "../store/memory";
import type { PutOptions, PutResult } from "../store/types";
import { makeCast } from "../test/fixtures";
import { initDb } from "./db";

// Bun loads every test file into one process, and the job tests mock
// "../lib/neynar" for their own purposes. The query-string import loads the
// REAL module regardless, so these exercise the actual pagination and
// cast-fetch logic — upstream is a fetch stub, nothing touches the network.
// (Widened to `string` so TypeScript doesn't try to resolve the query suffix.)
const realSpecifier: string = "./neynar?real=1";
const { feedWalkKey, getConversation, getCronFeed, getCasts } = (await import(
	realSpecifier
)) as typeof import("./neynar");

const realFetch = globalThis.fetch;
const hashAt = (n: number): string =>
	`0x${n.toString(16).padStart(6, "0")}${"a".repeat(34)}`;

const page = (n: number, size: number, next: boolean) => ({
	casts: Array.from({ length: size }, (_, i) =>
		makeCast({ hash: hashAt(n * 1000 + i) }),
	),
	next: next ? { cursor: `c${n}` } : undefined,
});
const PAGES = [page(1, 150, true), page(2, 150, true), page(3, 50, false)];
/** The casts of a test page (empty if that page does not exist). */
const pageCasts = (n: number): Cast[] => PAGES[n]?.casts ?? [];

let feedPages = 0;
let castsBody: unknown = { casts: [] };

const serveUpstream = (): void => {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname.includes("/farcaster/casts/")) {
			return Response.json(castsBody);
		}
		if (url.pathname.includes("/feed/user/casts/")) {
			feedPages += 1;
			const cursor = url.searchParams.get("cursor");
			return Response.json(PAGES[cursor ? Number(cursor.slice(1)) : 0]);
		}
		throw new Error(`unexpected fetch in test: ${url}`);
	}) as typeof fetch;
};

let ctx: RunContext;
let store: MemoryStore;
let errors: string[] = [];
let origError: typeof console.error;

/** A feed whose archive is known to be complete: the short-circuit's precondition. */
const archiveComplete = async (): Promise<void> => {
	await ctx.data.setSetting(feedWalkKey("casts", 3319217), "complete");
};

/** What page 2 of the casts feed answers while `page2()` returns it: null = the real page. */
const serveWithPage2 = (page2: () => Response | null): void => {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname.includes("/feed/user/casts/")) {
			feedPages += 1;
			const cursor = url.searchParams.get("cursor");
			if (cursor === "c1") {
				const answer = page2();
				if (answer) return answer;
			}
			return Response.json(PAGES[cursor ? Number(cursor.slice(1)) : 0]);
		}
		throw new Error(`unexpected fetch in test: ${url}`);
	}) as typeof fetch;
};

/** The same upstream, with page 2 of the casts feed failing with a 400 while `down()` says so. */
const serveWithFlakyPage2 = (down: () => boolean): void =>
	serveWithPage2(() =>
		down() ? new Response("upstream 400", { status: 400 }) : null,
	);

beforeEach(() => {
	initDb(":memory:");
	store = new MemoryStore();
	ctx = createStoreRunContext(store);
	feedPages = 0;
	castsBody = { casts: [] };
	serveUpstream();
	// getCasts logs every miss; keep the run quiet but keep the text
	errors = [];
	origError = console.error;
	console.error = (...a: unknown[]) => {
		errors.push(a.join(" "));
	};
});

afterEach(() => {
	globalThis.fetch = realFetch;
	console.error = origError;
});

describe("feed pagination short-circuit", () => {
	test("stops after a page whose oldest cast is already archived", async () => {
		await tagCasts(pageCasts(0), ctx); // steady state: page 1 fully known
		await archiveComplete();
		const res = await getCronFeed(3319217, ctx);
		expect(res.casts).toHaveLength(150);
		expect(feedPages).toBe(1);
	});

	test("walks through unknown history until it reaches archived casts", async () => {
		await tagCasts(pageCasts(1).slice(-1), ctx); // only end of page 2 is known
		await archiveComplete();
		const res = await getCronFeed(3319217, ctx);
		expect(res.casts).toHaveLength(300);
		expect(feedPages).toBe(2);
	});

	test("drains the whole feed when nothing is archived yet", async () => {
		const res = await getCronFeed(3319217, ctx);
		expect(res.casts).toHaveLength(350);
		expect(feedPages).toBe(3);
	});
});

describe("feed walk completeness: a cut-short crawl must not become a permanent archive hole", () => {
	test("with nothing recorded yet the first walk goes deep once; a complete walk is remembered and the next may stop early", async () => {
		await tagCasts(pageCasts(0), ctx); // steady state: page 1 fully known
		const first = await getCronFeed(3319217, ctx);
		expect(first.casts).toHaveLength(350); // every page, once
		expect(feedPages).toBe(3);
		expect(await ctx.data.getSetting(feedWalkKey("casts", 3319217))).toBe(
			"complete",
		);

		feedPages = 0;
		await getCronFeed(3319217, createStoreRunContext(store)); // a new run
		expect(feedPages).toBe(1);
	});

	test("a later page that fails is remembered: the next walk does not stop at the first page, which is archived by then", async () => {
		// The hole this closes: a catch-up tick needs page 2, page 2 fails, and
		// the tick archives page 1 as if it were the whole feed. From then on
		// page 1's oldest cast is archived, so every later walk — tick or doIt —
		// stopped right there and never reached the rest.
		let page2Down = true;
		serveWithFlakyPage2(() => page2Down);

		const firstRun = createStoreRunContext(store);
		const first = await getCronFeed(3319217, firstRun);
		expect(first.casts).toHaveLength(150); // what the walk got before it was cut short
		expect(await ctx.data.getSetting(feedWalkKey("casts", 3319217))).toBe(
			"truncated",
		);
		await tagCasts(first.casts, firstRun); // …and the tick archives exactly that

		page2Down = false;
		feedPages = 0;
		const second = await getCronFeed(3319217, createStoreRunContext(store));
		expect(second.casts).toHaveLength(350);
		expect(feedPages).toBe(3);
		expect(await ctx.data.getSetting(feedWalkKey("casts", 3319217))).toBe(
			"complete",
		);
	});

	test.each([
		[
			"a 200 without a casts array",
			{ error: "upstream envelope with HTTP 200" },
		],
	])("page 2 answering %s is not the end of the feed: the walk is cut short, and the next one reaches page 2", async (_what, body) => {
		let broken = true;
		serveWithPage2(() => (broken ? Response.json(body) : null));
		const first = await getCronFeed(3319217, createStoreRunContext(store));
		expect(first.casts).toHaveLength(150);
		expect(await ctx.data.getSetting(feedWalkKey("casts", 3319217))).toBe(
			"truncated",
		);

		broken = false;
		const later = await getCronFeed(3319217, createStoreRunContext(store));
		expect(later.casts).toHaveLength(350);
		expect(await ctx.data.getSetting(feedWalkKey("casts", 3319217))).toBe(
			"complete",
		);
	});

	test("an empty page right after a full one is asked for again before the walk gives up on it", async () => {
		let empties = 0;
		serveWithPage2(() =>
			empties++ === 0 ? Response.json({ casts: [] }) : null,
		);
		const res = await getCronFeed(3319217, ctx);
		expect(empties).toBe(2); // asked once more, and the real page came back
		expect(res.casts).toHaveLength(350);
		expect(await ctx.data.getSetting(feedWalkKey("casts", 3319217))).toBe(
			"complete",
		);
	});

	test("a full last page with no next cursor is the end of the feed: complete, not truncated for good", async () => {
		// three FULL pages, the last without a cursor
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname.includes("/feed/user/casts/")) {
				feedPages += 1;
				const cursor = url.searchParams.get("cursor");
				const n = cursor ? Number(cursor.slice(1)) + 1 : 0; // the cursor names the page before
				return Response.json(page(n, 150, n < 2));
			}
			throw new Error(`unexpected fetch in test: ${url}`);
		}) as typeof fetch;
		const res = await getCronFeed(3319217, ctx);
		expect(res.casts).toHaveLength(450);
		expect(await ctx.data.getSetting(feedWalkKey("casts", 3319217))).toBe(
			"complete",
		);
		// so the next walk may stop early (the first page is archived by now)
		await tagCasts(res.casts.slice(0, 150), ctx);
		feedPages = 0;
		await getCronFeed(3319217, createStoreRunContext(store));
		expect(feedPages).toBe(1);
	});

	test("a cut-short walk whose marker cannot be saved fails before anything is archived", async () => {
		class NoSettingsStore extends MemoryStore {
			override async put(
				key: string,
				data: Uint8Array | string,
				options?: PutOptions,
			): Promise<PutResult> {
				if (key.startsWith("settings/"))
					throw new Error("S3 PUT settings/…: HTTP 503");
				return super.put(key, data, options);
			}
		}
		serveWithFlakyPage2(() => true);
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		await expect(
			getCronFeed(3319217, createStoreRunContext(new NoSettingsStore())),
		).rejects.toThrow("could not be recorded");
		quiet.mockRestore();
	});
});

describe("getCasts: what a 200 may be read as", () => {
	test("a valid response omitting a hash tombstones it as gone upstream", async () => {
		const present = makeCast({ hash: hashAt(9001) });
		castsBody = { casts: [present] };
		const out = await getCasts([present.hash, hashAt(9002)], ctx);
		expect(out.map((c) => c.hash)).toEqual([present.hash]);
		const idx = (await loadIndex(store))?.index;
		expect(idx?.casts[present.hash]).toBeDefined();
		expect(idx?.deleted[hashAt(9002)]?.[0]).toBe("not found upstream");
	});

	test("…via either response envelope", async () => {
		const present = makeCast({ hash: hashAt(9003) });
		castsBody = { result: { casts: [present] } };
		expect(await getCasts([present.hash], ctx)).toHaveLength(1);
	});

	test("a 200 without a casts array proves nothing: no tombstones, hashes left for retry", async () => {
		for (const body of [
			{ error: "upstream envelope with HTTP 200" },
			{ casts: null },
			{ result: {} },
			"not even an object",
		]) {
			castsBody = body;
			store = new MemoryStore();
			ctx = createStoreRunContext(store);
			const requested = [hashAt(9004), hashAt(9005)];
			expect(await getCasts(requested, ctx)).toEqual([]);
			const idx = (await loadIndex(store))?.index;
			for (const hash of requested) expect(idx?.deleted[hash]).toBeUndefined();
			expect(ctx.missingCastHashes.size).toBe(2); // still missing, not "gone"
		}
		expect(errors.some((e) => e.includes("no casts array"))).toBe(true);
	});

	test("entries without a hash are neither tagged nor counted as present", async () => {
		const present = makeCast({ hash: hashAt(9006) });
		castsBody = { casts: [{ nope: 1 }, null, present] };
		const out = await getCasts([present.hash], ctx);
		expect(out).toHaveLength(1);
	});
});

describe("conversation requests", () => {
	const conversation = (cast: Cast): unknown => ({
		conversation: {
			cast,
			chronological_parent_casts: [],
			direct_replies: [],
		},
	});

	test("concurrent asks for one conversation share a single request", async () => {
		// a root cast's thread and its replies are one conversation, and casts
		// processed side by side share parents: each used to be fetched twice
		let requests = 0;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname.includes("/cast/conversation/")) {
				requests += 1;
				await new Promise((resolve) => setTimeout(resolve, 15));
				return Response.json(conversation(makeCast()));
			}
			throw new Error(`unexpected fetch in test: ${url}`);
		}) as typeof fetch;
		const hash = hashAt(9201);
		const [first, second, third] = await Promise.all([
			getConversation(hash, ctx),
			getConversation(hash, ctx),
			getConversation(hash, ctx),
		]);
		expect(requests).toBe(1);
		expect(second).toBe(first); // one result object, not three copies
		expect(third).toBe(first);
		// and a later ask is served from the run's cache
		await getConversation(hash, ctx);
		expect(requests).toBe(1);
	});

	test("a failed fetch is not remembered: the next ask fetches again", async () => {
		let requests = 0;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname.includes("/cast/conversation/")) {
				requests += 1;
				// a 200 that is not a conversation (a 5xx would be retried, slowly)
				if (requests === 1) return Response.json({ oops: true });
				return Response.json(conversation(makeCast()));
			}
			throw new Error(`unexpected fetch in test: ${url}`);
		}) as typeof fetch;
		const hash = hashAt(9202);
		await expect(getConversation(hash, ctx)).rejects.toThrow();
		await getConversation(hash, ctx);
		expect(requests).toBe(2);
	});
});

describe("getCasts: a cast the archive gains while the request is in flight", () => {
	test("is not written off as gone, though the answer omits it", async () => {
		// processQueuedCast runs its phases side by side: a conversation can
		// deliver a cast while a by-hash request for the same cast is pending
		const cast = makeCast({ hash: hashAt(9203) });
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname.includes("/farcaster/casts/")) {
				await tagCasts([cast], ctx); // the other path lands first
				return Response.json({ casts: [] }); // …and the answer omits it
			}
			throw new Error(`unexpected fetch in test: ${url}`);
		}) as typeof fetch;
		expect(await getCasts([cast.hash], ctx)).toEqual([]);
		expect(await ctx.data.isDeleted(cast.hash)).toBe(false);
		expect(await ctx.data.hasCast(cast.hash)).toBe(true);
		expect(ctx.goneUpstreamThisRun.has(cast.hash)).toBe(false);
	});
});
