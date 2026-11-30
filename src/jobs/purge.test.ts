import type { Database as SqliteDatabase } from "bun:sqlite";
import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519, hexStringToBytes } from "@farcaster/core";
import type { RunContext } from "../ctx";
import type { SnapMessage, SnapSignerEvent } from "../lib/snapchain";
import { checkpointMatchesManifest } from "../lib/verify";
import { makeCast } from "../test/fixtures";
import {
	buildSignedSnapMessage,
	makeReactionMessage,
	type SignedFixture,
} from "../test/purgeFixtures";

process.env.PURGE_MIN_AGE_DAYS = "7";

const backupDir = mkdtempSync(join(tmpdir(), "farchiver-purge-backups-"));
process.env.BACKUPS_DIR = backupDir;
process.env.FARCASTER_SIGNER_PRIVATE_KEY = "ab".repeat(32);

const fixtureOld: SignedFixture = await buildSignedSnapMessage({
	text: "old unliked",
	ageDays: 30,
});
const fixtureLiked: SignedFixture = await buildSignedSnapMessage({
	text: "old liked",
	ageDays: 30,
});
const fixtureYoung: SignedFixture = await buildSignedSnapMessage({
	text: "young",
	ageDays: 1,
});

const doctorPubkey = async (): Promise<string> => {
	const seed = hexStringToBytes(
		process.env.FARCASTER_SIGNER_PRIVATE_KEY ?? "",
	)._unsafeUnwrap();
	const result = await ed25519.getPublicKey(seed);
	return Buffer.from(result._unsafeUnwrap()).toString("hex");
};

// db handle is filled in after the dynamic import below; the submit spy reads
// the tombstone table at call time to prove tombstone-before-submit ordering.
let db: SqliteDatabase | null = null;

const snapchainMock = {
	castsByFid: [] as SnapMessage[],
	reactions: [] as SnapMessage[],
	castByIdResult: null as SnapMessage | null,
	hasReaction: false,
	doctorOk: true,
	/** How the mocked registry spells the doctor's key. The gateway writes every bytes field 0x-prefixed. */
	doctorKeyStyle: "0x" as "0x" | "bare",
	/** Replaces the registry listing when set. */
	registry: null as SnapSignerEvent[] | null,
	registryThrows: false,
	/** Set by the registry mock when the doctor runs: was the cast under test backed up yet? */
	doctorSawBackup: null as boolean | null,
	/** The same, per registry call: the gate's lookups and the doctor's. */
	registrySawBackup: [] as (boolean | null)[],
	/** Makes a submit throw (a transport failure), once switched on. */
	submitThrows: false,
	/** signer keys the mocked registry reports as registered (per-test fixtures) */
	extraSigners: [] as string[],
	submitCalls: [] as { tombstonePresentAtSubmit: boolean | null }[],
	submitHash: null as string | null,
	/** A store-backed context the submit spy consults at submit time (default: the local SQLite db). */
	submitCtx: null as RunContext | null,
	/** Per-hash castById answers; every other hash gets castByIdResult. */
	castByIdByHash: new Map<string, SnapMessage>(),
};

const addEvent = (
	key: string,
	eventType = "SIGNER_EVENT_TYPE_ADD",
	blockNumber = 1,
) => ({
	type: "EVENT_TYPE_SIGNER",
	blockNumber,
	signerEventBody: { key, keyType: 1, eventType },
});

const neynarMock = { existsUpstream: null as boolean | null };

// Order of side-effecting upstream calls — proves what ran before what.
const seq: string[] = [];

/** An offsite sync that did nothing — for tests that exercise the checkpoint gate. */
const fakeSync = async (): Promise<string> => {
	seq.push("checkpoint");
	return "fake";
};

mock.module("../lib/neynar", () => ({
	getCasts: async () => [],
	castExistsUpstream: async () => neynarMock.existsUpstream,
	getCronFeed: async () => ({ casts: [] }),
	getReplies: async () => ({ casts: [] }),
	getConversation: async () => ({
		conversation: { cast: {}, chronological_parent_casts: [] },
	}),
}));

mock.module("../lib/snapchain", () => ({
	snapCastsByFid: async () => snapchainMock.castsByFid,
	snapReactionsByFid: async () => snapchainMock.reactions,
	snapCastById: async (_fid: number, hash: string) =>
		snapchainMock.castByIdByHash.get(hash) ?? snapchainMock.castByIdResult,
	snapHasReaction: async () => snapchainMock.hasReaction,
	// [] ⇒ signer doctor FAILS ("signer key not registered to this fid")
	snapOnChainSigners: async () => {
		seq.push("doctor");
		snapchainMock.doctorSawBackup = snapchainMock.submitHash
			? readBackupFiles(snapchainMock.submitHash) !== null
			: null;
		snapchainMock.registrySawBackup.push(snapchainMock.doctorSawBackup);
		if (snapchainMock.registryThrows) throw new Error("registry unreachable");
		if (snapchainMock.registry) return snapchainMock.registry;
		if (!snapchainMock.doctorOk) return [];
		const doctorKey = await doctorPubkey();
		return [
			...snapchainMock.extraSigners.map((key) => addEvent(key)),
			addEvent(fixtureOld.signerHex),
			addEvent(fixtureLiked.signerHex),
			addEvent(fixtureYoung.signerHex),
			addEvent(
				snapchainMock.doctorKeyStyle === "0x" ? `0x${doctorKey}` : doctorKey,
			),
		];
	},
	snapSubmitMessage: async () => {
		seq.push("submit");
		let tombstonePresentAtSubmit: boolean | null = null;
		if (snapchainMock.submitHash) {
			if (snapchainMock.submitCtx) {
				// a store-backed run: the tombstone must be in THAT store
				tombstonePresentAtSubmit = await snapchainMock.submitCtx.data.isDeleted(
					snapchainMock.submitHash,
				);
			} else if (db) {
				const row = db
					.query("SELECT 1 as one FROM deleted_casts WHERE hash = ?")
					.get(snapchainMock.submitHash);
				tombstonePresentAtSubmit = !!row;
			}
		}
		snapchainMock.submitCalls.push({ tombstonePresentAtSubmit });
		if (snapchainMock.submitThrows)
			throw new Error("submitMessage: connection reset");
	},
	traverse: async () => [],
	getCastsByParent: async () => [],
}));

