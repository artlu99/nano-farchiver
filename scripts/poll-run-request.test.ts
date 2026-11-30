import { describe, expect, test } from "bun:test";
import type { TickOptions, TickProgress, TickResult } from "../src/jobs/tick";
import {
	acquireRunLock,
	LOCK_KEY,
	releaseRunLock,
	runLockState,
} from "../src/lib/runLock";
import { getJSON, runRequestKey, runStatusKey } from "../src/store/indexModel";
import { MemoryStore } from "../src/store/memory";
import type { PutOptions, PutResult } from "../src/store/types";
import { pollOnce } from "./poll-run-request";

const snapshot = (
	running: boolean,
	lastLine: string,
	error?: string,
): TickProgress => ({
	running,
	fid: 3319217,
	phase: running ? "feeds" : "idle",
	startedAt: Date.now(),
	updatedAt: Date.now(),
	...(error ? { completedAt: Date.now(), error } : {}),
	hydrateBudget: 1,
	hydrated: 0,
	unknown: 0,
	offset: 0,
	renders: 0,
	scanned: 0,
	failures: 0,
	lastLine,
});

const OK: TickResult = {
	feedCasts: 0,
	unknown: 0,
	hydrated: 0,
	offset: 0,
	renders: 0,
	scanned: 0,
	failures: 0,
};

/** A tick that never reaches upstream. Records what the bucket looked like when it started. */
const fakeTick = (
	store: MemoryStore,
	behaviour: "ok" | "fail-once" | "fail",
) => {
	const calls: { markerPresent: boolean; lockHeld: boolean }[] = [];
	/** The context each attempt was handed. */
	const contexts: unknown[] = [];
	const tick = async (
		_fid: number,
		_ctx: unknown,
		options?: TickOptions,
	): Promise<TickResult> => {
		contexts.push(_ctx);
		calls.push({
			markerPresent: (await store.get(runRequestKey)) !== null,
			lockHeld: (await runLockState(store)).fresh,
		});
		options?.onProgress?.(snapshot(true, "feeds"));
		if (
			behaviour === "fail" ||
			(behaviour === "fail-once" && calls.length === 1)
		) {
			options?.onProgress?.(
				snapshot(false, "failed: upstream 500", "upstream 500"),
			);
			throw new Error("upstream 500");
		}
		options?.onProgress?.({
			...snapshot(false, "done"),
			completedAt: Date.now(),
		});
		return OK;
	};
	return { tick, calls, contexts };
};

const requestRun = (store: MemoryStore): Promise<PutResult> =>
	store.put(runRequestKey, JSON.stringify({ requestedAt: Date.now() }));

const quietPoll = async (
	...args: Parameters<typeof pollOnce>
): Promise<number> => {
	const log = console.log;
	const error = console.error;
	console.log = () => {};
	console.error = () => {};
	try {
		return await pollOnce(...args);
	} finally {
		console.log = log;
		console.error = error;
	}
};

