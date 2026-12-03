import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import { x402Client } from "@x402/core/client";
import { x402HTTPClient } from "@x402/core/http";
import {
	authorizationTypes,
	ExactEvmScheme,
	toClientEvmSigner,
} from "@x402/evm";
import { verifyTypedData } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import type { ArchiveIndex } from "../src/store/indexModel";
import { loadIndex, putJSON, searchIndexKey } from "../src/store/indexModel";
import { MemoryStore } from "../src/store/memory";
import type { Env } from "./env";
import { setStore } from "./env";
import { app } from "./index";
import { resetGate } from "./x402";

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
		// 80 characters, then a marker: by the account the paywall is for
		// when nothing overrides it
		"0xeee6eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee": [
			3319218,
			T0 + 345_600_000,
			null,
			null,
			0,
			`${"0123456789".repeat(6)} ${"x".repeat(19)} DEFAULT-MARKER-TAIL`,
		],
		// the 60th character is the space before the marker: the unpaid
		// /browse preview stops short of it, the timeline's own 80 did not
		"0xeee5eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee": [
			3319217,
			T0 + 259_200_000,
			null,
			null,
			0,
			`${"0123456789".repeat(6)} TIMELINE-MARKER-PAST-THE-PREVIEW-LIMIT`,
		],
		// opens with a mention: the rendered file carries it as a long link
		"0xeee8eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee": [
			3319217,
			T0 + 518_400_000,
			null,
			null,
			0,
			`@friend ${"m".repeat(51)} MENTION-LEADING-TAIL ${"m".repeat(20)}`,
		],
	},
	deleted: {
		"0xd000dddddddddddddddddddddddddddddddddddd": [
			"self-purge (not liked by owner)",
			T0 + 200_000_000,
		],
	},
	quotes: {},
	users: {
		"3319217": { username: "artlu" },
		"3319218": { username: "decent-artlu" },
	},
	fids: {
		"3319217": { active: true, username: "artlu" },
		"3319218": { active: true, username: "decent-artlu" },
	},
	rendered: {
		artlu: {
			"20260102-000000-bbb2bbbb.md": { embedsFp: "00000000", replyCount: 0 },
		},
	},
};

