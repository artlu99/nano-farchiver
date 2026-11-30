import type { Database as SqliteDatabase } from "bun:sqlite";
import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519, hexStringToBytes } from "@farcaster/core";
import type { SnapMessage } from "../lib/snapchain";
import { checkpointMatchesManifest } from "../lib/verify";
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
	/** signer keys the mocked registry reports as registered (per-test fixtures) */
	extraSigners: [] as string[],
	submitCalls: [] as { tombstonePresentAtSubmit: boolean | null }[],
	submitHash: null as string | null,
};

const addEvent = (key: string) => ({
	type: "EVENT_TYPE_SIGNER",
	blockNumber: 1,
	signerEventBody: { key, keyType: 1, eventType: "SIGNER_EVENT_TYPE_ADD" },
});

mock.module("../lib/snapchain", () => ({
	snapCastsByFid: async () => snapchainMock.castsByFid,
	snapReactionsByFid: async () => snapchainMock.reactions,
	snapCastById: async () => snapchainMock.castByIdResult,
	snapHasReaction: async () => snapchainMock.hasReaction,
	snapOnChainSigners: async () => [
		addEvent(fixtureOld.signerHex),
		addEvent(fixtureLiked.signerHex),
		addEvent(fixtureYoung.signerHex),
		addEvent(await doctorPubkey()),
	],
	snapSubmitMessage: async () => {
		let tombstonePresentAtSubmit: boolean | null = null;
		if (snapchainMock.submitHash && db) {
			const row = db
				.query("SELECT 1 as one FROM deleted_casts WHERE hash = ?")
				.get(snapchainMock.submitHash);
			tombstonePresentAtSubmit = !!row;
		}
		snapchainMock.submitCalls.push({ tombstonePresentAtSubmit });
	},
	traverse: async () => [],
	getCastsByParent: async () => [],
}));

const neynarMock = { existsUpstream: null as boolean | null };

// Order of side-effecting upstream calls — proves what ran before what.
const seq: string[] = [];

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
	snapCastById: async () => snapchainMock.castByIdResult,
	snapHasReaction: async () => snapchainMock.hasReaction,
	// [] ⇒ signer doctor FAILS ("signer key not registered to this fid")
	snapOnChainSigners: async () => {
		seq.push("doctor");
		if (!snapchainMock.doctorOk) return [];
		return [
			...snapchainMock.extraSigners.map((key) => addEvent(key)),
			addEvent(fixtureOld.signerHex),
			addEvent(fixtureLiked.signerHex),
			addEvent(fixtureYoung.signerHex),
			addEvent(await doctorPubkey()),
		];
	},
	snapSubmitMessage: async () => {
		seq.push("submit");
		let tombstonePresentAtSubmit: boolean | null = null;
		if (snapchainMock.submitHash && db) {
			const row = db
				.query("SELECT 1 as one FROM deleted_casts WHERE hash = ?")
				.get(snapchainMock.submitHash);
			tombstonePresentAtSubmit = !!row;
		}
		snapchainMock.submitCalls.push({ tombstonePresentAtSubmit });
	},
	traverse: async () => [],
	getCastsByParent: async () => [],
}));

const dbModule = await import("../lib/db");
db = dbModule.getDb();
const {
	applyResumeRules,
	computeCandidates,
	parseRunArgs,
	purgeCli,
	purgeRun,
	refreshSelfReactions,
	signerDoctor,
} = await import("./purge");
const { EXIT_LOCK_BUSY } = await import("../lib/lockedCommand");
const { acquireRunLock, LOCK_KEY, releaseRunLock } = await import(
	"../lib/runLock"
);
const { getJSON, INDEX_KEY, runStatusKey } = await import("../store/indexModel");
const { backupMessage, readBackupFiles, selfHealFromBackups } = await import(
	"../lib/backup"
);
const { markCastsDeleted } = await import("./read");
const { MemoryStore } = await import("../store/memory");
const { createStoreRunContext } = await import("../ctx");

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
	snapchainMock.extraSigners = [];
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
		await markCastsDeleted([fixtureLiked.hashHex], "self-purge (not liked by owner)");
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
		await markCastsDeleted([fixtureLiked.hashHex], "self-purge (not liked by owner)");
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
		await markCastsDeleted([fixtureOld.hashHex], "self-purge (not liked by owner)");
		const { finished } = await applyResumeRules(
			[fixtureOld.snap],
			{ likes: new Set(), recasts: new Set() },
			false,
		);
		expect(finished).toBe(0);
		expect(snapchainMock.submitCalls.length).toBe(0);
	});

	test("finish (live): tombstoned + live + unliked ⇒ re-submitted", async () => {
		await markCastsDeleted([fixtureOld.hashHex], "self-purge (not liked by owner)");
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
		const rotten = await buildSignedSnapMessage({ text: "rotten", ageDays: 30 });
		await markCastsDeleted([rotten.hashHex], "self-purge (not liked by owner)");
		const entry = backupMessage(rotten.snap);
		// bit-rot: the stored bytes no longer match the stored JSON
		writeFileSync(join(process.env.BACKUPS_DIR ?? "", entry.file), Buffer.from([1, 2, 3]));
		const { finished } = await applyResumeRules(
			[rotten.snap],
			{ likes: new Set(), recasts: new Set() },
			true,
		);
		expect(finished).toBe(0);
		expect(snapchainMock.submitCalls.length).toBe(0);
	});

	test("finish (live): the CURRENT age policy applies to a re-submit", async () => {
		const tenDays = await buildSignedSnapMessage({ text: "ten days", ageDays: 10 });
		await markCastsDeleted([tenDays.hashHex], "self-purge (not liked by owner)");
		backupMessage(tenDays.snap);
		const reactions = { likes: new Set<string>(), recasts: new Set<string>() };
		// policy raised since the delete was first submitted
		const ctx = createStoreRunContext(new MemoryStore());
		await ctx.data.setSetting("purge_min_age_days:3319217", "30");
		const { finished } = await applyResumeRules([tenDays.snap], reactions, true, ctx);
		expect(finished).toBe(0);
		expect(snapchainMock.submitCalls.length).toBe(0);
	});

	test("finish (live): a like that appeared after the snapshot blocks the re-submit", async () => {
		await markCastsDeleted([fixtureOld.hashHex], "self-purge (not liked by owner)");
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
		await markCastsDeleted([fixtureOld.hashHex], "self-purge (not liked by owner)");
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
		const tenDays = await buildSignedSnapMessage({ text: "ten days", ageDays: 10 });
		const ctx = createStoreRunContext(new MemoryStore());
		const reactions = { likes: new Set<string>(), recasts: new Set<string>() };
		// env fallback: 7 days → eligible
		expect((await computeCandidates([tenDays.snap], reactions, ctx)).candidates).toHaveLength(1);
		// the bucket's settings row says 30 → not eligible (used to be read from SQLite instead)
		await ctx.data.setSetting("purge_min_age_days:3319217", "30");
		expect((await computeCandidates([tenDays.snap], reactions, ctx)).candidates).toHaveLength(0);
	});
});