describe("pollOnce — the production executor's lifecycle", () => {
	test("no marker: nothing happens — no lock attempt, no tick, no writes", async () => {
		const store = new MemoryStore();
		const { tick, calls } = fakeTick(store, "ok");
		expect(await quietPoll(store, { tick })).toBe(0);
		expect(calls).toHaveLength(0);
		expect((await store.list("")).keys).toEqual([]);
	});

	test("marker, but another run holds the lock: left for the next minute, exit 0", async () => {
		const store = new MemoryStore();
		await requestRun(store);
		const other = await acquireRunLock(store);
		if (other === "busy") throw new Error("expected a free lock");
		const { tick, calls } = fakeTick(store, "ok");
		expect(await quietPoll(store, { tick })).toBe(0);
		expect(calls).toHaveLength(0);
		expect(await store.get(runRequestKey)).not.toBeNull();
		// not our run: its status object is not ours to write
		expect(await store.get(runStatusKey)).toBeNull();
		await releaseRunLock(store, other);
	});

	test("marker, free lock: consumed BEFORE the run, tick runs as the only writer, terminal status lands before the lock goes", async () => {
		const store = new MemoryStore();
		await requestRun(store);
		const { tick, calls } = fakeTick(store, "ok");
		const releasedAfterTerminal: boolean[] = [];
		const plainPut = store.put.bind(store);
		store.put = async (key, data, options) => {
			// status writes are slow (as a real PUT is): with a plain memory
			// store the queued terminal write always landed first, and the
			// assertion below held even without the flush
			if (key === runStatusKey)
				await new Promise((resolve) => setTimeout(resolve, 30));
			// the release: the lock object, marked released
			if (
				key === LOCK_KEY &&
				options?.ifMatch &&
				String(data).includes("releasedAt")
			) {
				releasedAfterTerminal.push(
					(await getJSON<TickProgress>(store, runStatusKey))?.running === false,
				);
			}
			return plainPut(key, data, options);
		};
		const sleeps: number[] = [];
		expect(
			await quietPoll(store, {
				tick,
				sleep: async (ms) => {
					sleeps.push(ms);
				},
			}),
		).toBe(0);
		expect(calls).toEqual([{ markerPresent: false, lockHeld: true }]);
		expect(sleeps).toEqual([]);
		expect(await store.get(runRequestKey)).toBeNull();
		expect(releasedAfterTerminal).toEqual([true]);
		expect(await runLockState(store)).toEqual({ fresh: false });
		expect(await getJSON<TickProgress>(store, runStatusKey)).toMatchObject({
			running: false,
			lastLine: "done",
		});
	});

	test("a tick that fails once is retried — under the same lock, with the marker already consumed", async () => {
		const store = new MemoryStore();
		await requestRun(store);
		const { tick, calls, contexts } = fakeTick(store, "fail-once");
		const sleeps: number[] = [];
		expect(
			await quietPoll(store, {
				tick,
				sleep: async (ms) => {
					sleeps.push(ms);
				},
			}),
		).toBe(0);
		expect(calls).toEqual([
			{ markerPresent: false, lockHeld: true },
			{ markerPresent: false, lockHeld: true },
		]);
		expect(sleeps).toEqual([30_000]);
		// per-run scratch must not leak from the failed attempt into the retry
		expect(contexts).toHaveLength(2);
		expect(contexts[0]).not.toBe(contexts[1]);
		expect(await runLockState(store)).toEqual({ fresh: false });
	});

	test("a tick that fails twice: exit 1; the lock is released (the hourly marker re-arms)", async () => {
		const store = new MemoryStore();
		await requestRun(store);
		const { tick, calls } = fakeTick(store, "fail");
		expect(
			await quietPoll(store, {
				tick,
				sleep: async () => {},
			}),
		).toBe(1);
		expect(calls).toHaveLength(2);
		expect(await store.get(runRequestKey)).toBeNull();
		expect(await runLockState(store)).toEqual({ fresh: false });
		expect(await getJSON<TickProgress>(store, runStatusKey)).toMatchObject({
			running: false,
			lastLine: "failed: upstream 500",
		});
	});

	test("the tick ran but the lock could not be released: exit 1, and it says so", async () => {
		class NoReleaseStore extends MemoryStore {
			override async put(
				key: string,
				data: Uint8Array | string,
				options?: PutOptions,
			): Promise<PutResult> {
				if (key === LOCK_KEY && options?.ifMatch)
					throw new Error("S3 PUT meta/lock: HTTP 503");
				return super.put(key, data, options);
			}
		}
		const store = new NoReleaseStore();
		await requestRun(store);
		const { tick, calls } = fakeTick(store, "ok");
		const said: unknown[][] = [];
		const error = console.error;
		console.error = (...args: unknown[]) => said.push(args);
		try {
			expect(await pollOnce(store, { tick })).toBe(1);
		} finally {
			console.error = error;
		}
		expect(calls).toHaveLength(1);
		expect(String(said.at(-1)?.[0])).toContain("run lock not released");
		expect(await store.get(runRequestKey)).toBeNull();
	});

	test("the marker cannot be consumed: exit 1, no tick, the marker stays — and the log says that, not 'lock not released'", async () => {
		class NoMarkerDeleteStore extends MemoryStore {
			override async deleteKey(key: string): Promise<void> {
				if (key === runRequestKey)
					throw new Error("S3 DELETE meta/run-request: HTTP 503");
				await super.deleteKey(key);
			}
		}
		const store = new NoMarkerDeleteStore();
		await requestRun(store);
		const { tick, calls } = fakeTick(store, "ok");
		const said: unknown[][] = [];
		const error = console.error;
		console.error = (...args: unknown[]) => said.push(args);
		try {
			expect(await pollOnce(store, { tick })).toBe(1);
		} finally {
			console.error = error;
		}
		expect(calls).toHaveLength(0);
		expect(await store.get(runRequestKey)).not.toBeNull();
		expect(await runLockState(store)).toEqual({ fresh: false }); // released
		const last = String(said.at(-1)?.[0]);
		expect(last).toContain("could not consume the run-request marker");
		expect(last).not.toContain("run lock not released");
	});

	test("the bucket cannot take the lock: exit 1, the marker is untouched, no tick", async () => {
		class DownLockStore extends MemoryStore {
			override async put(
				key: string,
				data: Uint8Array | string,
				options?: PutOptions,
			): Promise<PutResult> {
				if (key === LOCK_KEY) throw new Error("S3 PUT meta/lock: HTTP 503");
				return super.put(key, data, options);
			}
		}
		const store = new DownLockStore();
		await requestRun(store);
		const { tick, calls } = fakeTick(store, "ok");
		expect(await quietPoll(store, { tick })).toBe(1);
		expect(calls).toHaveLength(0);
		expect(await store.get(runRequestKey)).not.toBeNull();
		expect(await store.get(runStatusKey)).toBeNull();
	});
	test("the status belongs to this run from its first second: a heartbeat precedes the tick", async () => {
		const store = new MemoryStore();
		await requestRun(store);
		// what the page showed until now: the previous run's terminal snapshot, an hour old
		await store.put(
			runStatusKey,
			JSON.stringify({
				...snapshot(false, "done"),
				updatedAt: Date.now() - 3_600_000,
			}),
		);
		const { tick } = fakeTick(store, "ok");
		const written: { running: boolean; lastLine: string }[] = [];
		const plainPut = store.put.bind(store);
		store.put = async (key, data, options) => {
			if (key === runStatusKey) {
				const text =
					typeof data === "string" ? data : new TextDecoder().decode(data);
				const { running, lastLine } = JSON.parse(text) as TickProgress;
				written.push({ running, lastLine });
			}
			return plainPut(key, data, options);
		};
		expect(await quietPoll(store, { tick })).toBe(0);
		// first write: this run, running — not the previous run's "done" under a held lock
		expect(written[0]).toMatchObject({
			running: true,
			lastLine: "run-request consumed — starting",
		});
		// last write: the tick's terminal event, still before the lock goes
		expect(written.at(-1)).toMatchObject({ running: false, lastLine: "done" });
	});

	test("during the retry pause the status says running, and why — not attempt 1's terminal snapshot", async () => {
		const store = new MemoryStore();
		await requestRun(store);
		const { tick } = fakeTick(store, "fail-once");
		let duringPause: TickProgress | null | undefined;
		expect(
			await quietPoll(store, {
				tick,
				sleep: async () => {
					await new Promise((resolve) => setTimeout(resolve, 0)); // let the queued write land
					duringPause = await getJSON<TickProgress>(store, runStatusKey);
				},
			}),
		).toBe(0);
		expect(duringPause).toMatchObject({ running: true, phase: "feeds" });
		expect(duringPause?.lastLine).toMatch(/attempt 1 failed — retrying/);
		expect(await getJSON<TickProgress>(store, runStatusKey)).toMatchObject({
			running: false,
			lastLine: "done",
		});
	});
});
