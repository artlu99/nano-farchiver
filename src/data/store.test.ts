import { beforeEach, describe, expect, test } from "bun:test";
import type { Cast } from "@neynar/nodejs-sdk/build/api";
import { createStoreRunContext, type RunContext } from "../ctx";
import {
	countReplies,
	filterNonDeletedCastHashes,
	getCastFromHash,
	getMissingCastCount,
	hasCastInDb,
	isCastDeleted,
	markCastsDeleted,
	missingParentHashes,
	missingQuotedHashes,
	tagCast,
	tagCasts,
} from "../jobs/read";
import { castsLoop } from "../jobs/write";
import { hash2filename, normalizeHash } from "../lib/helpers";
import {
	castKey,
	commitIndex,
	deletedKey,
	emptyIndex,
	getJSON,
	listAllKeys,
	loadIndex,
	loadSearchIndex,
	saveIndex,
	userKey,
} from "../store/indexModel";
import { MemoryStore } from "../store/memory";
import type { PutOptions, PutResult } from "../store/types";
import {
	makeCast,
	makeHash,
	makeReply,
	withQuoteEmbed,
} from "../test/fixtures";

let store: MemoryStore;
let ctx: RunContext;

beforeEach(() => {
	store = new MemoryStore();
	ctx = createStoreRunContext(store);
});

const index = async () => (await loadIndex(store))?.index;

describe("tagCast (store-backed)", () => {
	test("writes cast + user objects and index entries", async () => {
		const cast = makeCast();
		await tagCast(cast, ctx);
		expect(await getJSON<Cast>(store, castKey(cast.hash))).toEqual(cast);
		expect(await getJSON(store, userKey(cast.author.fid))).toMatchObject({
			fid: cast.author.fid,
			username: "artlu",
		});
		const idx = await index();
		expect(idx?.casts[normalizeHash(cast.hash)]).toBeDefined();
		expect(idx?.users[String(cast.author.fid)]).toEqual({
			username: "artlu",
		});
	});

	test("is idempotent: re-tag does not duplicate", async () => {
		const cast = makeCast();
		await tagCast(cast, ctx);
		await tagCast(cast, ctx);
		const idx = await index();
		expect(Object.keys(idx?.casts ?? {})).toHaveLength(1);
		expect(Object.keys(idx?.users ?? {})).toHaveLength(1);
	});

	test("normalizes parent_hash/parent_fid into the index entry", async () => {
		const parent = makeCast();
		const reply = makeCast({
			parent_hash: parent.hash.replace(/^0x/, ""),
			parent_author: { fid: 99 },
		});
		await tagCast(reply, ctx);
		const idx = await index();
		expect(idx?.casts[normalizeHash(reply.hash)]?.[2]).toBe(parent.hash);
		expect(idx?.casts[normalizeHash(reply.hash)]?.[3]).toBe(99);
		expect(idx?.casts[normalizeHash(reply.hash)]?.[0]).toBe(3319217);
	});

	test("never resurrects tombstoned casts", async () => {
		const cast = makeCast();
		await markCastsDeleted([cast.hash], "test", Date.now(), ctx);
		await tagCast(cast, ctx);
		const idx = await index();
		expect(idx?.casts[normalizeHash(cast.hash)]).toBeUndefined();
		expect(await hasCastInDb(cast.hash, ctx)).toBe(true);
	});

	test("bumps parent replyCount as replies are tagged", async () => {
		const parent = makeCast();
		await tagCast(parent, ctx);
		await tagCast(makeReply(parent), ctx);
		await tagCast(makeReply(parent), ctx);
		const idx = await index();
		expect(idx?.casts[normalizeHash(parent.hash)]?.[4]).toBe(2);
	});
});

describe("hasCastInDb / tombstones (store-backed)", () => {
	test("accepts 0x and bare hash forms", async () => {
		const cast = makeCast();
		await tagCast(cast, ctx);
		expect(await hasCastInDb(cast.hash, ctx)).toBe(true);
		expect(await hasCastInDb(cast.hash.replace(/^0x/, ""), ctx)).toBe(true);
		expect(await hasCastInDb(makeHash(), ctx)).toBe(false);
	});

	test("tombstone objects + index entry, filters by either form", async () => {
		const keep = makeHash();
		const drop = makeHash();
		await markCastsDeleted([drop], "test", Date.now(), ctx);
		expect(await getJSON(store, deletedKey(drop))).toMatchObject({
			reason: "test",
		});
		expect(await isCastDeleted(drop, ctx)).toBe(true);
		expect(await isCastDeleted(drop.replace(/^0x/, ""), ctx)).toBe(true);
		expect(
			await filterNonDeletedCastHashes([keep, drop.replace(/^0x/, "")], ctx),
		).toEqual([keep]);
	});
});

