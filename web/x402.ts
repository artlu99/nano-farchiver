import { decodePaymentSignatureHeader } from "@x402/core/http";
import type { HTTPAdapter, HTTPRequestContext } from "@x402/core/server";
import {
	HTTPFacilitatorClient,
	x402HTTPResourceServer,
	x402ResourceServer,
} from "@x402/core/server";
import {
	FacilitatorResponseError,
	SettleError,
	VerifyError,
} from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import type { PaywallConfig } from "@x402/hono";
import { paymentMiddlewareFromHTTPServer } from "@x402/hono";
import { createPaywall, evmPaywall } from "@x402/paywall";
import type { Context } from "hono";
import { getAddress } from "viem";
import type { Env } from "./env";

/** The x402 middleware's own type: it answers with a Response, or with nothing after setting `c.res`. */
type GateMiddleware = (
	c: Context<{ Bindings: Env }>,
	next: () => Promise<void>,
) => Promise<unknown>;

/**
 * Run the paid page through the x402 middleware, and take the middleware's
 * answer — not the page's. It answers in two ways: by RETURNING a Response
 * (the 402 paywall, a facilitator error), or by calling `next`, settling
 * the payment, and SETTING `c.res`: to the paid page plus the settlement
 * headers, or to a 402 when the settlement failed. `next` having run means
 * the payment VERIFIED, not that it was collected: the wrapper used to
 * return the page it had captured whenever the middleware returned nothing,
 * which is exactly the settle-failure case — and it dropped the settlement
 * headers on success.
 */
export const throughGate = async (
	gate: GateMiddleware,
	c: Context<{ Bindings: Env }>,
	onPaid: () => Response,
): Promise<Response> => {
	const gateResult = await gate(c, async () => {
		c.res = onPaid();
	});
	return gateResult instanceof Response ? gateResult : c.res;
};

export const FACILITATOR_URL = "https://cf-x402-facilitator.artlu.workers.dev";
const PAY_TO_ADDRESS = "0xAa591218305E621D8A128309e655A91e49A87a92";
const PRICE = "$0.01";
const NETWORK = "eip155:8453"; // Base mainnet
const DEFAULT_MAX_TIMEOUT_SECONDS = 900;

export interface Gate {
	username: string;
	allowlist: Set<string>; // lowercased addresses
	/** Run the x402 middleware: 402/paywall on failure, onPaid() on success — see throughGate. */
	gate: (
		c: Context<{ Bindings: Env }>,
		onPaid: () => Response,
	) => Promise<Response>;
	/** Verify a payment signature header and return the payer address. */
	verifyPayer: (c: Context<{ Bindings: Env }>) => Promise<string | undefined>;
}

let gatePromise: Promise<Gate> | undefined;

/**
 * The x402 paywall stack, ported from server.ts and built lazily on first
 * use. DISABLED unless X402_API_KEY is configured — ungated mode serves full
 * content (dev/staging; the paywall is prod-only config).
 *
 * The built gate is memoised for the isolate; a FAILURE to build it is not.
 * A rejected promise used to be cached too, so a facilitator blip during
 * cold start turned every later request into a 500 for the isolate's whole
 * life, and the facilitator was never contacted again.
 */
export const getGate = (env: Env): Promise<Gate> => {
	gatePromise ??= buildGate(env).catch((error: unknown) => {
		gatePromise = undefined; // let the next request try again
		throw error;
	});
	return gatePromise;
};

/** Test hook: forget the memoised gate. */
export const resetGate = (): void => {
	gatePromise = undefined;
};

