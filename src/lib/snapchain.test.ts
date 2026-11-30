import { afterEach, describe, expect, test } from "bun:test";

// Bun loads every test file into one process and the job tests mock
// "./snapchain" for their own purposes; the query-string import loads the
// REAL module regardless. (Widened to `string` so TypeScript doesn't try
// to resolve the query suffix.)
const realSpecifier: string = "./snapchain?real=1";
const { snapCastById, traverse } = (await import(realSpecifier)) as typeof import("./snapchain");

const realFetch = globalThis.fetch;

type Step = number | { body: unknown };
/** Scripted gateway responses: a number is an HTTP status, an object a 200 JSON body. */
const serveGateway = (script: Step[]): { calls: () => number } => {
	let calls = 0;
	globalThis.fetch = (async () => {
		const step = script[Math.min(calls, script.length - 1)] as Step;
		calls += 1;
		if (typeof step === "number") return new Response("", { status: step });
		return Response.json(step.body);
	}) as unknown as typeof fetch;
	return { calls: () => calls };
};

afterEach(() => {
	globalThis.fetch = realFetch;
});

type Node = { fid: number | undefined; hash: string };

const treeChildren = (hash: string): Node[] => {
	switch (hash) {
		case "0xaaa1":
			return [
				{ fid: 1, hash: "0xbbb1" },
				{ fid: 2, hash: "0xccc1" },
			];
		case "0xbbb1":
			return [{ fid: 3, hash: "0xddd1" }];
		case "0xccc1":
			return [];
		case "0xddd1":
			return [{ fid: 100, hash: "0xaaa1" }];
		default:
			return [];
	}
};

describe("traverse", () => {
	test("visits every reachable node and records first-seen fids", async () => {
		const seen = await traverse(100, "0xaaa1", async (fid, hash) => {
			await new Promise((r) => setTimeout(r, 1));
			return treeChildren(hash).map((n) => ({ ...n, fid: n.fid ?? fid }));
		});
		const byHash = new Map(seen.map((n) => [n.hash, n.fid]));
		expect(byHash.get("0xaaa1")).toBe(100);
		expect(byHash.get("0xbbb1")).toBe(1);
		expect(byHash.get("0xccc1")).toBe(2);
		expect(byHash.get("0xddd1")).toBe(3);
	});

	test("terminates on cycles", async () => {
		const seen = await traverse(100, "0xaaa1", async (_fid, hash) =>
			treeChildren(hash),
		);
		expect(seen).toHaveLength(4);
	});

	test("fetches frontier levels concurrently", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		await traverse(100, "0xaaa1", async (_fid, hash) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((r) => setTimeout(r, 5));
			inFlight -= 1;
			return treeChildren(hash);
		});
		expect(maxInFlight).toBeGreaterThanOrEqual(2);
	});

	test("maps undefined fid to 0 for child queries", async () => {
		const queried: number[] = [];
		await traverse(undefined, "0xaaa1", async (fid) => {
			queried.push(fid);
			return [];
		});
		expect(queried).toEqual([0]);
	});
});

describe("snapCastById — absence must be consistent", () => {
	const message = { data: { fid: 1, timestamp: 1 }, hash: "0xabc", signature: "", signer: "" };

	test("a 404 that clears on retry is a lagging replica, not absence", async () => {
		const gateway = serveGateway([404, { body: message }]);
		expect((await snapCastById(1, "0xabc")) as unknown).toEqual(message);
		expect(gateway.calls()).toBe(2);
	});

	test("three consecutive 404s confirm the cast is gone", async () => {
		const gateway = serveGateway([404]);
		expect(await snapCastById(1, "0xabc")).toBeNull();
		expect(gateway.calls()).toBe(3);
	});

	test("400 is terminal — a malformed request won't heal on retry", async () => {
		const gateway = serveGateway([400]);
		expect(await snapCastById(1, "0xabc")).toBeNull();
		expect(gateway.calls()).toBe(1);
	});

	test("a 5xx or a network failure throws — never proof of deletion", async () => {
		serveGateway([503]);
		await expect(snapCastById(1, "0xabc")).rejects.toThrow();
		globalThis.fetch = (async () => {
			throw new Error("ECONNRESET");
		}) as unknown as typeof fetch;
		await expect(snapCastById(1, "0xabc")).rejects.toThrow("ECONNRESET");
	});
});
