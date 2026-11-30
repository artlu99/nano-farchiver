import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fromFarcasterTime, MessageData } from "@farcaster/core";
import type { Cast } from "@neynar/nodejs-sdk/build/api";
import { cluster } from "radash";
import { defaultRunContext, type RunContext } from "../ctx";
import { getCastFromHash } from "../jobs/read";
import { renderCast, renderCastCoreBody } from "../jobs/write";
import { ARCHIVER_FID } from "../lib/config";
import type { RenderSink } from "../sink";
import { hash2filename, normalizeHash, strip0x } from "./helpers";
import { renderEmbedsAsync } from "./markdown";
import { castExistsUpstream, getCasts } from "./neynar";
import type { SnapMessage } from "./snapchain";

// backups/ deliberately lives OUTSIDE db/ — `bun clean` must never touch it.
const backupsDir = (): string => process.env.BACKUPS_DIR ?? "backups";
const manifestPath = (): string => join(backupsDir(), "manifest.jsonl");
const checkpointPath = (): string => join(backupsDir(), "CHECKPOINT.json");

export interface ManifestEntry {
	hash: string;
	fid: number;
	ts_farcaster: number;
	ts_iso: string;
	text_preview: string;
	data_sha256: string;
	signature: string;
	signer: string;
	verified: { hash: boolean; sig: boolean; signer_registered: boolean };
	backed_up_at: number;
	file: string;
}

export interface Checkpoint {
	manifest_sha256: string;
	count: number;
	synced_at: number;
	via: string;
}

export const sha256Hex = (bytes: Uint8Array): string =>
	createHash("sha256").update(Buffer.from(bytes)).digest("hex");

/** Re-encode the gateway's decoded MessageData JSON into the canonical hash-preimage bytes. */
export const messageDataBytes = (msg: SnapMessage): Uint8Array =>
	MessageData.encode(
		MessageData.fromJSON(msg.data as unknown as Record<string, unknown>),
	).finish();

const ensureDir = (): void => {
	mkdirSync(backupsDir(), { recursive: true });
};

const hashFilename = (hash: string): string => strip0x(normalizeHash(hash));

export const backupBinPath = (hash: string): string =>
	join(backupsDir(), `${hashFilename(hash)}.bin`);
export const backupJsonPath = (hash: string): string =>
	join(backupsDir(), `${hashFilename(hash)}.json`);

export const hasBackupFiles = (hash: string): boolean =>
	existsSync(backupBinPath(hash)) && existsSync(backupJsonPath(hash));

export const readBackupFiles = (
	hash: string,
): { bin: Uint8Array; json: SnapMessage } | null => {
	if (!hasBackupFiles(hash)) return null;
	const bin = readFileSync(backupBinPath(hash));
	const json = JSON.parse(
		readFileSync(backupJsonPath(hash), "utf-8"),
	) as SnapMessage;
	return { bin: new Uint8Array(bin), json };
};

export const readManifest = (): ManifestEntry[] => {
	if (!existsSync(manifestPath())) return [];
	const lines = readFileSync(manifestPath(), "utf-8")
		.split("\n")
		.filter(Boolean);
	return lines.map((line) => JSON.parse(line) as ManifestEntry);
};

// --- the manifest lock --------------------------------------------------------

/**
 * A lock file older than this is stale: its holder crashed. Locks are held for
 * milliseconds, so a live holder is never this old.
 */
const LOCK_STALE_MS = 60_000;
const LOCK_POLL_MS = 10;
/** How long a mutation waits for another process's lock before it gives up. */
const DEFAULT_LOCK_WAIT_MS = 10_000;

const lockPath = (): string => join(backupsDir(), "manifest.jsonl.lock");

const hasCode = (error: unknown, code: string): boolean =>
	error instanceof Error && "code" in error && error.code === code;

