import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSignedSnapMessage } from "../test/purgeFixtures";

const backupDir = mkdtempSync(join(tmpdir(), "farchiver-backups-"));
process.env.BACKUPS_DIR = backupDir;

// Build the fixture BEFORE mocking, so the registered-key mock can match it.
const fixture = await buildSignedSnapMessage({
	text: "gate fixture",
	ageDays: 30,
});

/** The mocked registry's answer: the default lists the fixture's key as ADD, 0x-prefixed as the gateway writes it. */
const registry = { throws: false, events: null as unknown };
const addEvent = (
	key: string,
	eventType = "SIGNER_EVENT_TYPE_ADD",
	blockNumber = 1,
) => ({
	type: "EVENT_TYPE_SIGNER",
	blockNumber,
	signerEventBody: { key, keyType: 1, eventType },
});

mock.module("./snapchain", () => ({
	snapOnChainSigners: async () => {
		if (registry.throws) throw new Error("gateway down");
		return registry.events ?? [addEvent(fixture.signerHex)];
	},
	traverse: async () => [],
	getCastsByParent: async () => [],
	snapCastsByFid: async () => [],
	snapReactionsByFid: async () => [],
	snapCastById: async () => null,
	snapHasReaction: async () => false,
	snapSubmitMessage: async () => {},
}));

const { gateFromDisk } = await import("./verify");
const { backupMessage, readManifest } = await import("./backup");

const binPath = (hash: string): string =>
	join(backupDir, `${hash.replace(/^0x/, "")}.bin`);
const jsonPath = (hash: string): string =>
	join(backupDir, `${hash.replace(/^0x/, "")}.json`);

