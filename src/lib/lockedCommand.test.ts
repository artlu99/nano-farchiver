import { describe, expect, spyOn, test } from "bun:test";
import { getJSON, runStatusKey } from "../store/indexModel";
import { MemoryStore } from "../store/memory";
import {
	EXIT_LOCK_BUSY,
	lockedCommand,
	type ManualRunProgress,
} from "./lockedCommand";
import {
	acquireRunLock,
	LOCK_KEY,
	LOCK_TTL_MS,
	releaseRunLock,
	runLockState,
} from "./runLock";

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

const status = async (store: MemoryStore): Promise<ManualRunProgress | null> =>
	getJSON<ManualRunProgress>(store, runStatusKey);

describe("lockedCommand — how bun run doIt and purge run are started", () => {
	test("another run holds the lock: nothing runs, nothing is published, EXIT_LOCK_BUSY", async () => {
		const store = new MemoryStore();
		const other = await acquireRunLock(store);
		if (other === "busy") throw new Error("expected a free lock");
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		let ran = false;
		const code = await lockedCommand("doIt", { fid: 7, store }, async () => {
			ran = true;
		});
		expect(code).toBe(EXIT_LOCK_BUSY);
		expect(ran).toBe(false);
		// the status object belongs to the run that holds the lock
		expect(await store.get(runStatusKey)).toBeNull();
		expect(quiet).toHaveBeenCalledTimes(1);
		expect(quiet.mock.calls[0]?.[0]).toContain("another run holds the lock");
		quiet.mockRestore();
		await releaseRunLock(store, other);
	});

	test("runs as the only writer, says so, keeps its heartbeat, and lands a terminal status before releasing", async () => {
		const store = new MemoryStore();
		const releasedAfterTerminal: boolean[] = [];
		const plain = store.put.bind(store);
		store.put = async (key, data, options) => {
			// status writes are slow (as a real PUT is): with a plain memory
			// store the queued terminal write always landed first, and this
			// assertion held even without the flush
			if (key === runStatusKey) await sleep(30);
			// the release: the lock object, marked released
			if (
				key === LOCK_KEY &&
				options?.ifMatch &&
				String(data).includes("releasedAt")
			) {
				releasedAfterTerminal.push((await status(store))?.running === false);
			}
			return plain(key, data, options);
		};
		let startedAt = 0;
		const code = await lockedCommand(
			"doIt",
			{ fid: 7, store, heartbeatMs: 5 },
			async (lockedOn, line) => {
				expect(lockedOn).toBe(store);
				expect(await acquireRunLock(store)).toBe("busy");
				startedAt = Date.now();
				line("doIt: tagging");
				await sleep(40); // several heartbeats
			},
		);
		expect(code).toBe(0);
		expect(await runLockState(store)).toEqual({ fresh: false });
		const final = await status(store);
		expect(final).toMatchObject({
			running: false,
			phase: "idle",
			fid: 7,
			lastLine: "doIt: tagging",
		});
		expect(final?.completedAt).toBeGreaterThanOrEqual(startedAt + 40);
		expect(final?.error).toBeUndefined();
		expect(final?.updatedAt).toBe(final?.completedAt);
		expect(releasedAfterTerminal).toEqual([true]);
	});

	test("the heartbeat is real: a running snapshot lands on every interval, not only at the start", async () => {
		const store = new MemoryStore();
		const runningWrites: ManualRunProgress[] = [];
		const plain = store.put.bind(store);
		store.put = async (key, data, options) => {
			if (key === runStatusKey) {
				const snapshot = JSON.parse(String(data)) as ManualRunProgress;
				if (snapshot.running) runningWrites.push(snapshot);
			}
			return plain(key, data, options);
		};
		// the clock advances 3 s per read: the 2 s throttle swallows none of
		// the heartbeats (they used to be dropped in this very test)
		const realNow = Date.now;
		let now = realNow();
		Date.now = () => (now += 3_000);
		let atEntry = 0;
		try {
			await lockedCommand(
				"doIt",
				{ fid: 7, store, heartbeatMs: 5 },
				async (_lockedOn, line) => {
					await sleep(5);
					atEntry = runningWrites.length;
					line("doIt: tagging");
					await sleep(60); // a dozen heartbeat intervals
				},
			);
		} finally {
			Date.now = realNow;
		}
		expect(atEntry).toBeGreaterThanOrEqual(1); // "running" is published before any work
		expect(runningWrites.length).toBeGreaterThanOrEqual(4);
		expect(runningWrites.every((snapshot) => snapshot.phase === "manual")).toBe(
			true,
		);
		expect(runningWrites.at(-1)?.lastLine).toBe("doIt: tagging");
	});

	test("a failing command: exit 1, the failure in the terminal status, the lock released", async () => {
		const store = new MemoryStore();
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		const code = await lockedCommand(
			"purge run",
			{ fid: 7, store },
			async () => {
				throw new Error("gate failed");
			},
		);
		expect(code).toBe(1);
		expect(quiet.mock.calls[0]?.[0]).toBe("purge run failed: gate failed");
		quiet.mockRestore();
		expect(await runLockState(store)).toEqual({ fresh: false });
		expect(await status(store)).toMatchObject({
			running: false,
			error: "gate failed",
			lastLine: "failed: gate failed",
		});
	});

	test("losing the lock mid-run ends the process: nothing this run has left may be written", async () => {
		const store = new MemoryStore();
		const realNow = Date.now;
		let now = realNow();
		Date.now = () => now;
		// (the real process.exit never returns; the mock does, so what follows
		// it in this test is code production never reaches)
		const exited = spyOn(process, "exit").mockImplementation(
			(() => {}) as never,
		);
		const loud = spyOn(console, "error").mockImplementation(() => {});
		try {
			await lockedCommand(
				"doIt",
				{ fid: 7, store, renewIntervalMs: 5 },
				async () => {
					// this run hangs; its lock goes stale and a taker takes it over
					now += LOCK_TTL_MS + 1;
					const successor = await acquireRunLock(store);
					expect(successor).not.toBe("busy");
					await sleep(40); // the keeper's next renewal finds the successor
				},
			);
		} finally {
			Date.now = realNow;
		}
		expect(exited).toHaveBeenCalledWith(1);
		// by the clock the lease had run out, so the keeper fenced the run off itself
		expect(loud.mock.calls[0]?.[0]).toMatch(/run lock (lost|expired)/);
		exited.mockRestore();
		loud.mockRestore();
	});
});
