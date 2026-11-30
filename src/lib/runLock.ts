import type { ArchiveStore } from "../store/types";
import { bytesToText, PreconditionFailedError } from "../store/types";

/**
 * The single-writer lock, shared by EVERY executor of the pipeline — the
 * server poller (scripts/poll-run-request.ts) and the archiver Worker
 * (archiver/index.ts) — so two executors can never run ticks against one
 * bucket. Before this, the poller relied on `flock` and the Worker on a
 * bucket lock, and neither knew about the other.
 *
 *   meta/lock = { takenAt, id }   create-only PUT; a lock older than
 *   LOCK_TTL_MS (a crashed run) is taken over conditionally on the etag we
 *   observed, so two takers can't both win.
 *
 * A transport failure is NOT "busy": it throws, and the caller must not run.
 * The lock is advisory on providers without conditional PUTs (MIGRATION §3.1)
 * — there it degrades to exactly the check-then-put it replaces.
 */

export const LOCK_KEY = "meta/lock";
export const LOCK_TTL_MS = 30 * 60_000;

/** Opaque handle proving which run holds the lock. */
export interface RunLock {
	takenAt: number;
	id: string;
}

interface LockBody {
	takenAt?: number;
	id?: string;
}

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
		const age = Date.now() - (existing.body.takenAt ?? 0);
		if (age < LOCK_TTL_MS) return "busy";
		// stale: take over — but only if nobody else just did
		try {
			await store.put(LOCK_KEY, JSON.stringify(lock), {
				ifMatch: existing.etag,
			});
			return lock;
		} catch (error) {
			if (!(error instanceof PreconditionFailedError)) throw error;
			return "busy"; // lost the takeover race
		}
	}
	return "busy";
};

/**
 * Release the lock only if it is still ours. Fenced by re-reading the token
 * (a conditional DELETE isn't portable across S3 providers): a run that
 * overran the TTL and had its stale lock taken over leaves the successor's
 * lock in place instead of deleting it from under them.
 */
export const releaseRunLock = async (
	store: ArchiveStore,
	lock: RunLock,
): Promise<void> => {
	const current = await readLock(store);
	if (current && current.body.id !== lock.id) return; // not ours anymore
	await store.deleteKey(LOCK_KEY);
};

/** Lock state for status: a lock younger than the TTL means a run is active. */
export const runLockState = async (
	store: ArchiveStore,
): Promise<{ fresh: boolean; takenAt?: number }> => {
	const current = await readLock(store);
	if (!current) return { fresh: false };
	const takenAt = current.body.takenAt;
	return {
		fresh: takenAt !== undefined && Date.now() - takenAt < LOCK_TTL_MS,
		takenAt,
	};
};
