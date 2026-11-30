import type { TickProgress } from "../jobs/tick";
import { tickCursorKey } from "../jobs/tick";
import {
	getJSON,
	runStatusKey,
	settingKey,
	writeRunStatus,
} from "../store/indexModel";
import type { ArchiveStore } from "../store/types";
import { runLockState } from "./runLock";

/**
 * How long a run's own progress snapshot may go quiet before its `running`
 * flag stops being trusted. Ticks report at every phase change and at least
 * every ~2 s while active; long silent stretches exist (network-heavy
 * hydration, the render scan), so this is generous on purpose.
 */
export const PROGRESS_STALE_MS = 10 * 60_000;

/** Throttle for mid-run progress writes (R2 Class A budget). */
const PROGRESS_INTERVAL_MS = 2_000;

/**
 * Progress sink for one run. Writes are SERIALIZED — each waits for the one
 * before it. They used to be issued without waiting: a throttled (429)
 * progress PUT that S3Store retried could then land AFTER the terminal
 * `running:false` write, leaving the status object stuck mid-run until the
 * next run happened to overwrite it.
 *
 * `T` is the snapshot shape: a tick publishes TickProgress, a manual run
 * (`bun run doIt`, `purge run`) its own — every executor that holds the lock
 * is reported `running`, so each has to keep the heartbeat honest.
 */
export class StatusWriter<
	T extends { running: boolean; phase?: string } = TickProgress,
> {
	private chain: Promise<unknown> = Promise.resolve();
	private lastPush = 0;
	private lastPhase: string | undefined;

	constructor(private readonly store: ArchiveStore) {}

	/** Never throws; never blocks. Terminal events (running:false) always write. */
	readonly push = (progress: T): void => {
		const now = Date.now();
		// A phase change is always written; the throttle is for the updates
		// inside a phase. It used to drop a phase that began less than 2 s
		// after the last write (drain → render), leaving the page on a phase
		// that had already finished.
		const phaseChanged =
			progress.phase !== undefined && progress.phase !== this.lastPhase;
		if (
			progress.running &&
			!phaseChanged &&
			now - this.lastPush < PROGRESS_INTERVAL_MS
		)
			return;
		this.lastPush = now;
		this.lastPhase = progress.phase;
		this.chain = this.chain
			.then(() => writeRunStatus(this.store, progress))
			.catch(() => {});
	};

	/** Resolve once every queued write has landed (call before exiting/releasing). */
	readonly flush = (): Promise<void> => this.chain.then(() => undefined);
}

export interface RunStatusView {
	running: boolean;
	/** The lock is held but its holder's heartbeat stopped — a crashed run. */
	stale: boolean;
	takenAt?: number;
	cursorOffset?: number;
	progress: unknown;
}

/**
 * Is a run active? Two executors write here (the server poller and the
 * archiver Worker) and both take the shared bucket lock, so the lock is the
 * primary signal — the status object alone used to be ignored, which made
 * every poller run (i.e. every production run) look idle. The run's own
 * progress snapshot is used as a heartbeat: a fresh lock whose holder has
 * gone quiet for PROGRESS_STALE_MS is reported stale, not running.
 */
export const readRunStatus = async (
	store: ArchiveStore,
	fid: number,
	now: number = Date.now(),
): Promise<RunStatusView> => {
	let progress: unknown;
	try {
		progress = await getJSON<unknown>(store, runStatusKey);
	} catch {
		progress = undefined;
	}

	const lock = await runLockState(store, now);
	let running = lock.fresh;
	let stale = false;
	const heartbeat = progress as Partial<TickProgress> | undefined;
	if (
		running &&
		heartbeat?.running === true &&
		typeof heartbeat.startedAt === "number" &&
		typeof heartbeat.updatedAt === "number" &&
		// only a heartbeat from THIS lock's run says anything about it
		heartbeat.startedAt >= (lock.takenAt ?? 0) - 1_000 &&
		now - heartbeat.updatedAt > PROGRESS_STALE_MS
	) {
		running = false;
		stale = true;
	}

	const stored = await getJSON<{ value: string }>(
		store,
		settingKey(tickCursorKey(fid)),
	);
	const parsedCursor = Number(stored?.value);
	return {
		running,
		stale,
		takenAt: lock.takenAt,
		cursorOffset: Number.isFinite(parsedCursor) ? parsedCursor : undefined,
		progress,
	};
};
