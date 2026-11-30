import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreRunContext, type RunContext } from "../ctx";
import { markCastsDeleted } from "../jobs/read";
import { castKey, loadIndex, userKey, putJSON } from "../store/indexModel";
import { MemoryStore } from "../store/memory";
import type { PutOptions, PutResult } from "../store/types";
import { buildSignedSnapMessage } from "../test/purgeFixtures";
import {
	backupMessage,
	publishManifest,
	readManifest,
	recordVerification,
	selfHealFromBackups,
	updateManifestEntry,
} from "./backup";
import "./db"; // real module; BACKUPS_DIR is read per call

let backupDir: string;
let outDir: string;

beforeEach(() => {
	backupDir = mkdtempSync(join(tmpdir(), "sm-backup-test-"));
	outDir = mkdtempSync(join(tmpdir(), "sm-backup-out-"));
	process.env.BACKUPS_DIR = backupDir;
});

describe("manifest verification flags", () => {
	test("recordVerification persists to disk and leaves other lines byte-identical", async () => {
		const a = await buildSignedSnapMessage({ text: "a" });
		const b = await buildSignedSnapMessage({ text: "b" });
		backupMessage(a.snap);
		backupMessage(b.snap);
		const before = readFileSync(join(backupDir, "manifest.jsonl"), "utf-8");
		const [lineA, lineB] = before.trimEnd().split("\n");

		recordVerification(b.hashHex, {
			hash: true,
			sig: true,
			signer_registered: true,
		});

		const after = readManifest();
		expect(after.find((e) => e.hash === b.hashHex)?.verified).toEqual({
			hash: true,
			sig: true,
			signer_registered: true,
		});
		expect(after.find((e) => e.hash === a.hashHex)?.verified).toEqual({
			hash: false,
			sig: false,
			signer_registered: false,
		});
		const lines = readFileSync(join(backupDir, "manifest.jsonl"), "utf-8")
			.trimEnd()
			.split("\n");
		expect(lines[0]).toBe(lineA); // untouched line: same bytes
		expect(lines[1]).not.toBe(lineB);
	});

	test("updateManifestEntry only touches the last entry for a hash", async () => {
		const a = await buildSignedSnapMessage({ text: "a" });
		backupMessage(a.snap);
		updateManifestEntry(a.hashHex, { text_preview: "patched" });
		updateManifestEntry("0xunknown", { text_preview: "nope" }); // absent: no-op
		expect(readManifest()).toHaveLength(1);
		expect(readManifest()[0]?.text_preview).toBe("patched");
	});
});

