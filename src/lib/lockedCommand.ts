import { s3ConfigFromEnv, S3Store } from "../store/s3";
import type { ArchiveStore } from "../store/types";
import { RunBusyError, withRunLock } from "./runLock";
import { StatusWriter } from "./runStatus";

/**
 * Exit code of a command that found the lock busy: nothing was done and
 * nothing was harmed — retry once the other run has finished (EX_TEMPFAIL).
 */
export const EXIT_LOCK_BUSY = 75;

/**
 * How often a manual run refreshes its status heartbeat. /runs/status calls a
 * lock holder that has been quiet for PROGRESS_STALE_MS (10 min) stale.
 */
export const MANUAL_HEARTBEAT_MS = 60_000;

/**
 * What a manual run publishes in meta/run-status.json: the tick snapshot's
 * flat shape, without the tick counters.
 */
export interface ManualRunProgress {
  running: boolean;
  fid: number;
  phase: "manual" | "idle";
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  error?: string;
  lastLine: string;
}

export interface LockedCommandOptions {
  fid: number;
  /** The archive bucket. Defaults to the production one (S3_* env). */
  store?: ArchiveStore;
  /** Status heartbeat interval; MANUAL_HEARTBEAT_MS unless a test says otherwise. */
  heartbeatMs?: number;
  /** Lock renewal cadence (src/lib/runLock.ts); the default suits every real run. */
  renewIntervalMs?: number;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const neverKeepAlive = (timer: ReturnType<typeof setInterval>): void => {
  // Bun: a heartbeat must not hold the process open once the run is over.
  (timer as unknown as { unref?: () => void }).unref?.();
};

/**
 * Run one manual writer command (`bun run doIt`, `purge run`) as the only
 * writer, and report it.
 *
 * It takes the same bucket lock as the poller and the archiver Worker, so a
 * manual run can no longer overlap a production tick — or another manual
 * run. It holds the lock for its whole duration, renewed for long runs
 * (src/lib/runLock.ts), and publishes a run status of its own: every lock
 * holder is reported `running` by /runs/status, so without a heartbeat a
 * live manual run would sit under a "stale" badge.
 *
 * `command` receives the store the lock was taken on (build the run's
 * RunContext on it) and a sink for status lines, one per phase. Returns the
 * process exit code: 0, 1 (the command threw), or EXIT_LOCK_BUSY.
 */
export const lockedCommand = async (
  label: string,
  options: LockedCommandOptions,
  command: (store: ArchiveStore, line: (text: string) => void) => Promise<void>,
): Promise<number> => {
  try {
    const store = options.store ?? new S3Store(s3ConfigFromEnv());
    const writer = new StatusWriter<ManualRunProgress>(store);
    let startedAt = 0;
    let lastLine = `${label}: starting`;
    let failure: string | undefined;
    const snapshot = (running: boolean): ManualRunProgress => ({
      running,
      fid: options.fid,
      phase: running ? "manual" : "idle",
      startedAt,
      updatedAt: Date.now(),
      ...(failure === undefined ? {} : { error: failure }),
      lastLine,
    });

    await withRunLock(
      store,
      async () => {
        // the run starts when the lock becomes ours — /runs/status matches the
        // heartbeat against the lock's own takenAt
        startedAt = Date.now();
        writer.push(snapshot(true)); // say so before any work
        const heartbeat = setInterval(
          () => writer.push(snapshot(true)),
          options.heartbeatMs ?? MANUAL_HEARTBEAT_MS,
        );
        neverKeepAlive(heartbeat);
        try {
          await command(store, (text) => {
            lastLine = text;
            writer.push(snapshot(true));
          });
        } catch (error) {
          failure = messageOf(error);
          lastLine = `failed: ${failure}`;
          throw error;
        } finally {
          clearInterval(heartbeat);
          writer.push({ ...snapshot(false), completedAt: Date.now() }); // terminal: always written
          await writer.flush(); // landed BEFORE withRunLock releases the lock
        }
      },
      {
        renewIntervalMs: options.renewIntervalMs,
        onLost: (reason) => {
          // Another executor is writing the bucket now. Stop the way a crash
          // would — at once, with no cleanup writes — and say why.
          console.error(
            `${label}: ${reason} — stopping without releasing; the next run re-tags whatever this one buffered`,
          );
          process.exit(1);
        },
      },
    );
    return 0;
  } catch (error) {
    if (error instanceof RunBusyError) {
      console.error(`${label}: ${error.message} — nothing was done`);
      return EXIT_LOCK_BUSY;
    }
    console.error(`${label} failed: ${messageOf(error)}`);
    return 1;
  }
};
