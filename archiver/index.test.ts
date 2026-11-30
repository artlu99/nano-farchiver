import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireRunLock, LOCK_KEY, releaseRunLock } from "../src/lib/runLock";
import { writeRunStatus } from "../src/store/indexModel";
import { S3Store } from "../src/store/s3";
import worker from "./index";

// The real worker handlers against a fake S3 endpoint (hermetic — no tick is
// ever executed here: a free lock + POST /runs would reach upstream).
interface FakeObject {
	body: Uint8Array;
	etag: string;
}
let objects = new Map<string, FakeObject>();
let n = 0;
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: async (req) => {
		const key = decodeURIComponent(new URL(req.url).pathname.replace(/^\/bkt\/?/, ""));
		if (req.method === "PUT") {
			const body = new Uint8Array(await req.arrayBuffer());
			const inm = req.headers.get("if-none-match");
			if (inm === "*" && objects.has(key)) return new Response("", { status: 412 });
			const im = req.headers.get("if-match")?.replace(/^"(.*)"$/, "$1");
			if (im !== undefined && objects.get(key)?.etag !== im) {
				return new Response("", { status: 412 });
			}
			n += 1;
			const etag = `e${n}`;
			objects.set(key, { body, etag });
			return new Response(null, { headers: { etag: `"${etag}"` } });
		}
		if (req.method === "GET") {
			const o = objects.get(key);
			if (!o) return new Response("", { status: 404 });
			return new Response(o.body as BodyInit, { headers: { etag: `"${o.etag}"` } });
		}
		if (req.method === "DELETE") {
			objects.delete(key);
			return new Response(null, { status: 204 });
		}
		return new Response("", { status: 405 });
	},
});

const env = {
	S3_ENDPOINT: `http://127.0.0.1:${server.port}`,
	S3_BUCKET: "bkt",
	S3_REGION: "auto",
	S3_ACCESS_KEY_ID: "k",
	S3_SECRET_ACCESS_KEY: "s",
	ARCHIVER_FID: "3319217",
} as unknown as Parameters<typeof worker.fetch>[1];

const call = (method: string, path: string): Promise<Response> =>
	worker.fetch(new Request(`https://archiver${path}`, { method }), env);

beforeAll(() => {
	objects = new Map();
});

afterAll(() => {
	server.stop(true);
});

describe("archiver worker", () => {
	test("/health", async () => {
		expect(await (await call("GET", "/health")).json()).toEqual({ status: "ok" });
	});

	test("POST /runs/request sets the marker; the status reports idle until a run holds the lock", async () => {
		expect(await (await call("POST", "/runs/request")).json()).toEqual({
			requested: true,
		});
		const store = new S3Store({
			endpoint: env.S3_ENDPOINT,
			bucket: "bkt",
			region: "auto",
			accessKeyId: "k",
			secretAccessKey: "s",
		});
		expect(await store.get("meta/run-request")).not.toBeNull();

		// a leftover `running:true` snapshot with no lock behind it is NOT a run
		await writeRunStatus(store, { running: true, phase: "render", updatedAt: Date.now() });
		let status = (await (await call("GET", "/runs/status")).json()) as {
			running: boolean;
			stale: boolean;
		};
		expect(status.running).toBe(false);
		expect(status.stale).toBe(false);

		// a poller/worker run holds the shared lock ⇒ running
		const lock = await acquireRunLock(store);
		if (lock === "busy") throw new Error("expected lock");
		status = (await (await call("GET", "/runs/status")).json()) as typeof status;
		expect(status.running).toBe(true);

		// …and a second executor is refused instead of starting a rival tick
		const busy = await call("POST", "/runs");
		expect(busy.status).toBe(409);
		expect(await busy.json()).toEqual({ queued: false, reason: "busy" });

		await releaseRunLock(store, lock);
		status = (await (await call("GET", "/runs/status")).json()) as typeof status;
		expect(status.running).toBe(false);
	});

	test("a status snapshot's `stale` flag comes from the lock + heartbeat view", async () => {
		const store = new S3Store({
			endpoint: env.S3_ENDPOINT,
			bucket: "bkt",
			region: "auto",
			accessKeyId: "k",
			secretAccessKey: "s",
		});
		// crashed run: lock held for 20 min, its heartbeat silent for > 10 min
		await store.put(LOCK_KEY, JSON.stringify({ takenAt: Date.now() - 20 * 60_000, id: "dead" }));
		await writeRunStatus(store, {
			running: true,
			phase: "render",
			startedAt: Date.now() - 20 * 60_000,
			updatedAt: Date.now() - 11 * 60_000,
		});
		const status = (await (await call("GET", "/runs/status")).json()) as {
			running: boolean;
			stale: boolean;
		};
		expect(status.running).toBe(false);
		expect(status.stale).toBe(true);
		await store.deleteKey(LOCK_KEY);
		await store.deleteKey("meta/run-status.json");
	});

	test("unknown paths 404", async () => {
		expect((await call("GET", "/nope")).status).toBe(404);
	});
});