describe("publishManifest", () => {
	const keys = [
		"S3_ENDPOINT",
		"S3_BUCKET",
		"S3_REGION",
		"S3_ACCESS_KEY_ID",
		"S3_SECRET_ACCESS_KEY",
	] as const;
	const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
	afterEach(() => {
		for (const key of keys) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	test("is a no-op without bucket config", async () => {
		delete process.env.S3_ENDPOINT;
		expect(await publishManifest()).toBe(false);
	});

	test("PUTs the manifest to backups/manifest.jsonl", async () => {
		const puts: { key: string; body: string }[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (req) => {
				puts.push({
					key: new URL(req.url).pathname.replace(/^\/bkt\//, ""),
					body: await req.text(),
				});
				return new Response(null, { headers: { etag: '"e1"' } });
			},
		});
		process.env.S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
		process.env.S3_BUCKET = "bkt";
		process.env.S3_ACCESS_KEY_ID = "k";
		process.env.S3_SECRET_ACCESS_KEY = "s";
		try {
			const a = await buildSignedSnapMessage({ text: "a" });
			backupMessage(a.snap);
			expect(await publishManifest()).toBe(true);
			expect(puts).toHaveLength(1);
			expect(puts[0]?.key).toBe("backups/manifest.jsonl");
			expect(puts[0]?.body).toContain(a.hashHex);
		} finally {
			server.stop(true);
		}
	});
});

describe("selfHealFromBackups — what may be tombstoned", () => {
	let store: MemoryStore;
	let ctx: RunContext;
	const realFetch = globalThis.fetch;

	beforeEach(async () => {
		// Upstream is DOWN for this suite. (Guards the network too: depending
		// on which neynar module instance this file gets, getCasts is either
		// the real one — which must not reach the live API — or a leaky mock.)
		globalThis.fetch = (async () => {
			throw new Error("simulated upstream outage");
		}) as unknown as typeof fetch;
		store = new MemoryStore();
		ctx = createStoreRunContext(store);
		await putJSON(store, userKey(3319217), {
			fid: 3319217,
			username: "artlu",
			displayName: null,
			avatar: null,
			bio: null,
		});
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	const quiet = async (fn: () => Promise<unknown>): Promise<void> => {
		const error = console.error;
		const log = console.log;
		console.error = () => {};
		console.log = () => {};
		try {
			await fn();
		} finally {
			console.error = error;
			console.log = log;
		}
	};

	test("a purged cast missing from the archive is rebuilt, tombstone reason kept", async () => {
		const gone = await buildSignedSnapMessage({ text: "purged", ageDays: 30 });
		backupMessage(gone.snap);
		await markCastsDeleted(
			[gone.hashHex],
			"self-purge (not liked by owner)",
			1000,
			ctx,
		);
		expect(await ctx.data.getCastData(gone.hashHex)).toBeUndefined();

		let healed = 0;
		await quiet(async () => {
			healed = await selfHealFromBackups(outDir, ctx);
		});
		expect(healed).toBe(1);
		expect(await ctx.data.getCastData(gone.hashHex)).toBeDefined();
		// the ledger keeps the original reason (the web's self_purged stat reads it)
		expect((await ctx.data.listDeleted())[0]?.reason).toBe(
			"self-purge (not liked by owner)",
		);
	});

	test("a fetch that confirmed nothing leaves a live cast untouched (no tombstone)", async () => {
		const live = await buildSignedSnapMessage({ text: "live", ageDays: 30 });
		backupMessage(live.snap);
		// getCasts returns without the cast and without tombstoning it —
		// the shape of a timeout / upstream error
		let healed = 0;
		await quiet(async () => {
			healed = await selfHealFromBackups(outDir, ctx);
		});
		expect(healed).toBe(0);
		expect(await ctx.data.hasCast(live.hashHex)).toBe(false);
		expect(await ctx.data.isDeleted(live.hashHex)).toBe(false);
		expect((await loadIndex(store))?.index.deleted ?? {}).toEqual({});
	});

	test("one failing entry doesn't abort the rest", async () => {
		class FlakyStore extends MemoryStore {
			failKey: string | undefined;
			override async put(
				key: string,
				data: Uint8Array | string,
				options?: PutOptions,
			): Promise<PutResult> {
				if (key === this.failKey) throw new Error("S3 PUT: HTTP 503");
				return super.put(key, data, options);
			}
		}
		const good = await buildSignedSnapMessage({ text: "good", ageDays: 30 });
		const bad = await buildSignedSnapMessage({ text: "bad", ageDays: 30 });
		const flaky = new FlakyStore();
		flaky.failKey = castKey(bad.hashHex);
		const flakyCtx = createStoreRunContext(flaky);
		await putJSON(flaky, userKey(3319217), {
			fid: 3319217,
			username: "artlu",
			displayName: null,
			avatar: null,
			bio: null,
		});
		for (const fixture of [good, bad]) {
			backupMessage(fixture.snap);
			await markCastsDeleted(
				[fixture.hashHex],
				"self-purge (not liked by owner)",
				1000,
				flakyCtx,
			);
		}
		let healed = 0;
		await quiet(async () => {
			healed = await selfHealFromBackups(outDir, flakyCtx);
		});
		expect(healed).toBe(1);
		expect(await flakyCtx.data.getCastData(good.hashHex)).toBeDefined();
		expect(await flakyCtx.data.getCastData(bad.hashHex)).toBeUndefined();
	});
});