const dbModule = await import("../lib/db");
db = dbModule.getDb();
const {
	applyResumeRules,
	computeCandidates,
	deleteOne,
	parseRunArgs,
	purgeCli,
	purgeRun,
	refreshSelfReactions,
	signerDoctor,
} = await import("./purge");
const { EXIT_LOCK_BUSY } = await import("../lib/lockedCommand");
const { acquireRunLock, LOCK_KEY, releaseRunLock, runLockState } = await import(
	"../lib/runLock"
);
const { getJSON, INDEX_KEY, runStatusKey } = await import(
	"../store/indexModel"
);
const { backupMessage, readBackupFiles, readManifest, selfHealFromBackups } =
	await import("../lib/backup");
const { markCastsDeleted, tagCasts } = await import("./read");
const { MemoryStore } = await import("../store/memory");
const { createStoreRunContext, defaultRunContext } = await import("../ctx");
/** Tombstones in the default (SQLite) context, i.e. of a run that did not pass a store. */
const pendingTombstones = async (): Promise<number> =>
	(await defaultRunContext().data.listDeleted()).length;

beforeEach(() => {
	dbModule.initDb(":memory:");
	db = dbModule.getDb();
	snapchainMock.castsByFid = [];
	snapchainMock.reactions = [];
	snapchainMock.castByIdResult = null;
	snapchainMock.hasReaction = false;
	snapchainMock.submitCalls = [];
	snapchainMock.submitHash = null;
	snapchainMock.doctorOk = true;
	snapchainMock.doctorKeyStyle = "0x";
	snapchainMock.registry = null;
	snapchainMock.registryThrows = false;
	snapchainMock.doctorSawBackup = null;
	snapchainMock.registrySawBackup = [];
	snapchainMock.submitThrows = false;
	snapchainMock.registry = null;
	snapchainMock.extraSigners = [];
	snapchainMock.submitCtx = null;
	snapchainMock.castByIdByHash = new Map();
	neynarMock.existsUpstream = null;
	seq.length = 0;
	process.env.PURGE_MIN_AGE_DAYS = "7";
	process.env.PURGE_REQUIRE_CHECKPOINT = "1";
	process.env.PURGE_DELAY_MS = "1000";
});

describe("computeCandidates", () => {
	test("live − likes − tombstones − too-young", async () => {
		process.env.PURGE_MIN_AGE_DAYS = "7";
		snapchainMock.castsByFid = [
			fixtureOld.snap,
			fixtureLiked.snap,
			fixtureYoung.snap,
		];
		const reactions = {
			likes: new Set([fixtureLiked.hashHex]),
			recasts: new Set<string>(),
		};
		const { candidates, liveHashes } = await computeCandidates(
			snapchainMock.castsByFid,
			reactions,
		);
		expect(liveHashes.length).toBe(3);
		expect(candidates.map((c) => c.hash)).toEqual([fixtureOld.hashHex]);
	});

	test("tombstoned hashes are not candidates", async () => {
		await markCastsDeleted(
			[fixtureOld.hashHex],
			"self-purge (not liked by owner)",
		);
		const { candidates } = await computeCandidates([fixtureOld.snap], {
			likes: new Set(),
			recasts: new Set(),
		});
		expect(candidates.length).toBe(0);
	});
});

describe("refreshSelfReactions", () => {
	test("upserts current likes and deletes stale rows (an unlike is the delete signal)", async () => {
		const raw = db as unknown as SqliteDatabase;
		raw
			.prepare(
				"INSERT INTO self_reactions (target_hash, type, updated_at) VALUES (?, 'like', 1)",
			)
			.run("0xstale");
		snapchainMock.reactions = [makeReactionMessage(fixtureLiked.hashHex)];
		const { likes } = await refreshSelfReactions();
		expect(likes.has(fixtureLiked.hashHex)).toBe(true);
		expect(
			raw
				.query("SELECT 1 as one FROM self_reactions WHERE target_hash = ?")
				.get("0xstale"),
		).toBeFalsy();
		expect(
			raw
				.query("SELECT 1 as one FROM self_reactions WHERE target_hash = ?")
				.get(fixtureLiked.hashHex),
		).toBeDefined();
	});
});