describe("countReplies (store-backed)", () => {
	test("matches on parent_hash and parent_fid together", async () => {
		const parent = makeCast();
		await tagCast(parent, ctx);
		await tagCast(makeReply(parent), ctx);

		const other = makeCast({ author: { fid: 42 } });
		await tagCast(other, ctx);
		await tagCast(
			makeCast({
				parent_hash: parent.hash,
				parent_author: { fid: other.author.fid },
			}),
			ctx,
		);

		expect(await countReplies(parent.author.fid, parent.hash, ctx)).toBe(1);
		expect(await countReplies(other.author.fid, parent.hash, ctx)).toBe(1);
		expect(await countReplies(parent.author.fid, other.hash, ctx)).toBe(0);
	});
});

describe("getCastFromHash (store-backed)", () => {
	test("roundtrips stored cast data with bare hash lookup", async () => {
		const cast = makeCast();
		await tagCast(cast, ctx);
		const fetched = await getCastFromHash(
			cast.hash.replace(/^0x/, ""),
			cast.author.fid,
			ctx,
		);
		expect(fetched?.hash).toBe(cast.hash);
	});

	test("returns undefined for deleted casts without tracking them as missing", async () => {
		const cast = makeCast();
		await tagCast(cast, ctx);
		await markCastsDeleted([cast.hash], "test", Date.now(), ctx);
		expect(
			await getCastFromHash(cast.hash, cast.author.fid, ctx),
		).toBeUndefined();
	});

	test("tracks missing hashes and clears them on tagCast", async () => {
		const before = getMissingCastCount(ctx);
		const hash = makeHash();
		expect(await getCastFromHash(hash, undefined, ctx)).toBeUndefined();
		expect(getMissingCastCount(ctx)).toBe(before + 1);
		await tagCast(makeCast({ hash }), ctx);
		expect(getMissingCastCount(ctx)).toBe(before);
	});

	test("fid mismatch returns undefined", async () => {
		const cast = makeCast();
		await tagCast(cast, ctx);
		expect(
			await getCastFromHash(cast.hash, cast.author.fid + 1, ctx),
		).toBeUndefined();
	});
});

describe("hydration anti-joins (store-backed)", () => {
	test("missingParentHashes finds absent parents, skips deleted", async () => {
		const parent = makeCast();
		const deletedParent = makeCast();
		await markCastsDeleted([deletedParent.hash], "test", Date.now(), ctx);

		await tagCast(makeReply(parent), ctx);
		await tagCast(makeReply(deletedParent), ctx);

		expect(await missingParentHashes(ctx)).toEqual([parent.hash]);

		await tagCast(parent, ctx);
		expect(await missingParentHashes(ctx)).toEqual([]);
	});

	test("missingQuotedHashes matches quote embeds", async () => {
		const quotedPresent = makeCast();
		const quotedAbsent = makeCast();
		const quotedDeleted = makeCast();
		const embedPresent = withQuoteEmbed(quotedPresent);
		const embedAbsent = withQuoteEmbed(quotedAbsent);
		const embedDeleted = withQuoteEmbed(quotedDeleted);
		await markCastsDeleted([quotedDeleted.hash], "test", Date.now(), ctx);

		await tagCasts([embedPresent, embedAbsent, embedDeleted], ctx);
		await tagCast(quotedPresent, ctx);

		expect(await missingQuotedHashes(ctx)).toEqual([quotedAbsent.hash]);
		const idx = await index();
		expect(idx?.quotes[normalizeHash(embedPresent.hash)]).toEqual([
			quotedPresent.hash,
		]);
	});
});

describe("listings (store-backed)", () => {
	test("listCasts is hash-ordered; per-fid hash list matches", async () => {
		const a = makeCast();
		const b = makeCast();
		await tagCasts([b, a], ctx);
		const refs = await ctx.data.listCasts();
		expect(refs.map((r) => r.hash)).toEqual(
			[a.hash, b.hash].sort((x, y) => x.localeCompare(y)),
		);
		for (const ref of refs) {
			expect(await ctx.data.listCastHashesByFid(ref.fid)).toContain(ref.hash);
		}
		expect(await ctx.data.listUserFids()).toEqual([3319217]);
	});
});