const FILENAME_A = "20260101-000000-aaa1aaaa.md";
/** A cast of the account the paywall is configured for when nothing overrides it. */
const HASH_DEFAULT = "0xeee6eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const FILENAME_DEFAULT = "20260105-000000-eee6eeee.md";
/** A cast of artlu's that opens with a mention (see MENTION_CAST below). */
const MENTION_CAST = {
	hash: "0xeee8eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
	filename: "20260107-000000-eee8eeee.md",
	plain: `@friend ${"m".repeat(51)} MENTION-LEADING-TAIL ${"m".repeat(20)}`,
};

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
	// X402_API_KEY intentionally unset → the paywall is off, except in the
	// suites below that set it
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
	await putJSON(
		store,
		`out/decent-artlu/${FILENAME_DEFAULT}`,
		"the default paywalled account's file",
	);
	// stored as the pipeline writes it: the mention rendered as a link
	await store.put(
		`out/artlu/${MENTION_CAST.filename}`,
		[
			"---",
			`hash: ${MENTION_CAST.hash.slice(2, 10)}`,
			"timestamp: 2026-01-07T00:00:00.000Z",
			"fid: 3319217",
			"---",
			"[artlu](../_users_/artlu.md)",
			"--",
			`[@friend](../_users_/friend.md) ${"m".repeat(51)} MENTION-LEADING-TAIL ${"m".repeat(20)}`,
			"--",
			"0 Replies",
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
		// the tombstoned one does not count
		expect(body.outstanding).toBe(5);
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
		// full page — which must not be stored either. (Behind a live paywall
		// the pay path is run against a fake facilitator in the paywalled-API
		// and allowlist suites below; the gate-unavailable answers are covered
		// by gate.test.ts.)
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

// --------------------------------------------------------------- the paywalled API
// The real x402 stack with only its counterparty replaced. These tests call
// the app directly, so the Worker's binding shim is not installed: calls to
// the facilitator's host are answered by the fake below and every other
// network call is an error. The payer is viem's documented test mnemonic —
// it signs locally and never reaches a chain. Checking the payment's
// signature is the FACILITATOR's job in x402 (the server asks, it does not
// check itself), so the fake does it too: a signature that is not the named
// payer's is answered "invalid", as a real one would.
const FACILITATOR_HOST = "https://cf-x402-facilitator.artlu.workers.dev";
type Settle = "settles" | "refuses";
/** An EIP-3009 transfer authorization, as the payment carries it. */
type Authorization = {
	from: `0x${string}`;
	to: `0x${string}`;
	value: string;
	validAfter: string;
	validBefore: string;
	nonce: `0x${string}`;
};

/** Answers the facilitator's three endpoints; `down` makes it unreachable. */
const fakeFacilitator = (): {
	calls: string[];
	set: (mode: "down" | Settle) => void;
	restore: () => void;
} => {
	const real = globalThis.fetch;
	let mode: "down" | Settle = "down";
	const calls: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url,
		);
		if (!url.href.startsWith(FACILITATOR_HOST)) {
			throw new Error(`unexpected network call in test: ${url}`);
		}
		calls.push(url.pathname);
		if (mode === "down") throw new Error("facilitator unreachable");
		if (url.pathname === "/supported") {
			return Response.json({
				kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }],
			});
		}
		const body = JSON.parse(String(init?.body)) as {
			paymentPayload: {
				payload: { authorization: Authorization; signature: `0x${string}` };
			};
			paymentRequirements: unknown;
		};
		const { authorization, signature } = body.paymentPayload.payload;
		if (url.pathname === "/verify") {
			const requirements = body.paymentRequirements as {
				asset: string;
				extra: { name: string; version: string };
			};
			// a malformed signature is not an error to the caller, just invalid
			const isValid = await verifyTypedData({
				address: authorization.from,
				domain: {
					name: requirements.extra.name,
					version: requirements.extra.version,
					chainId: 8453,
					verifyingContract: requirements.asset as `0x${string}`,
				},
				types: authorizationTypes,
				primaryType: "TransferWithAuthorization",
				// the library's types read these as possibly absent; the server
				// only sends a payment that parsed, so they are all there
				message: {
					from: authorization.from,
					to: authorization.to,
					value: BigInt(authorization.value),
					validAfter: BigInt(authorization.validAfter),
					validBefore: BigInt(authorization.validBefore),
					nonce: authorization.nonce,
				},
				signature,
			});
			return isValid
				? Response.json({ isValid: true, payer: authorization.from })
				: Response.json({
						// as the real facilitator answers a bad signature: invalid,
						// and still naming the payer the payment claims
						isValid: false,
						payer: authorization.from,
						errorReason: "invalid_signature",
						errorMessage: "not signed by the payer",
					});
		}
		if (url.pathname === "/settle") {
			return mode === "settles"
				? Response.json({
						success: true,
						transaction: `0x${"11".repeat(32)}`,
						network: "eip155:8453",
						payer: authorization.from,
					})
				: Response.json(
						{
							error: "the transfer could not be captured",
							errorReason: "capture_failed",
						},
						{ status: 422 },
					);
		}
		throw new Error(`unexpected facilitator call in test: ${url.pathname}`);
	}) as unknown as typeof fetch;
	return {
		calls,
		set: (next) => {
			mode = next;
		},
		restore: () => {
			globalThis.fetch = real;
		},
	};
};

const payer = mnemonicToAccount(
	"test test test test test test test test test test test junk",
);
const clientOf = (signer: ReturnType<typeof mnemonicToAccount>) =>
	new x402HTTPClient(
		new x402Client().register(
			"eip155:8453",
			new ExactEvmScheme(toClientEvmSigner(signer)),
		),
	);
const payingClient = clientOf(payer);
/** Someone with a key of their own, who has paid for nothing. */
const stranger = mnemonicToAccount(
	"abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
);

