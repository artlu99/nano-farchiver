import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_LOCK_BUSY, type ManualRunProgress } from "./lib/lockedCommand";
import { acquireRunLock, LOCK_KEY, releaseRunLock } from "./lib/runLock";
import { doItCli } from "./index";
import { getJSON, INDEX_KEY, runStatusKey } from "./store/indexModel";
import { MemoryStore } from "./store/memory";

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
	process.env.BACKUPS_DIR = mkdtempSync(join(tmpdir(), "farchiver-doit-backups-"));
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
		expect(await store.get(LOCK_KEY)).toBeNull();
		expect(await getJSON<ManualRunProgress>(store, runStatusKey)).toMatchObject({
			running: false,
			phase: "idle",
			fid: 3319217,
			lastLine: "doIt: done",
		});
	});

	test("two doIts at once: exactly one runs", async () => {
		const store = new MemoryStore();
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		const codes = await Promise.all([doItCli({ store }), doItCli({ store })]);
		quiet.mockRestore();
		expect(codes.sort()).toEqual([0, EXIT_LOCK_BUSY]);
		expect(await store.get(LOCK_KEY)).toBeNull();
	});
});