describe("applyResumeRules", () => {
	test("release: tombstoned + live + liked ⇒ tombstone removed (protocol wins)", async () => {
		await markCastsDeleted(
			[fixtureLiked.hashHex],
			"self-purge (not liked by owner)",
		);
		const { released } = await applyResumeRules(
			[fixtureLiked.snap],
			{ likes: new Set([fixtureLiked.hashHex]), recasts: new Set() },
			true,
		);
		expect(released).toBe(1);
		const row = (db as unknown as SqliteDatabase)
			.query("SELECT 1 as one FROM deleted_casts WHERE hash = ?")
			.get(fixtureLiked.hashHex);
		expect(row).toBeFalsy();
	});

	test("release is NOT applied in a dry-run (it used to mutate)", async () => {
		await markCastsDeleted(
			[fixtureLiked.hashHex],
			"self-purge (not liked by owner)",
		);
		const { released } = await applyResumeRules(
			[fixtureLiked.snap],
			{ likes: new Set([fixtureLiked.hashHex]), recasts: new Set() },
			false,
		);
		expect(released).toBe(0);
		const row = (db as unknown as SqliteDatabase)
			.query("SELECT 1 as one FROM deleted_casts WHERE hash = ?")
			.get(fixtureLiked.hashHex);
		expect(row).toBeTruthy(); // tombstone untouched
	});

	test("finish (dry-run): tombstoned + live + unliked ⇒ reported, not submitted", async () => {
		await markCastsDeleted(
			[fixtureOld.hashHex],
			"self-purge (not liked by owner)",
		);
		const { finished } = await applyResumeRules(
			[fixtureOld.snap],
			{ likes: new Set(), recasts: new Set() },
			false,
		);
		expect(finished).toBe(0);
		expect(snapchainMock.submitCalls.length).toBe(0);
	});

	test("finish (live): tombstoned + live + unliked ⇒ re-submitted", async () => {
		await markCastsDeleted(
			[fixtureOld.hashHex],
			"self-purge (not liked by owner)",
		);
		backupMessage(fixtureOld.snap);
		const { finished } = await applyResumeRules(
			[fixtureOld.snap],
			{ likes: new Set(), recasts: new Set() },
			true,
		);
		expect(finished).toBe(1);
		expect(snapchainMock.submitCalls.length).toBe(1);
	});

	test("finish (live): a backup that fails the gate blocks the re-submit", async () => {
		const rotten = await buildSignedSnapMessage({
			text: "rotten",
			ageDays: 30,
		});
		await markCastsDeleted([rotten.hashHex], "self-purge (not liked by owner)");
		const entry = backupMessage(rotten.snap);
		// bit-rot: the stored bytes no longer match the stored JSON
		writeFileSync(
			join(process.env.BACKUPS_DIR ?? "", entry.file),
			Buffer.from([1, 2, 3]),
		);
		const { finished } = await applyResumeRules(
			[rotten.snap],
			{ likes: new Set(), recasts: new Set() },
			true,
		);
		expect(finished).toBe(0);
		expect(snapchainMock.submitCalls.length).toBe(0);
	});

	test("finish (live): the CURRENT age policy applies to a re-submit", async () => {
		const tenDays = await buildSignedSnapMessage({
			text: "ten days",
			ageDays: 10,
		});
		const reactions = { likes: new Set<string>(), recasts: new Set<string>() };
		// policy raised since the delete was first submitted
		const ctx = createStoreRunContext(new MemoryStore());
		await ctx.data.setSetting("purge_min_age_days:3319217", "30");
		await markCastsDeleted(
			[tenDays.hashHex],
			"self-purge (not liked by owner)",
			Date.now(),
			ctx,
		);
		backupMessage(tenDays.snap);
		snapchainMock.extraSigners = [tenDays.signerHex]; // registered ⇒ its backup passes the gate
		expect(await ctx.data.listDeleted()).toHaveLength(1);
		const { finished } = await applyResumeRules(
			[tenDays.snap],
			reactions,
			true,
			ctx,
		);
		expect(finished).toBe(0);
		expect(snapchainMock.submitCalls.length).toBe(0);
	});

	test("finish (live): under the default policy that same re-submit goes through", async () => {
		const tenDays = await buildSignedSnapMessage({
			text: "ten days, default policy", // distinct: same text + second = same hash, and backups are keyed by hash
			ageDays: 10,
		});
		const ctx = createStoreRunContext(new MemoryStore());
		await markCastsDeleted(
			[tenDays.hashHex],
			"self-purge (not liked by owner)",
			Date.now(),
			ctx,
		);
		backupMessage(tenDays.snap);
		snapchainMock.extraSigners = [tenDays.signerHex];
		const { finished } = await applyResumeRules(
			[tenDays.snap],
			{ likes: new Set<string>(), recasts: new Set<string>() },
			true,
			ctx,
		);
		expect(finished).toBe(1);
		expect(snapchainMock.submitCalls.length).toBe(1);
	});

	test("finish (live): a like that appeared after the snapshot blocks the re-submit", async () => {
		await markCastsDeleted(
			[fixtureOld.hashHex],
			"self-purge (not liked by owner)",
		);
		backupMessage(fixtureOld.snap);
		snapchainMock.hasReaction = true;
		const { finished } = await applyResumeRules(
			[fixtureOld.snap],
			{ likes: new Set(), recasts: new Set() },
			true,
		);
		expect(finished).toBe(0);
		expect(snapchainMock.submitCalls.length).toBe(0);
	});

	test("settled: tombstoned + absent from live ⇒ no-op", async () => {
		await markCastsDeleted(
			[fixtureOld.hashHex],
			"self-purge (not liked by owner)",
		);
		const { finished, released } = await applyResumeRules(
			[],
			{ likes: new Set(), recasts: new Set() },
			false,
		);
		expect(finished).toBe(0);
		expect(released).toBe(0);
	});
});

describe("policy source", () => {
	test("the purge enforces the policy stored in ITS OWN context, the one /api/policy publishes", async () => {
		const tenDays = await buildSignedSnapMessage({
			text: "ten days",
			ageDays: 10,
		});
		const ctx = createStoreRunContext(new MemoryStore());
		const reactions = { likes: new Set<string>(), recasts: new Set<string>() };
		// env fallback: 7 days → eligible
		expect(
			(await computeCandidates([tenDays.snap], reactions, ctx)).candidates,
		).toHaveLength(1);
		// the bucket's settings row says 30 → not eligible (used to be read from SQLite instead)
		await ctx.data.setSetting("purge_min_age_days:3319217", "30");
		expect(
			(await computeCandidates([tenDays.snap], reactions, ctx)).candidates,
		).toHaveLength(0);
	});
});

describe("signerDoctor", () => {
	test("accepts a key whose latest registry event is ADD", async () => {
		const doctor = await signerDoctor();
		expect(doctor.ok).toBe(true);
		expect(doctor.pubkey).toBe(await doctorPubkey());
	});

	test("accepts its key as the gateway spells it (0x-prefixed), and bare", async () => {
		// 0x is the mock's default: the registry used to list the doctor's key
		// bare while the gate's keys were 0x-prefixed, which hid that no real
		// key could ever pass both checks.
		expect((await signerDoctor()).ok).toBe(true);
		snapchainMock.doctorKeyStyle = "bare";
		expect((await signerDoctor()).ok).toBe(true);
	});

	test("the latest event wins by block number, whichever way the list is ordered", async () => {
		const key = `0x${await doctorPubkey()}`;
		const ADD = "SIGNER_EVENT_TYPE_ADD";
		const REMOVE = "SIGNER_EVENT_TYPE_REMOVE";
		snapchainMock.registry = [
			addEvent(key, REMOVE, 20),
			addEvent(key, ADD, 10),
		];
		const removed = await signerDoctor();
		expect(removed.ok).toBe(false);
		expect(removed.error).toContain("state is SIGNER_EVENT_TYPE_REMOVE");

		snapchainMock.registry = [
			addEvent(key, REMOVE, 10),
			addEvent(key, ADD, 20),
		];
		expect((await signerDoctor()).ok).toBe(true);
	});

	test("an unreachable registry is reported as unreachable, not as 'not registered'", async () => {
		snapchainMock.registryThrows = true;
		const doctor = await signerDoctor();
		expect(doctor.ok).toBe(false);
		expect(doctor.error).toContain("signer registry unreachable");
	});
});