/**
 * Run `critical` as the only manifest writer on this machine. Two kinds of
 * writer share manifest.jsonl from SEPARATE processes: `backupMessage`
 * appends a line, `updateManifestEntry` rewrites the whole file. `purge run`
 * takes the bucket lock, but `backup`, `verify` and `checkpoint` deliberately
 * don't (they must work with no bucket at all), so nothing serialised them:
 * an append landing between a rewrite's read and its write was lost, and a
 * process killed mid-write left a file readManifest() rejects for every
 * reader. Bun has no flock, so this is an O_EXCL lock file, the way git uses
 * index.lock.
 *
 * Readers take no lock: an append and a rename are each atomic, so a reader
 * only ever sees a complete file.
 *
 * NOT re-entrant. It is synchronous throughout, so two calls cannot interleave
 * inside one process — which is exactly why a nested call would wait all of
 * `waitMs` for the lock its own caller holds, and then throw.
 *
 * `waitMs` is how long to wait for another process before throwing an Error
 * that names the lock file (tests pass a short one).
 */
export const withManifestLock = <T>(
	critical: () => T,
	waitMs: number = DEFAULT_LOCK_WAIT_MS,
): T => {
	ensureDir(); // the lock file lives next to the manifest
	const path = lockPath();
	const token = `${process.pid} ${randomUUID()}`;
	const deadline = Date.now() + waitMs;
	while (!tryLock(path, token)) waitForLock(path, waitMs, deadline);
	try {
		return critical();
	} finally {
		releaseLock(path, token);
	}
};

/**
 * Create the lock file, or report that somebody else already holds it. The
 * token names the holder (its pid, for the error message) and proves at
 * release that the lock is still ours.
 */
const tryLock = (path: string, token: string): boolean => {
	let fd: number;
	try {
		fd = openSync(path, "wx");
	} catch (error) {
		if (hasCode(error, "EEXIST")) return false;
		throw error;
	}
	try {
		writeSync(fd, token);
	} catch (error) {
		closeSync(fd);
		rmSync(path, { force: true }); // never leave a half-made lock behind
		throw error;
	}
	closeSync(fd);
	return true;
};

/** Held by another process: wait for it, taking over if its holder crashed. */
const lockMtime = (path: string): number | null => {
	try {
		return statSync(path).mtimeMs;
	} catch (error) {
		if (hasCode(error, "ENOENT")) return null; // released under us
		throw error;
	}
};

const waitForLock = (path: string, waitMs: number, deadline: number): void => {
	const stale = (mtimeMs: number | null): boolean =>
		mtimeMs !== null && Date.now() - mtimeMs > LOCK_STALE_MS;
	const mtimeMs = lockMtime(path);
	if (mtimeMs === null) return; // released under us: retry at once
	if (stale(mtimeMs)) {
		// Take the stale lock out of the way by RENAMING it, never by
		// unlinking: two waiters can both decide "stale", and the second
		// unlink would remove the first waiter's fresh lock. A rename moves
		// the file, so it succeeds for one waiter only; the other finds it
		// gone and simply retries. Looked at once more just before: a holder
		// may have released and a waiter acquired in between.
		const aside = `${manifestPath()}.${process.pid}.tmp`; // a name that is never backup data
		if (!stale(lockMtime(path))) return;
		try {
			renameSync(path, aside);
		} catch (error) {
			if (!hasCode(error, "ENOENT")) throw error; // reaped by another waiter first
			return;
		}
		try {
			unlinkSync(aside);
		} catch {
			// a leftover temp file: ignored by git and never uploaded as a backup
		}
		return;
	}
	if (Date.now() >= deadline) {
		let holder = "";
		try {
			holder = readFileSync(path, "utf-8").split(" ")[0] ?? "";
		} catch (error) {
			if (!hasCode(error, "ENOENT")) throw error;
		}
		throw new Error(
			`another process holds the manifest lock ${path}${holder ? ` (pid ${holder})` : ""} — gave up after ${waitMs} ms`,
		);
	}
	Bun.sleepSync(LOCK_POLL_MS);
};

/**
 * Remove the lock, but only while it is still ours. A holder frozen for
 * longer than LOCK_STALE_MS mid-critical-section has had its lock taken over:
 * what sits at `path` now belongs to the taker, and removing it would let a
 * third process in beside them. In that case this critical section may have
 * overlapped the taker's — say so, it is the only signal of it.
 */
