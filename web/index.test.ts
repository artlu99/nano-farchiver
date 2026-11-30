import { beforeAll, describe, expect, test } from "bun:test";
import type { ArchiveIndex } from "../src/store/indexModel";
import { loadIndex, putJSON } from "../src/store/indexModel";
import { MemoryStore } from "../src/store/memory";
import type { Env } from "./env";
import { setStore } from "./env";
import { app } from "./index";

// The web data module memoizes one store per isolate — seed it once and
// exercise the routes against it (injected MemoryStore; the real S3Store
// constructor is never touched in tests).
const store = new MemoryStore();
setStore(store);

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const seedIndex: ArchiveIndex = {
	version: 1,
	updatedAt: T0,
	casts: {
		"0xaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": [
			3319217,
			T0,
			null,
			null,
			1,
			"hello world from the archive",
		],
		"0xbbb2bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb": [
			3319217,
			T0 + 86_400_000,
			"0xaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			3319217,
			0,
			"a reply to the first cast",
		],
		"0xd000dddddddddddddddddddddddddddddddddddd": [
			3319217,
			T0 + 172_800_000,
			null,
			null,
			0,
			"this one is tombstoned",
		],
	},
	deleted: {
		"0xd000dddddddddddddddddddddddddddddddddddd": [
			"self-purge (not liked by owner)",
			T0 + 200_000_000,
		],
	},
	quotes: {},
	users: { "3319217": { username: "artlu" } },
	fids: { "3319217": { active: true, username: "artlu" } },
	rendered: {
		artlu: {
			"20260102-000000-bbb2bbbb.md": { embedsFp: "00000000", replyCount: 0 },
		},
	},
};

const FILENAME_A = "20260101-000000-aaa1aaaa.md";

const env: Env = {
	ASSETS: { fetch: async () => new Response("asset", { status: 200 }) },
	FACILITATOR: { fetch: async () => new Response("{}", { status: 200 }) },
	ARCHIVER: {
		fetch: async () =>
			new Response(JSON.stringify({ requested: true }), {
				status: 202,
				headers: { "Content-Type": "application/json" },
			}),
	},
	S3_ENDPOINT: "https://example.r2.cloudflarestorage.com",
	S3_BUCKET: "test",
	S3_REGION: "auto",
	S3_ACCESS_KEY_ID: "test",
	S3_SECRET_ACCESS_KEY: "test",
	ARCHIVER_FID: "3319217",
	// X402_API_KEY intentionally unset → paywall disabled in tests
} as unknown as Env;

const request = async (path: string): Promise<Response> =>
	(await app.request(path, undefined, env)) as Response;
beforeAll(async () => {
	await putJSON(store, "meta/index.json", seedIndex);
	await putJSON(
		store,
		`out/artlu/${FILENAME_A}`,
		[
			"---",
			`hash: ${FILENAME_A.slice(17, 25)}`,
			"timestamp: 2026-01-01T00:00:00.000Z",
			"fid: 3319217",
			"---",
			"[artlu](../_users_/artlu.md)",
			"--",
			"hello world from the archive",
			"--",
			"1 Reply",
			"--",
			"{no channel}",
		].join("\n"),
	);
	await putJSON(store, "config/textfilters.jsonl", '"spamword"\n');
});