describe("purgeRun", () => {
	const seedArchivedRow = (fixture: SignedFixture) => {
		(db as unknown as SqliteDatabase)
			.prepare(
				"INSERT INTO casts (hash, fid, data) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
			)
			.run(
				fixture.hashHex,
				3319217,
				JSON.stringify({ hash: fixture.hashHex, text: "x" }),
			);
	};

	test("dry-run: gates + reports, never submits", async () => {
		process.env.PURGE_MIN_AGE_DAYS = "7";
		snapchainMock.castsByFid = [fixtureOld.snap];
		seedArchivedRow(fixtureOld);
		const result = await purgeRun({ live: false });
		expect(result.dryRun).toBe(true);
		expect(result.candidates).toBe(1);
		expect(result.deleted).toBe(0);
		expect(snapchainMock.submitCalls.length).toBe(0);
	});

	test("live: backup → gate → tombstone → submit, in that order", async () => {
		process.env.PURGE_MIN_AGE_DAYS = "7";
		process.env.PURGE_REQUIRE_CHECKPOINT = "0";
		process.env.PURGE_DELAY_MS = "0";
		snapchainMock.castsByFid = [fixtureOld.snap];
		snapchainMock.castByIdResult = fixtureOld.snap;
		snapchainMock.submitHash = fixtureOld.hashHex;
		seedArchivedRow(fixtureOld);
		const result = await purgeRun({ live: true });
		expect(result.deleted).toBe(1);
		expect(snapchainMock.submitCalls.length).toBe(1);
		// the tombstone MUST already exist at the moment of submit
		expect(snapchainMock.submitCalls[0]?.tombstonePresentAtSubmit).toBe(true);
		// and the backup was written before any of this
		expect(readBackupFiles(fixtureOld.hashHex)).not.toBeNull();
		// confirmed tombstone remains
		const row = (db as unknown as SqliteDatabase)
			.query("SELECT reason FROM deleted_casts WHERE hash = ?")
			.get(fixtureOld.hashHex) as { reason: string } | undefined;
		expect(row?.reason).toBe("self-purge (not liked by owner)");
	});

	test("live: a like appearing after the snapshot aborts the delete", async () => {
		process.env.PURGE_MIN_AGE_DAYS = "7";
		process.env.PURGE_REQUIRE_CHECKPOINT = "0";
		process.env.PURGE_DELAY_MS = "0";
		snapchainMock.castsByFid = [fixtureOld.snap];
		snapchainMock.hasReaction = true;
		seedArchivedRow(fixtureOld);
		// backed up, so the like re-check is what stops the delete (it used to
		// stop earlier, at "not backed up", and say nothing about the like)
		backupMessage(fixtureOld.snap);
		const logged: string[] = [];
		const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
			logged.push(a.join(" "));
		});
		const result = await purgeRun({ live: true });
		log.mockRestore();
		expect(result.skipped).toBe(1);
		expect(result.failed).toBe(0);
		expect(result.deleted).toBe(0);
		expect(logged.join("\n")).toContain("Like since snapshot");
		expect(snapchainMock.submitCalls.length).toBe(0);
		const row = (db as unknown as SqliteDatabase)
			.query("SELECT 1 as one FROM deleted_casts WHERE hash = ?")
			.get(fixtureOld.hashHex);
		expect(row).toBeFalsy();
	});

	test("live: nothing is submitted — a pending resume delete included — when a precondition fails", async () => {
		// a delete submitted on an earlier run that hasn't landed yet
		await markCastsDeleted(
			[fixtureOld.hashHex],
			"self-purge (not liked by owner)",
		);
		backupMessage(fixtureOld.snap);
		seedArchivedRow(fixtureOld);
		snapchainMock.castsByFid = [fixtureOld.snap];
		// the registry still lists the cast's signer — the resume path's gate
		// passes — but not the doctor's key: only the doctor fails. (With the
		// registry empty the gate blocked the resume submit, and this test
		// passed with the resume path ahead of the doctor.)
		snapchainMock.registry = [addEvent(fixtureOld.signerHex)];

		await expect(purgeRun({ live: true })).rejects.toThrow(
			"signer doctor failed",
		);
		expect(seq).toContain("doctor");
		expect(seq).not.toContain("submit");
		expect(await pendingTombstones()).toBe(1); // the pending one, nothing new
	});

	test("live: the signer doctor AND the checkpoint run before the resume re-submit", async () => {
		process.env.PURGE_REQUIRE_CHECKPOINT = "1"; // the gate is on
		process.env.PURGE_DELAY_MS = "0";
		await markCastsDeleted(
			[fixtureOld.hashHex],
			"self-purge (not liked by owner)",
		);
		backupMessage(fixtureOld.snap);
		seedArchivedRow(fixtureOld);
		snapchainMock.castsByFid = [fixtureOld.snap];
		snapchainMock.submitHash = fixtureOld.hashHex;

		await purgeRun({ live: true, sync: fakeSync });
		// the registry was asked twice, the backup existing both times: the doctor,
		// then the resume path's own gate
		expect(snapchainMock.registrySawBackup).toEqual([true, true]);
		// order: the signer doctor, the checkpoint, the resumed submit. (The resume
		// gate's lookup is after the checkpoint too: that is the resume path.)
		expect(
			seq.lastIndexOf("doctor", seq.indexOf("checkpoint") - 1),
		).toBeGreaterThanOrEqual(0);
		expect(seq.indexOf("checkpoint")).toBeLessThan(seq.indexOf("submit"));
		expect(snapchainMock.submitCalls).toHaveLength(1);
		expect(snapchainMock.submitCalls[0]?.tombstonePresentAtSubmit).toBe(true);
	});

	test("live: a resumed delete whose submit fails counts as a failure of the run", async () => {
		process.env.PURGE_REQUIRE_CHECKPOINT = "0";
		process.env.PURGE_DELAY_MS = "0";
		await markCastsDeleted(
			[fixtureOld.hashHex],
			"self-purge (not liked by owner)",
		);
		backupMessage(fixtureOld.snap);
		seedArchivedRow(fixtureOld);
		snapchainMock.castsByFid = [fixtureOld.snap];
		snapchainMock.submitThrows = true;
		const quiet = spyOn(console, "error").mockImplementation(() => {});

		const result = await purgeRun({ live: true });
		quiet.mockRestore();
		expect(snapchainMock.submitCalls).toHaveLength(1);
		expect(result.deleted).toBe(0);
		expect(result.failed).toBe(1); // the run exits 1 on this
	});

	test("live: the checkpoint covers the backup this run creates before anything is deleted", async () => {
		process.env.PURGE_REQUIRE_CHECKPOINT = "0";
		process.env.PURGE_DELAY_MS = "0";
		const fresh = await buildSignedSnapMessage({
			text: "not backed up yet",
			ageDays: 30,
		});
		snapchainMock.extraSigners = [fresh.signerHex]; // registered ⇒ its fresh backup passes the gate
		seedArchivedRow(fresh);
		snapchainMock.castsByFid = [fresh.snap];
		snapchainMock.castByIdResult = fresh.snap;
		snapchainMock.submitHash = fresh.hashHex;
		expect(readBackupFiles(fresh.hashHex)).toBeNull();

		const result = await purgeRun({ live: true });
		expect(result.deleted).toBe(1);
		// the gate result is on the manifest (what the web's backed_up_verified reads)
		expect(
			readManifest().find((entry) => entry.hash === fresh.hashHex)?.verified,
		).toEqual({ hash: true, sig: true, signer_registered: true });
		// the backup was written BEFORE the checkpoint, so the checkpoint's
		// manifest sha still matches after the run (it used to be taken first,
		// leaving in-loop backups offsite-less when their cast was deleted)
		expect(checkpointMatchesManifest().ok).toBe(true);
	});
	test("live: the self-purge tombstone lands in the RUN's store, before the submit", async () => {
		process.env.PURGE_REQUIRE_CHECKPOINT = "0";
		process.env.PURGE_DELAY_MS = "0";
		const ctx = createStoreRunContext(new MemoryStore());
		// what a tick leaves in the bucket: the cast in the archive index
		await tagCasts([makeCast({ hash: fixtureOld.hashHex })], ctx);
		backupMessage(fixtureOld.snap);
		snapchainMock.castsByFid = [fixtureOld.snap];
		snapchainMock.submitHash = fixtureOld.hashHex;
		snapchainMock.submitCtx = ctx;

		const result = await purgeRun({ live: true, ctx });
		expect(result.deleted).toBe(1);
		// one spelling of the key got this run past the gate AND the doctor
		expect(seq.indexOf("doctor")).toBeLessThan(seq.indexOf("submit"));
		// at submit time the bucket's index already holds the tombstone …
		expect(snapchainMock.submitCalls[0]?.tombstonePresentAtSubmit).toBe(true);
		expect(
			(await ctx.data.listDeleted()).map((entry) => [entry.hash, entry.reason]),
		).toEqual([[fixtureOld.hashHex, "self-purge (not liked by owner)"]]);
		// … and the local SQLite default context, where it used to land instead, does not
		expect(
			(db as unknown as SqliteDatabase)
				.query("SELECT 1 as one FROM deleted_casts WHERE hash = ?")
				.get(fixtureOld.hashHex),
		).toBeFalsy();
	});

	test("live: a listed, unarchived cast that neither source can place is not deleted — backup or no backup", async () => {
		process.env.PURGE_REQUIRE_CHECKPOINT = "0";
		process.env.PURGE_DELAY_MS = "0";
		const ctx = createStoreRunContext(new MemoryStore());
		snapchainMock.castsByFid = [fixtureOld.snap];
		snapchainMock.castByIdResult = null; // listed, but not found by id
		neynarMock.existsUpstream = null; // … and the second source is unreachable
		backupMessage(fixtureOld.snap); // a valid backup from an earlier run
		snapchainMock.submitHash = fixtureOld.hashHex;

		const result = await purgeRun({ live: true, ctx });
		expect(result.deleted).toBe(0);
		expect(snapchainMock.submitCalls).toHaveLength(0);
		expect(await ctx.data.listDeleted()).toEqual([]);
	});

	test("the batch is the OLDEST eligible casts, not the first ones of the newest-first listing", async () => {
		const fresh = await buildSignedSnapMessage({ text: "8 days", ageDays: 8 });
		const fortnight = await buildSignedSnapMessage({
			text: "20 days",
			ageDays: 20,
		});
		const oldest = await buildSignedSnapMessage({
			text: "40 days",
			ageDays: 40,
		});
		const listing = [fresh, fortnight, oldest]; // castsByFid is reverse: true
		snapchainMock.castsByFid = listing.map((fixture) => fixture.snap);
		snapchainMock.extraSigners = listing.map((fixture) => fixture.signerHex);
		for (const fixture of listing) {
			snapchainMock.castByIdByHash.set(fixture.hashHex, fixture.snap);
			seedArchivedRow(fixture);
		}

		await purgeRun({ live: false, batchN: 2 });
		// a dry-run backs up exactly its batch: that is the observable selection
		expect(readBackupFiles(fresh.hashHex)).toBeNull();
		expect(readBackupFiles(fortnight.hashHex)).not.toBeNull();
		expect(readBackupFiles(oldest.hashHex)).not.toBeNull();
		expect(snapchainMock.submitCalls).toHaveLength(0);
	});

	test("a damaged backup is backed up again from the live message — a live run deletes behind the new copy, a dry-run only reports", async () => {
		const fixable = await buildSignedSnapMessage({
			text: "damaged, repairable",
			ageDays: 30,
		});
		seedArchivedRow(fixable);
		snapchainMock.castsByFid = [fixable.snap];
		snapchainMock.castByIdResult = fixable.snap; // the gateway still has it
		snapchainMock.extraSigners = [fixable.signerHex]; // registered ⇒ the new copy passes the gate
		snapchainMock.submitHash = fixable.hashHex;
		const entry = backupMessage(fixable.snap);
		const dir = process.env.BACKUPS_DIR ?? "";
		const bin = join(dir, entry.file);
		const json = join(dir, entry.file.replace(/\.bin$/, ".json"));
		writeFileSync(bin, Buffer.from([1, 2, 3])); // bit-rot

		// the dry run reports the damage and leaves the files alone
		const dry = await purgeRun({ live: false });
		expect(dry.failed).toBe(1);
		expect(readFileSync(bin)).toEqual(Buffer.from([1, 2, 3]));

		// the live run replaces the pair, gates the new copy, and deletes
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		const result = await purgeRun({ live: true, sync: fakeSync });
		quiet.mockRestore();
		expect(result.deleted).toBe(1);
		expect(snapchainMock.submitCalls).toHaveLength(1);
		expect(existsSync(bin)).toBe(true);
		expect(JSON.parse(readFileSync(json, "utf-8"))).toMatchObject({
			hash: fixable.hashHex,
		});
		// and the run after that is clean
		expect((await purgeRun({ live: true, sync: fakeSync })).failed).toBe(0);
	});

	test("a damaged backup is reported as not backed up; it no longer aborts candidate selection", async () => {
		const damaged = await buildSignedSnapMessage({
			text: "damaged",
			ageDays: 30,
		});
		const entry = backupMessage(damaged.snap);
		writeFileSync(
			join(
				process.env.BACKUPS_DIR ?? "",
				entry.file.replace(/\.bin$/, ".json"),
			),
			'{"truncated',
		);
		const { candidates } = await computeCandidates([damaged.snap], {
			likes: new Set(),
			recasts: new Set(),
		});
		expect(candidates.map((candidate) => candidate.hash)).toEqual([
			damaged.hashHex,
		]);
		expect(candidates[0]?.backed_up).toBe(false);
	});

	test("deleteOne follows the batch's ladder: back up and gate BEFORE the doctor and the checkpoint", async () => {
		process.env.PURGE_REQUIRE_CHECKPOINT = "0";
		process.env.PURGE_DELAY_MS = "0";
		const single = await buildSignedSnapMessage({
			text: "single",
			ageDays: 30,
		});
		snapchainMock.extraSigners = [single.signerHex];
		snapchainMock.castByIdResult = single.snap;
		snapchainMock.submitHash = single.hashHex;
		const ctx = createStoreRunContext(new MemoryStore());
		snapchainMock.submitCtx = ctx;

		await deleteOne(single.hashHex, ctx);
		// the backup existed by the time EVERY registry lookup ran — the
		// gate's first, the doctor's after: not only the last one
		expect(snapchainMock.registrySawBackup.length).toBeGreaterThanOrEqual(2);
		expect(snapchainMock.registrySawBackup.every((seen) => seen === true)).toBe(
			true,
		);
		// … and the tombstone existed, in the run's store, by the time of the submit
		expect(snapchainMock.submitCalls).toHaveLength(1);
		expect(snapchainMock.submitCalls[0]?.tombstonePresentAtSubmit).toBe(true);
		expect(await ctx.data.isDeleted(single.hashHex)).toBe(true);
	});

	describe("the checkpoint gate (the last check before an irreversible delete)", () => {
		let ready: SignedFixture;
		const arrange = async (): Promise<void> => {
			process.env.PURGE_REQUIRE_CHECKPOINT = "1"; // the gate is ON
			process.env.PURGE_DELAY_MS = "0";
			ready = await buildSignedSnapMessage({
				text: "ready to delete",
				ageDays: 30,
			});
			snapchainMock.extraSigners = [ready.signerHex];
			seedArchivedRow(ready);
			snapchainMock.castsByFid = [ready.snap];
			snapchainMock.submitHash = ready.hashHex;
			backupMessage(ready.snap);
		};

		test("sync ok and the manifest unchanged: the delete goes ahead, after the checkpoint", async () => {
			await arrange();
			const result = await purgeRun({ live: true, sync: fakeSync });
			expect(result.deleted).toBe(1);
			expect(seq.indexOf("checkpoint")).toBeLessThan(seq.indexOf("submit"));
			// the gate compares the checkpoint against the manifest as it is now
			expect(checkpointMatchesManifest().ok).toBe(true);
		});

		test("the sync fails: no delete, no new tombstone", async () => {
			await arrange();
			const quiet = spyOn(console, "error").mockImplementation(() => {});
			await expect(
				purgeRun({
					live: true,
					sync: async () => {
						throw new Error("git push failed: permission denied");
					},
				}),
			).rejects.toThrow("auto-checkpoint failed");
			quiet.mockRestore();
			expect(snapchainMock.submitCalls).toHaveLength(0);
			expect(await pendingTombstones()).toBe(0);
		});

		test("backups change during the sync: the checkpoint no longer covers them — no delete", async () => {
			await arrange();
			const late = await buildSignedSnapMessage({
				text: "backed up mid-sync",
				ageDays: 30,
			});
			const quiet = spyOn(console, "error").mockImplementation(() => {});
			await expect(
				purgeRun({
					live: true,
					sync: async () => {
						backupMessage(late.snap); // another writer adds a backup while we sync
						return "fake";
					},
				}),
			).rejects.toThrow("checkpoint gate");
			quiet.mockRestore();
			expect(snapchainMock.submitCalls).toHaveLength(0);
			expect(await pendingTombstones()).toBe(0);
		});
	});

	describe("a candidate the gateway lists but cannot fetch by id", () => {
		const arrange = async (): Promise<SignedFixture> => {
			process.env.PURGE_REQUIRE_CHECKPOINT = "0";
			process.env.PURGE_DELAY_MS = "0";
			const fresh = await buildSignedSnapMessage({
				text: "not fetchable",
				ageDays: 30,
			});
			seedArchivedRow(fresh);
			snapchainMock.castsByFid = [fresh.snap];
			snapchainMock.castByIdResult = null; // listed, consistently absent by id
			snapchainMock.submitHash = fresh.hashHex;
			return fresh;
		};

		test('the second source still has it: a failed run, no tombstone, no "gone upstream"', async () => {
			await arrange();
			neynarMock.existsUpstream = true;
			const logged: string[] = [];
			const log = spyOn(console, "log").mockImplementation(
				(...a: unknown[]) => {
					logged.push(a.join(" "));
				},
			);
			const result = await purgeRun({ live: true });
			log.mockRestore();
			expect(result.failed).toBe(1);
			expect(result.skipped).toBe(0);
			expect(snapchainMock.submitCalls).toHaveLength(0);
			expect(await pendingTombstones()).toBe(0);
			expect(logged.join("\n")).not.toContain("gone upstream");
		});

		test("the second source is unreachable: the same — unknowable is not gone", async () => {
			await arrange();
			neynarMock.existsUpstream = null;
			const result = await purgeRun({ live: true });
			expect(result.failed).toBe(1);
			expect(await pendingTombstones()).toBe(0);
		});

		test("both sources say gone: tombstoned as gone upstream, nothing submitted", async () => {
			const fresh = await arrange();
			neynarMock.existsUpstream = false;
			const result = await purgeRun({ live: true });
			expect(result.skipped).toBe(1);
			expect(result.deleted).toBe(0);
			expect(snapchainMock.submitCalls).toHaveLength(0);
			const row = (db as unknown as SqliteDatabase)
				.query("SELECT reason FROM deleted_casts WHERE hash = ?")
				.get(fresh.hashHex) as { reason: string } | undefined;
			expect(row?.reason).toBe("not found upstream");
		});
	});

	test("the age policy is re-checked at delete time: raised mid-run, the delete is skipped", async () => {
		process.env.PURGE_REQUIRE_CHECKPOINT = "1";
		process.env.PURGE_DELAY_MS = "0";
		const tenDays = await buildSignedSnapMessage({
			text: "ten days, policy raised mid-run",
			ageDays: 10,
		});
		snapchainMock.extraSigners = [tenDays.signerHex];
		seedArchivedRow(tenDays);
		snapchainMock.castsByFid = [tenDays.snap];
		snapchainMock.submitHash = tenDays.hashHex;
		backupMessage(tenDays.snap);
		// selected under the default policy (7 days); the policy is raised between
		// selection and the delete loop — during the checkpoint
		const result = await purgeRun({
			live: true,
			sync: async () => {
				await defaultRunContext().data.setSetting(
					"purge_min_age_days:3319217",
					"30",
				);
				return "fake";
			},
		});
		expect(result.deleted).toBe(0);
		expect(result.skipped).toBe(1);
		expect(snapchainMock.submitCalls).toHaveLength(0);
	});
});
describe("preflight: listed-but-unfound hashes", () => {
	const phantom = async (): Promise<SignedFixture> => {
		const fixture = await buildSignedSnapMessage({
			text: "phantom",
			ageDays: 30,
		});
		snapchainMock.castsByFid = [fixture.snap];
		snapchainMock.castByIdResult = null; // listed by castsByFid, consistently absent by id
		return fixture;
	};

	test("a dry-run writes nothing, whatever the second source says", async () => {
		const fixture = await phantom();
		for (const exists of [false, null, true]) {
			neynarMock.existsUpstream = exists;
			const ctx = createStoreRunContext(new MemoryStore());
			if (exists === true) {
				// the second source has it ⇒ genuinely live and unarchived ⇒ abort
				await expect(purgeRun({ live: false, ctx })).rejects.toThrow(
					"preflight",
				);
			} else {
				await purgeRun({ live: false, ctx });
			}
			expect(await ctx.data.listDeleted()).toEqual([]);
		}
		expect(snapchainMock.submitCalls).toHaveLength(0);
		expect(fixture.hashHex).toBeTruthy();
	});

	test("live: tombstoned only when BOTH sources say gone", async () => {
		await phantom();
		process.env.PURGE_REQUIRE_CHECKPOINT = "0";
		process.env.PURGE_DELAY_MS = "0";
		const ctx = createStoreRunContext(new MemoryStore());

		neynarMock.existsUpstream = null; // unknowable ⇒ not proven
		await purgeRun({ live: true, ctx });
		expect(
			await ctx.data.isDeleted(
				(snapchainMock.castsByFid[0] as SnapMessage).hash,
			),
		).toBe(false);

		neynarMock.existsUpstream = true; // the second source has it ⇒ real drift
		await expect(purgeRun({ live: true, ctx })).rejects.toThrow("preflight");
		expect(
			await ctx.data.isDeleted(
				(snapchainMock.castsByFid[0] as SnapMessage).hash,
			),
		).toBe(false);

		neynarMock.existsUpstream = false; // both agree
		await purgeRun({ live: true, ctx });
		expect((await ctx.data.listDeleted())[0]?.reason).toBe(
			"not found upstream (preflight)",
		);
		expect(snapchainMock.submitCalls).toHaveLength(0);
	});
});

