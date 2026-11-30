import { describe, expect, test } from "bun:test";
import type { TickProgress } from "../jobs/tick";
import { tickCursorKey } from "../jobs/tick";
import { runStatusKey, settingKey, writeRunStatus } from "../store/indexModel";
import { MemoryStore } from "../store/memory";
import type { PutOptions, PutResult } from "../store/types";
import { PROGRESS_STALE_MS, readRunStatus, StatusWriter } from "./runStatus";
import { acquireRunLock, LOCK_KEY, releaseRunLock } from "./runLock";

const progress = (overrides: Partial<TickProgress>): TickProgress => ({
	running: true,
	fid: 3319217,
	phase: "render",
	startedAt: Date.now(),
	updatedAt: Date.now(),
	hydrateBudget: 40,
	hydrated: 1,
	unknown: 0,
	offset: 0,
	renders: 1,
	scanned: 1,
	failures: 0,
	lastLine: "",
	...overrides,
});

describe("StatusWriter", () => {
	test("writes are sequenced: a slow progress write can't land after the terminal one", async () => {
		class SlowProgressStore extends MemoryStore {
			override async put(
				key: string,
				data: Uint8Array | string,
				options?: PutOptions,
			): Promise<PutResult> {
				if (typeof data === "string" && data.includes('"running":true')) {
					await new Promise((resolve) => setTimeout(resolve, 30));
				}
				return super.put(key, data, options);
			}
		}
		const store = new SlowProgressStore();
		const writer = new StatusWriter(store);
		writer.push(progress({ updatedAt: Date.now() - 5_000 })); // not throttled
		writer.push(progress({ running: false, phase: "idle", completedAt: Date.now() }));
		await writer.flush();
		const final = JSON.parse(
			new TextDecoder().decode((await store.get(runStatusKey))?.body),
		) as TickProgress;
		expect(final.running).toBe(false); // the terminal write is the last one standing
		expect(final.completedAt).toBeDefined();
	});

	test("throttles mid-run writes but always writes the terminal event", async () => {
		const store = new MemoryStore();
		const writer = new StatusWriter(store);
		writer.push(progress({ phase: "feeds" }));
		writer.push(progress({ phase: "hydrate" })); // < 2 s later: dropped
		writer.push(progress({ running: false, phase: "idle" }));
		await writer.flush();
		const final = JSON.parse(
			new TextDecoder().decode((await store.get(runStatusKey))?.body),
		) as TickProgress;
		expect(final.phase).toBe("idle");
		expect(final.running).toBe(false);
	});
});

describe("readRunStatus — is a run active?", () => {
	const NOW = 1_800_000_000_000;

	test("a fresh lock means running — whoever holds it (the poller takes it too now)", async () => {
		const store = new MemoryStore();
		const lock = await acquireRunLock(store);
		if (lock === "busy") throw new Error("expected lock");
		expect((await readRunStatus(store, 3319217, NOW)).running).toBe(true);
		await releaseRunLock(store, lock);
		expect((await readRunStatus(store, 3319217, NOW)).running).toBe(false);
	});

	test("no lock, an old 'running' snapshot: idle, not stale", async () => {
		const store = new MemoryStore();
		await writeRunStatus(
			store,
			progress({ startedAt: NOW - 60 * 60_000, updatedAt: NOW - 60 * 60_000 }),
		);
		const view = await readRunStatus(store, 3319217, NOW);
		expect(view.running).toBe(false);
		expect(view.stale).toBe(false);
	});

	test("fresh lock + a heartbeat from that run that went quiet: stale (crashed run)", async () => {
		const store = new MemoryStore();
		await store.put(LOCK_KEY, JSON.stringify({ takenAt: NOW - 20 * 60_000, id: "x" }));
		await writeRunStatus(
			store,
			progress({
				startedAt: NOW - 20 * 60_000,
				updatedAt: NOW - PROGRESS_STALE_MS - 1,
			}),
		);
		const view = await readRunStatus(store, 3319217, NOW);
		expect(view.running).toBe(false);
		expect(view.stale).toBe(true);
	});

	test("fresh lock + a live heartbeat: running", async () => {
		const store = new MemoryStore();
		await store.put(LOCK_KEY, JSON.stringify({ takenAt: NOW - 20 * 60_000, id: "x" }));
		await writeRunStatus(
			store,
			progress({ startedAt: NOW - 20 * 60_000, updatedAt: NOW - 1_000 }),
		);
		expect((await readRunStatus(store, 3319217, NOW)).running).toBe(true);
	});

	test("a quiet snapshot left by an EARLIER run says nothing about the current lock", async () => {
		const store = new MemoryStore();
		await store.put(LOCK_KEY, JSON.stringify({ takenAt: NOW - 60_000, id: "x" }));
		await writeRunStatus(
			store,
			progress({
				startedAt: NOW - 3 * 60 * 60_000,
				updatedAt: NOW - 3 * 60 * 60_000,
			}),
		);
		const view = await readRunStatus(store, 3319217, NOW);
		expect(view.running).toBe(true);
		expect(view.stale).toBe(false);
	});

	test("a manual run (doIt, purge) counts through its own heartbeat — and a renewal leaves takenAt alone", async () => {
		const store = new MemoryStore();
		// held for 25 min, renewed a minute ago
		await store.put(
			LOCK_KEY,
			JSON.stringify({ takenAt: NOW - 25 * 60_000, id: "x", renewedAt: NOW - 60_000 }),
		);
		const manual = {
			running: true,
			fid: 3319217,
			phase: "manual",
			startedAt: NOW - 25 * 60_000,
			updatedAt: NOW - 30_000,
			lastLine: "doIt: rendering",
		};
		await writeRunStatus(store, manual);
		const alive = await readRunStatus(store, 3319217, NOW);
		expect(alive.running).toBe(true);
		expect(alive.stale).toBe(false);
		// the lock's age is measured from the renewal, but the run still STARTED at takenAt
		expect(alive.takenAt).toBe(NOW - 25 * 60_000);
		await writeRunStatus(store, { ...manual, updatedAt: NOW - PROGRESS_STALE_MS - 1 });
		const quiet = await readRunStatus(store, 3319217, NOW);
		expect(quiet.running).toBe(false);
		expect(quiet.stale).toBe(true);
	});

	test("carries the sweep cursor and the raw progress", async () => {
		const store = new MemoryStore();
		await writeRunStatus(store, progress({ phase: "sweep" }));
		await store.put(settingKey(tickCursorKey(3319217)), JSON.stringify({ value: "7" }));
		const view = await readRunStatus(store, 3319217, NOW);
		expect(view.cursorOffset).toBe(7);
		expect((view.progress as TickProgress).phase).toBe("sweep");
	});
});