const releaseLock = (path: string, token: string): void => {
	const takenOver = (): void => {
		console.error(
			`manifest lock ${path} was taken over by another process while held (for more than ${LOCK_STALE_MS / 1000} s): this write may have overlapped another — check the manifest next to it`,
		);
	};
	try {
		if (readFileSync(path, "utf-8") === token) unlinkSync(path);
		else takenOver();
	} catch (error) {
		if (hasCode(error, "ENOENT")) takenOver();
		else throw error;
	}
};

/**
 * Replace a file's content atomically: write a temp file next to it, then
 * rename that over the target. A reader therefore never observes a truncated
 * or half-written file, and a kill mid-write leaves the old content intact
 * (the temp file is the only casualty). A rename would leave the temp file's
 * default mode behind, so the target's mode moves to the new file.
 *
 * Called under the manifest lock — a read-modify-write must not interleave —
 * and the temp file is named after this process, so no two of them share one.
 */
const replaceFile = (path: string, content: string): void => {
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, content);
		chmodSync(tmp, statSync(path).mode & 0o777);
		renameSync(tmp, path);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// the error that got us here is the one worth seeing
		}
		throw error;
	}
};

/**
 * Rewrite one manifest entry. The manifest is append-only for new casts; this
 * only updates an existing line (the last one for that hash) and leaves every
 * other line byte-identical. Used to persist gate results — they used to be
 * set on a freshly parsed copy and silently discarded, so `verified` stayed
 * false forever. Changes the manifest sha, i.e. the next live purge
 * re-checkpoints before deleting (by design).
 *
 * Runs under the manifest lock and replaces the file atomically. A patch that
 * changes nothing — every re-verification of a result that did not move —
 * does not touch the file at all, neither bytes nor mtime, so the manifest
 * sha and git stay quiet.
 */
export const updateManifestEntry = (
	hash: string,
	patch: Partial<ManifestEntry>,
	lockWaitMs: number = DEFAULT_LOCK_WAIT_MS,
): void => {
	// No manifest, nothing to rewrite. Looked at before the lock is taken so
	// that this no-op leaves no trace — no directory, no lock file.
	if (!existsSync(manifestPath())) return;
	withManifestLock(() => {
		const path = manifestPath();
		if (!existsSync(path)) return;
		const lines = readFileSync(path, "utf-8").split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i];
			if (!line) continue;
			let entry: ManifestEntry;
			try {
				entry = JSON.parse(line) as ManifestEntry;
			} catch {
				continue;
			}
			if (entry.hash !== hash) continue;
			const patched = JSON.stringify({ ...entry, ...patch });
			if (patched === line) return; // unchanged: leave the file alone
			lines[i] = patched;
			replaceFile(path, lines.join("\n"));
			return;
		}
	}, lockWaitMs);
};

/** Persist a gate result on the manifest (what `/api/archive/stats` reads). */
export const recordVerification = (
	hash: string,
	verified: ManifestEntry["verified"],
): void => updateManifestEntry(hash, { verified });

/**
 * Publish the manifest to the bucket so the read-only web stats
 * (`backed_up`, `backed_up_verified`) reflect the latest backup/checkpoint
 * rather than whenever `import:s3` last ran. Best-effort: the bucket copy
 * is for observability — the offsite copy is the git/rsync checkpoint.
 */
export const publishManifest = async (): Promise<boolean> => {
	if (!process.env.S3_ENDPOINT || !existsSync(manifestPath())) return false;
	const { S3Store, s3ConfigFromEnv } = await import("../store/s3");
	const { backupManifestKey } = await import("../store/indexModel");
	await new S3Store(s3ConfigFromEnv()).put(
		backupManifestKey,
		new Uint8Array(readFileSync(manifestPath())),
	);
	return true;
};

export const publishManifestBestEffort = async (
	context: string,
): Promise<void> => {
	try {
		if (await publishManifest()) {
			console.log(`manifest published to bucket (${context})`);
		}
	} catch (error) {
		console.warn(
			`manifest publish skipped (${context}): ${error instanceof Error ? error.message : String(error)}`,
		);
	}
};

const manifestHashes = (): Set<string> =>
	new Set(readManifest().map((entry) => entry.hash));

