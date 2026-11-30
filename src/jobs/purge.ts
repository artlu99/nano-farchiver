import {
	FarcasterNetwork,
	hexStringToBytes,
	Message,
	makeCastRemove,
	makeReactionAdd,
	NobleEd25519Signer,
	ReactionType,
} from "@farcaster/core";
import invariant from "tiny-invariant";
import {
	createStoreRunContext,
	defaultRunContext,
	type RunContext,
} from "../ctx";
import type { ReactionEntry } from "../data/types";
import {
	backupMessage,
	checkpoint,
	type ManifestEntry,
	publishManifestBestEffort,
	readBackupFiles,
	readManifest,
	recordVerification,
} from "../lib/backup";
import { ARCHIVER_FID, getPolicy } from "../lib/config";
import { normalizeHash, strip0x } from "../lib/helpers";
import { castExistsUpstream } from "../lib/neynar";
import type { SnapMessage } from "../lib/snapchain";
import {
	snapCastById,
	snapCastsByFid,
	snapHasReaction,
	snapOnChainSigners,
	snapReactionsByFid,
	snapSubmitMessage,
} from "../lib/snapchain";
import { EXIT_LOCK_BUSY, lockedCommand } from "../lib/lockedCommand";
import type { ArchiveStore } from "../store/types";
import { type GateResult, checkpointMatchesManifest, gateFromDisk } from "../lib/verify";
import { markCastsDeleted } from "./read";

const FARCASTER_EPOCH_S = 1609459200;

export interface Candidate {
	hash: string;
	ts_iso: string;
	age_days: number;
	text_preview: string;
	backed_up: boolean;
	gate_ok?: boolean;
	gate_error?: string;
}

export interface ReactionSets {
	likes: Set<string>;
	recasts: Set<string>;
}

const signerPrivateKey = (): Uint8Array => {
	const raw = strip0x(process.env.FARCASTER_SIGNER_PRIVATE_KEY ?? "");
	invariant(raw, "FARCASTER_SIGNER_PRIVATE_KEY is required for this operation");
	invariant(
		raw.length === 64,
		"FARCASTER_SIGNER_PRIVATE_KEY must be 32 bytes of hex",
	);
	return hexStringToBytes(raw)._unsafeUnwrap();
};

export const ageDaysOf = (message: SnapMessage): number | null => {
	const ts = message.data?.timestamp;
	if (!ts) return null;
	const unixMs = (ts + FARCASTER_EPOCH_S) * 1000;
	return (Date.now() - unixMs) / 86_400_000;
};

/**
 * Full like-set refresh — never incremental: unlikes are the delete signal.
 * Survivors get upserted; rows not touched this run are deleted (staleness =
 * an unlike). Returns the like/recast keep-sets (normalized hashes).
 */
export const refreshSelfReactions = async (
	ctx: RunContext = defaultRunContext(),
): Promise<ReactionSets> => {
	const startedAt = Date.now();
	const likes = new Set<string>();
	const recasts = new Set<string>();
	const touched: ReactionEntry[] = [];
	const collect = async (type: "Like" | "Recast", target: Set<string>) => {
		for (const msg of await snapReactionsByFid(ARCHIVER_FID, type)) {
			const targetHash = msg.data?.reactionBody?.targetCastId?.hash;
			if (!targetHash) continue;
			const normalized = normalizeHash(targetHash);
			target.add(normalized);
			touched.push({
				hash: normalized,
				type: type.toLowerCase(),
				updatedAt: startedAt,
			});
		}
	};
	await collect("Like", likes);
	const recastKeeps = process.env.PURGE_RECAST_KEEPS === "1";
	if (recastKeeps) await collect("Recast", recasts);
	await ctx.data.upsertReactions(ARCHIVER_FID, touched);
	await ctx.data.deleteReactionsNotIn(
		ARCHIVER_FID,
		touched.map((entry) => ({ hash: entry.hash, type: entry.type })),
	);
	console.log(
		`like-set: ${likes.size} like(s)${recastKeeps ? `, ${recasts.size} recast(s)` : ""}`,
	);
	return { likes, recasts };
};

export const fetchLiveCasts = async (): Promise<SnapMessage[]> =>
	snapCastsByFid(ARCHIVER_FID);