/** One signed offer to pay for `path`, built the way a paying client does: from the 402's own requirements. */
const paymentHeaderFor = async (
	path: string,
	env: Env,
	tamper?: (payment: Record<string, unknown>) => void,
	signer = payingClient,
): Promise<Record<string, string>> => {
	const unpaid = await app.request(path, undefined, env);
	expect(unpaid.status).toBe(402);
	const required = signer.getPaymentRequiredResponse(
		(name) => unpaid.headers.get(name),
		await unpaid.json(),
	);
	const payment = (await signer.createPaymentPayload(
		required,
	)) as unknown as Record<string, unknown>;
	tamper?.(payment);
	return signer.encodePaymentSignatureHeader(payment as never);
};

describe("GET /api/cast/:hash — the paywalled account's casts are sold here as on /browse", () => {
	// The gate is memoised per process, paywall-off gates included: a test
	// that does not start from a fresh one can be answered by the last one
	// built, and "the paywall was never consulted" passes without being true.
	beforeEach(() => resetGate());
	afterEach(() => resetGate());

	// In this suite's fixture artlu owns the casts, so artlu is made the
	// paywalled account; the paywall is on (a key is configured).
	const HASH = "0xaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const PATH = `/api/cast/${HASH}`;
	const gated: Env = {
		...env,
		X402_API_KEY: "prod-key",
		X402_USERNAME: "artlu",
	};
	const quiet = async (fn: () => Promise<void>): Promise<void> => {
		const error = console.error;
		console.error = () => {};
		try {
			await fn();
		} finally {
			console.error = error;
		}
	};

	test("with the paywall off the JSON is served in full — and still never cacheable", async () => {
		const res = await request(PATH);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ filename: FILENAME_A });
		// the fixture's paywalled account is decent-artlu, not artlu
		expect(res.headers.get("cache-control")).toBeNull();

		const resGated = await app.request(PATH, undefined, {
			...env,
			X402_USERNAME: "artlu",
		});
		expect(resGated.status).toBe(200);
		expect(await resGated.json()).toMatchObject({ filename: FILENAME_A });
		expect(resGated.headers.get("cache-control")).toBe("private, no-store");
	});

	test("another author's cast is served without the paywall being consulted at all", async () => {
		const facilitator = fakeFacilitator();
		try {
			const res = await app.request(PATH, undefined, {
				...gated,
				X402_USERNAME: "nobody-in-particular",
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({ filename: FILENAME_A });
			expect(facilitator.calls).toEqual([]);
		} finally {
			facilitator.restore();
			resetGate();
		}
	});

	test("paywall on, facilitator unreachable: 503 and nothing of the cast — an unknown hash or a missing file is still a plain 404", async () => {
		const facilitator = fakeFacilitator();
		resetGate();
		try {
			let status = 0;
			let body = "";
			await quiet(async () => {
				const res = await app.request(PATH, undefined, gated);
				status = res.status;
				body = await res.text();
			});
			expect(status).toBe(503);
			expect(body).not.toContain("hello world from the archive");
			// neither answer waits on the paywall
			const before = facilitator.calls.length;
			expect(
				(await app.request("/api/cast/0xffff", undefined, gated)).status,
			).toBe(404);
			expect(
				(
					await app.request(
						"/api/cast/0xbbb2bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
						undefined,
						gated,
					)
				).status,
			).toBe(404);
			expect(facilitator.calls.length).toBe(before);
		} finally {
			facilitator.restore();
			resetGate();
		}
	});

	test("unpaid: the payment protocol's own 402, with the requirements to pay — and nothing of the cast", async () => {
		const facilitator = fakeFacilitator();
		resetGate();
		try {
			facilitator.set("settles");
			const res = await app.request(PATH, undefined, gated);
			expect(res.status).toBe(402);
			expect(res.headers.get("payment-required")).toBeTruthy();
			// the middleware's own answer: already not cacheable
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(await res.text()).not.toContain("hello world from the archive");
			// nobody paid, so nobody was asked to confirm a payment
			expect(facilitator.calls).not.toContain("/verify");
			expect(facilitator.calls).not.toContain("/settle");
		} finally {
			facilitator.restore();
			resetGate();
		}
	});

	test("paid: the payment is verified and settled once, then the cast is served with the settlement header — never cacheable", async () => {
		const facilitator = fakeFacilitator();
		resetGate();
		try {
			facilitator.set("settles");
			const header = await paymentHeaderFor(PATH, gated);
			const res = await app.request(PATH, { headers: header }, gated);
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({
				filename: FILENAME_A,
				markdown: expect.stringContaining("hello world from the archive"),
			});
			expect(res.headers.get("payment-response")).toBeTruthy();
			expect(res.headers.get("cache-control")).toBe("private, no-store");
			expect(
				facilitator.calls.filter((call) => call === "/verify"),
			).toHaveLength(1);
			expect(
				facilitator.calls.filter((call) => call === "/settle"),
			).toHaveLength(1);
		} finally {
			facilitator.restore();
			resetGate();
		}
	});

	test("a payment that verifies but is not settled: 402, nothing of the cast", async () => {
		const facilitator = fakeFacilitator();
		resetGate();
		try {
			facilitator.set("refuses");
			const header = await paymentHeaderFor(PATH, gated);
			let status = 0;
			let body = "";
			await quiet(async () => {
				const res = await app.request(PATH, { headers: header }, gated);
				status = res.status;
				body = await res.text();
			});
			expect(status).toBe(402);
			expect(body).not.toContain("hello world from the archive");
			expect(facilitator.calls).toContain("/settle");
		} finally {
			facilitator.restore();
			resetGate();
		}
	});

	test("a signature that is not the named payer's: the facilitator refuses it, the server answers 402 and never asks to settle", async () => {
		const facilitator = fakeFacilitator();
		resetGate();
		try {
			facilitator.set("settles");
			const header = await paymentHeaderFor(PATH, gated, (payment) => {
				const payload = payment.payload as { authorization: { from: string } };
				payload.authorization.from =
					"0x0000000000000000000000000000000000000001";
			});
			let status = 0;
			let body = "";
			await quiet(async () => {
				const res = await app.request(PATH, { headers: header }, gated);
				status = res.status;
				body = await res.text();
			});
			expect(status).toBe(402);
			expect(body).not.toContain("hello world from the archive");
			expect(facilitator.calls).toContain("/verify"); // asked, and it said no
			expect(facilitator.calls).not.toContain("/settle");
		} finally {
			facilitator.restore();
			resetGate();
		}
	});
});