describe("tombstone ledger + heal (store-backed)", () => {
	test("listDeleted is newest-first; unmarkDeleted releases", async () => {
		const first = makeHash();
		const second = makeHash();
		await markCastsDeleted([first], "test", 1000, ctx);
		await markCastsDeleted(
			[second],
			"self-purge (not liked by owner)",
			2000,
			ctx,
		);
		const ledger = await ctx.data.listDeleted();
		expect(ledger.map((entry) => entry.hash)).toEqual([second, first]);
		expect(ledger[0]?.reason).toBe("self-purge (not liked by owner)");

		await ctx.data.unmarkDeleted(second);
		expect(await ctx.data.listDeleted()).toHaveLength(1);
		expect(await store.get(deletedKey(second))).toBeNull();
	});

	test("restoreTombstonedCast stores cast + tombstone, idempotently", async () => {
		const cast = makeCast();
		await ctx.data.restoreTombstonedCast(cast, "restored from backup", 5000);
		expect(await getJSON<Cast>(store, castKey(cast.hash))).toEqual(cast);
		expect(await getJSON(store, deletedKey(cast.hash))).toMatchObject({
			reason: "restored from backup",
		});
		const idx = await index();
		expect(idx?.casts[normalizeHash(cast.hash)]).toBeDefined();
		expect(idx?.deleted[normalizeHash(cast.hash)]).toBeDefined();

		// re-heal does not duplicate or resurrect differently
		await ctx.data.restoreTombstonedCast(cast, "restored from backup", 6000);
		expect(await ctx.data.listDeleted()).toHaveLength(1);
	});

	test("castsLoop renders through the store sink", async () => {
		const parent = makeCast();
		await tagCasts([parent], ctx);
		await castsLoop("ignored-by-store-sink", ctx);
		const rel = `artlu/${hash2filename(parent.hash, parent.timestamp)}`;
		const obj = await store.get(`out/${rel}`);
		expect(obj).not.toBeNull();
		expect(obj && new TextDecoder().decode(obj.body)).toContain("hello");
		// second run: no rewrite (skip-if-rendered read path)
		const before = obj?.etag;
		await castsLoop("ignored-by-store-sink", ctx);
		expect((await store.get(`out/${rel}`))?.etag).toBe(before);
	});
});

describe("deferred commits (store backend)", () => {
	test("mutations stay in memory until flush, then land as one write", async () => {
		const cast = makeCast();
		await ctx.data.deferCommits();
		await tagCast(cast, ctx);
		await markCastsDeleted(["0xdead0"], "test", 1000, ctx);

		// visible to in-run reads immediately (single-writer authority)
		expect(await hasCastInDb("0xdead0", ctx)).toBe(true);
		// but not yet committed to the store
		expect(await loadIndex(store)).toBeNull();
		expect(await store.get(castKey(cast.hash))).not.toBeNull(); // objects land eagerly

		await ctx.data.flushCommits();
		const idx = (await loadIndex(store))?.index;
		expect(idx?.casts[normalizeHash(cast.hash)]).toBeDefined();
		expect(idx?.deleted["0xdead0"]).toBeDefined();
		expect(await hasCastInDb("0xdead0", ctx)).toBe(true);
	});

	test("flush wins over a racing writer (single-writer last word)", async () => {
		await ctx.data.deferCommits();
		await tagCast(makeCast({ hash: "0xabc0" }), ctx);
		// a concurrent writer lands a different index first (etag moves)
		await saveIndex(store, emptyIndex(), undefined);
		await ctx.data.flushCommits();

		const idx = (await loadIndex(store))?.index;
		expect(idx?.casts["0xabc0"]).toBeDefined();
	});

	test("losing the If-Match race rebases instead of clobbering the other writer", async () => {
		const cast = makeCast();
		await ctx.data.deferCommits();
		await tagCasts([cast], ctx); // this run buffers its index edit

		// another writer (e.g. the purge CLI) commits a tombstone meanwhile
		const other = createStoreRunContext(store);
		await markCastsDeleted(
			[cast.hash],
			"self-purge (not liked by owner)",
			Date.now(),
			other,
		);

		await ctx.data.flushCommits();

		const idx = (await loadIndex(store))?.index;
		expect(idx?.casts[cast.hash]).toBeDefined(); // our mutation landed…
		expect(idx?.deleted[cast.hash]?.[0]).toBe(
			"self-purge (not liked by owner)",
		); // …and theirs survived
		expect(await ctx.data.isDeleted(cast.hash)).toBe(true); // in-run cache agrees
	});

	test("renders marked during defer are flushed too", async () => {
		const parent = makeCast();
		await ctx.data.deferCommits();
		await tagCasts([parent], ctx);
		await castsLoop("ignored", ctx);
		await ctx.data.flushCommits();

		const idx = (await loadIndex(store))?.index;
		const filename = hash2filename(parent.hash, parent.timestamp);
		expect(idx?.rendered.artlu?.[filename]).toBeDefined();
	});
});