export const computeCandidates = async (
	live: SnapMessage[],
	reactions: ReactionSets,
	ctx: RunContext = defaultRunContext(),
): Promise<{ candidates: Candidate[]; liveHashes: string[] }> => {
	// Read the policy from THIS run's store — the same settings rows
	// GET /api/policy publishes. This used to fall back to the local SQLite
	// default context, so the purge could enforce a different min age than
	// the one it advertises.
	const policy = await getPolicy({ fid: ARCHIVER_FID, ctx });
	const candidates: Candidate[] = [];
	const liveHashes: string[] = [];
	for (const msg of live) {
		const hash = normalizeHash(msg.hash ?? "");
		liveHashes.push(hash);
		if (reactions.likes.has(hash) || reactions.recasts.has(hash)) continue;
		if (await ctx.data.isDeleted(hash)) continue;
		const age = ageDaysOf(msg);
		if (age === null || age < policy.minAgeDays) continue;
		candidates.push({
			hash,
			ts_iso: msg.data.timestamp
				? new Date(
						(msg.data.timestamp + FARCASTER_EPOCH_S) * 1000,
					).toISOString()
				: "",
			age_days: Math.floor(age),
			text_preview: (msg.data.castAddBody?.text ?? "").slice(0, 120),
			backed_up: readBackupFiles(hash) !== null,
		});
	}
	return { candidates, liveHashes };
};

/** A keep signal that landed after this run's like-set snapshot. */
const keepSignalAppeared = async (
	hash: string,
): Promise<"Like" | "Recast" | undefined> => {
	if (await snapHasReaction(ARCHIVER_FID, hash, "Like")) return "Like";
	if (
		process.env.PURGE_RECAST_KEEPS === "1" &&
		(await snapHasReaction(ARCHIVER_FID, hash, "Recast"))
	) {
		return "Recast";
	}
	return undefined;
};

/**
 * The last-moment checks every CastRemove goes through — a fresh candidate
 * or a resumed one alike: the CURRENT age policy (mid-run changes apply) and
 * a fresh keep-signal re-check (a like added after the snapshot aborts).
 * Returns why the delete must not happen, or null.
 */
const deleteBlocked = async (
	msg: SnapMessage,
	ctx: RunContext,
): Promise<string | null> => {
	const hash = normalizeHash(msg.hash ?? "");
	const policy = await getPolicy({ fid: ARCHIVER_FID, ctx });
	const age = ageDaysOf(msg);
	if (age === null || age < policy.minAgeDays) return "age policy";
	const keep = await keepSignalAppeared(hash);
	return keep ? `${keep} since snapshot` : null;
};

/**
 * Crash recovery, derived from protocol + tombstones + files:
 * finish (tombstoned+live+unliked ⇒ re-submit), release (tombstoned+live+liked ⇒
 * remove tombstone — protocol wins), settled (tombstoned+absent ⇒ no-op).
 *
 * A resumed delete passes the same ladder as a fresh one — gate from disk,
 * current age policy, fresh keep-signal — and only in a live run. It used
 * to re-submit on a bare "backup files exist" check, before the signer
 * doctor and checkpoint gate had run. In a dry-run nothing is submitted and
 * nothing is released.
 */
export const applyResumeRules = async (
	liveMsgs: SnapMessage[],
	reactions: ReactionSets,
	runLive: boolean,
	ctx: RunContext = defaultRunContext(),
): Promise<{ finished: number; released: number }> => {
	const liveByHash = new Map(
		liveMsgs.map((msg) => [normalizeHash(msg.hash ?? ""), msg]),
	);
	const tombstoned = (await ctx.data.listDeleted()).filter((entry) =>
		entry.reason.startsWith("self-purge"),
	);
	let finished = 0;
	let released = 0;
	for (const { hash } of tombstoned) {
		const normalized = normalizeHash(hash);
		const msg = liveByHash.get(normalized);
		if (!msg) continue; // settled
		if (reactions.likes.has(normalized) || reactions.recasts.has(normalized)) {
			if (!runLive) {
				console.log(
					`resume: would release ${normalized} (liked again — protocol wins)`,
				);
				continue;
			}
			await ctx.data.unmarkDeleted(normalized);
			console.log(
				`resume: released ${normalized} (liked again — protocol wins)`,
			);
			released += 1;
			continue;
		}
		if (!runLive) {
			console.log(`resume: finish pending for ${normalized} (dry-run)`);
			continue;
		}
		const gate = await gateFromDisk(normalized, ctx);
		if (!gate.ok) {
			console.error(
				`resume: gate FAILED for ${normalized}: ${gate.error} — no delete`,
			);
			continue;
		}
		const blocked = await deleteBlocked(msg, ctx);
		if (blocked) {
			console.log(`resume: skipped (${blocked}): ${normalized}`);
			continue;
		}
		try {
			await submitRemove(normalized);
		} catch (error) {
			console.error(
				`resume: submit error for ${normalized}: ${error instanceof Error ? error.message : String(error)}`,
			);
			continue;
		}
		console.log(`resume: re-submitted delete for ${normalized}`);
		finished += 1;
	}
	return { finished, released };
};

