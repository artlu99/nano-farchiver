import type { ArchiveStore, PutOptions } from "../store/types";
import { bytesToText, PreconditionFailedError } from "../store/types";

/**
 * The single-writer lock, shared by EVERY executor that writes the archive —
 * the server poller (scripts/poll-run-request.ts), the archiver Worker
 * (archiver/index.ts) and the manual writers (`bun run doIt`, `purge run`) —
 * so two of them can never write one bucket at once.
 *
 *   meta/lock = { takenAt, id, renewedAt? }   held
 *             | { id, releasedAt }            released: a placeholder, free
 *                                           for the next acquirer to take over
 *
 *     acquire    create-only PUT; a released placeholder is taken over like
 *                a stale lock
 *     renew      PUT If-Match on the etag just read; moves renewedAt only
 *     take over  a lock nobody holds — stale (not renewed for LOCK_TTL_MS, a
 *                crashed run) or released — conditional on the etag observed
 *     release    PUT If-Match: the same object, marked released
 *
 * Four rules hold it together:
 *   - Ownership is the `id`, never the absence of a 412. S3Store retries a PUT
 *     whose response was lost, and the bucket answers that retry 412 — against
 *     our OWN object. Every 412 is therefore settled by re-reading the id.
 *   - There is no DELETE. It would not be conditional (not portable across S3
 *     providers) and S3Store would retry it unconditionally: a DELETE the
 *     bucket applied whose response was lost is sent again, and by then the
 *     lock may be the next executor's. A retried conditional PUT cannot do
 *     that — its retry answers 412, which the id settles.
 *   - A transport failure proves nothing. It throws: the caller must not run
 *     (acquire), and must not conclude it lost the lock (renew).
 *   - A holder that could not renew for a whole lease fences ITSELF off
 *     (keepRenewing): by the clock the lock may be someone else's already.
 *
 * `withRunLock` is the way to hold the lock. It acquires, renews every
 * LOCK_RENEW_MS, and always releases.
 *
 * The lock is advisory on providers without conditional PUTs (MIGRATION §3.1)
 * — there it degrades to exactly the check-then-put it replaces.
 */

export const LOCK_KEY = "meta/lock";
/**
 * The lease: a lock nobody has renewed for this long belongs to a crashed
 * run and may be taken over. It is also the longest an ORPHANED lock — left by a
 * holder killed without its cleanup (SIGKILL, a reboot, a Worker invocation cut
 * off at its CPU limit) — can refuse every other executor, the production
 * poller included, so it is minutes: a holder that is still working renews
 * long before it runs out.
 */
export const LOCK_TTL_MS = 5 * 60_000;
/**
 * How often a holder renews, from its first interval on: six times per lease,
 * so five renewals in a row may fail before the lock goes stale — at any
 * point of a run. (Waiting for half the lease first, as this used to, left
 * the early part of every run with a margin of two.)
 */
export const LOCK_RENEW_MS = LOCK_TTL_MS / 6;

/** Opaque handle proving which run holds the lock. */
export interface RunLock {
	/** When this holder acquired the lock. A renewal never moves it. */
	takenAt: number;
	id: string;
	/** Time of the last successful renewal. Freshness is measured from it. */
	renewedAt?: number;
}

interface LockBody {
	takenAt?: number;
	id?: string;
	renewedAt?: number;
	/** Set by releaseRunLock: the holder is gone; this object is only a placeholder. */
	releasedAt?: number;
}

/** How old the lock is: the time since its holder was last heard from. */
const lastHeardFrom = (body: LockBody): number =>
	Math.max(body.takenAt ?? 0, body.renewedAt ?? 0);

const isReleased = (body: LockBody): boolean => body.releasedAt !== undefined;

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const readLock = async (
	store: ArchiveStore,
): Promise<{ body: LockBody; etag?: string } | null> => {
	const obj = await store.get(LOCK_KEY);
	if (!obj) return null;
	try {
		return {
			body: JSON.parse(bytesToText(obj.body)) as LockBody,
			etag: obj.etag,
		};
	} catch {
		return { body: {}, etag: obj.etag }; // unparsable ⇒ takenAt 0 ⇒ stale
	}
};

/**
 * Write `next` under `condition`, and settle a 412 by re-reading the id: the
 * race was lost, OR our own write landed and only its response was.
 */
const putOwned = async (
	store: ArchiveStore,
	next: RunLock,
	condition: PutOptions,
): Promise<boolean> => {
	try {
		await store.put(LOCK_KEY, JSON.stringify(next), condition);
		return true;
	} catch (error) {
		if (!(error instanceof PreconditionFailedError)) throw error;
	}
	const after = await readLock(store);
	return after !== null && after.body.id === next.id && !isReleased(after.body);
};

