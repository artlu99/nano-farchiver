import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cast, Conversation } from "@neynar/nodejs-sdk/build/api";
import { createStoreRunContext, type RunContext } from "../ctx";
import { initDb } from "../lib/db";
import { hash2filename, normalizeHash } from "../lib/helpers";
import { StatusWriter } from "../lib/runStatus";
import {
	getJSON,
	INDEX_KEY,
	loadIndex,
	loadSearchIndex,
	runStatusKey,
	settingKey,
} from "../store/indexModel";
import { MemoryStore } from "../store/memory";
import type { PutOptions, PutResult } from "../store/types";
import { makeCast, makeReply } from "../test/fixtures";
import { markCastsDeleted, tagCasts } from "./read";
import { type TickProgress, tickCursorKey } from "./tick";

// self-heal must no-op in tests: point BACKUPS_DIR at an empty temp dir
process.env.BACKUPS_DIR = mkdtempSync(
	join(tmpdir(), "farchiver-tick-backups-"),
);

const stats = { conversations: [] as string[] };
let feedCasts: Cast[] = [];
/** Set to make the feed fetch reject — upstream is down. */
let feedError: unknown;
/**
 * Casts a conversation carries that the archive lacks — replies that arrived
 * after its parent was archived: conversation hash → new casts.
 */
const discovered = new Map<string, Cast[]>();

const convFixture = (cast: Cast, replies: Cast[] = []): Conversation =>
	({
		conversation: {
			cast: { ...cast, direct_replies: replies },
			chronological_parent_casts: [],
		},
	}) as unknown as Conversation;

mock.module("../lib/neynar", () => ({
	getConversation: async (hash: string): Promise<Conversation> => {
		stats.conversations.push(hash);
		return convFixture(makeCast({ hash }), discovered.get(hash) ?? []);
	},
	getCasts: async () => [],
	getCronFeed: async (): Promise<{ casts: Cast[]; next: null }> => {
		if (feedError !== undefined) throw feedError;
		return { casts: feedCasts, next: null };
	},
	getReplies: async (): Promise<{ casts: Cast[]; next: null }> => ({
		casts: [],
		next: null,
	}),
}));

mock.module("../lib/snapchain", () => ({
	traverse: async () => [],
}));

const { runTick } = await import("./tick");

let store: MemoryStore;
let ctx: RunContext;

const hashAt = (n: number): string =>
	`0x${n.toString(16).padStart(4, "0")}${"a".repeat(36)}`;

/**
 * Makes `store.put` reject for `key` — the shape of a 5xx / transport failure
 * after S3Store's own retries — and records every PUT it is asked for, in
 * order. `lift()` makes the key writable again: the next tick, same bucket.
 */
const refusePutOf = (store: MemoryStore, key: string) => {
	const failure = new Error(`S3 PUT ${key}: HTTP 503`);
	const attempted: string[] = [];
	let refusing = true;
	const plainPut = store.put.bind(store);
	store.put = async (
		putKey: string,
		data: Uint8Array | string,
		options?: PutOptions,
	): Promise<PutResult> => {
		attempted.push(putKey);
		if (putKey === key && refusing) throw failure;
		return plainPut(putKey, data, options);
	};
	return {
		attempted,
		failure,
		lift: () => {
			refusing = false;
		},
	};
};

/** What `promise` rejected with; `undefined` when it resolved. */
const rejectionOf = (
	promise: Promise<unknown>,
): Promise<{ error: unknown } | undefined> =>
	promise.then(
		() => undefined,
		(error: unknown) => ({ error }),
	);

beforeEach(() => {
	store = new MemoryStore();
	ctx = createStoreRunContext(store);
	initDb(":memory:");
	stats.conversations = [];
	feedCasts = [];
	feedError = undefined;
	discovered.clear();
});

