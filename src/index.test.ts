import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreRunContext } from "./ctx";
import { doIt, doItCli } from "./index";
import { EXIT_LOCK_BUSY, type ManualRunProgress } from "./lib/lockedCommand";
import {
	acquireRunLock,
	LOCK_KEY,
	releaseRunLock,
	runLockState,
} from "./lib/runLock";
import {
	getJSON,
	INDEX_KEY,
	runStatusKey,
	searchIndexKey,
} from "./store/indexModel";
import { MemoryStore } from "./store/memory";
import type { PutOptions, PutResult } from "./store/types";

// bun run doIt's first bucket op is the index read behind deferCommits();
// record whether the lock was held each time doIt touched the index.
const watchIndexReads = (store: MemoryStore): boolean[] => {
	const lockSeen: boolean[] = [];
	const plainGet = store.get.bind(store);
	store.get = async (key: string) => {
		if (key === INDEX_KEY) lockSeen.push((await plainGet(LOCK_KEY)) !== null);
		return plainGet(key);
	};
	return lockSeen;
};

let realBackupsDir: string | undefined;
let realFetch: typeof fetch;

beforeEach(() => {
	// an empty archive: self-heal must not read the repo's own backups/
	realBackupsDir = process.env.BACKUPS_DIR;
	process.env.BACKUPS_DIR = mkdtempSync(
		join(tmpdir(), "farchiver-doit-backups-"),
	);
	// whatever neynar module is live (real, or another file's mock), nothing may reach the API
	realFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response(JSON.stringify({ casts: [] }), {
			headers: { "content-type": "application/json" },
		})) as unknown as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = realFetch;
	if (realBackupsDir === undefined) delete process.env.BACKUPS_DIR;
	else process.env.BACKUPS_DIR = realBackupsDir;
});

describe("bun run doIt (doItCli)", () => {
	test("another run holds the lock: EXIT_LOCK_BUSY — nothing fetched, nothing written", async () => {
		const store = new MemoryStore();
		const other = await acquireRunLock(store);
		if (other === "busy") throw new Error("expected a free lock");
		const lockSeen = watchIndexReads(store);
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		expect(await doItCli({ store })).toBe(EXIT_LOCK_BUSY);
		quiet.mockRestore();
		expect(lockSeen).toEqual([]);
		expect((await store.list("")).keys).toEqual([LOCK_KEY]);
		await releaseRunLock(store, other);
	});

	test("holds the lock for the whole run, then releases it and lands a terminal status", async () => {
		const store = new MemoryStore();
		const lockSeen = watchIndexReads(store);
		const quiet = spyOn(console, "log").mockImplementation(() => {});
		expect(await doItCli({ store })).toBe(0);
		quiet.mockRestore();
		expect(lockSeen.length).toBeGreaterThan(0);
		expect(lockSeen.every(Boolean)).toBe(true);
		expect(await runLockState(store)).toEqual({ fresh: false });
		expect(await getJSON<ManualRunProgress>(store, runStatusKey)).toMatchObject(
			{
				running: false,
				phase: "idle",
				fid: 3319217,
				lastLine: "doIt: done",
			},
		);
	});

	test("two doIts at once: exactly one runs", async () => {
		const store = new MemoryStore();
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		const codes = await Promise.all([doItCli({ store }), doItCli({ store })]);
		quiet.mockRestore();
		expect(codes.sort()).toEqual([0, EXIT_LOCK_BUSY]);
		expect(await runLockState(store)).toEqual({ fresh: false });
	});
});

describe("doIt — what a failed closing index flush throws", () => {
	/**
	 * Makes `store.put` reject for `key` — the shape of a 5xx / transport
	 * failure after S3Store's own retries.
	 */
	const refusePutOf = (store: MemoryStore, key: string) => {
		const failure = new Error(`S3 PUT ${key}: HTTP 503`);
		const plainPut = store.put.bind(store);
		store.put = async (
			putKey: string,
			data: Uint8Array | string,
			options?: PutOptions,
		): Promise<PutResult> => {
			if (putKey === key) throw failure;
			return plainPut(putKey, data, options);
		};
		return failure;
	};

	/** What `promise` rejected with; `undefined` when it resolved. */
	const rejectionOf = (
		promise: Promise<unknown>,
	): Promise<{ error: unknown } | undefined> =>
		promise.then(
			() => undefined,
			(error: unknown) => ({ error }),
		);

	test("only the flush fails: doIt rejects with the flush error, and the run is not announced done", async () => {
		const store = new MemoryStore();
		const flushError = refusePutOf(store, INDEX_KEY);
		const lines: string[] = [];
		const quiet = spyOn(console, "log").mockImplementation(() => {});

		let rejected: { error: unknown } | undefined;
		try {
			rejected = await rejectionOf(
				doIt(3319217, createStoreRunContext(store), (line) => lines.push(line)),
			);
		} finally {
			quiet.mockRestore();
		}

		expect(rejected?.error).toBe(flushError);
		expect(lines).not.toContain("doIt: done");
	});

	test("the run and the flush both fail: the flush leads, and the run's own error is its cause", async () => {
		const store = new MemoryStore();
		const flushError = refusePutOf(store, INDEX_KEY);
		const ctx = createStoreRunContext(store);
		// the render scan cannot read the index: the run fails on its own
		const runError = new Error("render scan blew up");
		spyOn(ctx.data, "listCasts").mockRejectedValue(runError);

		const rejected = await rejectionOf(doIt(3319217, ctx));

		expect(rejected?.error).toBeInstanceOf(Error);
		const thrown = rejected?.error as Error;
		// not the flush error on its own, which would hide why the run failed
		expect(thrown).not.toBe(flushError);
		expect(thrown.cause).toBe(runError);
		expect(thrown.message).toContain("S3 PUT meta/index.json: HTTP 503");
		expect(thrown.message).toContain("render scan blew up");
		// the dropped index writes are the bigger loss, so the flush is named first
		expect(thrown.message.indexOf("HTTP 503")).toBeLessThan(
			thrown.message.indexOf("render scan"),
		);
	});

	test("only the run fails: doIt rejects with its own error, unchanged", async () => {
		const store = new MemoryStore();
		const ctx = createStoreRunContext(store);
		const runError = new Error("render scan blew up");
		spyOn(ctx.data, "listCasts").mockRejectedValue(runError);

		const rejected = await rejectionOf(doIt(3319217, ctx));

		expect(rejected?.error).toBe(runError);
	});
});

describe("doIt and the search map", () => {
	test("a failed search-index sync does not fail the run", async () => {
		const store = new MemoryStore();
		const plainGet = store.get.bind(store);
		store.get = async (key: string) => {
			if (key === searchIndexKey) throw new Error("bucket down");
			return plainGet(key);
		};
		const quietError = spyOn(console, "error").mockImplementation(() => {});
		const quietLog = spyOn(console, "log").mockImplementation(() => {});
		let exitCode: number;
		try {
			exitCode = await doItCli({ store });
		} finally {
			quietError.mockRestore();
			quietLog.mockRestore();
		}
		expect(exitCode).toBe(0);
		// the run still lands its terminal status — the sync failure is
		// logged, never fatal
		expect(await getJSON<ManualRunProgress>(store, runStatusKey)).toMatchObject(
			{ running: false, lastLine: "doIt: done" },
		);
	});
});
