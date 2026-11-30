import { beforeEach, describe, expect, test } from "bun:test";
import {
	acquireRunLock,
	LOCK_KEY,
	LOCK_TTL_MS,
	releaseRunLock,
	runLockState,
} from "./runLock";
import { getJSON } from "../store/indexModel";
import { MemoryStore } from "../store/memory";
import type { PutOptions, PutResult } from "../store/types";

let store: MemoryStore;

beforeEach(() => {
	store = new MemoryStore();
});

const seedStale = async (): Promise<void> => {
	await store.put(
		LOCK_KEY,
		JSON.stringify({ takenAt: Date.now() - LOCK_TTL_MS - 1_000, id: "dead" }),
	);
};

describe("runLock (single writer across executors)", () => {
	test("acquires when free; a second executor is busy", async () => {
		const lock = await acquireRunLock(store);
		expect(lock).not.toBe("busy");
		expect(await acquireRunLock(store)).toBe("busy");
		expect((await runLockState(store)).fresh).toBe(true);
	});

	test("release frees it; a released lock can be re-acquired", async () => {
		const lock = await acquireRunLock(store);
		if (lock === "busy") throw new Error("expected lock");
		await releaseRunLock(store, lock);
		expect(await store.get(LOCK_KEY)).toBeNull();
		expect(await acquireRunLock(store)).not.toBe("busy");
	});

	test("a stale lock (crashed run) is taken over", async () => {
		await seedStale();
		const lock = await acquireRunLock(store);
		expect(lock).not.toBe("busy");
		const body = await getJSON<{ id: string }>(store, LOCK_KEY);
		expect(body?.id).not.toBe("dead");
	});

	test("two simultaneous takeover attempts of one stale lock: exactly one wins", async () => {
		await seedStale();
		const results = await Promise.all([
			acquireRunLock(store),
			acquireRunLock(store),
		]);
		const winners = results.filter((r) => r !== "busy");
		expect(winners).toHaveLength(1);
	});

	test("release is fenced: a run whose stale lock was taken over can't delete the successor's", async () => {
		const original = await acquireRunLock(store);
		if (original === "busy") throw new Error("expected lock");
		// it overran; age the lock and let a successor take over
		await store.put(
			LOCK_KEY,
			JSON.stringify({ takenAt: Date.now() - LOCK_TTL_MS - 1, id: original.id }),
		);
		const successor = await acquireRunLock(store);
		expect(successor).not.toBe("busy");
		await releaseRunLock(store, original); // the overrun run finally finishes
		expect(await getJSON<{ id: string }>(store, LOCK_KEY)).toMatchObject({
			id: successor === "busy" ? "" : successor.id,
		});
		await releaseRunLock(store, successor as Exclude<typeof successor, "busy">);
		expect(await store.get(LOCK_KEY)).toBeNull();
	});

	test("an unreachable store throws rather than reporting busy-or-free", async () => {
		class DownStore extends MemoryStore {
			override async put(
				_key: string,
				_data: Uint8Array | string,
				_options?: PutOptions,
			): Promise<PutResult> {
				throw new Error("S3 PUT meta/lock: HTTP 503");
			}
		}
		await expect(acquireRunLock(new DownStore())).rejects.toThrow("HTTP 503");
	});

	test("freshness: inside the TTL is running, past it is not", async () => {
		await store.put(LOCK_KEY, JSON.stringify({ takenAt: Date.now() - 1_000 }));
		expect((await runLockState(store)).fresh).toBe(true);
		await seedStale();
		expect((await runLockState(store)).fresh).toBe(false);
	});
});
