import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreRunContext, type RunContext } from "../ctx";
import { markCastsDeleted, tagCasts } from "../jobs/read";
import { normalizeHash } from "../lib/helpers";
import { castKey, loadIndex, putJSON, userKey } from "../store/indexModel";
import { MemoryStore } from "../store/memory";
import type { PutOptions, PutResult } from "../store/types";
import { makeCast } from "../test/fixtures";
import { buildSignedSnapMessage } from "../test/purgeFixtures";
import {
	backupMessage,
	checkpoint,
	type ManifestEntry,
	publishManifest,
	readManifest,
	recordVerification,
	selfHealFromBackups,
	updateManifestEntry,
	withManifestLock,
} from "./backup";
import "./db"; // real module; BACKUPS_DIR is read per call

let backupDir: string;
let outDir: string;

const remove = (path: string | undefined): void => {
	if (path !== undefined) rmSync(path, { recursive: true, force: true });
};

beforeEach(() => {
	backupDir = mkdtempSync(join(tmpdir(), "sm-backup-test-"));
	outDir = mkdtempSync(join(tmpdir(), "sm-backup-out-"));
	process.env.BACKUPS_DIR = backupDir;
});

// Each test gets fresh dirs (above); none of them has to remember to clean up.
afterEach(() => {
	remove(backupDir);
	remove(outDir);
});

const manifestFile = (): string => join(backupDir, "manifest.jsonl");
const lockFile = (): string => join(backupDir, "manifest.jsonl.lock");
const linesOf = (text: string): string[] => text.trimEnd().split("\n");
/** What a writer may have around only while it runs: the lock, the temp file. */
const scratchLeft = (): string[] =>
	readdirSync(backupDir).filter((name) => /\.(lock|tmp)$/.test(name));

const PASSED: ManifestEntry["verified"] = {
	hash: true,
	sig: true,
	signer_registered: true,
};
const FAILED: ManifestEntry["verified"] = {
	hash: false,
	sig: false,
	signer_registered: false,
};

