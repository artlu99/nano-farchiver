import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { putJSON } from "../src/store/indexModel";
import { MemoryStore } from "../src/store/memory";
import { type Env, getStore, setStore } from "./env";
import { app } from "./index";
import { resetGate } from "./x402";

// The paywall's gate is built lazily and memoised per isolate. What must
// never happen: a failure to build it being memoised too (one facilitator blip
// at cold start used to 500 every /browse file page for the isolate's life),
// or an ungated page waiting on it at all.
//
// Shares `app` and the store override with index.test.ts (bun loads every
// test file into one process), so nothing here calls setStore at load time.

const realFetch = globalThis.fetch;
const GATED = "20260101-000000-decentaa.md";
const PLAIN = "20260101-000000-aaaaaa.md";
const SECRET = `gated ${"body ".repeat(20)} SECRET-TAIL-MARKER`;

const env = {
	S3_ENDPOINT: "https://example.r2.cloudflarestorage.com",
	S3_BUCKET: "test",
	S3_REGION: "auto",
	S3_ACCESS_KEY_ID: "test",
	S3_SECRET_ACCESS_KEY: "test",
	X402_API_KEY: "prod-key", // paywall configured ⇒ the gate needs the facilitator
	X402_USERNAME: "decent-artlu",
	FACILITATOR: { fetch: async () => new Response("{}", { status: 200 }) },
} as unknown as Env;

let facilitatorCalls = 0;
let facilitatorDown = true;

beforeAll(async () => {
	// index.test.ts installed the MemoryStore; stand-alone, install one
	if (!(getStore(env) instanceof MemoryStore)) setStore(new MemoryStore());
	await putJSON(getStore(env), `out/decent-artlu/${GATED}`, SECRET);
	await putJSON(
		getStore(env),
		`out/alice/${PLAIN}`,
		"just a normal archived cast",
	);

	globalThis.fetch = (async () => {
		facilitatorCalls += 1;
		if (facilitatorDown) throw new Error("facilitator unreachable");
		return Response.json({ kinds: [] });
	}) as unknown as typeof fetch;
});

beforeEach(() => {
	resetGate();
	facilitatorDown = true;
	facilitatorCalls = 0;
});

afterEach(() => {
	resetGate();
});

afterAll(() => {
	globalThis.fetch = realFetch;
});

const quiet = async (fn: () => Promise<void>): Promise<void> => {
	const error = console.error;
	console.error = () => {};
	try {
		await fn();
	} finally {
		console.error = error;
	}
};

describe("x402 gate lifecycle", () => {
	test("an ungated page is served while the facilitator is unreachable", async () => {
		let status = 0;
		let body = "";
		await quiet(async () => {
			const res = await app.request(`/browse/alice/${PLAIN}`, undefined, env);
			status = res.status;
			body = await res.text();
		});
		expect(status).toBe(200);
		expect(body).toContain("just a normal archived cast");
		expect(facilitatorCalls).toBe(0); // never waited on the paywall
	});

	test("a gated page fails closed while the facilitator is unreachable", async () => {
		let preview = "";
		let payStatus = 0;
		let payBody = "";
		await quiet(async () => {
			const a = await app.request(
				`/browse/decent-artlu/${GATED}`,
				undefined,
				env,
			);
			preview = await a.text();
			const b = await app.request(
				`/browse/decent-artlu/${GATED}?pay=1`,
				undefined,
				env,
			);
			payStatus = b.status;
			payBody = await b.text();
		});
		// unpaid visitors get the preview — never the full file, never a 500
		expect(preview).toContain("Read full cast via x402");
		expect(preview).not.toContain("SECRET-TAIL-MARKER");
		expect(payStatus).toBe(503);
		expect(payBody).not.toContain("SECRET-TAIL-MARKER");
	});

	test("a failed build is not memoised: the next request contacts the facilitator again", async () => {
		await quiet(async () => {
			await app.request(`/browse/decent-artlu/${GATED}`, undefined, env);
		});
		const firstRound = facilitatorCalls;
		expect(firstRound).toBeGreaterThan(0);

		await quiet(async () => {
			await app.request(`/browse/decent-artlu/${GATED}`, undefined, env);
			await app.request(`/browse/decent-artlu/${GATED}`, undefined, env);
		});
		// each request retried instead of replaying one cached rejection
		expect(facilitatorCalls).toBeGreaterThan(firstRound);
	});
});