describe("/timeline and the paywalled account", () => {
	test("its casts are cut to 60 here (where everyone else gets 80)", async () => {
		const asEveryone = await (await request("/timeline")).text();
		// the timeline's own 80 characters: most of the marker
		expect(asEveryone).toContain("TIMELINE-MARKER-PAS");
		expect(asEveryone).not.toContain("TIMELINE-MARKER-PAST");

		const html = await (
			await app.request("/timeline", undefined, {
				...env,
				X402_USERNAME: "artlu",
			})
		).text();
		// exactly the preview length, ellipsis where it stops
		expect(html).toContain(`${"0123456789".repeat(6)}…`);
		expect(html).not.toContain("TIMELINE-MA");
		// another account's cast keeps the timeline's own 80 characters
		expect(html).toContain(`${"0123456789".repeat(6)} ${"x".repeat(19)}…`);
		expect(html).not.toContain("DEFAULT-MA");
	});

	test("the default account: with X402_USERNAME unset its casts are cut on /timeline too", async () => {
		const html = await (await request("/timeline")).text();
		expect(html).toContain(`${"0123456789".repeat(6)}…`);
		expect(html).not.toContain(`${"0123456789".repeat(6)} x`);
	});
});

describe("the allowlist: who is on it is served free, and only who is on it", () => {
	// The gate takes the allowlist when it is BUILT, so every test here
	// starts from a fresh gate (beforeEach/afterEach below) with its own env.
	const PATH = "/api/cast/0xaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const BROWSE_PAY = `/browse/artlu/${FILENAME_A}?pay=1`;
	const someone = `0x${"0000000000000000000000000000000000000".slice(2)}1`;
	const gatedWith = (allowlist: string): Env => ({
		...env,
		X402_API_KEY: "prod-key",
		X402_USERNAME: "artlu",
		X402_ALLOWLIST: allowlist,
	});
	/** A facilitator in the given state, restored afterwards whatever happens. */
	const withFacilitator = async (
		mode: "down" | "settles" | "refuses",
		run: (facilitator: ReturnType<typeof fakeFacilitator>) => Promise<void>,
	): Promise<void> => {
		const facilitator = fakeFacilitator();
		facilitator.set(mode);
		const error = console.error;
		const warn = console.warn;
		console.error = () => {};
		console.warn = () => {};
		try {
			await run(facilitator);
		} finally {
			console.error = error;
			console.warn = warn;
			facilitator.restore();
		}
	};

	beforeEach(() => resetGate());
	afterEach(() => resetGate());

	test("a payer on the list is verified, served the cast, and never asked to settle — on both routes", async () => {
		const allow = gatedWith(payer.address);
		for (const path of [PATH, BROWSE_PAY]) {
			await withFacilitator("settles", async (facilitator) => {
				const header = await paymentHeaderFor(path, allow);
				facilitator.calls.length = 0; // from here on: this request alone
				const res = await app.request(path, { headers: header }, allow);
				expect(res.status).toBe(200);
				expect(await res.text()).toContain("hello world from the archive");
				expect(res.headers.get("cache-control")).toBe("private, no-store");
				// checked against the list, not charged
				expect(facilitator.calls).toContain("/verify");
				expect(facilitator.calls).not.toContain("/settle");
			});
		}
	});

	test("a payer who is not on the list pays like anyone else: verified, settled, served", async () => {
		const allow = gatedWith(someone);
		await withFacilitator("settles", async (facilitator) => {
			const header = await paymentHeaderFor(PATH, allow);
			facilitator.calls.length = 0;
			const res = await app.request(PATH, { headers: header }, allow);
			expect(res.status).toBe(200);
			expect(await res.text()).toContain("hello world from the archive");
			expect(
				facilitator.calls.filter((call) => call === "/settle"),
			).toHaveLength(1);
		});
	});

	test("a payment that does not verify is nobody's ticket: no cast, nothing settled", async () => {
		const allow = gatedWith(payer.address);
		for (const path of [PATH, BROWSE_PAY]) {
			await withFacilitator("settles", async (facilitator) => {
				// signed properly, by another key, over a payment that CLAIMS
				// to be the listed payer's: the facilitator is asked, answers
				// "invalid" and names that payer — which must not be enough
				const header = await paymentHeaderFor(
					path,
					allow,
					(payment) => {
						(
							payment.payload as { authorization: { from: string } }
						).authorization.from = payer.address;
					},
					clientOf(stranger),
				);
				facilitator.calls.length = 0;
				const res = await app.request(path, { headers: header }, allow);
				expect(res.status).toBe(402);
				expect(await res.text()).not.toContain("hello world from the archive");
				expect(facilitator.calls).toContain("/verify");
				expect(facilitator.calls).not.toContain("/settle");
			});
		}
	});

	test("a list gives nothing away: a visitor who did not pay is refused on both routes", async () => {
		const allow = gatedWith(payer.address);
		await withFacilitator("settles", async (facilitator) => {
			const api = await app.request(PATH, undefined, allow);
			expect(api.status).toBe(402);
			expect(await api.text()).not.toContain("hello world from the archive");
			// /browse's unpaid answer is its 60-character preview
			const page = await app.request(
				`/browse/artlu/${FILENAME_A}`,
				undefined,
				allow,
			);
			expect(page.status).toBe(200);
			const pageText = await page.text();
			// the preview, and only the preview
			expect(pageText).toContain("Read full cast via x402");
			expect(pageText).not.toContain("hello world from the archive");
			expect(facilitator.calls).not.toContain("/verify");
		});
	});
});