export const manifestSha256 = (): string => {
	if (!existsSync(manifestPath())) {
		return createHash("sha256").update("").digest("hex");
	}
	return sha256Hex(new Uint8Array(readFileSync(manifestPath())));
};

/**
 * Persist a gateway message as the canonical artifact pair + manifest line.
 * Idempotent: existing backups are left untouched (content-addressed by hash)
 * and an existing manifest line is never duplicated — even when another
 * process appended it a moment ago. `lockWaitMs` is how long to wait for that
 * other process's manifest lock before giving up.
 */
export const backupMessage = (
	msg: SnapMessage,
	lockWaitMs: number = DEFAULT_LOCK_WAIT_MS,
): ManifestEntry => {
	const hash = normalizeHash(msg.hash);
	ensureDir();
	const bytes = messageDataBytes(msg);
	// Reading needs no lock: the manifest is only ever seen complete.
	if (hasBackupFiles(hash) && manifestHashes().has(hash)) {
		const entry = readManifest().find((e) => e.hash === hash);
		if (entry) return entry;
	}
	// The .bin/.json pair is content-addressed by hash, so it needs no lock.
	writeFileSync(backupBinPath(hash), Buffer.from(bytes));
	writeFileSync(backupJsonPath(hash), JSON.stringify(msg, null, "\t"));
	const dataSha256 = sha256Hex(bytes);
	const farcasterTs = msg.data?.timestamp ?? 0;
	const tsResult = fromFarcasterTime(farcasterTs);
	const unixMs = tsResult.isOk() ? tsResult.value : undefined;
	const entry: ManifestEntry = {
		hash,
		fid: msg.data?.fid ?? 0,
		ts_farcaster: farcasterTs,
		ts_iso: unixMs ? new Date(unixMs).toISOString() : "",
		text_preview: (msg.data?.castAddBody?.text ?? "").slice(0, 120),
		data_sha256: dataSha256,
		signature: msg.signature ?? "",
		signer: msg.signer ?? "",
		verified: { hash: false, sig: false, signer_registered: false },
		backed_up_at: Date.now(),
		file: `${hashFilename(hash)}.bin`,
	};
	// One critical section: checking the manifest and appending to it must not
	// be separated by another process's append, or the same line lands twice —
	// nor by a rewrite, or it is lost. So the check is made again INSIDE the
	// lock; the read above only short-circuits the already-backed-up case.
	withManifestLock(() => {
		if (!manifestHashes().has(hash)) {
			appendFileSync(manifestPath(), `${JSON.stringify(entry)}\n`);
		}
	}, lockWaitMs);
	return entry;
};

export const writeCheckpoint = (): Checkpoint => {
	ensureDir();
	const checkpoint: Checkpoint = {
		manifest_sha256: manifestSha256(),
		count: readManifest().length,
		synced_at: Date.now(),
		via: "pending-sync",
	};
	writeFileSync(checkpointPath(), JSON.stringify(checkpoint, null, "\t"));
	return checkpoint;
};

export const readCheckpoint = (): Checkpoint | null => {
	if (!existsSync(checkpointPath())) return null;
	try {
		return JSON.parse(readFileSync(checkpointPath(), "utf-8")) as Checkpoint;
	} catch {
		return null;
	}
};

/**
 * Offsite sync: git commit + push of backups/ (preferred), or rsync to
 * BACKUP_RSYNC_TARGET. Returns the transport used. Throws on failure —
 * live purge runs must not proceed without an offsite copy.
 */
