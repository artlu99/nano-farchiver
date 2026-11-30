import { describe, expect, test } from "bun:test";
import type { TickProgress } from "../jobs/tick";
import { tickCursorKey } from "../jobs/tick";
import { runStatusKey, settingKey, writeRunStatus } from "../store/indexModel";
import { MemoryStore } from "../store/memory";
import type { PutOptions, PutResult } from "../store/types";
import { LOCK_KEY, LOCK_RENEW_MS, LOCK_TTL_MS } from "./runLock";
import { PROGRESS_STALE_MS, readRunStatus, StatusWriter } from "./runStatus";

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
		// Every write lands, in the order it was issued: the slow one is waited
		// for, not overtaken. (Read right after flush(), a stale write that
		// landed 30 ms later used to go unnoticed.)
		const landed: boolean[] = [];
		class SlowProgressStore extends MemoryStore {
			override async put(
				key: string,
				data: Uint8Array | string,
				options?: PutOptions,
			): Promise<PutResult> {
				const running =
					typeof data === "string" && data.includes('"running":true');
				if (running) {
					await new Promise((resolve) => setTimeout(resolve, 30));
				}
				landed.push(running);
				return super.put(key, data, options);
			}
		}
		const store = new SlowProgressStore();
		const writer = new StatusWriter(store);
		writer.push(progress({ updatedAt: Date.now() - 5_000 })); // not throttled
		writer.push(
			progress({ running: false, phase: "idle", completedAt: Date.now() }),
		);
		await writer.flush();
		const final = JSON.parse(
			new TextDecoder().decode((await store.get(runStatusKey))?.body),
		) as TickProgress;
		expect(final.running).toBe(false); // the terminal write is the last one standing
		expect(final.completedAt).toBeDefined();
		// … and it still is once nothing else can land
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(landed).toEqual([true, false]);
		const later = JSON.parse(
			new TextDecoder().decode((await store.get(runStatusKey))?.body),
		) as TickProgress;
		expect(later.running).toBe(false);
		expect(later.completedAt).toBe(final.completedAt);
	});

	test("throttles mid-run writes but always writes the terminal event", async () => {
		const store = new MemoryStore();
		const writer = new StatusWriter(store);
		writer.push(progress({ phase: "feeds" }));
		writer.push(progress({ phase: "hydrate" })); // a new phase: written at once
		writer.push(progress({ running: false, phase: "idle" }));
		await writer.flush();
		const final = JSON.parse(
			new TextDecoder().decode((await store.get(runStatusKey))?.body),
		) as TickProgress;
		expect(final.phase).toBe("idle");
		expect(final.running).toBe(false);
	});

	test("a phase change is written even inside the throttle window; updates inside a phase are not", async () => {
		const store = new MemoryStore();
		const written: string[] = [];
		const plainPut = store.put.bind(store);
		store.put = async (key, data, options) => {
			if (key === runStatusKey) {
				const text =
					typeof data === "string" ? data : new TextDecoder().decode(data);
				written.push((JSON.parse(text) as TickProgress).lastLine);
			}
			return plainPut(key, data, options);
		};
		const writer = new StatusWriter(store);
		writer.push(progress({ phase: "drain", lastLine: "drain" }));
		writer.push(progress({ phase: "render", lastLine: "render" })); // < 2 s later, new phase
		writer.push(progress({ phase: "render", lastLine: "still rendering" })); // same phase
		await writer.flush();
		// "render" used to be dropped here, so the page showed a phase that had
		// already finished for the whole render scan
		expect(written).toEqual(["drain", "render"]);
	});
});

test("the promises the docs make are pinned: a five-minute lease, renewed every sixth; a run quiet for ten minutes is stale", () => {
	// README and MIGRATION tell the operator a crashed run frees the lock
	// "within 5 minutes" and shows "stale" after 10: a test that let either
	// constant drift would turn those sentences into lies unnoticed.
	expect(LOCK_TTL_MS).toBe(5 * 60_000);
	expect(LOCK_RENEW_MS).toBe(LOCK_TTL_MS / 6);
	expect(PROGRESS_STALE_MS).toBe(10 * 60_000);
});

describe("readRunStatus — is a run active?", () => {
	const NOW = 1_800_000_000_000;

	test("a fresh lock means running — whoever holds it (the poller takes it too now)", async () => {
		const store = new MemoryStore();
		await store.put(
			LOCK_KEY,
			JSON.stringify({ takenAt: NOW - 60_000, id: "x" }),
		);
		expect((await readRunStatus(store, 3319217, NOW)).running).toBe(true);
		// released: a marked placeholder, free — not a run
		await store.put(LOCK_KEY, JSON.stringify({ id: "x", releasedAt: NOW }));
		expect(await readRunStatus(store, 3319217, NOW)).toEqual({
			running: false,
			stale: false,
			progress: null,
		});
	});

	test("the lock's freshness is judged at the caller's `now`, not at the wall clock", async () => {
		// taken a minute ago by the wall clock; viewed at NOW (2027), it has long expired
		const store = new MemoryStore();
		await store.put(
			LOCK_KEY,
			JSON.stringify({ takenAt: Date.now() - 60_000, id: "x" }),
		);
		expect((await readRunStatus(store, 3319217, NOW)).running).toBe(false);
		expect((await readRunStatus(store, 3319217, Date.now())).running).toBe(
			true,
		);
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
		// still renewing its lock, but its progress has been silent for 11 minutes
		await store.put(
			LOCK_KEY,
			JSON.stringify({
				takenAt: NOW - 20 * 60_000,
				renewedAt: NOW - 60_000,
				id: "x",
			}),
		);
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
		await store.put(
			LOCK_KEY,
			JSON.stringify({
				takenAt: NOW - 20 * 60_000,
				renewedAt: NOW - 60_000,
				id: "x",
			}),
		);
		await writeRunStatus(
			store,
			progress({ startedAt: NOW - 20 * 60_000, updatedAt: NOW - 1_000 }),
		);
		expect((await readRunStatus(store, 3319217, NOW)).running).toBe(true);
	});

	test("a quiet snapshot left by an EARLIER run says nothing about the current lock", async () => {
		const store = new MemoryStore();
		await store.put(
			LOCK_KEY,
			JSON.stringify({ takenAt: NOW - 60_000, id: "x" }),
		);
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
			JSON.stringify({
				takenAt: NOW - 25 * 60_000,
				id: "x",
				renewedAt: NOW - 60_000,
			}),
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
		await writeRunStatus(store, {
			...manual,
			updatedAt: NOW - PROGRESS_STALE_MS - 1,
		});
		const quiet = await readRunStatus(store, 3319217, NOW);
		expect(quiet.running).toBe(false);
		expect(quiet.stale).toBe(true);
	});

	test("carries the sweep cursor and the raw progress", async () => {
		const store = new MemoryStore();
		await writeRunStatus(store, progress({ phase: "sweep" }));
		await store.put(
			settingKey(tickCursorKey(3319217)),
			JSON.stringify({ value: "7" }),
		);
		const view = await readRunStatus(store, 3319217, NOW);
		expect(view.cursorOffset).toBe(7);
		expect((view.progress as TickProgress).phase).toBe("sweep");
	});
});