const buildGate = async (env: Env): Promise<Gate> => {
	if (!env.X402_API_KEY) {
		return {
			username: env.X402_USERNAME ?? "decent-artlu",
			allowlist: new Set<string>(),
			gate: async (_c, onPaid) => onPaid(), // no key: paywall disabled
			verifyPayer: async () => undefined,
		};
	}

	const username = env.X402_USERNAME ?? "decent-artlu";
	const apiKey = env.X402_API_KEY;
	const maxTimeoutSeconds =
		Number(env.X402_MAX_TIMEOUT_SECONDS ?? DEFAULT_MAX_TIMEOUT_SECONDS) ||
		DEFAULT_MAX_TIMEOUT_SECONDS;
	const allowlist = new Set(
		(env.X402_ALLOWLIST ?? "")
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean),
	);

	const facilitatorClient = new HTTPFacilitatorClient({
		url: FACILITATOR_URL,
		createAuthHeaders: async () => {
			const auth = { Authorization: `Bearer ${apiKey}` };
			return {
				supported: { ...auth },
				verify: { ...auth },
				settle: { ...auth },
			};
		},
	});

	const x402Server = new x402ResourceServer(facilitatorClient)
		.register(NETWORK, new ExactEvmScheme())
		.onVerifyFailure(async (ctx) => {
			console.error(
				"[x402] verify failed:",
				ctx.error instanceof Error ? ctx.error.message : ctx.error,
			);
		})
		.onSettleFailure(async (ctx) => {
			const err = ctx.error;
			console.error("[x402] settle failure", {
				name:
					err instanceof SettleError ||
					err instanceof FacilitatorResponseError ||
					err instanceof VerifyError
						? err.name
						: String(err),
			});
		});
	// Required: load the facilitator's supported kinds before any verify —
	// the lazy path fails with "no supported payment kinds" on Workers.
	await x402Server.initialize();
	console.log("[x402] facilitator kinds loaded");

	const accepts = {
		scheme: "exact",
		price: PRICE,
		network: NETWORK,
		payTo: PAY_TO_ADDRESS,
		maxTimeoutSeconds,
	} as const;
	const x402HttpServer = new x402HTTPResourceServer(x402Server, {
		// The same file, sold twice: /browse/<gated user>/<file> is the page
		// and /api/cast/<hash> the by-hash JSON of it. The API route only
		// brings the gated account's casts here, so one entry covers both.
		[`GET /browse/${username}/*`]: {
			accepts,
			description: "Read archived cast",
		},
		"GET /api/cast/*": { accepts, description: "Read archived cast" },
	});

	const paywallConfig: PaywallConfig = {
		appName: "nano-farchiver",
		testnet: false,
	};
	const paywallProvider = createPaywall().withNetwork(evmPaywall).build();
	const x402Gate = paymentMiddlewareFromHTTPServer(
		x402HttpServer,
		paywallConfig,
		paywallProvider,
	);

	const verifyPayer = async (
		c: Context<{ Bindings: Env }>,
	): Promise<string | undefined> => {
		const paymentSignature =
			c.req.header("payment-signature") ??
			c.req.header("x-payment") ??
			c.req.header("x-payment-signature");
		if (!paymentSignature) return undefined;

		let paymentPayload: ReturnType<typeof decodePaymentSignatureHeader>;
		try {
			paymentPayload = decodePaymentSignatureHeader(paymentSignature);
		} catch {
			console.warn("[x402] allowlist path: signature decode failed");
			return undefined;
		}

		const adapter: HTTPAdapter = {
			getHeader: (name) => c.req.header(name),
			getMethod: () => c.req.method,
			getPath: () => c.req.path,
			getUrl: () => c.req.url,
			getAcceptHeader: () => c.req.header("accept") ?? "",
			getUserAgent: () => c.req.header("user-agent") ?? "",
			getQueryParams: () =>
				Object.fromEntries(new URL(c.req.url).searchParams.entries()),
			getQueryParam: (name) =>
				new URL(c.req.url).searchParams.get(name) ?? undefined,
			getBody: async () => undefined,
		};
		const context: HTTPRequestContext = {
			adapter,
			path: c.req.path,
			method: c.req.method,
		};

		try {
			const requirements = await x402Server.buildPaymentRequirementsFromOptions(
				[
					{
						scheme: "exact",
						price: PRICE,
						network: NETWORK,
						payTo: PAY_TO_ADDRESS,
						maxTimeoutSeconds,
					},
				],
				context,
			);
			const matching = x402Server.findMatchingRequirements(
				requirements,
				paymentPayload,
			);
			if (!matching) return undefined;
			const verification = await x402Server.verifyPayment(
				paymentPayload,
				matching,
			);
			if (!verification.isValid || !verification.payer) return undefined;
			return getAddress(verification.payer as `0x${string}`);
		} catch (error) {
			console.error("[x402] allowlist verify error:", error);
			return undefined;
		}
	};

	return {
		username,
		allowlist,
		gate: (c, onPaid) => throughGate(x402Gate, c, onPaid),
		verifyPayer,
	};
};
