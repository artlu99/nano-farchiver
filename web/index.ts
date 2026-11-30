import { Hono } from "hono";
import { hash2filename, normalizeHash } from "../src/lib/helpers";
import { archiveStats, castByHash, policy, status } from "./api";
import {
	browseFileHtml,
	browsePreviewHtml,
	browseRootHtml,
	browseUserHtml,
	GATED_PAGE_CACHE,
	listUserFiles,
	listUsernames,
	notFoundHtml,
} from "./browse";
import { getIndex, getTextfilters } from "./data";
import type { Env } from "./env";
import { archiverFid, gatedUsername, getStore } from "./env";
import { installFacilitatorFetch } from "./facilitator-fetch";
import { statsFromIndex } from "./page";
import { spamThresholdFromQuery } from "./spam-threshold";
import { timelineHtml } from "./timeline";
import { type Gate, getGate } from "./x402";

const app = new Hono<{ Bindings: Env }>();

/**
 * One decoded path segment of a /browse URL: only the characters the archive
 * itself puts in usernames and filenames (Farcaster usernames, plus the
 * `fid:<n>` / `_users_` placeholder directories and `YYYYMMDD-HHMMSS-<hash>.md`
 * files). No separators, no `%` (nothing left to decode), and `.`/`..` are
 * refused — so the object key built from it is exactly what was validated.
 */
const SAFE_SEGMENT = /^[A-Za-z0-9_.:-]+$/;
const browseSegment = (raw: string): string | undefined =>
	SAFE_SEGMENT.test(raw) && raw !== "." && raw !== ".." ? raw : undefined;

const PREVIEW_LENGTH = 60;
const TIMELINE_LIMIT = 20;
const TIMELINE_PREVIEW_LENGTH = 80;

export { app };

const BOOTED_AT = Math.floor(Date.now() / 1000);

app.get("/health", (c) => c.json({ status: "ok" }));

app.get("/uptime", (c) =>
	c.json({ uptime_seconds: Math.floor(Date.now() / 1000) - BOOTED_AT }),
);

app.get("/timeline", async (c) => {
	try {
		const index = await getIndex(c.env);
		const spamaway = c.req.query("spamaway") !== "0";
		const textfilters = await getTextfilters(getStore(c.env));
		return timelineHtml(index, {
			limit: TIMELINE_LIMIT,
			previewLength: TIMELINE_PREVIEW_LENGTH,
			spamaway,
			textfilters,
			spamThreshold: spamThresholdFromQuery(c.req.query("spam")),
		});
	} catch (error) {
		console.error("timeline error:", error);
		return c.text("timeline unavailable", 503);
	}
});

app.get("/api/cast/:hash", (c) => castByHash(c.env, c.req.param("hash")));

app.get("/status", (c) => status(c.env, c.req.query("fid")));

app.get("/api/archive/stats", async (c) => {
	try {
		return c.json(await archiveStats(c.env));
	} catch (error) {
		console.error("stats error:", error);
		return c.json({ error: "stats unavailable" }, 503);
	}
});

app.get("/api/policy", async (c) => {
	try {
		const p = await policy(c.env);
		return c.json({ min_age_days: p.minAgeDays, source: p.source });
	} catch {
		return c.json({ min_age_days: 7, source: "default" });
	}
});

/** POST /doIt — forwards to the archiver worker via the ARCHIVER binding,
 *  which writes the run-request marker; the server's minute poller consumes
 *  it and executes. 202 immediately (marker write is one tiny PUT). */
app.post("/doIt", async (c) => {
	try {
		const upstream = await c.env.ARCHIVER.fetch(
			new Request("https://archiver/runs/request", { method: "POST" }),
		);
		return c.json(await upstream.json(), 202);
	} catch (error) {
		console.error("doIt proxy error:", error);
		return c.text("archiver worker unreachable", 502);
	}
});

/** GET /runs/status — proxy to the archiver worker, which owns run state
 *  (lock + progress + cursor). Unwraps `progress` for the landing page's
 *  flat contract; the archiver's `running` — a fresh lock, with the run's own
 *  progress as its heartbeat — wins over the progress object's own flag, so a
 *  crashed run can't leave the badge stuck on "running" (the lock expires,
 *  stale progress ages out), and its `stale` is passed through as is.
 *  The landing page polls this every 3 s, so failures degrade silently to
 *  idle rather than spamming the error log. */
app.get("/runs/status", async (c) => {
	const idle = { running: false, phase: "idle" };
	try {
		const upstream = await c.env.ARCHIVER.fetch(
			new Request("https://archiver/runs/status"),
		);
		if (!upstream.ok) return c.json(idle);
		const data = (await upstream.json()) as {
			running?: boolean;
			stale?: boolean;
			progress?: Record<string, unknown>;
		};
		const progress = data.progress ?? idle;
		return c.json({
			...progress,
			running: data.running === true,
			stale: data.stale === true,
		});
	} catch {
		return c.json(idle);
	}
});