describe("self-heal", () => {
	test("purged casts missing from `casts` are re-inserted and re-rendered from backups", async () => {
		const outDir = mkdtempSync(join(tmpdir(), "farchiver-heal-out-"));
		backupMessage(fixtureOld.snap);
		// the production scenario: purged earlier (tombstone written), cast row lost
		await markCastsDeleted(
			[fixtureOld.hashHex],
			"self-purge (not liked by owner)",
		);
		const healed = await selfHealFromBackups(outDir);
		expect(healed).toBe(1);
		const row = (db as unknown as SqliteDatabase)
			.query("SELECT fid, data FROM casts WHERE hash = ?")
			.get(fixtureOld.hashHex) as { fid: number; data: string } | undefined;
		expect(row).toBeDefined();
		expect(row?.fid).toBe(3319217);
		// the ledger keeps the original reason (the web's self_purged stat reads it)
		const tombstone = (db as unknown as SqliteDatabase)
			.query("SELECT reason FROM deleted_casts WHERE hash = ?")
			.get(fixtureOld.hashHex) as { reason: string } | undefined;
		expect(tombstone?.reason).toBe("self-purge (not liked by owner)");
	});

	test("a cast upstream has confirmed gone is rebuilt from its backup", async () => {
		const outDir = mkdtempSync(join(tmpdir(), "farchiver-heal-out-"));
		backupMessage(fixtureOld.snap);
		await markCastsDeleted([fixtureOld.hashHex], "not found upstream");
		const healed = await selfHealFromBackups(outDir);
		expect(healed).toBe(1);
		const tombstone = (db as unknown as SqliteDatabase)
			.query("SELECT reason FROM deleted_casts WHERE hash = ?")
			.get(fixtureOld.hashHex) as { reason: string } | undefined;
		expect(tombstone?.reason).toBe("not found upstream");
	});
});

