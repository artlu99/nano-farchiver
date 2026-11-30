import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createStoreRunContext, type RunContext } from "../ctx";
import {
	hasCastInDb,
	hydrateReferencedParents,
	missingParentHashes,
	tagCasts,
} from "../jobs/read";
import { initDb } from "../lib/db";
import { MemoryStore } from "../store/memory";
import { makeCast, makeReply } from "../test/fixtures";

// Bun loads every test file into one process, and the job tests mock
// "../lib/neynar" for their own purposes — under that leak these tests used
// to run against their stand-in `getCasts` and fail. The query-string import
// loads the REAL module regardless; upstream is the fetch stub below.
// (The specifier is widened to `string` so TypeScript doesn't try to
// resolve the query suffix.)
const realSpecifier: string = "./neynar?real=1";
const realNeynar = (await import(realSpecifier)) as typeof import("./neynar");
const { getCasts } = realNeynar;

/**
 * Run `fn` with the canonical "../lib/neynar" binding — what jobs/read.ts
 * holds — pointing at the real module, then put back whatever was there
 * (the later suites rely on their own mock).
 */
const withRealNeynar = async (fn: () => Promise<void>): Promise<void> => {
	const previous = await import("./neynar");
	mock.module("../lib/neynar", () => realNeynar);
	try {
		await fn();
	} finally {
		mock.module("../lib/neynar", () => previous);
	}
};

// The store-vs-default backend trap: fetched casts must land in the run
// context's backend, not the implicit SQLite default. Before the ctx
// threading fix, getCasts tagged into defaultRunContext() — harmless when
// SQLite was the runtime, but under the bucket runtime it left meta/index.json
// permanently missing rows (timeline "[parent unavailable]").

const realFetch = globalThis.fetch;

const serveCasts = (casts: unknown[]): void => {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: input.url;
		if (url.includes("/farcaster/casts/")) {
			return new Response(JSON.stringify({ casts }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		throw new Error(`unexpected fetch in test: ${url}`);
	}) as typeof fetch;
};

const newRunContext = (): RunContext =>
	createStoreRunContext(new MemoryStore());

beforeEach(() => {
	initDb(":memory:");
});

afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("getCasts ctx threading", () => {
	test("tags fetched casts into the given run context", async () => {
		const ctx = newRunContext();
		const cast = makeCast();
		serveCasts([cast]);

		await getCasts([cast.hash], ctx);

		expect(await hasCastInDb(cast.hash, ctx)).toBe(true);
		// ...and not into the implicit SQLite default context
		expect(await hasCastInDb(cast.hash)).toBe(false);
	});

	test("hydrateReferencedParents closes the missing-parent anti-join", async () => {
		// hydrateReferencedParents lives in jobs/read.ts, which holds its own
		// (leak-prone) binding of getCasts — run it against the real module.
		await withRealNeynar(async () => {
			const ctx = newRunContext();
			const parent = makeCast();
			const reply = makeReply(parent);
			await tagCasts([reply], ctx);
			expect(await missingParentHashes(ctx)).toEqual([parent.hash]);

			serveCasts([parent]);
			await hydrateReferencedParents(3, ctx);

			expect(await missingParentHashes(ctx)).toEqual([]);
			expect(await hasCastInDb(parent.hash, ctx)).toBe(true);
		});
	});
});