describe("runTick (budgeted pipeline)", () => {
	test("unknown casts consume the budget; cursor waits for the sweep", async () => {
		feedCasts = [0, 1, 2, 3, 4].map((i) => makeCast({ hash: hashAt(i) }));

		const first = await runTick(3319217, ctx, {
			hydrateBudget: 2,
			tickMs: 60_000,
		});
		expect(first.unknown).toBe(5);
		expect(first.hydrated).toBe(2);
		// rotation never ran (budget spent on unknowns) — cursor untouched
		expect(first.offset).toBe(0);
		expect(stats.conversations.length).toBe(2);

		// next tick: all casts are known now → pure rotation sweep
		const second = await runTick(3319217, ctx, {
			hydrateBudget: 2,
			tickMs: 60_000,
		});
		expect(second.unknown).toBe(0);
		expect(second.hydrated).toBe(2);
		expect(second.offset).toBe(2);
		// 4 casts hydrated total; the sweep restarted at offset 0, so the two
		// previously-hydrated casts are re-read (idempotent re-hydration)
		expect(stats.conversations.length).toBe(4);
		expect(stats.conversations).toEqual([
			hashAt(0),
			hashAt(1),
			hashAt(0),
			hashAt(1),
		]);
	});

	test("rotation wraps around the archived list", async () => {
		feedCasts = [10, 11, 12, 13].map((i) => makeCast({ hash: hashAt(i) }));
		// first pass: everything known → the sweep is what runs
		await runTick(3319217, ctx, { hydrateBudget: 10, tickMs: 60_000 });
		await ctx.data.setSetting(tickCursorKey(3319217), "3");
		stats.conversations = [];

		const second = await runTick(3319217, ctx, {
			hydrateBudget: 2,
			tickMs: 60_000,
		});
		// offset 3 wraps: positions 3 then 0
		expect(second.hydrated).toBe(2);
		expect(second.offset).toBe(1);
	});

	test("sweep reaches archived casts the short-circuited feed no longer carries", async () => {
		// archived on earlier runs — today's feed stops before them
		const older = [70, 71, 72].map((i) => makeCast({ hash: hashAt(i) }));
		await tagCasts(older, ctx);
		feedCasts = [73, 74].map((i) => makeCast({ hash: hashAt(i) }));

		const result = await runTick(3319217, ctx, {
			hydrateBudget: 10,
			tickMs: 60_000,
		});
		expect(result.unknown).toBe(2);
		for (const cast of older) {
			expect(stats.conversations).toContain(cast.hash); // swept from the archive object
		}
		// full wrap over 5 archived casts: cursor back at 0, nothing left unvisited
		expect(result.offset).toBe(0);
		expect(new Set(stats.conversations).size).toBe(5);
	});

	test("tombstoned casts are not swept", async () => {
		const gone = makeCast({ hash: hashAt(80) });
		await tagCasts([gone], ctx);
		await markCastsDeleted(
			[gone.hash],
			"self-purge (not liked by owner)",
			Date.now(),
			ctx,
		);
		stats.conversations = [];
		await runTick(3319217, ctx, { hydrateBudget: 10, tickMs: 60_000 });
		expect(stats.conversations).not.toContain(gone.hash);
	});

	test("an own cast the feed still lists is released from a 'not found upstream' tombstone, archived, and swept again", async () => {
		// a by-hash lookup wrote this tombstone earlier, on one answer that
		// merely omitted the cast; nothing used to release it, and the sweep
		// skips tombstoned casts, so its thread stayed frozen
		const cast = makeCast({ hash: hashAt(1) });
		feedCasts = [cast];
		await markCastsDeleted([cast.hash], "not found upstream", Date.now(), ctx);

		await runTick(3319217, ctx, { hydrateBudget: 5, tickMs: 60_000 });
		const index = (await loadIndex(store))?.index;
		expect(index?.deleted[cast.hash]).toBeUndefined();
		expect(index?.casts[cast.hash]).toBeDefined();

		// no longer excluded from the rotation
		stats.conversations.length = 0;
		await runTick(3319217, ctx, { hydrateBudget: 5, tickMs: 60_000 });
		expect(stats.conversations).toContain(cast.hash);
	});

	test("renders land in the bucket and the rendered map after flush", async () => {
		const cast = makeCast({ hash: hashAt(20) });
		feedCasts = [cast];
		await runTick(3319217, ctx, { hydrateBudget: 5, tickMs: 60_000 });

		const idx = (await loadIndex(store))?.index;
		const entry = idx?.casts[normalizeHash(cast.hash)];
		if (!entry) throw new Error("expected index entry for cast");
		const filename = hash2filename(cast.hash, new Date(entry[1]));
		const obj = await store.get(`out/artlu/${filename}`);
		expect(obj).not.toBeNull();
		expect(idx?.rendered.artlu?.[filename]).toBeDefined();
	});

	test("onProgress ends with a terminal running:false event", async () => {
		feedCasts = [40, 41].map((i) => makeCast({ hash: hashAt(i) }));
		const events: TickProgress[] = [];
		await runTick(3319217, ctx, {
			hydrateBudget: 5,
			tickMs: 60_000,
			onProgress: (p) => events.push(p),
		});

		const last = events[events.length - 1];
		if (!last) throw new Error("expected at least one progress event");
		expect(last.running).toBe(false);
		expect(last.phase).toBe("idle");
		expect(last.completedAt).toBeNumber();
		expect(last.lastLine).toBe("done");
		// final counters land in the terminal event (renders happened);
		// hydrated = 2 unknown-first + 2 sweep re-reads (budget 5 not spent)
		expect(last.hydrated).toBe(4);
		expect(last.renders).toBe(2);
		expect(last.scanned).toBe(2);
		// every mid-run event reports running:true
		for (const e of events.slice(0, -1)) expect(e.running).toBe(true);
	});
});