/** Another executor holds the lock; nothing was done. */
export class RunBusyError extends Error {
	constructor(heldSince?: number, freesAt?: number) {
		super(
			heldSince === undefined
				? "another run holds the lock"
				: `another run holds the lock (taken ${new Date(heldSince).toISOString()}; it frees at ${new Date(
						freesAt ?? heldSince + LOCK_TTL_MS,
					).toISOString()} if that run has crashed)`,
		);
		this.name = "RunBusyError";
	}
}

/**
 * Acquire the run lock, or "busy". Never throws for a lost race; throws only
 * when the store itself could not be reached (fail closed — don't run).
 */
export const acquireRunLock = async (
	store: ArchiveStore,
	attempts = 3,
): Promise<RunLock | "busy"> => {
	for (let attempt = 0; attempt < attempts; attempt++) {
		const lock: RunLock = { takenAt: Date.now(), id: crypto.randomUUID() };
		try {
			await store.put(LOCK_KEY, JSON.stringify(lock), { ifNoneMatch: "*" });
			return lock;
		} catch (error) {
			if (!(error instanceof PreconditionFailedError)) throw error;
		}
		const existing = await readLock(store);
		if (!existing) continue; // vanished between put and get — retry the create
		if (existing.body.id === lock.id) return lock; // ours: only the response was lost
		if (Date.now() - lastHeardFrom(existing.body) < LOCK_TTL_MS) return "busy";
		// stale or released: take over — but only if nobody else just did
		if (await putOwned(store, lock, { ifMatch: existing.etag })) return lock;
		// someone got there first. If that was a run releasing (its release
		// replaced the object after we read it), the lock is free and the next
		// attempt takes it; if it was a taker, the next attempt answers busy.
	}
	return "busy";
};

/**
 * Extend the lock while its holder is still working. Returns false once the
 * lock is no longer ours to keep (replaced by a taker, released, or gone) —
 * the holder must then stop writing. Throws when the store could not be
 * reached: that is not a loss, and the next renewal simply tries again.
 */
export const renewRunLock = async (
	store: ArchiveStore,
	lock: RunLock,
): Promise<boolean> => {
	const current = await readLock(store);
	if (!current || current.body.id !== lock.id || isReleased(current.body))
		return false;
	const renewedAt = Date.now();
	const renewed = await putOwned(
		store,
		{ ...lock, renewedAt },
		{ ifMatch: current.etag },
	);
	if (renewed) lock.renewedAt = renewedAt;
	return renewed;
};

/**
 * Release the lock only if it is still ours: the same object, marked
 * released — a conditional PUT, never a DELETE (see the header). From that
 * moment every reader sees a free lock, and the next acquirer takes the
 * placeholder over exactly like a stale lock.
 *
 * Resolves true once this holder no longer holds the lock: released here,
 * released already, gone — or someone else's, which is not ours to touch (a
 * run that overran its lease and had the lock taken over leaves the
 * successor's lock alone). Resolves false when the release could not be
 * landed; the lock then frees by itself within the lease. Throws when the
 * store could not be read or written.
 */
export const releaseRunLock = async (
	store: ArchiveStore,
	lock: RunLock,
): Promise<boolean> => {
	for (let attempt = 0; attempt < 3; attempt++) {
		const current = await readLock(store);
		if (!current || current.body.id !== lock.id || isReleased(current.body))
			return true;
		try {
			await store.put(
				LOCK_KEY,
				JSON.stringify({ id: lock.id, releasedAt: Date.now() }),
				{ ifMatch: current.etag },
			);
			return true;
		} catch (error) {
			if (!(error instanceof PreconditionFailedError)) throw error;
			// The object changed under us — a renewal of ours that was still in
			// flight, or our own write landing with its response lost. Look again.
		}
	}
	return false;
};

export interface RunLockState {
	/** A lock renewed inside the TTL means a run is active. */
	fresh: boolean;
	/** When the current holder acquired the lock. */
	takenAt?: number;
	/** When the lock becomes takeable if its holder stops renewing. */
	freesAt?: number;
}

export const runLockState = async (
	store: ArchiveStore,
	now: number = Date.now(),
): Promise<RunLockState> => {
	const current = await readLock(store);
	if (!current || isReleased(current.body)) return { fresh: false };
	const heard = lastHeardFrom(current.body);
	return {
		fresh: now - heard < LOCK_TTL_MS,
		takenAt: current.body.takenAt,
		freesAt:
			Number.isFinite(heard) && heard > 0 ? heard + LOCK_TTL_MS : undefined,
	};
};

export interface RunLockOptions {
	/**
	 * Called once, from the renewal timer, when the holder turns out to have
	 * lost the lock: a taker replaced it, or a whole lease passed without a
	 * renewal, so another executor may be writing now. Whatever this run
	 * writes from here on can overlap that executor — a holder that can stop
	 * should (the CLI entry points exit).
	 */
	onLost?: (reason: string) => void;
	/** Renewal cadence. The default is LOCK_RENEW_MS; smaller values are for tests. */
	renewIntervalMs?: number;
}

const neverKeepAlive = (timer: ReturnType<typeof setInterval>): void => {
	// Bun / Node: a keeper must not hold the process open after the run.
	// Workers return a plain number, which has nothing to unref.
	(timer as unknown as { unref?: () => void }).unref?.();
};

