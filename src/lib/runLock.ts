import type { ArchiveStore, PutOptions } from "../store/types";
import { bytesToText, PreconditionFailedError } from "../store/types";

/**
 * The single-writer lock, shared by EVERY executor that writes the archive —
 * the server poller (scripts/poll-run-request.ts), the archiver Worker
 * (archiver/index.ts) and the manual writers (`bun run doIt`, `purge run`) —
 * so two of them can never write one bucket at once.
 *
 *   meta/lock = { takenAt, id, renewedAt? }
 *     acquire    create-only PUT
 *     renew      PUT If-Match on the etag just read; moves renewedAt only
 *     take over  a lock nobody has renewed for LOCK_TTL_MS (a crashed run),
 *                conditional on the etag we observed
 *     release    renew (that IS the fence), then DELETE
 *
 * Three rules hold it together:
 *   - Ownership is the `id`, never the absence of a 412. S3Store retries a PUT
 *     whose response was lost, and the bucket answers that retry 412 — against
 *     our OWN object. Every 412 is therefore settled by re-reading the id.
 *   - Every conditional write is fenced on the etag. A read-then-DELETE is not:
 *     on a lock that has just gone stale a taker can slip in between the read
 *     and the delete. Refreshing first makes the lock fresh, and a fresh lock
 *     cannot be taken over.
 *   - A transport failure proves nothing. It throws: the caller must not run
 *     (acquire), and must not conclude it lost the lock (renew).
 *
 * `withRunLock` is the way to hold the lock. It acquires, renews for runs
 * longer than half the TTL, and always releases.
 *
 * The lock is advisory on providers without conditional PUTs (MIGRATION §3.1)
 * — there it degrades to exactly the check-then-put it replaces.
 */

export const LOCK_KEY = "meta/lock";
export const LOCK_TTL_MS = 30 * 60_000;
/**
 * A holder renews no earlier than this far into its run (a bounded tick never
 * gets there), then every LOCK_RENEW_MS — six times per TTL, so five renewals
 * in a row may fail before the lock goes stale.
 */
export const LOCK_RENEW_AFTER_MS = LOCK_TTL_MS / 2;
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
}

/** How old the lock is: the time since its holder was last heard from. */
const lastHeardFrom = (body: LockBody): number =>
  Math.max(body.takenAt ?? 0, body.renewedAt ?? 0);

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
  return after !== null && after.body.id === next.id;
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
    // stale: take over — but only if nobody else just did
    if (await putOwned(store, lock, { ifMatch: existing.etag })) return lock;
    return "busy";
  }
  return "busy";
};

/**
 * Extend the lock while its holder is still working. Returns false once the
 * lock is no longer ours (replaced by a taker, or deleted) — the holder must
 * then stop writing. Throws when the store could not be reached: that is not
 * a loss, and the next renewal simply tries again.
 */
export const renewRunLock = async (
  store: ArchiveStore,
  lock: RunLock,
): Promise<boolean> => {
  const current = await readLock(store);
  if (!current || current.body.id !== lock.id) return false;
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
 * Release the lock only if it is still ours. The renewal is the fence (a
 * conditional DELETE isn't portable across S3 providers): once it has landed
 * the lock is fresh, so no taker can take it over before the DELETE. A run
 * that overran the TTL and had its lock taken over leaves the successor's
 * lock in place.
 */
export const releaseRunLock = async (
  store: ArchiveStore,
  lock: RunLock,
): Promise<void> => {
  if (await renewRunLock(store, lock)) await store.deleteKey(LOCK_KEY);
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
): Promise<RunLockState> => {
  const current = await readLock(store);
  if (!current) return { fresh: false };
  const heard = lastHeardFrom(current.body);
  return {
    fresh: Date.now() - heard < LOCK_TTL_MS,
    takenAt: current.body.takenAt,
    freesAt:
      Number.isFinite(heard) && heard > 0 ? heard + LOCK_TTL_MS : undefined,
  };
};

export interface RunLockOptions {
  /**
   * Called once, from the renewal timer, when the holder turns out to have
   * lost the lock: a taker replaced it, so another executor is writing now.
   * Whatever this run writes from here on can overlap that executor — a
   * holder that can stop should (the CLI entry points exit).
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

/** Renew a held lock on a timer until stopped. */
const keepRenewing = (
  store: ArchiveStore,
  lock: RunLock,
  options: RunLockOptions,
): { stop: () => void } => {
  const intervalMs = options.renewIntervalMs ?? LOCK_RENEW_MS;
  let lost = false;
  let renewing = false;
  const timer = setInterval(() => {
    if (lost || renewing) return;
    // Comfortably inside the TTL: nothing to do yet (a bounded tick never gets further).
    if (Date.now() - lock.takenAt < LOCK_RENEW_AFTER_MS) return;
    renewing = true;
    renewRunLock(store, lock)
      .catch((error: unknown) => {
        // Not a loss: an unreachable bucket says nothing about whose lock it is.
        console.warn(
          `run lock not renewed (${messageOf(error)}) — retrying in ${Math.round(intervalMs / 60_000)} min`,
        );
        return undefined;
      })
      .then((held) => {
        if (held !== false) return;
        lost = true;
        const reason = `run lock lost at ${new Date().toISOString()} — meta/lock now belongs to another executor, which is writing the bucket concurrently`;
        if (options.onLost) options.onLost(reason);
        else console.error(reason);
      })
      .finally(() => {
        renewing = false;
      });
  }, intervalMs);
  neverKeepAlive(timer);
  return {
    stop: () => {
      clearInterval(timer);
    },
  };
};

const releaseQuietly = async (
  store: ArchiveStore,
  lock: RunLock,
): Promise<void> => {
  try {
    await releaseRunLock(store, lock);
  } catch (error) {
    console.error(
      `run lock not released — it frees by itself within ${LOCK_TTL_MS / 60_000} min (${messageOf(error)})`,
    );
  }
};

/**
 * Run `run` as the only writer: take the lock, keep it, release it whatever
 * happens.
 *
 * Rejects with RunBusyError when another executor holds the lock, and with
 * the store's own error when the lock could not be taken (nothing ran) or —
 * after a run that succeeded — not released (the lock frees by itself within
 * the TTL; the run's result is dropped rather than reported as clean).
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
      await releaseQuietly(store, lock);
      throw error;
    }
    // A lock left behind refuses every executor for a whole TTL: let a
    // failure here surface.
    await releaseRunLock(store, lock);
    return result;
  } finally {
    keeper.stop();
  }
};