describe("reactions + settings (store-backed)", () => {
	test("upsert + full-refresh delete of stale keys, fid-scoped", async () => {
		await ctx.data.upsertReactions(3319217, [
			{ hash: "0xaaa1", type: "like", updatedAt: 1 },
			{ hash: "0xbbb2", type: "like", updatedAt: 2 },
		]);
		await ctx.data.upsertReactions(42, [
			{ hash: "0xaaa1", type: "like", updatedAt: 3 },
		]);
		// new run touches only 0xaaa1 → 0xbbb2 goes stale for this fid,
		// fid 42's like is untouched (fid-scoped keys)
		await ctx.data.deleteReactionsNotIn(3319217, [
			{ hash: "0xaaa1", type: "like" },
		]);
		const keys = await listAllKeys(store, "reactions/");
		expect(keys).toContain("reactions/3319217/aaa1#like.json");
		expect(keys).toContain("reactions/42/aaa1#like.json");
		expect(keys).not.toContain("reactions/3319217/bbb2#like.json");
	});

	test("getSetting/setSetting roundtrip", async () => {
		await ctx.data.setSetting("purge_min_age_days", "30");
		expect(await ctx.data.getSetting("purge_min_age_days")).toBe("30");
		await ctx.data.setSetting("purge_min_age_days:42", "3");
		expect(await ctx.data.getSetting("purge_min_age_days:42")).toBe("3");
	});
});

describe("index writes fail closed (store backend)", () => {
	// A store whose PUT fails for one key with a non-precondition error —
	// the shape of a 5xx / transport failure after S3Store's retries.
	class FlakyStore extends MemoryStore {
		failKey: string | undefined;
		override async put(
			key: string,
			data: Uint8Array | string,
			options?: PutOptions,
		): Promise<PutResult> {
			if (key === this.failKey) throw new Error("S3 PUT: HTTP 503");
			return super.put(key, data, options);
		}
	}

	test("rebase keeps an entry the other writer already committed intact", async () => {
		const cast = makeCast();
		await ctx.data.deferCommits(); // this run's snapshot: cast unknown
		// …but another writer tags it (and a reply) before this run flushes
		const other = createStoreRunContext(store);
		await tagCasts([cast], other);
		await tagCasts([makeReply(cast)], other);
		expect((await loadIndex(store))?.index?.casts[cast.hash]?.[4]).toBe(1);

		await tagCasts([cast], ctx); // classified fresh against the stale snapshot
		await ctx.data.flushCommits();

		const entry = (await loadIndex(store))?.index?.casts[cast.hash];
		expect(entry?.[4]).toBe(1); // not reset by the replayed insert
	});

	test("a failed create-only write propagates instead of passing as 'already exists'", async () => {
		const flaky = new FlakyStore();
		flaky.failKey = castKey("0xbeef");
		const data = createStoreRunContext(flaky).data;
		await expect(
			data.restoreTombstonedCast(
				makeCast({ hash: "0xbeef" }),
				"restored from backup",
				1,
			),
		).rejects.toThrow("HTTP 503");
		// nothing was committed: no index entry can point at a missing object
		const idx = (await loadIndex(flaky))?.index;
		expect(idx?.casts["0xbeef"]).toBeUndefined();
		expect(idx?.deleted["0xbeef"]).toBeUndefined();
	});

	test("overlapping batches touching the same reply count it once", async () => {
		// processQueuedCast tags one conversation from 2–3 concurrent phases
		await ctx.data.deferCommits();
		const parent = makeCast();
		await tagCasts([parent], ctx);
		const reply = makeReply(parent);
		await Promise.all([tagCasts([reply], ctx), tagCasts([reply], ctx)]);
		await ctx.data.flushCommits();

		const idx = (await loadIndex(store))?.index;
		expect(idx?.casts[parent.hash]?.[4]).toBe(1);
		expect(await ctx.data.countReplies(parent.author.fid, parent.hash)).toBe(1);
	});

	test("re-tombstoning keeps the first reason (INSERT OR IGNORE, like the SQLite twin)", async () => {
		const hash = makeHash();
		await markCastsDeleted(
			[hash],
			"self-purge (not liked by owner)",
			1000,
			ctx,
		);
		await markCastsDeleted([hash], "not found upstream", 2000, ctx);
		const idx = (await loadIndex(store))?.index;
		// the purge ledger must keep WHY a cast left
		expect(idx?.deleted[hash]).toEqual([
			"self-purge (not liked by owner)",
			1000,
		]);
	});
});