export const syncOffsite = async (): Promise<string> => {
	const msg = `backup checkpoint: ${readManifest().length} casts @ ${new Date().toISOString()}`;
	const gitDir = resolve(".git");
	if (existsSync(gitDir)) {
		const remotes = await Bun.$`git remote`.nothrow().quiet();
		const hasRemote =
			remotes.exitCode === 0 && remotes.stdout.toString().trim().length > 0;
		if (hasRemote) {
			await Bun.$`git add ${backupsDir()}`.quiet();
			// A checkpoint commit carries backups/ and nothing else. This is
			// the production checkout: whatever else is staged there used to
			// be committed under this message and pushed.
			const staged = await Bun.$`git status --porcelain -- ${backupsDir()}`
				.nothrow()
				.quiet();
			if (staged.exitCode !== 0) {
				throw new Error(
					`git status failed: ${staged.stderr.toString().slice(0, 300)}`,
				);
			}
			if (staged.stdout.toString().trim().length > 0) {
				const commit = await Bun.$`git commit -m ${msg} -- ${backupsDir()}`
					.nothrow()
					.quiet();
				if (commit.exitCode !== 0) {
					throw new Error(
						`git commit failed: ${commit.stderr.toString().slice(0, 300)}`,
					);
				}
			}
			const push = await Bun.$`git push`.nothrow().quiet();
			if (push.exitCode !== 0) {
				throw new Error(
					`git push failed: ${push.stderr.toString().slice(0, 300)}`,
				);
			}
			return "git";
		}
	}
	const rsyncTarget = process.env.BACKUP_RSYNC_TARGET;
	if (rsyncTarget) {
		const sync =
			await Bun.$`rsync -a ${backupsDir().replace(/\/$/, "")}/ ${rsyncTarget}`
				.nothrow()
				.quiet();
		if (sync.exitCode !== 0) {
			throw new Error(`rsync failed: ${sync.stderr.toString().slice(0, 300)}`);
		}
		return "rsync";
	}
	throw new Error(
		"no offsite target: configure a git remote or BACKUP_RSYNC_TARGET (or set PURGE_REQUIRE_CHECKPOINT=0 to consciously accept single-copy risk)",
	);
};

/**
 * Take the checkpoint: write it as pending, sync backups/ offsite, then
 * write the transport used. `sync` is injectable so the purge's checkpoint
 * gate can be exercised without git or rsync.
 */
export const checkpoint = async (
	sync: () => Promise<string> = syncOffsite,
): Promise<Checkpoint> => {
	const checkpointState = writeCheckpoint();
	const via = await sync();
	const done: Checkpoint = { ...checkpointState, via };
	writeFileSync(checkpointPath(), JSON.stringify(done, null, "\t"));
	await publishManifestBestEffort("checkpoint");
	return done;
};

/**
 * Build a minimal Neynar-Cast-shaped object from a backed-up gateway message,
 * for re-inserting purged casts into the archive (self-heal). Best-effort:
 * text, parent, embeds, hash, timestamp survive; mention profiles need hydration.
 */
export const castFromBackupMessage = (msg: SnapMessage): Cast => {
	const body = msg.data.castAddBody ?? {};
	const tsResult = fromFarcasterTime(msg.data.timestamp);
	const unixMs = tsResult.isOk() ? tsResult.value : undefined;
	return {
		hash: normalizeHash(msg.hash),
		thread_hash: normalizeHash(msg.hash),
		timestamp: unixMs
			? new Date(unixMs).toISOString()
			: new Date(0).toISOString(),
		text: body.text ?? "",
		author: { fid: msg.data.fid },
		parent_hash: body.parentCastId?.hash,
		parent_author: body.parentCastId
			? { fid: body.parentCastId.fid }
			: undefined,
		embeds: (body.embeds ?? []).map((embed) =>
			"url" in embed && embed.url
				? { url: embed.url }
				: "castId" in embed && embed.castId
					? { cast_id: { hash: embed.castId.hash, fid: embed.castId.fid } }
					: {},
		),
	} as unknown as Cast;
};

/**
 * Always-on archive self-heal, for every manifest entry of ARCHIVER_FID.
 *   - not archived, not tombstoned → fetch it (live casts come back via the
 *     normal Neynar fetch path, which also tombstones the ones upstream
 *     reports gone);
 *   - an index entry whose object is gone → the object is written again from
 *     what upstream returns (tagCasts only writes casts the index lacks);
 *   - still not archived and not confirmed gone → left for the next run.
 *     A network failure is not proof a cast is gone, and neither is a
 *     "not found upstream" answer THIS run wrote moments earlier: nothing is
 *     rebuilt on that;
 *   - tombstoned (self-purged, or confirmed gone upstream) → rebuilt from
 *     the backup proto and rendered directly into out/. The render comes
 *     FIRST: a render that fails leaves the cast unarchived, so the next run
 *     tries again. They stay tombstoned, so castsLoop skips them;
 *   - archived and tombstoned but without its rendered file → rendered
 *     once. A purged cast keeps its row and its object by design; only its
 *     render can be missing (a failed write, a restored bucket).
 */