describe("purge CLI", () => {
	test("--live [N]: N is honored only when it is a real size", () => {
		expect(parseRunArgs([])).toEqual({ live: false });
		expect(parseRunArgs(["--live"])).toEqual({ live: true });
		expect(parseRunArgs(["--live", "3"])).toEqual({ live: true, batchN: 3 });
		expect(parseRunArgs(["--live", "--foo"])).toEqual({ live: true });
		// `--live 0` used to fall through to the default cap: up to
		// PURGE_MAX_BATCH real deletes behind an argument that asks for none
		expect(() => parseRunArgs(["--live", "0"])).toThrow("at least 1");
		expect(() => parseRunArgs(["--live", "2.5"])).toThrow("at least 1");
	});

	test("run is refused while another run holds the lock: EXIT_LOCK_BUSY, nothing written", async () => {
		const store = new MemoryStore();
		const other = await acquireRunLock(store);
		if (other === "busy") throw new Error("expected a free lock");
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		expect(await purgeCli(["run"], { store })).toBe(EXIT_LOCK_BUSY);
		quiet.mockRestore();
		expect((await store.list("")).keys).toEqual([LOCK_KEY]);
		await releaseRunLock(store, other);
	});

	test("run holds the lock for its whole duration, then releases it", async () => {
		const store = new MemoryStore();
		// purgeRun's first index read is its first read of the archive
		const lockSeen: boolean[] = [];
		const plainGet = store.get.bind(store);
		store.get = async (key: string) => {
			if (key === INDEX_KEY) lockSeen.push((await plainGet(LOCK_KEY)) !== null);
			return plainGet(key);
		};
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		expect(await purgeCli(["run"], { store })).toBe(0);
		quiet.mockRestore();
		expect(lockSeen.length).toBeGreaterThan(0);
		expect(lockSeen.every(Boolean)).toBe(true);
		expect(await runLockState(store)).toEqual({ fresh: false });
		expect(await getJSON(store, runStatusKey)).toMatchObject({
			running: false,
			lastLine: "purge: 0 deleted, 0 skipped, 0 failed",
		});
	});

	test("two purge runs at once: exactly one runs", async () => {
		const store = new MemoryStore();
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		const codes = await Promise.all([
			purgeCli(["run"], { store }),
			purgeCli(["run"], { store }),
		]);
		quiet.mockRestore();
		expect(codes.sort()).toEqual([0, EXIT_LOCK_BUSY]);
		expect(await runLockState(store)).toEqual({ fresh: false });
	});

	test("a bad --live size is refused before anything is locked: exit 1", async () => {
		const store = new MemoryStore();
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		expect(await purgeCli(["run", "--live", "0"], { store })).toBe(1);
		quiet.mockRestore();
		expect((await store.list("")).keys).toEqual([]);
	});

	test("unknown subcommand: usage, exit 1; none: usage, exit 0", async () => {
		const quiet = spyOn(console, "log").mockImplementation(() => {});
		expect(await purgeCli(["nope"])).toBe(1);
		expect(await purgeCli([])).toBe(0);
		quiet.mockRestore();
	});
	test("exit 1 when the run reports a failed gate or submit: done, but not clean", async () => {
		const rotten = await buildSignedSnapMessage({
			text: "rotten",
			ageDays: 30,
		});
		const store = new MemoryStore();
		// archived in the bucket, with a backup that cannot pass the gate
		await tagCasts(
			[makeCast({ hash: rotten.hashHex })],
			createStoreRunContext(store),
		);
		const entry = backupMessage(rotten.snap);
		writeFileSync(
			join(process.env.BACKUPS_DIR ?? "", entry.file),
			Buffer.from([1, 2, 3]),
		);
		snapchainMock.castsByFid = [rotten.snap];
		snapchainMock.castByIdResult = rotten.snap;

		const quiet = spyOn(console, "error").mockImplementation(() => {});
		expect(await purgeCli(["run"], { store })).toBe(1);
		quiet.mockRestore();
		expect(snapchainMock.submitCalls).toHaveLength(0);
		// … and the terminal status says so, not only the exit code
		expect(await getJSON(store, runStatusKey)).toMatchObject({
			running: false,
			error: expect.stringContaining("failed their gate or submit"),
		});
	});

	test("`backup` exits 1 when gates fail, 0 otherwise", async () => {
		snapchainMock.castsByFid = [];
		expect(await purgeCli(["backup"])).toBe(0);
		snapchainMock.castsByFid = [fixtureOld.snap];
		snapchainMock.castByIdResult = fixtureOld.snap;
		snapchainMock.registryThrows = true; // every gate fails: the signer cannot be verified
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		expect(await purgeCli(["backup"])).toBe(1);
		quiet.mockRestore();
	});

	test("deleteOne: not fetchable by id and not confirmed gone is an error, not a normal return", async () => {
		const gone = await buildSignedSnapMessage({
			text: "unfetchable",
			ageDays: 30,
		});
		snapchainMock.castByIdResult = null;
		neynarMock.existsUpstream = true; // the second source still has it
		await expect(
			deleteOne(gone.hashHex, createStoreRunContext(new MemoryStore())),
		).rejects.toThrow("not confirmed gone");
	});
});