describe("gateFromDisk", () => {
	beforeEach(() => {
		// fresh copies of the fixture backup per test
		rmSync(backupDir, { recursive: true, force: true });
		process.env.BACKUPS_DIR = backupDir;
		registry.throws = false;
		registry.events = null;
	});

	test("passes a genuine signed fixture end-to-end", async () => {
		backupMessage(fixture.snap);
		const gate = await gateFromDisk(fixture.hashHex);
		expect(gate.ok).toBe(true);
		if (gate.ok) {
			expect(gate.level).toBe("hash+sig+signer");
			expect(gate.checks.files_exist).toBe(true);
			expect(gate.checks.json_reencodes_to_bin).toBe(true);
			expect(gate.checks.ed25519_signature).toBe(true);
			expect(gate.checks.fid_network_type).toBe(true);
			expect(gate.checks.sha256_matches_manifest).toBe(true);
			expect(gate.checks.signer_registered).toBe(true);
		}
	});

	test("fails closed when a backup byte flips (corruption)", async () => {
		backupMessage(fixture.snap);
		const bytes = readFileSync(binPath(fixture.hashHex));
		bytes[3] = (bytes[3] ?? 0) ^ 0xff;
		writeFileSync(binPath(fixture.hashHex), bytes);
		const gate = await gateFromDisk(fixture.hashHex);
		expect(gate.ok).toBe(false);
		if (!gate.ok) expect(gate.error).toContain("re-encoded MessageData");
	});

	test("fails closed on a corrupted signature", async () => {
		backupMessage(fixture.snap);
		const json = JSON.parse(readFileSync(jsonPath(fixture.hashHex), "utf-8"));
		json.signature = Buffer.from("corrupted signature bytes").toString(
			"base64",
		);
		writeFileSync(jsonPath(fixture.hashHex), JSON.stringify(json));
		const gate = await gateFromDisk(fixture.hashHex);
		expect(gate.ok).toBe(false);
		if (!gate.ok) expect(gate.error).toContain("ed25519");
	});

	test("fails closed when the backup is missing", async () => {
		const gate = await gateFromDisk(fixture.hashHex);
		expect(gate.ok).toBe(false);
		if (!gate.ok) expect(gate.error).toContain("no .bin/.json");
	});

	test("fails closed on manifest sha256 mismatch (bit-rot)", async () => {
		backupMessage(fixture.snap);
		backupMessage(fixture.snap);
		const manifestFile = join(backupDir, "manifest.jsonl");
		const lines = readFileSync(manifestFile, "utf-8")
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const entry = JSON.parse(line);
				if (entry.hash === fixture.hashHex) entry.data_sha256 = "0".repeat(64);
				return JSON.stringify(entry);
			});
		writeFileSync(manifestFile, `${lines.join("\n")}\n`);
		const gate = await gateFromDisk(fixture.hashHex);
		expect(gate.ok).toBe(false);
		if (!gate.ok) expect(gate.error).toContain("sha256");
	});

	test("manifest records the fixture and verified flags are writable", async () => {
		backupMessage(fixture.snap);
		const entries = readManifest().filter((e) => e.hash === fixture.hashHex);
		expect(entries.length).toBe(1);
		expect(existsSync(binPath(fixture.hashHex))).toBe(true);
	});
	test("accepts the signer key in either spelling — the registry's 0x-prefixed one and bare", async () => {
		backupMessage(fixture.snap);
		expect((await gateFromDisk(fixture.hashHex)).ok).toBe(true); // 0x-prefixed
		registry.events = [addEvent(fixture.signerHex.replace(/^0x/, ""))];
		const bare = await gateFromDisk(fixture.hashHex);
		expect(bare.ok).toBe(true);
		if (bare.ok) expect(bare.level).toBe("hash+sig+signer");
	});

	test("fails closed when the signer registry is unreachable", async () => {
		backupMessage(fixture.snap);
		registry.throws = true;
		const gate = await gateFromDisk(fixture.hashHex);
		// it used to pass at hash+sig ("degraded"), without a word
		expect(gate.ok).toBe(false);
		expect(gate.checks.signer_registered).toBeNull();
		expect(gate.error).toContain("signer registry unreachable");
	});

	test("fails closed on a registry body that is not a list of events", async () => {
		backupMessage(fixture.snap);
		for (const body of [{}, { oops: true }]) {
			registry.events = body;
			const gate = await gateFromDisk(fixture.hashHex);
			expect(gate.ok).toBe(false);
			expect(gate.error).toContain("signer registry unreachable");
		}
	});

	test("the latest event is the highest block, not the last list entry", async () => {
		backupMessage(fixture.snap);
		const key = fixture.signerHex;
		const ADD = "SIGNER_EVENT_TYPE_ADD";
		const REMOVE = "SIGNER_EVENT_TYPE_REMOVE";
		// the registry lists newest first: re-added at block 10, removed at 5
		registry.events = [addEvent(key, ADD, 10), addEvent(key, REMOVE, 5)];
		expect((await gateFromDisk(fixture.hashHex)).ok).toBe(true);
		// removed at block 10, added at 5: the key is revoked
		registry.events = [addEvent(key, REMOVE, 10), addEvent(key, ADD, 5)];
		const revoked = await gateFromDisk(fixture.hashHex);
		expect(revoked.ok).toBe(false);
		expect(revoked.error).toContain("not registered");
	});

	test("fails closed on another account's cast, signed by a key the registry lists", async () => {
		// Built for fid 42 and genuinely signed by 42's key. The registry mock
		// lists that key, so signature and registration both hold: only the
		// fid check stands between this backup and a live delete.
		const foreign = await buildSignedSnapMessage({
			text: "someone else's cast",
			ageDays: 30,
			fid: 42,
		});
		registry.events = [addEvent(foreign.signerHex)];
		backupMessage(foreign.snap);
		const gate = await gateFromDisk(foreign.hashHex);
		expect(gate.ok).toBe(false);
		expect(gate.error).toContain("fid 42");
	});

	test("fails closed when the backup's own hash is not the hash gated", async () => {
		backupMessage(fixture.snap);
		const json = JSON.parse(readFileSync(jsonPath(fixture.hashHex), "utf-8"));
		json.hash = `0x${"ab".repeat(20)}`; // the payload claims to be another cast
		writeFileSync(jsonPath(fixture.hashHex), JSON.stringify(json));
		const gate = await gateFromDisk(fixture.hashHex);
		expect(gate.ok).toBe(false);
		expect(gate.error).toContain("another cast");
	});
});
