import { describe, expect, spyOn, test } from "bun:test";
import { getJSON, runStatusKey } from "../store/indexModel";
import { MemoryStore } from "../store/memory";
import { acquireRunLock, LOCK_KEY, LOCK_TTL_MS, releaseRunLock, type RunLock } from "./runLock";
import { EXIT_LOCK_BUSY, lockedCommand, type ManualRunProgress } from "./lockedCommand";

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

const status = async (
	store: MemoryStore,
): Promise<ManualRunProgress | null> =>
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
		const plain = store.deleteKey.bind(store);
		store.deleteKey = async (key: string) => {
			if (key === LOCK_KEY) {
				releasedAfterTerminal.push((await status(store))?.running === false);
			}
			await plain(key);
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
		expect(await store.get(LOCK_KEY)).toBeNull();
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

	test("a failing command: exit 1, the failure in the terminal status, the lock released", async () => {
		const store = new MemoryStore();
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		const code = await lockedCommand("purge run", { fid: 7, store }, async () => {
			throw new Error("gate failed");
		});
		expect(code).toBe(1);
		expect(quiet.mock.calls[0]?.[0]).toBe("purge run failed: gate failed");
		quiet.mockRestore();
		expect(await store.get(LOCK_KEY)).toBeNull();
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
		const exited = spyOn(process, "exit").mockImplementation((() => {}) as never);
		const loud = spyOn(console, "error").mockImplementation(() => {});
		try {
			await lockedCommand("doIt", { fid: 7, store, renewIntervalMs: 5 }, async () => {
				// this run hangs; its lock goes stale and a taker takes it over
				now += LOCK_TTL_MS + 1;
				const successor = await acquireRunLock(store);
				expect(successor).not.toBe("busy");
				await sleep(40); // the keeper's next renewal finds the successor
			});
		} finally {
			Date.now = realNow;
		}
		expect(exited).toHaveBeenCalledWith(1);
		expect(loud.mock.calls[0]?.[0]).toContain("run lock lost");
		exited.mockRestore();
		loud.mockRestore();
	});
});