describe("who the paywall is for, and how long a free view is", () => {
	beforeEach(() => resetGate());
	afterEach(() => resetGate());

	test("the default account: with X402_USERNAME unset its casts are sold on /api/cast, as on /browse", async () => {
		const facilitator = fakeFacilitator();
		facilitator.set("settles");
		try {
			// the paywall on, the variable unset: "decent-artlu" is the default
			const envDefault = { ...env, X402_API_KEY: "prod-key" };
			const api = await app.request(
				`/api/cast/${HASH_DEFAULT}`,
				undefined,
				envDefault,
			);
			expect(api.status).toBe(402);
			expect(api.headers.get("payment-required")).toBeTruthy();
			expect(await api.text()).not.toContain("the default paywalled account");
			const page = await app.request(
				`/browse/decent-artlu/${FILENAME_DEFAULT}?pay=1`,
				undefined,
				envDefault,
			);
			expect(page.status).toBe(402);
			expect(await page.text()).not.toContain("the default paywalled account");
		} finally {
			facilitator.restore();
		}
	});

	test("a cast that opens with a mention: the timeline shows its first 60 plain characters — and /browse's preview shows less", async () => {
		// The two are capped at the same NUMBER, measured on different things:
		// the timeline on the cast's text, the /browse preview on the rendered
		// file, where the mention is `[@friend](../_users_/friend.md)`. So for
		// such a cast the timeline shows more of it than /browse does — this
		// test pins what each gives, so neither can grow unnoticed.
		const as = { ...env, X402_USERNAME: "artlu", X402_API_KEY: "prod-key" };
		const facilitator = fakeFacilitator();
		facilitator.set("down");
		const error = console.error;
		console.error = () => {};
		try {
			const timeline = await (
				await app.request("/timeline", undefined, as)
			).text();
			// exactly the first 60 characters of the plain text, then an ellipsis
			expect(timeline).toContain(`${MENTION_CAST.plain.slice(0, 60)}…`);
			expect(timeline).not.toContain("MENTION-LEADING-TAI");
			// …and never the timeline's own 80 for this account
			expect(timeline).not.toContain("MENTION-LEADING-TAIL");

			const preview = await (
				await app.request(
					`/browse/artlu/${MENTION_CAST.filename}`,
					undefined,
					as,
				)
			).text();
			const shown = /<p class="preview-text">([^<]*)/.exec(preview)?.[1] ?? "";
			// the first 60 characters of the rendered file: the link, then 29 of its text
			expect(shown.startsWith("[@friend](../_users_/friend.md) mmm")).toBe(
				true,
			);
			expect(shown).not.toContain("MENTION-LEADING");
		} finally {
			console.error = error;
			facilitator.restore();
		}
	});
});