export const signerDoctor = async (): Promise<{
	ok: boolean;
	pubkey?: string;
	error?: string;
}> => {
	try {
		const signer = new NobleEd25519Signer(signerPrivateKey());
		const keyResult = await signer.getSignerKey();
		if (keyResult.isErr()) return { ok: false, error: keyResult.error.message };
		const pubkey = Buffer.from(keyResult.value).toString("hex");
		const events = await snapOnChainSigners(ARCHIVER_FID);
		let latest: string | undefined;
		for (const event of events) {
			if (event.signerEventBody?.key?.toLowerCase() === pubkey) {
				latest = event.signerEventBody.eventType;
			}
		}
		if (latest === undefined) {
			return {
				ok: false,
				pubkey,
				error: "signer key not registered to this fid",
			};
		}
		if (latest !== "SIGNER_EVENT_TYPE_ADD") {
			return { ok: false, pubkey, error: `signer key state is ${latest}` };
		}
		return { ok: true, pubkey };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
};

const buildRemoveBytes = async (hash: string): Promise<Uint8Array> => {
	const signer = new NobleEd25519Signer(signerPrivateKey());
	const result = await makeCastRemove(
		{ targetHash: hexStringToBytes(normalizeHash(hash))._unsafeUnwrap() },
		{ fid: ARCHIVER_FID, network: FarcasterNetwork.MAINNET },
		signer,
	);
	if (result.isErr())
		throw new Error(`makeCastRemove failed: ${result.error.message}`);
	return Message.encode(result.value).finish();
};

const buildLikeBytes = async (hash: string): Promise<Uint8Array> => {
	const signer = new NobleEd25519Signer(signerPrivateKey());
	const result = await makeReactionAdd(
		{
			type: ReactionType.LIKE,
			targetCastId: {
				fid: ARCHIVER_FID,
				hash: hexStringToBytes(normalizeHash(hash))._unsafeUnwrap(),
			},
		},
		{ fid: ARCHIVER_FID, network: FarcasterNetwork.MAINNET },
		signer,
	);
	if (result.isErr())
		throw new Error(`makeReactionAdd failed: ${result.error.message}`);
	return Message.encode(result.value).finish();
};

export const submitRemove = async (hash: string): Promise<void> => {
	await snapSubmitMessage(await buildRemoveBytes(hash));
};

export const likeCast = async (hash: string): Promise<void> => {
	await snapSubmitMessage(await buildLikeBytes(hash));
};

const ensureLivePreconditions = async (): Promise<void> => {
	const doctor = await signerDoctor();
	if (!doctor.ok) {
		throw new Error(`signer doctor failed: ${doctor.error}`);
	}
	console.log(`signer doctor: ok (${doctor.pubkey})`);
	const gating = process.env.PURGE_REQUIRE_CHECKPOINT !== "0";
	try {
		const done = await checkpoint();
		console.log(
			`checkpoint: synced offsite via ${done.via} (${done.count} entries)`,
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (gating) {
			throw new Error(`auto-checkpoint failed: ${message}`);
		}
		console.warn(`auto-checkpoint failed (gating disabled): ${message}`);
	}
	if (gating) {
		const match = checkpointMatchesManifest();
		if (!match.ok) {
			throw new Error(`checkpoint gate: ${match.reason}`);
		}
	}
};

const submitDelete = async (hash: string): Promise<void> => {
	// Tombstone BEFORE submit — always. Crash-after-tombstone is resolved by
	// the finish resume rule; a crash the other way around would re-delete.
	await markCastsDeleted([hash], "self-purge (not liked by owner)");
	await submitRemove(hash);
};

export interface RunResult {
	dryRun: boolean;
	candidates: number;
	deleted: number;
	skipped: number;
	failed: number;
}

const verifiedFlags = (gate: GateResult): ManifestEntry["verified"] => ({
	hash: gate.checks.json_reencodes_to_bin,
	sig: gate.checks.ed25519_signature,
	signer_registered: gate.checks.signer_registered ?? false,
});

/**
 * Tombstone a cast as gone upstream only when two independent sources agree.
 * A consistent castById 404 alone is not proof — this gateway's listings and
 * lookups come from lagging replicas — and a "not found upstream" tombstone
 * is never released (tagCasts can't resurrect, castsLoop won't render).
 * Returns true when the tombstone was written.
 */
const confirmGone = async (hash: string, ctx: RunContext): Promise<boolean> => {
	if ((await castExistsUpstream(hash)) !== false) return false; // live, or unknowable
	await markCastsDeleted([hash], "not found upstream", Date.now(), ctx);
	return true;
};

/**
 * A candidate may only be deleted behind a backup that passes the gate FROM
 * DISK. An unbacked candidate is backed up now from the live message and
 * re-gated; a failed gate means no delete. The gate result is recorded on
 * the manifest (what /api/archive/stats reads — it used to be computed and
 * thrown away).
 */
const ensureBackedUp = async (
	candidate: Candidate,
	live: boolean,
	ctx: RunContext,
): Promise<"ready" | "gone" | "failed"> => {
	let gate = await gateFromDisk(candidate.hash, ctx);
	if (!gate.ok) {
		// No valid backup: back up now from the live message, then gate again.
		const raw = await snapCastById(ARCHIVER_FID, candidate.hash);
		if (!raw) {
			const gone = live && (await confirmGone(candidate.hash, ctx));
			console.log(
				`gone upstream${gone ? " (tombstoned)" : ""}: ${candidate.hash} — skipping`,
			);
			return "gone";
		}
		backupMessage(raw);
		gate = await gateFromDisk(candidate.hash, ctx);
		if (!gate.ok) {
			console.error(
				`gate FAILED for ${candidate.hash}: ${gate.error} — no delete`,
			);
			return "failed";
		}
	}
	recordVerification(candidate.hash, verifiedFlags(gate));
	candidate.gate_ok = true;
	return "ready";
};

export const purgeRun = async (options: {
	live: boolean;
	batchN?: number;
	ctx?: RunContext;
	/** Status lines for a run that publishes one (the CLI); counts only — never a cast. */
	onLine?: (text: string) => void;
}): Promise<RunResult> => {
	const { live, batchN } = options;
	const ctx = options.ctx ?? defaultRunContext();
	const reactions = await refreshSelfReactions(ctx);
	const liveMsgs = await fetchLiveCasts();
	console.log(`live casts: ${liveMsgs.length}`);
	const liveByHash = new Map(
		liveMsgs.map((msg) => [normalizeHash(msg.hash ?? ""), msg]),
	);

	const { candidates, liveHashes } = await computeCandidates(
		liveMsgs,
		reactions,
		ctx,
	);

	// Preflight containment: candidates ⊆ live ⊆ archive. castsByFid can list
	// phantom hashes (shard replica lag). A drifted hash that castById can't
	// find is asked of the second source before anyone is believed: still
	// live ⇒ real drift (abort); gone twice ⇒ tombstoned, in live runs only;
	// neither ⇒ ignored. Never tombstoned on one endpoint's word — for an
	// unarchived cast that would keep it from ever being archived, and
	// nothing releases a "not found upstream" tombstone.
	const drift: string[] = [];
	for (const hash of liveHashes) {
		if (!(await ctx.data.hasCast(hash))) drift.push(hash);
	}
	// A hash the preflight just tombstoned (confirmed gone) is no longer a
	// delete candidate; candidates were computed before the preflight ran.
	const goneInPreflight = new Set<string>();
	const realDrift: string[] = [];
	for (const hash of drift) {
		if (await snapCastById(ARCHIVER_FID, hash)) {
			realDrift.push(hash);
			continue;
		}
		const exists = await castExistsUpstream(hash);
		if (exists === true) {
			realDrift.push(hash);
			continue;
		}
		if (exists !== false) {
			console.log(`preflight: phantom hash ${hash} unresolved — ignoring`);
			continue;
		}
		goneInPreflight.add(normalizeHash(hash));
		if (!live) {
			console.log(`preflight: would tombstone phantom hash ${hash}`);
			continue;
		}
		await markCastsDeleted([hash], "not found upstream (preflight)", Date.now(), ctx);
		console.log(`preflight: phantom hash tombstoned ${hash}`);
	}
	if (realDrift.length > 0) {
		throw new Error(
			`preflight: ${realDrift.length} live cast(s) not in local archive — run \`bun run doIt\` first (e.g. ${realDrift.slice(0, 3).join(", ")})`,
		);
	}

	const cap = batchN ?? Number(process.env.PURGE_MAX_BATCH ?? 50);
	const batch = candidates
		.filter((candidate) => !goneInPreflight.has(candidate.hash))
		.slice(0, cap);
	console.log(
		`candidates: ${candidates.length} (batch ${batch.length}${live ? ", LIVE" : ", dry-run"})`,
	);
	options.onLine?.(
		`purge: ${candidates.length} candidate(s), batch of ${batch.length} (${live ? "LIVE" : "dry-run"})`,
	);

	const result: RunResult = {
		dryRun: !live,
		candidates: candidates.length,
		deleted: 0,
		skipped: 0,
		failed: 0,
	};

	// Backup + gate the whole batch BEFORE the checkpoint, so the checkpoint
	// covers every backup this run creates. Backups used to be written inside
	// the delete loop — after the checkpoint — so a cast backed up there was
	// deleted on a single local copy even with the gate on.
	const ready: Candidate[] = [];
	for (const candidate of batch) {
		const outcome = await ensureBackedUp(candidate, live, ctx);
		if (outcome === "ready") ready.push(candidate);
		else if (outcome === "failed") result.failed += 1;
		else result.skipped += 1;
	}

	if (live) await ensureLivePreconditions();
	if (live) options.onLine?.("purge: backups gated, signer and checkpoint verified");

	// Crash recovery — only after the preconditions. The resume path submits
	// live CastRemoves; it used to run first, before the signer doctor and
	// the checkpoint gate had said yes.
	const { finished, released } = await applyResumeRules(
		liveMsgs,
		reactions,
		live,
		ctx,
	);

	const delayMs = Number(process.env.PURGE_DELAY_MS ?? 1000);
	for (const candidate of ready) {
		if (!live) {
			console.log(
				`would delete: ${candidate.hash} (${candidate.age_days}d, backed up${candidate.backed_up ? "" : " now"}) ${candidate.text_preview}`,
			);
			result.skipped += 1;
			continue;
		}

		// The gate passed just before the checkpoint (ensureBackedUp); what can
		// still have changed since is the policy and the keep signals.
		const msg = liveByHash.get(candidate.hash);
		const blocked = msg
			? await deleteBlocked(msg, ctx)
			: "no longer listed upstream";
		if (blocked) {
			console.log(`skipped (${blocked}): ${candidate.hash}`);
			result.skipped += 1;
			continue;
		}

		try {
			await submitDelete(candidate.hash);
			result.deleted += 1;
			console.log(`deleted: ${candidate.hash}`);
		} catch (error) {
			result.failed += 1;
			const message = error instanceof Error ? error.message : String(error);
			if (/bad_request/.test(message)) {
				console.error(
					`permanent submit error for ${candidate.hash}: ${message}`,
				);
			} else {
				console.error(`submit error for ${candidate.hash}: ${message}`);
			}
		}
		if (delayMs > 0) await Bun.sleep(delayMs);
	}

	console.log(
		`done: ${result.deleted} deleted, ${result.skipped} skipped, ${result.failed} failed (resume: ${finished} finished, ${released} released)`,
	);
	return result;
};

export const backupAll = async (): Promise<{
	backed_up: number;
	already: number;
	failed: number;
}> => {
	const live = await fetchLiveCasts();
	console.log(`live casts: ${live.length}`);
	let backedUp = 0;
	let already = 0;
	let failed = 0;
	for (const msg of live) {
		const hash = normalizeHash(msg.hash ?? "");
		try {
			const existing = readBackupFiles(hash);
			if (!existing) {
				backupMessage(msg);
			}
			const gate = await gateFromDisk(hash);
			// Persist the gate result on the manifest. It used to be set on a
			// freshly parsed copy and discarded, so `verified` stayed false
			// forever and the web's backed_up_verified sat at 0.
			recordVerification(hash, verifiedFlags(gate));
			if (gate.ok) {
				if (existing) already += 1;
				else backedUp += 1;
			} else {
				failed += 1;
				console.error(`gate failed for ${hash}: ${gate.error}`);
			}
		} catch (error) {
			failed += 1;
			console.error(
				`backup failed for ${hash}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	await publishManifestBestEffort("backup:all");
	console.log(
		`backup:all: ${backedUp} new, ${already} existing, ${failed} failed`,
	);
	return { backed_up: backedUp, already, failed };
};

export const verifyBackups = async (
	sampleN?: number,
): Promise<{ ok: number; failed: number }> => {
	const entries = readManifest().filter((entry) => entry.fid === ARCHIVER_FID);
	const selected =
		sampleN && sampleN < entries.length
			? entries.filter((_, i) => i % Math.ceil(entries.length / sampleN) === 0)
			: entries;
	let ok = 0;
	let failed = 0;
	for (const entry of selected) {
		const gate = await gateFromDisk(entry.hash);
		recordVerification(entry.hash, verifiedFlags(gate));
		if (gate.ok) {
			ok += 1;
		} else {
			failed += 1;
			console.error(`VERIFY FAILED ${entry.hash}: ${gate.error}`);
		}
	}
	console.log(
		`verify: ${ok} ok, ${failed} failed (of ${entries.length} manifest entries)`,
	);
	return { ok, failed };
};

// ---------------------------------------------------------------------------
// Review-UI helpers (imported by server.ts)
// ---------------------------------------------------------------------------

export const candidatesForReview = async (
	page: number,
	perPage: number,
	ctx: RunContext = defaultRunContext(),
) => {
	const all = await refreshCandidates(ctx);
	const start = (page - 1) * perPage;
	return {
		candidates: all.slice(start, start + perPage),
		page,
		total: all.length,
		total_pages: Math.max(1, Math.ceil(all.length / perPage)),
		policy: await getPolicy({ fid: ARCHIVER_FID, ctx }),
	};
};

export const deletedLedger = async (
	page: number,
	perPage: number,
	ctx: RunContext = defaultRunContext(),
) => {
	const all = await ctx.data.listDeleted();
	const total = all.length;
	const rows = all.slice((page - 1) * perPage, (page - 1) * perPage + perPage);
	return {
		deleted: rows.map((row) => ({
			hash: row.hash,
			deleted_at: row.deletedAt,
			reason: row.reason,
			backed_up: readBackupFiles(row.hash) !== null,
		})),
		page,
		total,
		total_pages: Math.max(1, Math.ceil(total / perPage)),
	};
};

/** Live single-cast delete from the review UI: full gate, checkpoint, tombstone, submit. */
export const deleteOne = async (
	hash: string,
	ctx: RunContext = defaultRunContext(),
): Promise<void> => {
	await ensureLivePreconditions();
	const normalized = normalizeHash(hash);
	const raw = await snapCastById(ARCHIVER_FID, normalized);
	if (!raw) {
		await confirmGone(normalized, ctx);
		return;
	}
	if (!readBackupFiles(normalized)) backupMessage(raw);
	const gate = await gateFromDisk(normalized, ctx);
	if (!gate.ok) throw new Error(`gate failed: ${gate.error}`);
	await submitDelete(normalized);
};

/** Verify+backup up to `limit` candidates (review UI "Backup+verify all"). */
export const verifyAll = async (
	limit: number,
	ctx: RunContext = defaultRunContext(),
): Promise<{ verified: number; remaining: number; failed: number }> => {
	const all = await refreshCandidates(ctx);
	const unbacked = all.filter((c) => !c.backed_up);
	let verified = 0;
	let failed = 0;
	for (const candidate of unbacked.slice(0, limit)) {
		const raw = await snapCastById(ARCHIVER_FID, candidate.hash);
		if (!raw) continue;
		backupMessage(raw);
		const gate = await gateFromDisk(candidate.hash, ctx);
		if (gate.ok) verified += 1;
		else failed += 1;
	}
	return { verified, remaining: Math.max(0, unbacked.length - limit), failed };
};

/** Live batch delete for the review UI (honors PURGE_MAX_BATCH). */
export const purgeVerifiedBatch = async (): Promise<RunResult> =>
	purgeRun({ live: true });

/**
 * Current candidates, always freshly computed. (A module-level 5-minute
 * cache used to live here — cross-request state in a Worker, and a stale
 * candidate list behind a delete button.)
 */
export const refreshCandidates = async (
	ctx: RunContext = defaultRunContext(),
): Promise<Candidate[]> => {
	const reactions = await refreshSelfReactions(ctx);
	const liveMsgs = await fetchLiveCasts();
	const { candidates } = await computeCandidates(liveMsgs, reactions, ctx);
	return candidates;
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const printUsage = (): void => {
	console.log(`usage: bun src/jobs/purge.ts <subcommand>
  backup              full backup + gate of all live casts (no deletes)
  verify [--sample N] re-run the gate on manifest backups from disk
  checkpoint          offsite sync (git push / rsync) + CHECKPOINT.json
  run [--live [N]]    dry-run by default; --live [N] deletes N candidates

run takes the archive's run lock (src/lib/runLock.ts) and does nothing, exit
${EXIT_LOCK_BUSY}, while another run — the poller, the archiver worker, doIt —
holds it.`);
};

/** `run [--live [N]]`: dry-run unless `--live`; `N`, when given, caps the batch. */
export const parseRunArgs = (
	rest: string[],
): { live: boolean; batchN?: number } => {
	const liveIdx = rest.indexOf("--live");
	if (liveIdx < 0) return { live: false };
	const size = rest[liveIdx + 1];
	if (size === undefined || size.startsWith("--")) return { live: true };
	// A size that is given must be a real one. `--live 0` used to fall through
	// to the default cap and delete up to PURGE_MAX_BATCH casts.
	const batchN = Number(size);
	if (!Number.isInteger(batchN) || batchN < 1) {
		throw new Error(
			`--live expects a batch size of at least 1, got "${size}" (omit it for the default cap)`,
		);
	}
	return { live: true, batchN };
};

export interface PurgeCliOptions {
	/** The archive bucket; defaults to the production one (S3_* env). */
	store?: ArchiveStore;
}

/**
 * The `bun src/jobs/purge.ts` command line. Returns the process exit code:
 * 0, 1 (a step failed, or the arguments are wrong), or EXIT_LOCK_BUSY.
 *
 * Only `run` writes archive state (tombstones, the like-set mirror), so only
 * `run` takes the bucket lock — the same one the poller, the archiver Worker
 * and `bun run doIt` take. `backup`, `verify` and `checkpoint` work on local
 * `backups/` and have to keep working when the bucket is not there at all
 * (publishing the manifest to it is best-effort), so they never wait on it.
 */
export const purgeCli = async (
	argv: string[],
	options: PurgeCliOptions = {},
): Promise<number> => {
	const sub = argv[0] ?? "";
	const rest = argv.slice(1);
	try {
		if (sub === "backup") {
			await backupAll();
			return 0;
		}
		if (sub === "verify") {
			const sampleIdx = rest.indexOf("--sample");
			const sample =
				sampleIdx >= 0 ? Number(rest[sampleIdx + 1]) : undefined;
			const { failed } = await verifyBackups(sample);
			return failed > 0 ? 1 : 0;
		}
		if (sub === "checkpoint") {
			const done = await checkpoint();
			console.log(
				`checkpoint: ${done.count} entries via ${done.via} (sha ${done.manifest_sha256.slice(0, 12)}…)`,
			);
			return 0;
		}
		if (sub === "run") {
			const { live, batchN } = parseRunArgs(rest);
			return lockedCommand(
				`purge run (${live ? "LIVE" : "dry-run"})`,
				{ fid: ARCHIVER_FID, store: options.store },
				async (store, line) => {
					line("purge: refreshing the like set");
					// The CLI targets the production archive (the bucket), not
					// the local SQLite test bed.
					const result = await purgeRun({
						live,
						batchN,
						ctx: createStoreRunContext(store),
						onLine: line,
					});
					line(
						`purge: ${result.deleted} deleted, ${result.skipped} skipped, ${result.failed} failed`,
					);
				},
			);
		}
		printUsage();
		return sub === "" ? 0 : 1;
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	}
};

if (import.meta.main) process.exitCode = await purgeCli(process.argv.slice(2));