describe("replaceCast (store backend)", () => {
	test("overwrites the object and the index entry, and keeps the reply count", async () => {
		const parent = makeCast({ text: "the minimal copy" });
		const reply = makeReply(parent);
		await ctx.data.tagCasts([parent, reply]);
		const fid = parent.author.fid;
		expect(await ctx.data.countReplies(fid, parent.hash)).toBe(1);

		await ctx.data.replaceCast({ ...parent, text: "the real cast" });
		const archived = JSON.parse(
			(await ctx.data.getCastData(parent.hash)) ?? "{}",
		) as Cast;
		expect(archived.text).toBe("the real cast");
		expect(await ctx.data.countReplies(fid, parent.hash)).toBe(1);
		// a replay of the same call changes nothing
		await ctx.data.replaceCast({ ...parent, text: "the real cast" });
		expect(await ctx.data.countReplies(fid, parent.hash)).toBe(1);
	});
});

describe("syncSearchIndex (store-backed)", () => {
	const loadTexts = async () => (await loadSearchIndex(store))?.file.texts;

	test("adds the full text of tagged casts — past the 200-char preview", async () => {
		const long = "word ".repeat(80); // 400 characters
		const a = makeCast({ text: long });
		const b = makeCast({ text: "short body" });
		await tagCasts([a, b], ctx);
		expect(await ctx.data.syncSearchIndex()).toEqual({
			fetched: 2,
			skipped: 0,
		});
		const texts = await loadTexts();
		expect(texts?.[normalizeHash(a.hash)]).toBe(long);
		expect(texts?.[normalizeHash(b.hash)]).toBe("short body");
	});

	test("is idempotent: the second sync fetches nothing", async () => {
		await tagCasts([makeCast()], ctx);
		await ctx.data.syncSearchIndex();
		expect(await ctx.data.syncSearchIndex()).toEqual({
			fetched: 0,
			skipped: 0,
		});
	});

	test("never adds a tombstoned cast, and never removes one either", async () => {
		const a = makeCast();
		const b = makeCast();
		await tagCasts([a, b], ctx);
		await ctx.data.syncSearchIndex();
		// b is purged after being indexed: the map keeps its text (additive
		// only — the reader filters tombstones against the live index)
		await markCastsDeleted([b.hash], "test", Date.now(), ctx);
		expect(await ctx.data.syncSearchIndex()).toEqual({
			fetched: 0,
			skipped: 0,
		});
		const texts = await loadTexts();
		expect(texts?.[normalizeHash(a.hash)]).toBe("hello");
		expect(texts?.[normalizeHash(b.hash)]).toBe("hello");

		// one tombstoned before its first sync is never added at all
		const c = makeCast();
		await markCastsDeleted([c.hash], "test", Date.now(), ctx);
		await tagCasts([c], ctx);
		await ctx.data.syncSearchIndex();
		expect((await loadTexts())?.[normalizeHash(c.hash)]).toBeUndefined();
	});

	test("cap bounds the fetch, and progress is forward", async () => {
		// makeHash sequences its hashes, so hash order is insertion order
		const casts = [
			makeCast({ text: "one" }),
			makeCast({ text: "two" }),
			makeCast({ text: "three" }),
		];
		await tagCasts(casts, ctx);
		expect(await ctx.data.syncSearchIndex({ cap: 2 })).toEqual({
			fetched: 2,
			skipped: 1,
		});
		let texts = await loadTexts();
		expect(texts?.[normalizeHash(casts[0]?.hash)]).toBe("one");
		expect(texts?.[normalizeHash(casts[1]?.hash)]).toBe("two");
		expect(texts?.[normalizeHash(casts[2]?.hash)]).toBeUndefined();
		// the remainder lands on a later sync
		expect(await ctx.data.syncSearchIndex({ cap: 2 })).toEqual({
			fetched: 1,
			skipped: 0,
		});
		texts = await loadTexts();
		expect(texts?.[normalizeHash(casts[2]?.hash)]).toBe("three");
	});

	test("an index entry without an object is skipped without failing", async () => {
		const hash = makeHash();
		await commitIndex(store, (draft) => {
			draft.casts[hash] = [7, 0, null, null, 0, "preview"];
		});
		expect(await ctx.data.syncSearchIndex()).toEqual({
			fetched: 0,
			skipped: 0,
		});
		expect(await loadSearchIndex(store)).toBeNull();
	});
});
