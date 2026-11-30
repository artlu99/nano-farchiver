import { afterEach, describe, expect, test } from "bun:test";
import { fetchWithDeadline } from "./timeouts";
import { resetTimers, timeAsync, timerReport } from "./timers";

describe("timeAsync", () => {
	test("passes through the wrapped result", async () => {
		resetTimers();
		const value = await timeAsync("op", async () => 42);
		expect(value).toBe(42);
	});

	test("counts invocations and accumulates time", async () => {
		resetTimers();
		await timeAsync("op", async () => {
			await new Promise((r) => setTimeout(r, 5));
		});
		await timeAsync("op", async () => {});
		const report = timerReport();
		expect(report).toContain("op");
		expect(report).toContain("2");
	});

	test("resetTimers clears accumulated data", async () => {
		resetTimers();
		await timeAsync("ephemeral", async () => {});
		resetTimers();
		expect(timerReport()).not.toContain("ephemeral");
	});
});

describe("fetchWithDeadline", () => {
	const realFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	test("a request that never answers is aborted at the deadline", async () => {
		let signal: AbortSignal | null | undefined;
		globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				signal = init?.signal;
				init?.signal?.addEventListener("abort", () =>
					reject(new DOMException("aborted", "TimeoutError")),
				);
			})) as unknown as typeof fetch;
		const started = Date.now();
		await expect(
			fetchWithDeadline(20)("https://upstream.invalid/slow"),
		).rejects.toThrow();
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(signal).toBeInstanceOf(AbortSignal);
	});

	test("an answer within the deadline passes through, and the fetch in use is looked up per call", async () => {
		// created BEFORE the stub was installed: the stub must still be the one used
		const fetch = fetchWithDeadline(1_000);
		globalThis.fetch = (async () =>
			new Response("ok")) as unknown as typeof fetch;
		const res = await fetch("https://upstream.invalid/fast");
		expect(await res.text()).toBe("ok");
	});
});