export const selfHealFromBackups = async (
	outDir = "out",
	ctx: RunContext = defaultRunContext(),
): Promise<number> => {
	const entries = readManifest().filter((entry) => entry.fid === ARCHIVER_FID);
	if (entries.length === 0) return 0;
	const sink = ctx.out(outDir);
	const archived = new Set(
		(await ctx.data.listCastHashesByFid(ARCHIVER_FID)).map((hash) =>
			normalizeHash(hash),
		),
	);
	const rendered = await ctx.data.listRendered();
	const usernameOf = async (): Promise<string> =>
		(await ctx.data.getUser(ARCHIVER_FID))?.username ?? `fid:${ARCHIVER_FID}`;
	const username = await usernameOf();
	// No index entry, or no object behind it.
	const missing: ManifestEntry[] = [];
	// Archived and tombstoned, but no render on record.
	const unrendered: ManifestEntry[] = [];
	// The tombstones that were there before this run — the only ones that
	// may be taken as "confirmed gone" (and for "not found upstream", only
	// when the second source agrees: see below).
	const tombstonedBefore = new Set<string>();
	const tombstoneReason = new Map(
		(await ctx.data.listDeleted()).map((entry) => [
			normalizeHash(entry.hash),
			entry.reason,
		]),
	);
	for (const entry of entries) {
		const hash = normalizeHash(entry.hash);
		if (
			!archived.has(hash) ||
			(await ctx.data.getCastData(hash)) === undefined
		) {
			missing.push(entry);
			if (await ctx.data.isDeleted(hash)) tombstonedBefore.add(hash);
			continue;
		}
		if (!(await ctx.data.isDeleted(hash))) continue; // live and intact
		const filename = healedFilename(entry);
		if (rendered[username]?.[filename] === undefined) unrendered.push(entry);
	}
	if (missing.length + unrendered.length === 0) return 0;
	if (missing.length > 0) {
		console.log(
			`self-heal: ${missing.length} manifest-backed cast(s) missing from archive`,
		);
	}
	if (unrendered.length > 0) {
		console.log(
			`self-heal: ${unrendered.length} purged cast(s) without a render on record`,
		);
	}

	// Live casts: existing Neynar path inserts the row (and tombstones the
	// ones upstream reports gone).
	const unfetched = missing.filter(
		(entry) => !tombstonedBefore.has(normalizeHash(entry.hash)),
	);
	const fetched = new Map<string, Cast>();
	for (const chunk of cluster(
		unfetched.map((entry) => entry.hash),
		25,
	)) {
		for (const cast of await getCasts(chunk ?? [], ctx)) {
			fetched.set(normalizeHash(cast.hash), cast);
		}
	}

	let healed = 0;
	let unconfirmed = 0;
	const failed = (hash: string, error: unknown): void => {
		// one bad entry must not abort the rest of the heal — an unreadable
		// backup included; a failed write is retried on the next run
		console.error(
			`self-heal: ${hash} failed: ${error instanceof Error ? error.message : String(error)} — retrying next run`,
		);
	};

	for (const entry of missing) {
		const hash = normalizeHash(entry.hash);
		if (await getCastFromHash(entry.hash, undefined, ctx)) continue; // live path succeeded
		if (ctx.goneUpstreamThisRun.has(hash)) {
			// Written off as gone by THIS run (queueLoop, drain, or the fetch
			// just now), on one answer that omitted it: not confirmed.
			unconfirmed += 1;
			continue;
		}
		const cast = fetched.get(hash);
		if (!tombstonedBefore.has(hash)) {
			const live = cast && archived.has(hash) ? cast : undefined;
			if (!live) {
				unconfirmed += 1;
				continue;
			}
			// An index entry whose object is gone, and upstream just returned
			// the cast: write the object.
			try {
				await ctx.data.replaceCast(live);
				healed += 1;
			} catch (error) {
				failed(hash, error);
			}
			continue;
		}
		if (
			tombstoneReason.get(hash)?.startsWith("not found upstream") &&
			(await castExistsUpstream(entry.hash)) === true
		) {
			// Written off on one answer that merely omitted it, and Neynar has
			// it: alive. Say so and let the next run fetch it, instead of
			// freezing the minimal copy built from the backup.
			await ctx.data.unmarkDeleted(hash);
			unconfirmed += 1;
			console.log(
				`self-heal: ${entry.hash} was written off as gone upstream but the second source has it — tombstone released`,
			);
			continue;
		}
		try {
			const backup = readBackupFiles(entry.hash);
			if (!backup) {
				console.error(
					`self-heal: no backup on disk for ${entry.hash} — skipping`,
				);
				continue;
			}
			const cast = castFromBackupMessage(backup.json);
			await renderHealedFile(entry, cast, sink, ctx);
			await ctx.data.restoreTombstonedCast(
				cast,
				"restored from backup",
				Date.now(),
			);
			healed += 1;
		} catch (error) {
			failed(hash, error);
		}
	}

	// Purged casts that are archived but were never rendered (or lost it).
	for (const entry of unrendered) {
		const hash = normalizeHash(entry.hash);
		try {
			const data = await ctx.data.getCastData(hash);
			if (data === undefined) continue; // archived a moment ago in the loop above
			const cast = JSON.parse(data) as Cast;
			await renderHealedFile(entry, cast, sink, ctx);
			healed += 1;
		} catch (error) {
			failed(hash, error);
		}
	}

	if (unconfirmed > 0) {
		console.error(
			`self-heal: ${unconfirmed} cast(s) still unarchived and not confirmed gone upstream — left for the next run`,
		);
	}
	if (healed > 0)
		console.log(`self-heal: healed ${healed} cast(s) from backups/`);
	return healed;
};