describe("runTick — how a tick ends when its closing writes fail", () => {
	const fid = 3319217;
	const cursorKey = settingKey(tickCursorKey(fid));
	const feedDown = new Error("No response received from API");

	/** One tick over the test's context, its progress events collected. */
	const tickReporting = (hydrateBudget: number, events: TickProgress[]) =>
		rejectionOf(
			runTick(fid, ctx, {
				hydrateBudget,
				tickMs: 60_000,
				onProgress: (p) => events.push(p),
			}),
		);

	/** The bucket's index as the next tick (a fresh context) will read it. */
	const archivedCasts = async () => (await loadIndex(store))?.index.casts;

	/** Five casts archived on earlier runs; today's feed no longer carries them. */
	const archiveOlderCasts = async (): Promise<Cast[]> => {
		const older = [70, 71, 72, 73, 74].map((i) =>
			makeCast({ hash: hashAt(i) }),
		);
		await tagCasts(older, ctx);
		return older;
	};

	test("the tick fails on its own: it rejects with its own error, unchanged, and the terminal event names it", async () => {
		feedError = feedDown;
		const events: TickProgress[] = [];

		const rejected = await tickReporting(5, events);

		expect(rejected?.error).toBe(feedDown);
		expect(events.at(-1)).toMatchObject({
			running: false,
			error: "No response received from API",
			lastLine: "failed: No response received from API",
		});
	});

	test("a tick that fails before its sweep writes no cursor, as before", async () => {
		await ctx.data.setSetting(tickCursorKey(fid), "3");
		const cursor = refusePutOf(store, cursorKey);
		feedError = feedDown;

		const rejected = await rejectionOf(
			runTick(fid, ctx, { hydrateBudget: 5, tickMs: 60_000 }),
		);

		expect(rejected?.error).toBe(feedDown);
		// never attempted — had it been, it would have been refused
		expect(cursor.attempted).not.toContain(cursorKey);
		expect(await ctx.data.getSetting(tickCursorKey(fid))).toBe("3");
	});

	test("the flush fails after a tick that got through: the tick rejects with the flush error, and the terminal event still lands", async () => {
		feedCasts = [30, 31].map((i) => makeCast({ hash: hashAt(i) }));
		const index = refusePutOf(store, INDEX_KEY);
		const events: TickProgress[] = [];

		const rejected = await tickReporting(5, events);

		// the tick itself got through — rendering ran; only the flush failed
		expect(events.some((e) => e.phase === "render")).toBe(true);
		expect(index.attempted.filter((key) => key === INDEX_KEY)).toHaveLength(1);
		expect(rejected?.error).toBe(index.failure);
		expect(events.at(-1)).toMatchObject({
			running: false,
			phase: "idle",
			error: "S3 PUT meta/index.json: HTTP 503",
			lastLine: "failed: S3 PUT meta/index.json: HTTP 503",
		});
		// exactly one terminal event, and nothing is reported after it
		expect(events.filter((e) => !e.running)).toHaveLength(1);
	});

	test("a failed flush still lands the terminal run status in the bucket", async () => {
		feedCasts = [32, 33].map((i) => makeCast({ hash: hashAt(i) }));
		refusePutOf(store, INDEX_KEY);
		// the poller's own sink: events are queued writes, landed by flush()
		const status = new StatusWriter(store);

		await rejectionOf(
			runTick(fid, ctx, {
				hydrateBudget: 5,
				tickMs: 60_000,
				onProgress: status.push,
			}),
		);
		await status.flush();

		// not the last mid-run snapshot the flush error used to leave behind
		expect(await getJSON<TickProgress>(store, runStatusKey)).toMatchObject({
			running: false,
			phase: "idle",
			completedAt: expect.any(Number),
			error: "S3 PUT meta/index.json: HTTP 503",
			lastLine: "failed: S3 PUT meta/index.json: HTTP 503",
		});
	});

	test("the tick and its flush both fail: the flush leads with the tick's own error as cause; the terminal event names the tick's error", async () => {
		feedError = feedDown;
		const index = refusePutOf(store, INDEX_KEY);
		const events: TickProgress[] = [];

		const rejected = await tickReporting(5, events);

		expect(rejected?.error).toBeInstanceOf(Error);
		const thrown = rejected?.error as Error;
		// not the flush error on its own, which would hide why the tick failed
		expect(thrown).not.toBe(index.failure);
		expect(thrown.cause).toBe(feedDown);
		expect(thrown.message).toContain("S3 PUT meta/index.json: HTTP 503");
		expect(thrown.message).toContain("No response received from API");
		// the dropped index writes are the bigger loss, so the flush is named first
		expect(thrown.message.indexOf("HTTP 503")).toBeLessThan(
			thrown.message.indexOf("No response"),
		);
		expect(events.at(-1)).toMatchObject({
			running: false,
			error: "No response received from API",
			lastLine: "failed: No response received from API",
		});
	});

	test("a failed flush leaves the sweep cursor where it was: the next tick re-sweeps the window and archives what the flush dropped", async () => {
		const older = await archiveOlderCasts();
		await ctx.data.setSetting(tickCursorKey(fid), "2");
		// since then, the two casts the cursor points at got replies upstream
		const swept = older.slice(2, 4);
		const replies = swept.map((cast) => {
			const reply = makeReply(cast);
			discovered.set(cast.hash, [reply]);
			return reply;
		});
		expect(replies).toHaveLength(2);
		const index = refusePutOf(store, INDEX_KEY);

		const rejected = await rejectionOf(
			runTick(fid, ctx, { hydrateBudget: 2, tickMs: 60_000 }),
		);

		expect(rejected?.error).toBe(index.failure);
		// the replies' index entries went with the flush …
		let archived = await archivedCasts();
		for (const reply of replies) {
			expect(archived?.[normalizeHash(reply.hash)]).toBeUndefined();
		}
		// … so the cursor must not have moved past them
		expect(await ctx.data.getSetting(tickCursorKey(fid))).toBe("2");

		// the next tick — a fresh context, like the poller's retry — sweeps
		// the same two casts again, and this time their replies land
		index.lift();
		stats.conversations = [];
		ctx = createStoreRunContext(store);
		const second = await runTick(fid, ctx, {
			hydrateBudget: 2,
			tickMs: 60_000,
		});
		expect(stats.conversations).toEqual(swept.map((cast) => cast.hash));
		archived = await archivedCasts();
		for (const reply of replies) {
			expect(archived?.[normalizeHash(reply.hash)]).toBeDefined();
		}
		expect(second.offset).toBe(4);
		expect(await ctx.data.getSetting(tickCursorKey(fid))).toBe("4");
	});

	test("a good flush persists the cursor where the sweep stopped", async () => {
		await archiveOlderCasts();

		const result = await runTick(fid, ctx, {
			hydrateBudget: 2,
			tickMs: 60_000,
		});

		expect(result.offset).toBe(2);
		expect(await ctx.data.getSetting(tickCursorKey(fid))).toBe("2");
	});

	test("the cursor PUT fails after a good flush: the index landed, the terminal event still lands, and the tick rejects with that error", async () => {
		feedCasts = [90, 91].map((i) => makeCast({ hash: hashAt(i) }));
		const cursor = refusePutOf(store, cursorKey);
		const events: TickProgress[] = [];

		const rejected = await tickReporting(5, events);

		// the cursor is attempted only once the index is in the bucket …
		const closingWrites = cursor.attempted.filter(
			(key) => key === INDEX_KEY || key === cursorKey,
		);
		expect(closingWrites).toEqual([INDEX_KEY, cursorKey]);
		// … and it is
		const archived = await archivedCasts();
		for (const cast of feedCasts) {
			expect(archived?.[normalizeHash(cast.hash)]).toBeDefined();
		}
		// the cursor is not — the next tick repeats this window
		expect(await ctx.data.getSetting(tickCursorKey(fid))).toBeUndefined();
		expect(rejected?.error).toBe(cursor.failure);
		expect(events.at(-1)).toMatchObject({
			running: false,
			phase: "idle",
			error: `S3 PUT ${cursorKey}: HTTP 503`,
			lastLine: `failed: S3 PUT ${cursorKey}: HTTP 503`,
		});
	});

	test("a tick that failed after its sweep rejects with its own error even when the cursor PUT fails too — and does not lose that failure", async () => {
		feedCasts = [95].map((i) => makeCast({ hash: hashAt(i) }));
		// rendering is what fails the tick: the user file cannot be written
		const render = refusePutOf(store, "out/_users_/artlu.md");
		const cursor = refusePutOf(store, cursorKey);
		const events: TickProgress[] = [];
		const said: unknown[][] = [];
		const note = (...args: unknown[]) => {
			said.push(args);
		};
		const quiet = spyOn(console, "error").mockImplementation(note);

		let rejected: { error: unknown } | undefined;
		try {
			rejected = await tickReporting(5, events);
		} finally {
			quiet.mockRestore();
		}

		expect(rejected?.error).toBe(render.failure);
		expect(events.at(-1)).toMatchObject({
			running: false,
			error: "S3 PUT out/_users_/artlu.md: HTTP 503",
			lastLine: "failed: S3 PUT out/_users_/artlu.md: HTTP 503",
		});
		// the flush had landed, so the cursor WAS attempted …
		expect(cursor.attempted).toContain(cursorKey);
		// … and its failure is reported rather than dying with the tick's error
		expect(said).toContainEqual([
			expect.stringContaining("sweep cursor not persisted"),
			"S3 PUT settings/tick_cursor:3319217.json: HTTP 503",
		]);
	});
});

describe("runTick and the search map", () => {
	test("the tick's sync adds tagged casts' full text to meta/search.json", async () => {
		const cast = makeCast({ text: "a searchable body" });
		feedCasts = [cast];
		const events: TickProgress[] = [];
		await runTick(3319217, ctx, {
			hydrateBudget: 1,
			tickMs: 60_000,
			onProgress: (p) => events.push(p),
		});
		expect(
			(await loadSearchIndex(store))?.file.texts[normalizeHash(cast.hash)],
		).toBe("a searchable body");
		// the phase ran, and the tick still ended idle
		expect(events.map((e) => e.phase)).toContain("search");
		expect(events.at(-1)?.phase).toBe("idle");
	});
});
