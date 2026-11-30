import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getJSON } from "../store/indexModel";
import { MemoryStore } from "../store/memory";
import { S3Store } from "../store/s3";
import {
	type ArchiveStore,
	PreconditionFailedError,
	type PutOptions,
	type PutResult,
	type StoredObject,
} from "../store/types";
import {
	acquireRunLock,
	LOCK_KEY,
	LOCK_RENEW_MS,
	LOCK_TTL_MS,
	RunBusyError,
	type RunLock,
	releaseRunLock,
	renewRunLock,
	runLockState,
	withRunLock,
} from "./runLock";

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

const held = async (s: ArchiveStore = store): Promise<RunLock> => {
	const lock = await acquireRunLock(s);
	if (lock === "busy") throw new Error("expected a free lock");
	return lock;
};

/** What a caller sees when the response of an applied PUT was lost and the retry hit 412. */
class LostResponseStore extends MemoryStore {
	failNext: "create" | "match" | null = null;

	override async put(
		key: string,
		data: Uint8Array | string,
		options?: PutOptions,
	): Promise<PutResult> {
		const result = await super.put(key, data, options);
		if (
			key === LOCK_KEY &&
			options?.ifNoneMatch === "*" &&
			this.failNext === "create"
		) {
			this.failNext = null;
			throw new PreconditionFailedError(key);
		}
		if (key === LOCK_KEY && options?.ifMatch && this.failNext === "match") {
			this.failNext = null;
			throw new PreconditionFailedError(key);
		}
		return result;
	}
}

/** A taker lands between a release's read of the lock and its write. */
class TakeoverBeforeReleaseWriteStore extends MemoryStore {
	readonly racers: (RunLock | "busy")[] = [];
	private armed = false;

	arm(): void {
		this.armed = true;
	}

	override async get(key: string): Promise<StoredObject | null> {
		const current = await super.get(key);
		if (key === LOCK_KEY && this.armed) {
			this.armed = false;
			this.racers.push(await acquireRunLock(this));
		}
		return current;
	}
}

/** The holder releases between a taker's read of the lock and its takeover write. */
class ReleaseBeforeTakeoverWriteStore extends MemoryStore {
	private armed = false;
	holder: RunLock | undefined;

	arm(): void {
		this.armed = true;
	}

	override async put(
		key: string,
		data: Uint8Array | string,
		options?: PutOptions,
	): Promise<PutResult> {
		if (key === LOCK_KEY && this.armed && options?.ifMatch) {
			this.armed = false;
			// the overrun holder's release lands first
			await super.put(
				LOCK_KEY,
				JSON.stringify({ id: this.holder?.id, releasedAt: Date.now() }),
			);
		}
		return super.put(key, data, options);
	}
}

/** Answers one GET, then replaces the lock before the caller can act on it. */
class ReplaceAfterReadStore extends MemoryStore {
	replaceWith: string | null = null;

	override async get(key: string): Promise<StoredObject | null> {
		const current = await super.get(key);
		if (key === LOCK_KEY && this.replaceWith !== null) {
			await super.put(LOCK_KEY, this.replaceWith);
			this.replaceWith = null;
		}
		return current;
	}
}

/**
 * The real S3Store against a local fake bucket — the conditional-PUT headers
 * as R2 sees them, and S3Store's own retry loop. `answerNextPutWith` makes
 * the bucket apply a write and then answer with that status.
 */