/** The render's file name for a manifest entry: its own timestamp, as the backup-built cast has it. */
const healedFilename = (entry: ManifestEntry): string =>
	hash2filename(
		entry.hash,
		entry.ts_iso ? entry.ts_iso : new Date(0).toISOString(),
	);

/**
 * Render a purged cast into out/ — once: an existing file is never rewritten.
 * Either way the render ends up on record (index.rendered), which is how
 * later runs know it exists without looking for it.
 */
const renderHealedFile = async (
	entry: ManifestEntry,
	cast: Cast,
	sink: RenderSink,
	ctx: RunContext,
): Promise<{ relPath: string; wrote: boolean }> => {
	const username = await getUsername(entry.fid, ctx);
	const relPath = `${username}/${healedFilename(entry)}`;
	const onRecord = (replyCount: number): Promise<void> =>
		ctx.data.markRendered([
			{ username, filename: healedFilename(entry), embedsFp: "", replyCount },
		]);
	if (await sink.has(relPath)) {
		// already there (a render made before renders were put on record)
		await onRecord(await countHealedReplies(entry.hash, ctx));
		return { relPath, wrote: false };
	}
	// The username is already known here (it names the folder); a cast built
	// from a backup has no author profile, so without this the page linked
	// its author as [undefined](../_users_/undefined.md).
	const healed = {
		...cast,
		author: { ...(cast.author as unknown as object), username },
	} as Cast;
	const rendered = await renderCast(healed, ctx);
	const replyCount = await countHealedReplies(entry.hash, ctx);
	const embedBlock = await renderEmbedsAsync(cast.embeds ?? [], ctx);
	const body = await renderCastCoreBody(
		rendered.parent_hash,
		healed,
		rendered.text,
		embedBlock,
		replyCount,
		ctx,
	);
	await sink.write(relPath, body.trim());
	await onRecord(replyCount);
	return { relPath, wrote: true };
};

const getUsername = async (fid: number, ctx: RunContext): Promise<string> => {
	const user = await ctx.data.getUser(fid);
	return user?.username ?? `fid:${fid}`;
};

const countHealedReplies = async (
	hash: string,
	ctx: RunContext,
): Promise<number> => ctx.data.countReplies(ARCHIVER_FID, hash);