/** The Error `fn` throws — and a failure of its own if it throws nothing. */
const thrown = (fn: () => unknown): Error => {
	try {
		fn();
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
	throw new Error("expected it to throw, it did not");
};

const until = async (
	condition: () => boolean,
	what: string,
	ms = 10_000,
): Promise<void> => {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for ${what}`);
		}
		await Bun.sleep(2);
	}
};

interface ChildResult {
	code: number;
	out: string;
	err: string;
}

/** A spawned child: settles with its result; killable only while it runs. */
interface Child {
	done: Promise<ChildResult>;
	kill: () => void;
}

/**
 * A real other bun process. It resolves with the exit code and both output
 * streams, and can still be killed while it runs — never after it has exited
 * (the pid may be anyone's by then).
 */
const spawnChild = (
	args: string[],
	cwd: string,
	env: Record<string, string | undefined> = process.env,
): Child => {
	const proc = Bun.spawn({
		cmd: [process.execPath, ...args],
		cwd,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	// Drain both pipes while it runs: a full one would block the child.
	const out = new Response(proc.stdout).text();
	const err = new Response(proc.stderr).text();
	let exited = false;
	const done = (async (): Promise<ChildResult> => {
		const code = await proc.exited;
		exited = true;
		return { code, out: await out, err: await err };
	})();
	return {
		done,
		kill: () => {
			if (!exited) proc.kill();
		},
	};
};

/** Child-process source, written indented for readability and run plain. */
const tidy = (source: string): string =>
	source
		.trim()
		.split("\n")
		.map((line) => line.trimStart())
		.join("\n");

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

describe("manifest rewrite", () => {
	test("recording a result that did not change leaves the file alone: same bytes, same mtime", async () => {
		const a = await buildSignedSnapMessage({ text: "a" });
		backupMessage(a.snap);

		recordVerification(a.hashHex, PASSED); // false → true: a real change
		// Park the mtime in the past: whatever writes the file moves it to now,
		// whatever the filesystem's timestamp resolution.
		const past = new Date("2020-01-01T00:00:00Z");
		utimesSync(manifestFile(), past, past);
		const before = readFileSync(manifestFile());

		recordVerification(a.hashHex, PASSED);

		expect(readFileSync(manifestFile())).toEqual(before);
		expect(statSync(manifestFile()).mtimeMs).toBe(past.getTime());
		expect(scratchLeft()).toEqual([]);
	});

	test("a real update replaces the file atomically: other lines byte-identical, mode kept, nothing left behind", async () => {
		const a = await buildSignedSnapMessage({ text: "a" });
		const b = await buildSignedSnapMessage({ text: "b" });
		const c = await buildSignedSnapMessage({ text: "c" });
		backupMessage(a.snap);
		backupMessage(b.snap);
		backupMessage(c.snap);
		// Not a mode a fresh file gets: a replacement that forgets to carry it
		// over shows, whatever the umask.
		const mode = (statSync(manifestFile()).mode & 0o777) ^ 0o040;
		chmodSync(manifestFile(), mode);
		const before = readFileSync(manifestFile(), "utf-8");
		const [lineA, , lineC] = linesOf(before);

		// A reader that had the manifest open keeps reading the old content
		// through the update: the old file is replaced, never truncated and
		// rewritten through — which is what let a reader catch it empty or
		// half-written.
		const reader = openSync(manifestFile(), "r");
		try {
			recordVerification(b.hashHex, PASSED);
			const held = Buffer.alloc(Buffer.byteLength(before));
			readSync(reader, held, 0, held.length, 0);
			expect(held.toString("utf-8")).toBe(before);
		} finally {
			closeSync(reader);
		}

		const after = readFileSync(manifestFile(), "utf-8");
		const [patchedA, patchedB, patchedC] = linesOf(after);
		expect(after.endsWith("\n")).toBe(true);
		expect(linesOf(after)).toHaveLength(3);
		expect(patchedA).toBe(lineA);
		expect(patchedC).toBe(lineC);
		expect(
			patchedB && (JSON.parse(patchedB) as ManifestEntry).verified,
		).toEqual(PASSED);
		expect(statSync(manifestFile()).mode & 0o777).toBe(mode);
		expect(scratchLeft()).toEqual([]);
	});
});

describe("manifest lock", () => {
	test("a lock another process holds: both mutations give up with a clear error and leave the lock alone", async () => {
		const a = await buildSignedSnapMessage({ text: "a" });
		const fresh = await buildSignedSnapMessage({ text: "fresh" });
		backupMessage(a.snap);
		const before = readFileSync(manifestFile());
		// Taken just now: its holder is alive and mid-write.
		const held = `${process.pid + 1} another-process`;
		writeFileSync(lockFile(), held);

		const started = Date.now();
		const rewrite = thrown(() =>
			updateManifestEntry(a.hashHex, { verified: PASSED }, 60),
		);
		const append = thrown(() => backupMessage(fresh.snap, 60));
		const waited = Date.now() - started;

		// Each waited its injected 60 ms — not the 10 s default.
		expect(waited).toBeGreaterThanOrEqual(120);
		expect(waited).toBeLessThan(5_000);
		for (const error of [rewrite, append]) {
			expect(error.message).toContain("another process holds");
			expect(error.message).toContain(lockFile());
			expect(error.message).toContain("60 ms");
		}
		// Neither wrote anything, and neither removed a lock that is not its own.
		expect(readFileSync(manifestFile())).toEqual(before);
		expect(readFileSync(lockFile(), "utf-8")).toBe(held);
	});

	test("a stale lock — its holder crashed — is taken over: the mutation proceeds and no lock remains", async () => {
		const a = await buildSignedSnapMessage({ text: "a" });
		backupMessage(a.snap);
		const fresh = await buildSignedSnapMessage({ text: "fresh" });
		const twoMinutesAgo = new Date(Date.now() - 2 * 60_000);
		const plantStaleLock = (): void => {
			writeFileSync(lockFile(), "4242 crashed");
			utimesSync(lockFile(), twoMinutesAgo, twoMinutesAgo);
		};

		// A short wait each: a takeover that does not happen says so at once
		// instead of sitting out the default 10 s.
		plantStaleLock();
		updateManifestEntry(a.hashHex, { verified: PASSED }, 60);
		plantStaleLock();
		backupMessage(fresh.snap, 60);

		expect(readManifest().map((entry) => entry.verified)).toEqual([
			PASSED,
			FAILED,
		]);
		expect(scratchLeft()).toEqual([]);
	});

	test("nothing to rewrite when there is no manifest: no directory, no lock file", () => {
		const missing = join(backupDir, "not-yet");
		process.env.BACKUPS_DIR = missing;

		expect(() =>
			updateManifestEntry("0xabc", { text_preview: "x" }),
		).not.toThrow();

		// The old code touched nothing here; taking a lock anyway would.
		expect(existsSync(missing)).toBe(false);
	});

	test("a lock a live process releases is waited for, not failed on", async () => {
		const a = await buildSignedSnapMessage({ text: "a" });
		backupMessage(a.snap);
		// Another process: takes the lock, holds it a moment, lets go.
		const dir = mkdtempSync(join(tmpdir(), "sm-backup-lock-"));
		const holderModule = JSON.stringify(join(import.meta.dir, "backup.ts"));
		writeFileSync(
			join(dir, "holder.ts"),
			tidy(`
				import { withManifestLock } from ${holderModule};

				withManifestLock(() => Bun.sleepSync(150), 5000);
			`),
		);
		const holder = spawnChild([join(dir, "holder.ts")], dir);
		try {
			await until(
				() => existsSync(lockFile()),
				"the other process to take the lock",
				3_000,
			);
			const started = Date.now();
			recordVerification(a.hashHex, PASSED);
			const waited = Date.now() - started;

			// It sat out most of the other process's 150 ms hold, then ran.
			expect(waited).toBeGreaterThanOrEqual(100);
			expect(waited).toBeLessThan(5_000);
			expect(readManifest().map((entry) => entry.verified)).toEqual([PASSED]);
			expect((await holder.done).code).toBe(0);
			expect(scratchLeft()).toEqual([]);
		} finally {
			holder.kill();
			remove(dir);
		}
	});

	test("the lock is held only for the critical section — and is not re-entrant", () => {
		expect(
			thrown(() =>
				withManifestLock(() => {
					throw new Error("boom");
				}, 0),
			).message,
		).toBe("boom");
		expect(existsSync(lockFile())).toBe(false); // released on the way out

		withManifestLock(() => {
			// Nested: our own caller holds the lock, and nothing can release
			// it while we sit here waiting for it.
			expect(
				thrown(() => withManifestLock(() => "inner", 30)).message,
			).toContain("another process holds the manifest lock");
		}, 0);
		expect(existsSync(lockFile())).toBe(false);
	});

	test("a lock that was taken over while held is no longer ours to remove", () => {
		const said: string[] = [];
		const error = console.error;
		console.error = (text: string) => {
			said.push(text);
		};
		try {
			withManifestLock(() => {
				// A waiter judged this lock stale (its holder was frozen
				// mid-write) and replaced it with its own.
				rmSync(lockFile(), { force: true });
				writeFileSync(lockFile(), "4242 the-taker");
			}, 0);
		} finally {
			console.error = error;
		}

		expect(readFileSync(lockFile(), "utf-8")).toBe("4242 the-taker");
		expect(said.filter((text) => text.includes("taken over"))).toHaveLength(1);
	});
});

describe("two processes on one manifest", () => {
	// The defect's own scenario, with two real processes: `purge run` appends
	// while `backup:all` / `backup:verify` rewrite, with no lock in common.
	// Each script imports this file's neighbour backup.ts by absolute path and
	// runs in a temp dir as cwd — nothing there loads a .env or a db.
	const backupModule = JSON.stringify(join(import.meta.dir, "backup.ts"));
	const fixturesModule = JSON.stringify(
		join(import.meta.dir, "..", "test", "purgeFixtures.ts"),
	);
	// One pair of processes, racing once per round: starting bun and loading
	// @farcaster/core costs far more than a race, so re-spawning per round
	// would triple the test's time for nothing.
	const appenderScript = tidy(`
		import { existsSync, writeFileSync } from "node:fs";
		import { backupMessage } from ${backupModule};
		import { buildSignedSnapMessage } from ${fixturesModule};

		const [dir, rounds, count] = process.argv.slice(2);
		for (let round = 1; round <= Number(rounds); round++) {
			process.env.BACKUPS_DIR = dir + "/backups-" + round;
			// Both racers start together, or they may never overlap at all.
			writeFileSync(dir + "/appender.ready." + round, "");
			for (let waited = 0; !existsSync(dir + "/start." + round); waited++) {
				if (waited > 10_000) process.exit(3);
				Bun.sleepSync(1);
			}
			for (let i = 0; i < Number(count); i++) {
				const { hashHex, snap } = await buildSignedSnapMessage({ text: "appended " + i });
				backupMessage(snap);
				writeFileSync(dir + "/appended." + round, hashHex + "\\n", { flag: "a" });
			}
			writeFileSync(dir + "/appender.done." + round, "");
		}
	`);
	const rewriterScript = tidy(`
		import { existsSync, readFileSync, writeFileSync } from "node:fs";
		import { recordVerification } from ${backupModule};

		const [dir, rounds] = process.argv.slice(2);
		for (let round = 1; round <= Number(rounds); round++) {
			process.env.BACKUPS_DIR = dir + "/backups-" + round;
			writeFileSync(dir + "/rewriter.ready." + round, "");
			for (let waited = 0; !existsSync(dir + "/start." + round); waited++) {
				if (waited > 10_000) process.exit(3);
				Bun.sleepSync(1);
			}
			const hashes = readFileSync(dir + "/seeds." + round, "utf-8").split(",");
			// The result flips every time: recording an unchanged result must
			// not touch the file, so the same flags twice would never rewrite.
			for (let flip = 0; flip < 200_000; flip++) {
				if (existsSync(dir + "/appender.done." + round)) break;
				const on = flip % 2 === 0;
				for (const hash of hashes) {
					recordVerification(hash, { hash: on, sig: on, signer_registered: on });
				}
			}
			writeFileSync(dir + "/rewriter.done." + round, "");
		}
	`);

	/** Wait for `condition` — unless a racer dies first, which says why. */
	const awaitRacers = async (
		condition: () => boolean,
		what: string,
		racers: [string, Child][],
	): Promise<void> => {
		const deaths = racers.map(([name, racer]) =>
			racer.done.then((result) => {
				throw new Error(
					`${name} exited ${result.code} before ${what}: ${(result.err || result.out).slice(0, 600)}`,
				);
			}),
		);
		try {
			await Promise.race([until(condition, what, 20_000), ...deaths]);
		} finally {
			// A racer that dies later is reported by the step it dies in.
			for (const death of deaths) death.catch(() => {});
		}
	};

	test("appends and rewrites at the same time lose no line and leave nothing behind", async () => {
		const n = 8;
		const rounds = 3;
		const runDir = mkdtempSync(join(tmpdir(), "sm-backup-race-"));
		const appenderPath = join(runDir, "appender.ts");
		const rewriterPath = join(runDir, "rewriter.ts");
		writeFileSync(appenderPath, appenderScript);
		writeFileSync(rewriterPath, rewriterScript);
		// marker("start", 2) → the round-2 start flag both racers wait for
		const marker = (name: string, round: number): string =>
			join(runDir, `${name}.${round}`);
		try {
			const appender = spawnChild(
				[appenderPath, runDir, String(rounds), String(n)],
				runDir,
			);
			const rewriter = spawnChild(
				[rewriterPath, runDir, String(rounds)],
				runDir,
			);
			const racers: [string, Child][] = [
				["appender", appender],
				["rewriter", rewriter],
			];
			try {
				for (let round = 1; round <= rounds; round++) {
					const backups = join(runDir, `backups-${round}`);
					mkdirSync(backups);
					process.env.BACKUPS_DIR = backups;
					// The rewriter's casts are backed up before the round starts.
					const seed: string[] = [];
					for (let i = 0; i < n; i++) {
						const { hashHex, snap } = await buildSignedSnapMessage({
							text: `seed ${i}`,
						});
						backupMessage(snap);
						seed.push(hashHex);
					}
					writeFileSync(marker("seeds", round), seed.join(","));

					await awaitRacers(
						() =>
							existsSync(marker("appender.ready", round)) &&
							existsSync(marker("rewriter.ready", round)),
						"both racers to load",
						racers,
					);
					writeFileSync(marker("start", round), "");
					await awaitRacers(
						() =>
							existsSync(marker("appender.done", round)) &&
							existsSync(marker("rewriter.done", round)),
						`the racers to finish round ${round}`,
						racers,
					);

					const problems: string[] = [];
					const note = (problem: string): void => {
						problems.push(`round ${round}: ${problem}`);
					};
					const expected = [
						...seed,
						...readFileSync(marker("appended", round), "utf-8")
							.split("\n")
							.filter(Boolean),
					];
					let entries: ManifestEntry[] = [];
					try {
						entries = readManifest();
					} catch (error) {
						note(`a line does not parse: ${String(error)}`);
					}
					const present = new Set(entries.map((entry) => entry.hash));
					for (const hash of expected) {
						if (!present.has(hash)) {
							note(`lost line: ${hash} is not in the manifest`);
						}
					}
					if (entries.length !== expected.length) {
						note(
							`manifest has ${entries.length} lines, expected ${expected.length}`,
						);
					}
					if (present.size !== entries.length) note("a line is duplicated");
					const files = readdirSync(backups);
					for (const name of files.filter((name) =>
						/\.(lock|tmp)$/.test(name),
					)) {
						note(`left behind: ${name}`);
					}
					// n + n artifact pairs and the manifest — nothing else.
					if (files.length !== 4 * n + 1) {
						note(`backups/ holds ${files.length} files, expected ${4 * n + 1}`);
					}
					expect(problems).toEqual([]);
					expect(
						readFileSync(join(backups, "manifest.jsonl"), "utf-8")
							.split("\n")
							.filter(Boolean),
					).toHaveLength(expected.length);
				}
				// Both racers have done their last round: let them leave on
				// their own, so the kill below only ever stops a failed run.
				const exited = await Promise.all([appender.done, rewriter.done]);
				expect(exited.map((child) => child.code)).toEqual([0, 0]);
			} finally {
				appender.kill();
				rewriter.kill();
				// The suite runs every file in one process: leave no path behind.
				process.env.BACKUPS_DIR = backupDir;
			}
		} finally {
			remove(runDir);
		}
	}, 30_000);
});

describe("import:s3 and the manifest's scratch files", () => {
	test("the manifest lock and temp file are never uploaded as backups", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "sm-backup-import-"));
		try {
			// An empty archive db: the script refuses to run without one.
			mkdirSync(join(cwd, "db"));
			const db = new Database(join(cwd, "db", "queue.db3"));
			for (const table of [
				"casts (hash TEXT PRIMARY KEY, fid INTEGER, data TEXT, parent_fid INTEGER, parent_hash TEXT)",
				"users (fid INTEGER PRIMARY KEY, username TEXT, displayName TEXT, avatar TEXT, bio TEXT)",
				"deleted_casts (hash TEXT PRIMARY KEY, deleted_at INTEGER, reason TEXT)",
				"settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)",
				"self_reactions (target_hash TEXT, type TEXT, updated_at INTEGER)",
			]) {
				db.run(`CREATE TABLE ${table}`);
			}
			db.close();
			// One real backup file, and what a writer has around only while it
			// runs (or leaves behind when it is killed).
			const backups = join(cwd, "backups");
			mkdirSync(backups);
			writeFileSync(join(backups, "manifest.jsonl"), "");
			writeFileSync(join(backups, "manifest.jsonl.lock"), "4242 x");
			writeFileSync(join(backups, "manifest.jsonl.4242.tmp"), "");
			// --dry-run writes to a MemoryStore; no bucket config goes along.
			const env: Record<string, string | undefined> = { ...process.env };
			for (const key of Object.keys(env)) {
				if (key.startsWith("S3_")) delete env[key];
			}

			const child = spawnChild(
				[
					join(import.meta.dir, "..", "..", "scripts", "import-to-s3.ts"),
					"--dry-run",
					"--only=backups",
				],
				cwd,
				env,
			);
			const { code, out, err } = await child.done;

			expect(code).toBe(0);
			expect(out).toMatch(/^\s*backups\s+1$/m);
			expect(err).toBe("");
		} finally {
			remove(cwd);
		}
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

	test("a purged cast that is still archived is rendered once, then never touched again: no write, no log line", async () => {
		// The shape a purge leaves in production: its tombstone is in the
		// bucket, and the cast keeps its index entry and its object by design.
		const purged = await buildSignedSnapMessage({
			text: "purged",
			ageDays: 30,
		});
		await tagCasts([makeCast({ hash: purged.hashHex })], ctx);
		backupMessage(purged.snap);
		await markCastsDeleted(
			[purged.hashHex],
			"self-purge (not liked by owner)",
			1000,
			ctx,
		);

		const writes: string[] = [];
		const plainPut = store.put.bind(store);
		store.put = async (key, data, options) => {
			writes.push(key);
			return plainPut(key, data, options);
		};
		const lines: string[] = [];
		const log = console.log;
		console.log = (...args: unknown[]) => {
			lines.push(args.join(" "));
		};
		let healed = 0;
		try {
			// its render is missing: written once, and put on record
			healed = await selfHealFromBackups(outDir, ctx);
			expect(healed).toBe(1);
			expect(writes.filter((key) => key.startsWith("out/"))).toHaveLength(1);
			// never the cast: it used to count as missing and go through the
			// restore every run — two create-only PUTs and a "rebuilt N" line
			// per purged cast
			expect(writes.filter((key) => key.startsWith("casts/"))).toEqual([]);
			writes.length = 0;
			lines.length = 0;
			healed = await selfHealFromBackups(outDir, ctx);
		} finally {
			console.log = log;
		}
		expect(healed).toBe(0);
		// every later run: nothing to do, not even a lookup
		expect(writes).toEqual([]);
		expect(lines.filter((line) => line.startsWith("self-heal:"))).toEqual([]);
		expect(await ctx.data.isDeleted(purged.hashHex)).toBe(true);
	});

	test("a render that fails is retried: the cast stays unarchived until its render lands", async () => {
		// it used to restore first: once archived, the entry was no longer
		// "missing", so the failed render was never attempted again
		class FlakyOutStore extends MemoryStore {
			failOut = true;
			override async put(
				key: string,
				data: Uint8Array | string,
				options?: PutOptions,
			): Promise<PutResult> {
				if (this.failOut && key.startsWith("out/"))
					throw new Error("S3 PUT out/…: HTTP 503");
				return super.put(key, data, options);
			}
		}
		const purged = await buildSignedSnapMessage({
			text: "purged",
			ageDays: 30,
		});
		backupMessage(purged.snap);
		const flaky = new FlakyOutStore();
		const flakyCtx = createStoreRunContext(flaky);
		await putJSON(flaky, userKey(3319217), {
			fid: 3319217,
			username: "artlu",
			displayName: null,
			avatar: null,
			bio: null,
		});
		await markCastsDeleted(
			[purged.hashHex],
			"self-purge (not liked by owner)",
			1000,
			flakyCtx,
		);

		let healed = 0;
		await quiet(async () => {
			healed = await selfHealFromBackups(outDir, flakyCtx);
		});
		expect(healed).toBe(0);
		// the restore comes after the render: a failed render leaves nothing archived
		expect(await flakyCtx.data.getCastData(purged.hashHex)).toBeUndefined();

		flaky.failOut = false;
		await quiet(async () => {
			healed = await selfHealFromBackups(outDir, flakyCtx);
		});
		expect(healed).toBe(1);
		expect(await flakyCtx.data.getCastData(purged.hashHex)).toBeDefined();
		expect((await flaky.list("out/")).keys.length).toBeGreaterThan(0);
	});

	test("a cast this run wrote off as gone earlier is not rebuilt: one omitted answer is no proof", async () => {
		// queueLoop or drain asked getCasts for it earlier in the same doIt
		// run, upstream omitted it, and the tombstone was written
		const live = await buildSignedSnapMessage({ text: "live", ageDays: 30 });
		backupMessage(live.snap);
		await markCastsDeleted([live.hashHex], "not found upstream", 1000, ctx);
		ctx.goneUpstreamThisRun.add(normalizeHash(live.hashHex));

		let healed = 0;
		await quiet(async () => {
			healed = await selfHealFromBackups(outDir, ctx);
		});
		expect(healed).toBe(0);
		expect(await ctx.data.getCastData(live.hashHex)).toBeUndefined();
	});

	test("an index entry whose object is gone: the object is written again from what upstream returns", async () => {
		const live = await buildSignedSnapMessage({ text: "live", ageDays: 30 });
		backupMessage(live.snap);
		const cast = makeCast({ hash: live.hashHex, text: "the real cast" });
		await tagCasts([cast], ctx);
		await store.deleteKey(castKey(live.hashHex)); // the object is lost; its row is not
		expect(await ctx.data.getCastData(live.hashHex)).toBeUndefined();
		globalThis.fetch = (async () =>
			Response.json({ casts: [cast] })) as unknown as typeof fetch;

		let healed = 0;
		await quiet(async () => {
			healed = await selfHealFromBackups(outDir, ctx);
		});
		// tagCasts only writes casts the index lacks, so nothing used to repair it
		expect(healed).toBe(1);
		expect(
			JSON.parse((await ctx.data.getCastData(live.hashHex)) ?? "{}"),
		).toMatchObject({ text: "the real cast" });
	});

	test("a tombstone the heal's own fetch just wrote proves nothing: the cast is left unconfirmed, not rebuilt", async () => {
		// getCasts records "not found upstream" on ONE answer that merely
		// omitted the hash. Rebuilding on such a tombstone right away would
		// freeze a minimal, final object and render for a cast that may be
		// alive. Simulated at the data layer, so the test does not depend on
		// which neynar module instance this process ended up with: the cast is
		// not tombstoned when the heal looks before its fetch, and tombstoned
		// when it looks after.
		const live = await buildSignedSnapMessage({ text: "live", ageDays: 30 });
		backupMessage(live.snap);
		const flipping = createStoreRunContext(store);
		let checks = 0;
		flipping.data.isDeleted = async () => ++checks > 1;

		let healed = 0;
		await quiet(async () => {
			healed = await selfHealFromBackups(outDir, flipping);
		});
		expect(healed).toBe(0);
		expect(await flipping.data.getCastData(live.hashHex)).toBeUndefined();
	});

	test("a healed page links its author by name, not as [undefined](../_users_/undefined.md)", async () => {
		const purged = await buildSignedSnapMessage({
			text: "purged",
			ageDays: 30,
		});
		backupMessage(purged.snap);
		await markCastsDeleted(
			[purged.hashHex],
			"self-purge (not liked by owner)",
			1000,
			ctx,
		);
		await quiet(async () => {
			await selfHealFromBackups(outDir, ctx);
		});
		const files = (await store.list("out/")).keys;
		const body = new TextDecoder().decode(
			(await store.get(files[0] ?? ""))?.body,
		);
		expect(body).toContain("[artlu](../_users_/artlu.md)");
		expect(body).not.toContain("undefined");
	});

	test("written off as gone upstream by an earlier run, and the second source HAS it: released, not rebuilt", async () => {
		const live = await buildSignedSnapMessage({
			text: "alive after all",
			ageDays: 30,
		});
		backupMessage(live.snap);
		await markCastsDeleted([live.hashHex], "not found upstream", 1000, ctx);
		// the by-hash lookup omits it (it did in the earlier run); Neynar's casts
		// endpoint has it
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname.includes("/farcaster/casts/")) {
				return Response.json({ casts: [{ hash: live.hashHex }] });
			}
			throw new Error(`unexpected fetch in test: ${url}`);
		}) as unknown as typeof fetch;

		let healed = 0;
		await quiet(async () => {
			healed = await selfHealFromBackups(outDir, ctx);
		});
		expect(healed).toBe(0);
		expect(await ctx.data.isDeleted(live.hashHex)).toBe(false);
		expect(await ctx.data.getCastData(live.hashHex)).toBeUndefined(); // next run fetches it
	});

	test("an unreadable backup no longer aborts the heal: that entry is skipped, the rest is healed", async () => {
		const good = await buildSignedSnapMessage({ text: "good", ageDays: 30 });
		const rotten = await buildSignedSnapMessage({
			text: "rotten",
			ageDays: 30,
		});
		for (const fixture of [good, rotten]) {
			backupMessage(fixture.snap);
			await markCastsDeleted(
				[fixture.hashHex],
				"self-purge (not liked by owner)",
				1000,
				ctx,
			);
		}
		const entry = backupMessage(rotten.snap);
		writeFileSync(
			join(backupDir, entry.file.replace(/\.bin$/, ".json")),
			'{"truncated',
		);

		let healed = 0;
		await quiet(async () => {
			healed = await selfHealFromBackups(outDir, ctx);
		});
		expect(healed).toBe(1);
		expect(await ctx.data.getCastData(good.hashHex)).toBeDefined();
	});
});

describe("checkpoint commit", () => {
	test("a checkpoint commit carries backups/ and nothing else — whatever else is staged in this checkout stays staged, unpushed", async () => {
		const repo = mkdtempSync(join(tmpdir(), "farchiver-ckpt-repo-"));
		const remote = mkdtempSync(join(tmpdir(), "farchiver-ckpt-remote-"));
		const gitEnv = {
			GIT_CONFIG_GLOBAL: "/dev/null", // no identity, hooks or signing from the host
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "test",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "test",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
		};
		const git = (cwd: string, ...args: string[]): string => {
			const done = Bun.spawnSync(["git", "-C", cwd, ...args], {
				env: { ...process.env, ...gitEnv },
			});
			if (done.exitCode !== 0) throw new Error(done.stderr.toString());
			return done.stdout.toString();
		};
		git(remote, "init", "-q", "--bare");
		git(repo, "init", "-q", "-b", "main");
		git(repo, "remote", "add", "origin", remote);
		writeFileSync(join(repo, "README.md"), "the archive's offsite copy\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "init");
		git(repo, "push", "-q", "-u", "origin", "main");
		mkdirSync(join(repo, "backups"));

		// syncOffsite works from the cwd, with backups/ relative to it — as in
		// the production checkout, where unrelated work can be staged.
		const previousDir = process.cwd();
		const previousBackups = process.env.BACKUPS_DIR;
		const previousGitEnv = Object.fromEntries(
			Object.keys(gitEnv).map((key) => [key, process.env[key]]),
		);
		Object.assign(process.env, gitEnv);
		process.env.BACKUPS_DIR = "backups";
		process.chdir(repo);
		let via = "";
		try {
			const fixture = await buildSignedSnapMessage({
				text: "backed up",
				ageDays: 30,
			});
			backupMessage(fixture.snap);
			writeFileSync(join(repo, "NOTES.md"), "not a backup\n");
			git(repo, "add", "NOTES.md");

			via = (await checkpoint()).via;
		} finally {
			process.chdir(previousDir);
			if (previousBackups === undefined) delete process.env.BACKUPS_DIR;
			else process.env.BACKUPS_DIR = previousBackups;
			for (const [key, value] of Object.entries(previousGitEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
		expect(via).toBe("git");

		const commit = git(repo, "show", "--stat", "--format=%s", "HEAD");
		expect(commit).toContain("backup checkpoint");
		expect(commit).toContain("backups/manifest.jsonl");
		expect(commit).not.toContain("NOTES.md");
		// the unrelated file: still staged, never committed, never pushed.
		// (CHECKPOINT.json shows as modified on purpose: the commit carries the
		// "pending-sync" copy written before the push, the local one says "git".)
		const status = git(repo, "status", "--porcelain");
		expect(
			status.split("\n").filter((line) => line.includes("NOTES.md")),
		).toEqual(["A  NOTES.md"]);
		expect(git(remote, "ls-tree", "-r", "--name-only", "main")).not.toContain(
			"NOTES.md",
		);
	});
});