const fakeBucket = (): {
	store: S3Store;
	answerNextPutWith: number | null;
	/** Runs after the write `answerNextPutWith` applies, before that failure is answered. */
	beforeAnswering: (() => Promise<void>) | null;
	body: () => Promise<unknown>;
	stop: () => void;
} => {
	const objects = new Map<string, { body: Uint8Array; etag: string }>();
	let n = 0;
	let answerNextPutWith: number | null = null;
	let beforeAnswering: (() => Promise<void>) | null = null;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (req) => {
			const key = decodeURIComponent(
				new URL(req.url).pathname.replace(/^\/bkt\/?/, ""),
			);
			if (req.method === "PUT") {
				const body = new Uint8Array(await req.arrayBuffer());
				if (req.headers.get("if-none-match") === "*" && objects.has(key)) {
					return new Response(null, { status: 412 });
				}
				const ifMatch = req.headers.get("if-match")?.replace(/^"(.*)"$/, "$1");
				if (ifMatch !== undefined && objects.get(key)?.etag !== ifMatch) {
					return new Response(null, { status: 412 });
				}
				n += 1;
				const etag = `e${n}`;
				objects.set(key, { body, etag });
				if (answerNextPutWith !== null) {
					const status = answerNextPutWith;
					answerNextPutWith = null;
					// what else happens before the client sees the failure
					// (and retries): e.g. another executor acquires
					if (beforeAnswering) {
						const hook = beforeAnswering;
						beforeAnswering = null;
						await hook();
					}
					return new Response("applied, then failed", { status });
				}
				return new Response(null, { headers: { etag: `"${etag}"` } });
			}
			if (req.method === "GET") {
				const object = objects.get(key);
				if (!object) return new Response(null, { status: 404 });
				return new Response(object.body as BodyInit, {
					headers: { etag: `"${object.etag}"` },
				});
			}
			if (req.method === "DELETE") {
				objects.delete(key);
				return new Response(null, { status: 204 });
			}
			return new Response(null, { status: 405 });
		},
	});
	return {
		store: new S3Store({
			endpoint: `http://127.0.0.1:${server.port}`,
			bucket: "bkt",
			region: "auto",
			accessKeyId: "k",
			secretAccessKey: "s",
		}),
		get answerNextPutWith() {
			return answerNextPutWith;
		},
		set answerNextPutWith(status: number | null) {
			answerNextPutWith = status;
		},
		set beforeAnswering(hook: (() => Promise<void>) | null) {
			beforeAnswering = hook;
		},
		body: async () => {
			const object = objects.get(LOCK_KEY);
			return object
				? JSON.parse(new TextDecoder().decode(object.body))
				: undefined;
		},
		stop: () => server.stop(true),
	};
};

const T0 = 1_800_000_000_000;

/** The lock measures its TTL on Date.now(); tests move the clock instead of waiting. */
const withClock = async (
	run: (advance: (ms: number) => void) => Promise<void>,
): Promise<void> => {
	const realNow = Date.now;
	let now = T0;
	Date.now = () => now;
	try {
		await run((ms) => {
			now += ms;
		});
	} finally {
		Date.now = realNow;
	}
};

/** Let the keeper's (5 ms) timer fire a few times. */
const settle = (): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, 40));