/** How long stop() waits for a renewal that is already in flight. */
const STOP_WAIT_MS = 5_000;

/** Renew a held lock on a timer until stopped. */
const keepRenewing = (
	store: ArchiveStore,
	lock: RunLock,
	options: RunLockOptions,
): { stop: () => Promise<void> } => {
	const intervalMs = options.renewIntervalMs ?? LOCK_RENEW_MS;
	let stopped = false;
	let lost = false;
	let renewing: Promise<void> | undefined;

	const reportLost = (reason: string): void => {
		lost = true;
		if (options.onLost) options.onLost(reason);
		else console.error(reason);
	};

	const timer = setInterval(() => {
		if (stopped || lost) return;
		// Self-fence, by the clock and before anything else. Renewals are
		// serial and a request can hang (Bun's fetch gives up after six
		// minutes, longer than the lease): a holder that has not got a
		// renewal through for a whole lease must assume the lock is takeable
		// — or taken.
		const quietFor = Date.now() - (lock.renewedAt ?? lock.takenAt);
		if (quietFor >= LOCK_TTL_MS) {
			reportLost(
				`run lock expired at ${new Date().toISOString()} — not renewed for ${Math.round(quietFor / 60_000)} min, so another executor may hold it and be writing the bucket concurrently`,
			);
			return;
		}
		if (renewing) return;
		renewing = renewRunLock(store, lock)
			.catch((error: unknown) => {
				// Not a loss: an unreachable bucket says nothing about whose lock it is.
				console.warn(
					`run lock not renewed (${messageOf(error)}) — retrying in ${Math.round(intervalMs / 60_000)} min`,
				);
				return undefined;
			})
			.then((held) => {
				// A renewal that settles after stop() is a late report about
				// a lock this run has let go of: not a loss.
				if (held !== false || stopped || lost) return;
				reportLost(
					`run lock lost at ${new Date().toISOString()} — meta/lock now belongs to another executor, which is writing the bucket concurrently`,
				);
			})
			.finally(() => {
				renewing = undefined;
			});
	}, intervalMs);
	neverKeepAlive(timer);
	return {
		/**
		 * Stop renewing, and wait briefly for a renewal already in flight so
		 * that the release does not race it. One that takes longer than that
		 * cannot do harm when it lands: its write is conditional on the etag
		 * it read before the release, so the bucket answers 412.
		 */
		stop: async (): Promise<void> => {
			stopped = true;
			clearInterval(timer);
			if (!renewing) return;
			await Promise.race([
				renewing,
				new Promise<void>((resolve) => setTimeout(resolve, STOP_WAIT_MS)),
			]);
		},
	};
};

const notReleasedMessage = (error?: unknown): string =>
	`run lock not released — it frees by itself within ${LOCK_TTL_MS / 60_000} min${error === undefined ? "" : ` (${messageOf(error)})`}`;

const releaseQuietly = async (
	store: ArchiveStore,
	lock: RunLock,
): Promise<void> => {
	try {
		if (!(await releaseRunLock(store, lock)))
			console.error(notReleasedMessage());
	} catch (error) {
		console.error(notReleasedMessage(error));
	}
};

/**
 * Run `run` as the only writer: take the lock, keep it, release it whatever
 * happens.
 *
 * Rejects with RunBusyError when another executor holds the lock, and with
 * an Error when the lock could not be taken (nothing ran) or — after a run
 * that succeeded — not released (the lock frees by itself within the lease;
 * the run's result is dropped rather than reported as clean).
 *
 * The lock is released the moment `run` settles, so a run's last writes —
 * its terminal status, its index flush — belong INSIDE `run`.
 */
export const withRunLock = async <T>(
	store: ArchiveStore,
	run: () => Promise<T>,
	options: RunLockOptions = {},
): Promise<T> => {
	const lock = await acquireRunLock(store);
	if (lock === "busy") {
		const state = await runLockState(store);
		throw new RunBusyError(state.takenAt, state.freesAt);
	}
	const keeper = keepRenewing(store, lock, options);
	try {
		let result: T;
		try {
			result = await run();
		} catch (error) {
			// The run failed. Release anyway — but a release error must not hide
			// the run's own error.
			await keeper.stop();
			await releaseQuietly(store, lock);
			throw error;
		}
		// The keeper stops BEFORE the release. Still running, a renewal that
		// fired in that window found the lock gone and reported it lost: a
		// run that had succeeded exited 1.
		await keeper.stop();
		// A lock left behind refuses every executor for a whole lease: let a
		// failure here surface.
		const released = await releaseRunLock(store, lock);
		if (!released)
			throw new Error(
				`run lock not released at ${new Date().toISOString()} — it frees by itself within ${LOCK_TTL_MS / 60_000} min`,
			);
		return result;
	} finally {
		await keeper.stop(); // already stopped on every path that gets here; costs nothing
	}
};
