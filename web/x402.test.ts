import { describe, expect, test } from "bun:test";
import type { Context } from "hono";
import type { Env } from "./env";
import { throughGate } from "./x402";

// The paid page goes through the x402 middleware, which answers either by
// returning a Response or by setting `c.res` after settling. The gate must
// take that answer: `next` having run means the payment VERIFIED, not that
// it was collected.
const page = () =>
	new Response("the paid page", { headers: { "Content-Type": "text/html" } });

const context = (): {
	c: Context<{ Bindings: Env }>;
	holder: { res: Response | undefined };
} => {
	const holder: { res: Response | undefined } = { res: undefined };
	const c = {
		// like Hono's Context: an unset `res` reads as a 404, never as nothing
		get res() {
			return holder.res ?? new Response("404 Not Found", { status: 404 });
		},
		set res(value: Response | undefined) {
			holder.res = value;
		},
	} as unknown as Context<{ Bindings: Env }>;
	return { c, holder };
};

describe("throughGate", () => {
	test("the middleware returns the paywall: that is the answer, and the page is never built", async () => {
		const { c } = context();
		const paywall = new Response("pay", { status: 402 });
		let built = false;
		const res = await throughGate(
			async () => paywall,
			c,
			() => {
				built = true;
				return page();
			},
		);
		expect(res).toBe(paywall);
		expect(built).toBe(false);
	});

	test("payment verified and settled: the page goes out WITH the settlement headers", async () => {
		const { c } = context();
		const settled = new Response("the paid page", {
			headers: { "X-Payment-Response": "settle-receipt" },
		});
		const res = await throughGate(
			async (_c, next) => {
				await next();
				expect(c.res?.status).toBe(200); // the middleware saw the paid page
				c.res = settled;
			},
			c,
			page,
		);
		expect(res).toBe(settled); // the wrapper used to return its own capture, without the headers
	});

	test("payment verified but NOT settled: the middleware's 402 is the answer — the page fails closed", async () => {
		const { c } = context();
		const refused = new Response("settlement failed", { status: 402 });
		const res = await throughGate(
			async (_c, next) => {
				await next();
				c.res = refused;
			},
			c,
			page,
		);
		expect(res).toBe(refused);
	});

	test("the middleware neither returned nor set a response: nothing of the page is served", async () => {
		const { c, holder } = context();
		const res = await throughGate(
			async (_c, next) => {
				await next();
				holder.res = undefined;
			},
			c,
			page,
		);
		expect(await res.text()).not.toContain("the paid page");
	});
});