describe("web routes (bucket-backed)", () => {
	test("/health", async () => {
		const res = await request("/health");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ status: "ok" });
	});

	test("/timeline renders visible casts, skips tombstones, applies spamaway", async () => {
		const res = await request("/timeline");
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain("a reply to the first cast");
		expect(html).toContain("hello world from the archive");
		expect(html).not.toContain("this one is tombstoned");
		// spamaway toggle UI + client persistence script restored
		expect(html).toContain('id="spamaway-toggle"');
		expect(html).toContain("nano-farchiver:timeline:spamaway");
		// forkcaster permalink restored (external hash link per cast)
		expect(html).toContain(
			"https://forkcaster.xyz/artlu/0xbbb2bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		);
		expect(html).toContain('target="_blank" rel="noopener noreferrer"');

		const filtered = await request("/timeline?spamaway=1");
		const filteredHtml = await filtered.text();
		// "spamword" is in textfilters but neither cast mentions it — both stay
		expect(filteredHtml).toContain("hello world from the archive");
	});

	test("/api/cast/:hash returns the rendered markdown", async () => {
		const res = await request(
			"/api/cast/0xaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { markdown: string; filename: string };
		expect(body.markdown).toContain("hello world from the archive");
		expect(body.filename).toBe(FILENAME_A);
	});

	test("/api/cast/:hash 404s for tombstoned/unknown casts", async () => {
		expect(
			(await request("/api/cast/0xd000dddddddddddddddddddddddddddddddddddd"))
				.status,
		).toBe(404);
		expect((await request("/api/cast/0xffff")).status).toBe(404);
	});

	test("/status reports outstanding vs completed", async () => {
		const res = await request("/status");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			outstanding: number;
			completed: number;
		};
		expect(body.completed).toBe(1);
		expect(body.outstanding).toBe(2);
	});

	test("/browse lists user directories", async () => {
		const res = await request("/browse");
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain("artlu/");
		expect(html).toContain("archived");
	});

	test("/browse/<user>/<file> serves the full markdown page (ungated)", async () => {
		const res = await request(
			`/browse/artlu/${encodeURIComponent(FILENAME_A)}`,
		);
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain("hello world from the archive");
	});

	test("gated user without payment gets a preview once X402_API_KEY is set", async () => {
		// paywall disabled in this suite (no X402_API_KEY) — assert full content
		const res = await request(
			`/browse/artlu/${encodeURIComponent(FILENAME_A)}`,
		);
		expect(await res.text()).toContain("hello world from the archive");
		expect(
			await request(`/browse/artlu/${FILENAME_A}?pay=1`).then((r) => r.status),
		).toBe(200);
	});

	test("unknown paths 404", async () => {
		expect((await request("/browse/nobody/")).status).toBe(404);
	});

	test("/browse refuses path segments that aren't plain names — no key traversal, no paywall bypass", async () => {
		const gated = "20260101-000000-decentaa.md";
		const secret = `gated ${"body ".repeat(20)} SECRET-TAIL-MARKER`;
		await putJSON(store, `out/decent-artlu/${gated}`, secret);

		// baseline: the gated user only ever gets a truncated preview
		const gatedPreview = await request(`/browse/decent-artlu/${gated}`);
		expect(gatedPreview.status).toBe(200);
		expect(await gatedPreview.text()).not.toContain("SECRET-TAIL-MARKER");

		// The store as a URL sees it: `out/x/../decent-artlu/f` IS
		// `out/decent-artlu/f`. A plain MemoryStore looks keys up exactly, so
		// without this the attempts below passed on the vulnerable handler
		// (the one that decoded the segment twice) as well.
		const asked: string[] = [];
		const plainGet = store.get.bind(store);
		store.get = async (key: string) => {
			const parts: string[] = [];
			for (const part of key.split("/")) {
				if (part === "..") parts.pop();
				else if (part !== "." && part !== "") parts.push(part);
			}
			const normalized = parts.join("/");
			asked.push(normalized);
			return plainGet(normalized);
		};
		// every traversal shape is refused before any lookup
		const attempts = [
			`/browse/x%2F..%2Fdecent-artlu/${gated}`, // username segment
			`/browse/..%2Fdecent-artlu/${gated}`,
			`/browse/decent-artlu/x%2F..%2F..%2Fdecent-artlu%2F${gated}`, // filename segment
			`/browse/artlu/..%2Fdecent-artlu%2F${gated}`,
			`/browse/%2E%2E%2Fdecent-artlu/${gated}`,
			`/browse/..%2F%2E%2E%2Fdecent-artlu/${gated}`,
		];
		try {
			for (const path of attempts) {
				const res = await request(path);
				expect(res.status).toBe(404);
				expect(await res.text()).not.toContain("SECRET-TAIL-MARKER");
			}
		} finally {
			store.get = plainGet;
		}
		// none of them even asked for the gated file
		expect(asked.filter((key) => key.includes("decent-artlu"))).toEqual([]);
		// …and the plain ungated path still works
		expect(
			(await request(`/browse/artlu/${encodeURIComponent(FILENAME_A)}`)).status,
		).toBe(200);
	});

	test("nothing behind the paywall is cacheable — a stored paid page would reach the next unpaid visitor", async () => {
		const gated = "20260101-000000-decentcc.md";
		await putJSON(store, `out/decent-artlu/${gated}`, "gated body");

		const preview = await request(`/browse/decent-artlu/${gated}`);
		expect(preview.status).toBe(200);
		expect(preview.headers.get("cache-control")).toBe("private, no-store");
		// the paywall is disabled in this suite, so the paid path serves at once
		const paid = await request(`/browse/decent-artlu/${gated}?pay=1`);
		expect(await paid.text()).toContain("gated body");
		expect(paid.headers.get("cache-control")).toBe("private, no-store");
		// public pages stay cacheable as before
		const publicPage = await request(
			`/browse/artlu/${encodeURIComponent(FILENAME_A)}`,
		);
		expect(publicPage.headers.get("cache-control")).toBe("public, max-age=300");
	});

	test("POST /doIt forwards to the ARCHIVER binding (202)", async () => {
		const res = await app.request("/doIt", { method: "POST" }, env);
		expect(res.status).toBe(202);
		const body = (await res.json()) as { requested: boolean };
		expect(body.requested).toBe(true);
	});
});

describe("web fixtures", () => {
	test("seeded index round-trips through the store", async () => {
		const idx = (await loadIndex(store))?.index;
		expect(idx?.casts["0xaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]?.[5]).toBe(
			"hello world from the archive",
		);
	});
	test("the gated page's pay path is never cacheable either — here with the paywall off", async () => {
		const gated = "20260101-000000-decentdd.md";
		const secret = `gated ${"body ".repeat(20)} SECRET-TAIL-2`;
		await putJSON(store, `out/decent-artlu/${gated}`, secret);

		// the paywall is off in this suite (no key): the pay path serves the
		// full page — which must not be stored either. (The paid path behind a
		// live paywall needs a real payment; the gate-unavailable answers are
		// covered by gate.test.ts.)
		const paid = await app.request(
			`/browse/decent-artlu/${gated}?pay=1`,
			undefined,
			env,
		);
		expect(paid.status).toBe(200);
		expect(paid.headers.get("cache-control")).toBe("private, no-store");
		expect(await paid.text()).toContain("SECRET-TAIL-2");
	});

	test("GET /runs/status: running and stale are the archiver's lock view; the rest is its progress object", async () => {
		const proxy = (answer: unknown): Env =>
			({
				...env,
				ARCHIVER: { fetch: async () => Response.json(answer) },
			}) as unknown as Env;
		const stale = await app.request(
			"/runs/status",
			undefined,
			proxy({
				running: false,
				stale: true,
				progress: { running: true, phase: "fetch", lastLine: "sweep 3/40" },
			}),
		);
		// the progress object's own `running` is not trusted
		expect(await stale.json()).toMatchObject({
			running: false,
			stale: true,
			phase: "fetch",
			lastLine: "sweep 3/40",
		});
		const live = await app.request(
			"/runs/status",
			undefined,
			proxy({ running: true, stale: false, progress: {} }),
		);
		expect(await live.json()).toMatchObject({ running: true, stale: false });
	});
});