/** GET /browse and /browse/ — user-directory listing with the glance. */
const browseRoot = (c: { env: Env }) =>
	getIndex(c.env).then(async (index) => {
		const store = getStore(c.env);
		const usernames = await listUsernames(store);
		const p = await policy(c.env);
		const stats = statsFromIndex(index, p, []);
		const tiles: { label: string; value: string }[] = [
			{ label: "archived", value: stats.archived.toLocaleString() },
			{ label: "purged", value: stats.purged.toLocaleString() },
			{
				label: "min-age policy",
				value: `${stats.min_age_days}d (${stats.policy_source})`,
			},
			{ label: "users", value: stats.users.toLocaleString() },
		];
		const totalFiles = Object.values(index.rendered).reduce(
			(sum, files) => sum + Object.keys(files).length,
			0,
		);
		return browseRootHtml(usernames, tiles, stats.casts_per_month, totalFiles);
	});

app.get("/browse", (c) => browseRoot(c));
app.get("/browse/", (c) => browseRoot(c));

/** GET /browse/<user>/ — the user's rendered files, newest first. */
app.get("/browse/:username/", async (c) => {
	const username = browseSegment(c.req.param("username"));
	if (!username) return notFoundHtml();
	const files = await listUserFiles(getStore(c.env), username);
	if (files.length === 0) return notFoundHtml();
	return browseUserHtml(username, files);
});

/** GET /browse/<user>/<file> — full page, or preview when paywalled. */
app.get("/browse/:username/:filename", async (c) => {
	const env = c.env;
	// Hono decodes path params exactly once; take that value and validate
	// it. The handler used to decode again (`%252F` → `/`) and interpolate
	// the result straight into an object key, where HTTP path normalization
	// turns `x/../gated` into `gated`: the paywall compared one identity and
	// the fetch used another, serving gated files without payment.
	const username = browseSegment(c.req.param("username"));
	const filename = browseSegment(c.req.param("filename"));
	if (!username || !filename?.endsWith(".md")) return notFoundHtml();

	const store = getStore(env);
	const obj = await store.get(`out/${username}/${filename}`);
	if (!obj) return notFoundHtml();
	const markdown = new TextDecoder().decode(obj.body);

	// The gate decision is a plain comparison on the validated username.
	const isGated = username === gatedUsername(env);
	if (!isGated) return browseFileHtml(markdown, username, filename);
	// Everything from here on is one visitor's answer (a preview, a 402, or
	// a page this request paid for): never cacheable.
	const gatedPage = GATED_PAGE_CACHE;

	const wantsPay = c.req.query("pay") === "1";
	const paymentHeader =
		c.req.header("payment-signature") ??
		c.req.header("x-payment") ??
		c.req.header("x-payment-signature");

	// Only now is the paywall needed — an ungated file never waits on it.
	let gate: Gate;
	try {
		gate = await getGate(env);
	} catch (error) {
		// Can't build the paywall (facilitator unreachable at cold start).
		// Fail closed: a visitor gets exactly what an unpaid one gets.
		console.error(
			"[x402] gate unavailable:",
			error instanceof Error ? error.message : error,
		);
		return wantsPay || paymentHeader
			? c.text("payment verification unavailable — try again", 503)
			: browsePreviewHtml(
					markdown,
					username,
					filename,
					PREVIEW_LENGTH,
					gatedPage,
				);
	}

	// allowlist fast path: verify the payer and serve free
	if (paymentHeader && gate.allowlist.size > 0) {
		const payer = await gate.verifyPayer(c);
		if (payer && gate.allowlist.has(payer.toLowerCase())) {
			return browseFileHtml(markdown, username, filename, gatedPage);
		}
	}

	if (wantsPay || paymentHeader) {
		if (!env.X402_API_KEY) {
			console.error(
				"[x402] payment present but X402_API_KEY unset — facilitator verify will 401",
			);
		}
		// The gate's answer is the response: the page (settled), the paywall
		// (402), or the 402 of a payment that verified but did not settle.
		try {
			return await gate.gate(c, () =>
				browseFileHtml(markdown, username, filename, gatedPage),
			);
		} catch (error) {
			console.error(
				"[x402] gate error:",
				error instanceof Error ? error.message : error,
			);
			return c.text("payment verification unavailable — try again", 503);
		}
	}

	return browsePreviewHtml(
		markdown,
		username,
		filename,
		PREVIEW_LENGTH,
		gatedPage,
	);
});

// informational: resolve a cast hash to its rendered filename
app.get("/api/hash/:hash/filename", async (c) => {
	const index = await getIndex(c.env);
	const hash = normalizeHash(c.req.param("hash"));
	const entry = index.casts[hash];
	if (!entry) return notFoundHtml();
	const username = index.users[String(entry[0])]?.username ?? `fid:${entry[0]}`;
	return c.json({
		username,
		filename: hash2filename(hash, new Date(entry[1])),
		fid: archiverFid(c.env),
	});
});

app.notFound(() => notFoundHtml());

app.onError((error, c) => {
	console.error(`web error on ${c.req.path}:`, error);
	return c.text("internal error", 500);
});

export default {
	fetch: (request: Request, env: Env): Response | Promise<Response> => {
		installFacilitatorFetch(env);
		return app.fetch(request, env);
	},
};