describe("runLock: acquiring", () => {
	test("acquires when free; a second executor is busy", async () => {
		const lock = await acquireRunLock(store);
		expect(lock).not.toBe("busy");
		expect(await acquireRunLock(store)).toBe("busy");
		expect((await runLockState(store)).fresh).toBe(true);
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

	test("the create landed but its response was lost: the lock is ours, not 'busy'", async () => {
		const flaky = new LostResponseStore();
		flaky.failNext = "create";
		const lock = await acquireRunLock(flaky);
		// Reading our own object as a rival's used to answer busy — and leak the lock for a whole TTL.
		expect(lock).not.toBe("busy");
		expect((await runLockState(flaky)).fresh).toBe(true);
		await releaseRunLock(flaky, lock as RunLock);
		expect(await runLockState(flaky)).toEqual({ fresh: false });
	});

	test("the takeover landed but its response was lost: the lock is ours, not 'busy'", async () => {
		const flaky = new LostResponseStore();
		await flaky.put(
			LOCK_KEY,
			JSON.stringify({ takenAt: Date.now() - LOCK_TTL_MS - 1, id: "dead" }),
		);
		flaky.failNext = "match";
		const lock = await acquireRunLock(flaky);
		expect(lock).not.toBe("busy");
		expect((await getJSON<{ id: string }>(flaky, LOCK_KEY))?.id).toBe(
			(lock as RunLock).id,
		);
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
		const takenAt = Date.now() - 1_000; // read the clock once: it ticks between calls
		await store.put(LOCK_KEY, JSON.stringify({ takenAt }));
		const inside = await runLockState(store);
		expect(inside.fresh).toBe(true);
		expect(inside.takenAt).toBe(takenAt);
		expect(inside.freesAt).toBe(takenAt + LOCK_TTL_MS);
		await seedStale();
		expect((await runLockState(store)).fresh).toBe(false);
	});
});

describe("runLock: releasing", () => {
	test("release marks the lock released — it is never deleted — and a released lock is taken at once", async () => {
		const lock = await held();
		expect(await releaseRunLock(store, lock)).toBe(true);
		// a placeholder with no takenAt: stale to every reader, free to every acquirer
		expect(await getJSON(store, LOCK_KEY)).toMatchObject({ id: lock.id });
		expect(
			(await getJSON<{ releasedAt?: number }>(store, LOCK_KEY))?.releasedAt,
		).toBeDefined();
		expect(await runLockState(store)).toEqual({ fresh: false });
		expect(await acquireRunLock(store)).not.toBe("busy");
	});

	test("release is fenced: a run whose stale lock was taken over leaves the successor's alone", async () => {
		const original = await held();
		// it overran; age the lock and let a successor take over
		await store.put(
			LOCK_KEY,
			JSON.stringify({
				takenAt: Date.now() - LOCK_TTL_MS - 1,
				id: original.id,
			}),
		);
		const successor = await held();
		expect(await releaseRunLock(store, original)).toBe(true); // the overrun run finally finishes
		expect(await getJSON<{ id: string }>(store, LOCK_KEY)).toMatchObject({
			id: successor.id,
		});
		expect((await runLockState(store)).fresh).toBe(true);
	});

	test("a taker that lands between an overrun run's release read and its write is left alone", async () => {
		const racing = new TakeoverBeforeReleaseWriteStore();
		await withClock(async (advance) => {
			const lock = await held(racing);
			advance(LOCK_TTL_MS + 1); // it overran, and nothing renewed
			racing.arm();
			await releaseRunLock(racing, lock);
		});
		expect(racing.racers).toHaveLength(1);
		const taker = racing.racers[0];
		expect(taker).not.toBe("busy");
		// the release's write was conditional on what it had read: the taker's object made it 412
		expect(await getJSON<{ id: string }>(racing, LOCK_KEY)).toMatchObject({
			id: (taker as RunLock).id,
		});
		expect((await runLockState(racing)).fresh).toBe(true);
	});

	test("a taker whose write lost the race against a release is not told busy: it takes the released lock", async () => {
		await withClock(async (advance) => {
			const racing = new ReleaseBeforeTakeoverWriteStore();
			const holder = await held(racing);
			racing.holder = holder;
			advance(LOCK_TTL_MS + 1); // the holder overran: its lock may be taken over
			racing.arm();
			const taker = await acquireRunLock(racing);
			expect(taker).not.toBe("busy");
			expect(await getJSON<{ id: string }>(racing, LOCK_KEY)).toMatchObject({
				id: (taker as RunLock).id,
			});
		});
	});

	test("release survives a lost response", async () => {
		const flaky = new LostResponseStore();
		const lock = await held(flaky);
		flaky.failNext = "match"; // the write lands; the retry's 412 must not read as a failure
		expect(await releaseRunLock(flaky, lock)).toBe(true);
		expect(await runLockState(flaky)).toEqual({ fresh: false });
	});

	test("releasing a lock that is already gone is a no-op", async () => {
		const lock = await held();
		await store.deleteKey(LOCK_KEY);
		expect(await releaseRunLock(store, lock)).toBe(true);
		expect(await runLockState(store)).toEqual({ fresh: false });
	});

	test("a release that cannot land says so: false — the lock frees by itself when the lease runs out", async () => {
		class RefusingStore extends MemoryStore {
			override async put(
				key: string,
				data: Uint8Array | string,
				options?: PutOptions,
			): Promise<PutResult> {
				if (key === LOCK_KEY && options?.ifMatch)
					throw new PreconditionFailedError(key);
				return super.put(key, data, options);
			}
		}
		const refusing = new RefusingStore();
		const lock = await held(refusing);
		expect(await releaseRunLock(refusing, lock)).toBe(false);
		expect((await runLockState(refusing)).fresh).toBe(true);
	});
});

describe("runLock: renewing", () => {
	test("a renewal keeps a stale-by-acquisition lock fresh and leaves takenAt alone", async () => {
		await withClock(async (advance) => {
			const lock = await held();
			advance(LOCK_TTL_MS); // stale by acquisition: nobody renewed in time
			expect(await renewRunLock(store, lock)).toBe(true);
			advance(LOCK_TTL_MS - 60_000); // inside the renewed lease
			const state = await runLockState(store);
			expect(state.fresh).toBe(true);
			// takenAt is when the run STARTED — /runs/status matches the heartbeat against it
			expect(state.takenAt).toBe(T0);
			expect(state.freesAt).toBe(T0 + LOCK_TTL_MS + LOCK_TTL_MS);
			const body = await getJSON<RunLock>(store, LOCK_KEY);
			expect(body).toEqual({
				takenAt: T0,
				id: lock.id,
				renewedAt: T0 + LOCK_TTL_MS,
			});
		});
	});

	test("not ours any more: false, and nothing is written", async () => {
		const lock = await held();
		await store.put(
			LOCK_KEY,
			JSON.stringify({ takenAt: Date.now(), id: "successor" }),
		);
		const before = await store.get(LOCK_KEY);
		expect(await renewRunLock(store, lock)).toBe(false);
		expect(await store.get(LOCK_KEY)).toEqual(before);
	});

	test("a taker that slipped in between the read and the write is not overwritten", async () => {
		const racing = new ReplaceAfterReadStore();
		const lock = await held(racing);
		racing.replaceWith = JSON.stringify({
			takenAt: Date.now(),
			id: "successor",
		});
		expect(await renewRunLock(racing, lock)).toBe(false);
		expect((await getJSON<{ id: string }>(racing, LOCK_KEY))?.id).toBe(
			"successor",
		);
	});

	test("a renewal whose response was lost still counts", async () => {
		const flaky = new LostResponseStore();
		const lock = await held(flaky);
		flaky.failNext = "match";
		const before = Date.now();
		expect(await renewRunLock(flaky, lock)).toBe(true);
		expect(lock.renewedAt).toBeGreaterThanOrEqual(before);
		expect(lock.renewedAt).toBeLessThanOrEqual(Date.now());
	});

	test("an unreachable store throws — that is not a loss", async () => {
		class DownStore extends MemoryStore {
			override async get(_key: string): Promise<StoredObject | null> {
				throw new Error("S3 GET meta/lock: HTTP 503");
			}
		}
		await expect(
			renewRunLock(new DownStore(), { takenAt: 0, id: "x" }),
		).rejects.toThrow("HTTP 503");
	});
});

describe("withRunLock — the one way to hold the lock", () => {
	test("runs under the lock and releases after success", async () => {
		const result = await withRunLock(store, async () => {
			expect(await acquireRunLock(store)).toBe("busy");
			return 42;
		});
		expect(result).toBe(42);
		expect(await acquireRunLock(store)).not.toBe("busy");
	});

	test("releases after a failure and rethrows the run's own error", async () => {
		await expect(
			withRunLock(store, async () => {
				throw new Error("the run failed");
			}),
		).rejects.toThrow("the run failed");
		expect(await runLockState(store)).toEqual({ fresh: false });
	});

	test("a release error after a failed run does not hide the run's error", async () => {
		const loud = spyOn(console, "error").mockImplementation(() => {});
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
		await expect(
			withRunLock(new NoReleaseStore(), async () => {
				throw new Error("the run failed");
			}),
		).rejects.toThrow("the run failed");
		loud.mockRestore();
	});

	test("a lock that could not be released after a SUCCESSFUL run surfaces as an error, not as a clean run", async () => {
		class NeverMatchesStore extends MemoryStore {
			override async put(
				key: string,
				data: Uint8Array | string,
				options?: PutOptions,
			): Promise<PutResult> {
				if (key === LOCK_KEY && options?.ifMatch)
					throw new PreconditionFailedError(key);
				return super.put(key, data, options);
			}
		}
		await expect(
			withRunLock(new NeverMatchesStore(), async () => "the result"),
		).rejects.toThrow("run lock not released");
	});

	test("the keeper stops before the release: a renewal in flight at the end of a run is never reported as a lost lock", async () => {
		class SlowLockReadStore extends MemoryStore {
			override async get(key: string): Promise<StoredObject | null> {
				if (key === LOCK_KEY)
					await new Promise((resolve) => setTimeout(resolve, 20));
				return super.get(key);
			}
		}
		for (let round = 0; round < 5; round++) {
			const slow = new SlowLockReadStore();
			const losses: string[] = [];
			const result = await withRunLock(
				slow,
				async () => {
					await new Promise((resolve) => setTimeout(resolve, 60)); // spans several renewals
					return "done";
				},
				{ renewIntervalMs: 10, onLost: (reason) => losses.push(reason) },
			);
			expect(result).toBe("done");
			// a renewal used to fire during the release, find the lock gone, and
			// report it lost: a run that had succeeded exited 1
			expect(losses).toEqual([]);
			expect(await runLockState(slow)).toEqual({ fresh: false });
		}
	});

	test("a holder whose renewal hangs fences itself off once a whole lease has passed", async () => {
		// The bucket accepts the renewal's read and never answers. (Bun's fetch
		// would wait six minutes; the lease is five.)
		let unblock: () => void = () => {};
		const blocked = new Promise<void>((resolve) => {
			unblock = resolve;
		});
		class HangingReadStore extends MemoryStore {
			hanging = 0;
			override async get(key: string): Promise<StoredObject | null> {
				if (key === LOCK_KEY) {
					this.hanging += 1;
					await blocked;
				}
				return super.get(key);
			}
		}
		const hanging = new HangingReadStore();
		const losses: string[] = [];
		await withClock(async (advance) => {
			await withRunLock(
				hanging,
				async () => {
					await settle(); // a renewal starts, and hangs
					expect(hanging.hanging).toBe(1);
					advance(LOCK_TTL_MS + 1);
					await settle();
					expect(losses).toHaveLength(1);
					expect(losses[0]).toContain("run lock expired");
					unblock();
				},
				{ renewIntervalMs: 5, onLost: (reason) => losses.push(reason) },
			);
		});
		expect(await runLockState(hanging)).toEqual({ fresh: false });
	});

	test("busy: RunBusyError, and the run never starts", async () => {
		const other = await held();
		let ran = false;
		const error = await withRunLock(store, async () => {
			ran = true;
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(RunBusyError);
		expect((error as Error).message).toContain("another run holds the lock");
		expect((error as RunBusyError).message).toContain("it frees at");
		expect(ran).toBe(false);
		await releaseRunLock(store, other);
	});

	test("an unreachable bucket rejects: nothing runs", async () => {
		class DownStore extends MemoryStore {
			override async put(
				_key: string,
				_data: Uint8Array | string,
				_options?: PutOptions,
			): Promise<PutResult> {
				throw new Error("S3 PUT meta/lock: HTTP 503");
			}
		}
		let ran = false;
		await expect(
			withRunLock(new DownStore(), async () => {
				ran = true;
			}),
		).rejects.toThrow("HTTP 503");
		expect(ran).toBe(false);
	});

	test("a run longer than the TTL stays exclusive: the lock is renewed before it can go stale", async () => {
		await withClock(async (advance) => {
			const rivals: (RunLock | "busy")[] = [];
			await withRunLock(
				store,
				async () => {
					// 76 minutes = two and a half leases, one step per renewal interval
					for (let step = 0; step < 19; step++) {
						advance(LOCK_TTL_MS - LOCK_RENEW_MS);
						await settle();
						rivals.push(await acquireRunLock(store));
					}
				},
				{ renewIntervalMs: 5 },
			);
			expect(rivals).toHaveLength(19);
			expect(rivals.every((rival) => rival === "busy")).toBe(true);
			expect(await runLockState(store)).toEqual({ fresh: false });
		});
	});

	test("a run renews from its first interval: five refused renewals in a row are tolerated at any point, not only after a first success", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		class RefusingStore extends MemoryStore {
			down = true;
			override async put(
				key: string,
				data: Uint8Array | string,
				options?: PutOptions,
			): Promise<PutResult> {
				if (this.down && options?.ifMatch)
					throw new Error("S3 PUT meta/lock: HTTP 503");
				return super.put(key, data, options);
			}
		}
		const refusing = new RefusingStore();
		const losses: string[] = [];
		await withClock(async (advance) => {
			await withRunLock(
				refusing,
				async () => {
					// every renewal since the lock was taken has been refused
					for (let i = 0; i < 5; i++) {
						advance(LOCK_RENEW_MS);
						await settle();
					}
					expect(warn).toHaveBeenCalled();
					expect(
						(await getJSON<RunLock>(refusing, LOCK_KEY))?.renewedAt,
					).toBeUndefined();
					// five sixths of the lease gone, nothing renewed: still ours
					expect((await runLockState(refusing)).fresh).toBe(true);
					expect(losses).toHaveLength(0);
					// the bucket is back, so the release at the end of the run goes through
					refusing.down = false;
				},
				{ renewIntervalMs: 5, onLost: (reason) => losses.push(reason) },
			);
		});
		warn.mockRestore();
	});

	test("a renewal the bucket refused is not a loss: it warns and renews on a later tick", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		class FlakyPutStore extends MemoryStore {
			down = false;
			override async put(
				key: string,
				data: Uint8Array | string,
				options?: PutOptions,
			): Promise<PutResult> {
				if (this.down && options?.ifMatch)
					throw new Error("S3 PUT meta/lock: HTTP 503");
				return super.put(key, data, options);
			}
		}
		const flaky = new FlakyPutStore();
		const losses: string[] = [];
		await withClock(async (_advance) => {
			await withRunLock(
				flaky,
				async () => {
					flaky.down = true;
					await settle();
					expect(
						(await getJSON<RunLock>(flaky, LOCK_KEY))?.renewedAt,
					).toBeUndefined();
					expect(losses).toHaveLength(0);
					expect(warn).toHaveBeenCalled();
					flaky.down = false;
					await settle();
					expect(
						(await getJSON<RunLock>(flaky, LOCK_KEY))?.renewedAt,
					).toBeDefined();
					expect(losses).toHaveLength(0);
				},
				{ renewIntervalMs: 5, onLost: (reason) => losses.push(reason) },
			);
		});
		warn.mockRestore();
	});

	test("a run whose stale lock was taken over is told it lost, and leaves the successor's lock alone", async () => {
		const losses: string[] = [];
		let successorId: string | undefined;
		await withClock(async (advance) => {
			await withRunLock(
				store,
				async () => {
					// the run hangs, its lock goes stale, and a successor takes it over
					advance(LOCK_TTL_MS + 1);
					const successor = await acquireRunLock(store);
					expect(successor).not.toBe("busy");
					successorId = (successor as RunLock).id;
					await settle();
				},
				{ renewIntervalMs: 5, onLost: (reason) => losses.push(reason) },
			);
		});
		expect(losses).toHaveLength(1);
		expect(losses[0]).toMatch(/run lock (lost|expired)/);
		expect(await getJSON<{ id: string }>(store, LOCK_KEY)).toMatchObject({
			id: successorId,
		});
	});
});

describe("runLock over the real S3Store (local fake bucket)", () => {
	test("a create the bucket applied and then failed: S3Store's retry gets 412 — against our own lock", async () => {
		const bucket = fakeBucket();
		bucket.answerNextPutWith = 503;
		const lock = await acquireRunLock(bucket.store);
		// the retry's 412 used to read as "someone else's lock": busy, and a lock
		// of ours left behind to refuse every executor for a whole TTL
		expect(lock).not.toBe("busy");
		expect((await runLockState(bucket.store)).fresh).toBe(true);
		await releaseRunLock(bucket.store, lock as RunLock);
		expect(await bucket.body()).toMatchObject({ id: (lock as RunLock).id });
		expect((await runLockState(bucket.store)).fresh).toBe(false);
		bucket.stop();
	});

	test("renewal and release write what the bucket expects: renewedAt moves, takenAt and id do not", async () => {
		const bucket = fakeBucket();
		let holder: RunLock | undefined;
		await withClock(async (advance) => {
			const lock = await acquireRunLock(bucket.store);
			if (lock === "busy") throw new Error("expected a free lock");
			holder = lock;
			const renewedAt = T0 + 60_000;
			advance(60_000);
			expect(await renewRunLock(bucket.store, lock)).toBe(true);
			expect(await bucket.body()).toEqual({
				takenAt: T0,
				id: lock.id,
				renewedAt,
			});
			// the whole lease after the acquisition, still fresh through the renewal
			advance(LOCK_TTL_MS - 60_000);
			expect((await runLockState(bucket.store)).fresh).toBe(true);
			await releaseRunLock(bucket.store, lock);
		});
		expect(await bucket.body()).toMatchObject({ id: holder?.id });
		expect(await runLockState(bucket.store)).toEqual({ fresh: false });
		bucket.stop();
	});

	test("a release the bucket applied but failed to answer is retried safely: a successor that got in between keeps its lock", async () => {
		const bucket = fakeBucket();
		const lock = await acquireRunLock(bucket.store);
		if (lock === "busy") throw new Error("expected a free lock");
		// The bucket applies the release, the next executor acquires (the lock
		// is free), and only then does the release's answer arrive: a failure.
		// S3Store retries — with a DELETE that retry erased the successor's lock.
		let successor: RunLock | undefined;
		bucket.answerNextPutWith = 503;
		bucket.beforeAnswering = async () => {
			successor = (await acquireRunLock(bucket.store)) as RunLock | undefined;
		};
		expect(await releaseRunLock(bucket.store, lock)).toBe(true);
		if (!successor) throw new Error("expected the successor to hold the lock");
		expect(await bucket.body()).toMatchObject({ id: successor.id });
		// the retried release did not erase it
		expect(await renewRunLock(bucket.store, successor)).toBe(true);
		await releaseRunLock(bucket.store, successor);
		bucket.stop();
	});
});