describe("signerDoctor", () => {
	test("accepts a key whose latest registry event is ADD", async () => {
		const doctor = await signerDoctor();
		expect(doctor.ok).toBe(true);
		expect(doctor.pubkey).toBe(await doctorPubkey());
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
		const result = await purgeRun({ live: true });
		expect(result.skipped).toBe(1);
		expect(result.deleted).toBe(0);
		expect(snapchainMock.submitCalls.length).toBe(0);
		const row = (db as unknown as SqliteDatabase)
			.query("SELECT 1 as one FROM deleted_casts WHERE hash = ?")
			.get(fixtureOld.hashHex);
		expect(row).toBeFalsy();
	});

	test("live: nothing is submitted — a pending resume delete included — when a precondition fails", async () => {
		// a delete submitted on an earlier run that hasn't landed yet
		await markCastsDeleted([fixtureOld.hashHex], "self-purge (not liked by owner)");
		backupMessage(fixtureOld.snap);
		seedArchivedRow(fixtureOld);
		snapchainMock.castsByFid = [fixtureOld.snap];
		snapchainMock.doctorOk = false; // the precondition that must gate EVERY submit

		await expect(purgeRun({ live: true })).rejects.toThrow("signer doctor failed");
		expect(seq).toContain("doctor");
		expect(seq).not.toContain("submit");
	});

	test("live: the signer doctor runs before the resume re-submit", async () => {
		process.env.PURGE_REQUIRE_CHECKPOINT = "0";
		process.env.PURGE_DELAY_MS = "0";
		await markCastsDeleted([fixtureOld.hashHex], "self-purge (not liked by owner)");
		backupMessage(fixtureOld.snap);
		seedArchivedRow(fixtureOld);
		snapchainMock.castsByFid = [fixtureOld.snap];
		snapchainMock.submitHash = fixtureOld.hashHex;

		await purgeRun({ live: true });
		expect(seq.indexOf("doctor")).toBeGreaterThanOrEqual(0);
		expect(seq.indexOf("doctor")).toBeLessThan(seq.indexOf("submit"));
		expect(snapchainMock.submitCalls).toHaveLength(1);
		expect(snapchainMock.submitCalls[0]?.tombstonePresentAtSubmit).toBe(true);
	});

	test("live: the checkpoint covers the backup this run creates before anything is deleted", async () => {
		process.env.PURGE_REQUIRE_CHECKPOINT = "0";
		process.env.PURGE_DELAY_MS = "0";
		const fresh = await buildSignedSnapMessage({ text: "not backed up yet", ageDays: 30 });
		snapchainMock.extraSigners = [fresh.signerHex]; // registered ⇒ its fresh backup passes the gate
		seedArchivedRow(fresh);
		snapchainMock.castsByFid = [fresh.snap];
		snapchainMock.castByIdResult = fresh.snap;
		snapchainMock.submitHash = fresh.hashHex;
		expect(readBackupFiles(fresh.hashHex)).toBeNull();

		const result = await purgeRun({ live: true });
		expect(result.deleted).toBe(1);
		// the backup was written BEFORE the checkpoint, so the checkpoint's
		// manifest sha still matches after the run (it used to be taken first,
		// leaving in-loop backups offsite-less when their cast was deleted)
		expect(checkpointMatchesManifest().ok).toBe(true);
	});
});

describe("preflight: listed-but-unfound hashes", () => {
	const phantom = async (): Promise<SignedFixture> => {
		const fixture = await buildSignedSnapMessage({ text: "phantom", ageDays: 30 });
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
				await expect(purgeRun({ live: false, ctx })).rejects.toThrow("preflight");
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
		expect(await ctx.data.isDeleted((snapchainMock.castsByFid[0] as SnapMessage).hash)).toBe(false);

		neynarMock.existsUpstream = true; // the second source has it ⇒ real drift
		await expect(purgeRun({ live: true, ctx })).rejects.toThrow("preflight");
		expect(await ctx.data.isDeleted((snapchainMock.castsByFid[0] as SnapMessage).hash)).toBe(false);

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
		await markCastsDeleted([fixtureOld.hashHex], "self-purge (not liked by owner)");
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
		expect(await store.get(LOCK_KEY)).toBeNull();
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
		expect(await store.get(LOCK_KEY)).toBeNull();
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
});
