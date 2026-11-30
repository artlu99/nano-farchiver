import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createStoreRunContext, type RunContext } from "../ctx";
import { tagCasts } from "../jobs/read";
import { initDb } from "./db";
import { MemoryStore } from "../store/memory";
import { loadIndex } from "../store/indexModel";
import { makeCast } from "../test/fixtures";

// Bun loads every test file into one process, and the job tests mock
// "../lib/neynar" for their own purposes. The query-string import loads the
// REAL module regardless, so these exercise the actual pagination and
// cast-fetch logic — upstream is a fetch stub, nothing touches the network.
// (Widened to `string` so TypeScript doesn't try to resolve the query suffix.)
const realSpecifier: string = "./neynar?real=1";
const { getCronFeed, getCasts } = (await import(realSpecifier)) as typeof import("./neynar");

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
		await tagCasts(PAGES[0]!.casts, ctx); // steady state: page 1 fully known
		const res = await getCronFeed(3319217, ctx);
		expect(res.casts).toHaveLength(150);
		expect(feedPages).toBe(1);
	});

	test("walks through unknown history until it reaches archived casts", async () => {
		await tagCasts([PAGES[1]!.casts.at(-1)!], ctx); // only end of page 2 is known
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

describe("getCasts: what a 200 may be read as", () => {
	test("a valid response omitting a hash tombstones it as gone upstream", async () => {
		const present = makeCast({ hash: hashAt(9001) });
		castsBody = { casts: [present] };
		const out = await getCasts([present.hash, hashAt(9002)], ctx);
		expect(out.map((c) => c.hash)).toEqual([present.hash]);
		const idx = (await loadIndex(store))!.index;
		expect(idx.casts[present.hash]).toBeDefined();
		expect(idx.deleted[hashAt(9002)]?.[0]).toBe("not found upstream");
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