describe("timeline search (?q)", () => {
	// The gated account's cast, plus full text only the search map carries:
	// everything past DEFAULT-MARKER-TAIL exists nowhere an unpaid visitor
	// can read.
	beforeAll(async () => {
		await putJSON(store, searchIndexKey, {
			version: 1,
			texts: {
				[HASH_DEFAULT]:
					`${"0123456789".repeat(6)} ${"x".repeat(19)} DEFAULT-MARKER-TAIL PAYWALL-SECRET-CONTINUATION`,
			},
		});
	});

	test("an unreadable search map degrades to preview matching, not a failed page", async () => {
		const plainGet = store.get.bind(store);
		store.get = async (key: string) => {
			if (key === searchIndexKey) throw new Error("bucket down");
			return plainGet(key);
		};
		const quiet = spyOn(console, "error").mockImplementation(() => {});
		try {
			const res = await request("/timeline?q=paywall-secret-continuation");
			expect(res.status).toBe(200);
			// the secret lives only in the map — previews alone match nothing
			expect(await res.text()).toContain("0 results");
		} finally {
			store.get = plainGet;
			quiet.mockRestore();
		}
	});

	test("?q matches the map's full text; the gated result shows its public preview and a marker, never the matched text", async () => {
		const html = await (
			await request("/timeline?q=paywall-secret-continuation")
		).text();
		expect(html).toContain("1 result");
		// the same 60 characters the feed already shows everyone
		expect(html).toContain(`${"0123456789".repeat(6)}…`);
		expect(html).toContain("full text matched");
		// not the matched text, not anything past the public preview
		expect(html).not.toContain("PAYWALL-SECRET-CONTINUATION");
		expect(html).not.toContain("DEFAULT-MARKER-TAIL");
	});

	test("feed requests never fetch the search map", async () => {
		let mapGets = 0;
		const plainGet = store.get.bind(store);
		store.get = async (key: string) => {
			if (key === searchIndexKey) mapGets += 1;
			return plainGet(key);
		};
		try {
			await request("/timeline");
			expect(mapGets).toBe(0);
		} finally {
			store.get = plainGet;
		}
	});
});
