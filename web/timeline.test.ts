import { describe, expect, test } from "bun:test";
import { hash2filename } from "../src/lib/helpers";
import type { ArchiveIndex } from "../src/store/indexModel";
import { resetSpamScoreCache, type ScoreFetcher } from "./spam-scores";
import { spamThresholdFromQuery } from "./spam-threshold";
import { timelineHtml } from "./timeline";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const H1 = "0xaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const H2 = "0xbbb2bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const H3 = "0xccc3cccccccccccccccccccccccccccccccccccc";

const fixtureIndex: ArchiveIndex = {
	version: 1,
	updatedAt: T0,
	casts: {
		[H1]: [3319217, T0, null, null, 0, "definitely spam cast words"],
		[H2]: [3319217, T0 + 1_000, null, null, 0, "a genuine conversation"],
		[H3]: [3319217, T0 + 2_000, null, null, 0, "unscored cast yet"],
	},
	deleted: {},
	quotes: {},
	users: { "3319217": { username: "artlu" } },
	fids: { "3319217": { active: true, username: "artlu" } },
	rendered: {},
};

describe("timeline and the paywalled account", () => {
	// 100 characters each; what stands after the 60th is past what the
	// unpaid /browse preview shows, and inside the 80 the timeline used to
	// show everyone.
	const GATED_HEAD = "GATED-HEAD";
	const OPEN_HEAD = "OPEN-HEAD";
	const gatedText = `${GATED_HEAD} ${"g".repeat(51)} GATED-ONLY-TAIL ${"g".repeat(20)}`;
	const openText = `${OPEN_HEAD} ${"o".repeat(53)} OPEN-TAIL ${"o".repeat(20)}`;
	const HP = "0xaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const HG = "0xbbb2bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
	const HR = "0xccc3cccccccccccccccccccccccccccccccccccc";
	const index: ArchiveIndex = {
		version: 1,
		updatedAt: T0,
		// a reply TO the paywalled cast, the paywalled cast, an open one
		casts: {
			[HR]: [7, T0 + 2_000, HG, 1, 0, "a reply to the gated cast"],
			[HG]: [1, T0 + 1_000, null, null, 0, gatedText],
			[HP]: [7, T0, null, null, 0, openText],
		},
		deleted: {},
		quotes: {},
		users: {
			"1": { username: "gated" },
			"7": { username: "opener" },
		},
		fids: {
			"1": { active: true, username: "gated" },
			"7": { active: true, username: "opener" },
		},
		rendered: {},
	};
	const render = async (gated: {
		gatedUsername?: string;
		gatedPreviewLength?: number;
	}) =>
		(
			await timelineHtml(index, {
				limit: 20,
				previewLength: 80,
				spamaway: false,
				textfilters: [],
				...gated,
			})
		).text();

	test("the paywalled account's casts show no more than its unpaid preview length — in their own row and quoted in a reply", async () => {
		const html = await render({
			gatedUsername: "gated",
			gatedPreviewLength: 60,
		});
		expect(html).not.toContain("GATED-ONLY-TAIL");
		// exactly the preview: the first 60 characters, then the ellipsis
		expect(html).toContain(`${gatedText.slice(0, 60)}…`);
		// the row of the reply quotes its (paywalled) parent under the same cap
		expect(html.split(`${gatedText.slice(0, 60)}…`).length - 1).toBe(2);
		// everyone else keeps the timeline's own, longer preview
		expect(html).toContain(`${openText.slice(0, 80)}…`);
	});

	test("a paywalled account named without a preview length: none of its text is shown", async () => {
		const html = await render({ gatedUsername: "gated" });
		expect(html).not.toContain(GATED_HEAD);
		// the reply to it still says whose cast it answers
		expect(html).toContain("reply to");
		expect(html).toContain(`${openText.slice(0, 80)}…`);
	});

	test("no paywalled account named: every cast gets the full preview length", async () => {
		const html = await render({});
		expect(html).toContain("GATED-ONLY-TAIL");
		expect(html).toContain(`${openText.slice(0, 80)}…`);
	});
});

describe("spamThresholdFromQuery", () => {
	test("parses 0-100, clamps and defaults", () => {
		expect(spamThresholdFromQuery(undefined)).toBe(0);
		expect(spamThresholdFromQuery("")).toBe(0);
		expect(spamThresholdFromQuery("70")).toBe(70);
		expect(spamThresholdFromQuery("85.9")).toBe(86);
		expect(spamThresholdFromQuery("-5")).toBe(0);
		expect(spamThresholdFromQuery("150")).toBe(100);
		expect(spamThresholdFromQuery("abc")).toBe(0);
	});
});

describe("timeline spam-score slider", () => {
	test("hides casts scoring at/above the threshold, keeps unscored", async () => {
		resetSpamScoreCache();
		// H1 = 0.95 spam, H2 = 0.10, H3 = unscored (null)
		const fetcher: ScoreFetcher = async () =>
			Response.json({
				[H1.toLowerCase()]: 0.95,
				[H2.toLowerCase()]: 0.1,
				[H3.toLowerCase()]: null,
			});

		const res = await timelineHtml(fixtureIndex, {
			limit: 20,
			previewLength: 80,
			spamaway: true,
			textfilters: [],
			spamThreshold: 70,
			scoreFetcher: fetcher,
		});
		const html = await res.text();
		expect(html).toContain("a genuine conversation");
		expect(html).toContain("unscored cast yet");
		expect(html).not.toContain("definitely spam cast words");
		expect(html).toContain('id="spam-threshold"');
		expect(html).toContain('value="70"');
	});

	test("threshold 0 = filter off, no score fetch", async () => {
		resetSpamScoreCache();
		let calls = 0;
		const fetcher: ScoreFetcher = async () => {
			calls += 1;
			return Response.json({});
		};
		const res = await timelineHtml(fixtureIndex, {
			limit: 20,
			previewLength: 80,
			spamaway: true,
			textfilters: [],
			spamThreshold: 0,
			scoreFetcher: fetcher,
		});
		expect(res.status).toBe(200);
		expect(calls).toBe(0);
	});

	test("null scores keep casts visible (fail-open)", async () => {
		resetSpamScoreCache();
		const fetcher: ScoreFetcher = async () => Response.json({});
		const res = await timelineHtml(fixtureIndex, {
			limit: 20,
			previewLength: 80,
			spamaway: true,
			textfilters: [],
			spamThreshold: 70,
			scoreFetcher: fetcher,
		});
		const html = await res.text();
		expect(html).toContain("definitely spam cast words");
	});
});

describe("timeline search (?q)", () => {
	// Same fixture shape as the paywalled-account block: the paywalled cast
	// (100 characters), an open one, a reply TO the paywalled cast, and one
	// whose full text is far past its 200-character indexed preview — only
	// the search map's entry can match it past there.
	const GATED_HEAD = "GATED-HEAD";
	const gatedText = `${GATED_HEAD} ${"g".repeat(51)} GATED-ONLY-TAIL ${"g".repeat(20)}`;
	const openText = `OPEN-HEAD ${"o".repeat(53)} OPEN-TAIL ${"o".repeat(20)}`;
	const HP = "0xaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const HG = "0xbbb2bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
	const HR = "0xccc3cccccccccccccccccccccccccccccccccccc";
	const HZ = "0xddd4dddddddddddddddddddddddddddddddddddd";
	const searchIndex: ArchiveIndex = {
		version: 1,
		updatedAt: T0,
		casts: {
			[HR]: [7, T0 + 3_000, HG, 1, 0, "a reply to the gated cast"],
			[HG]: [1, T0 + 2_000, null, null, 0, gatedText],
			[HZ]: [7, T0 + 1_000, null, null, 0, "z".repeat(200)],
			[HP]: [7, T0, null, null, 0, openText],
		},
		deleted: {},
		quotes: {},
		users: {
			"1": { username: "gated" },
			"7": { username: "opener" },
		},
		fids: {},
		rendered: {},
	};
	const render = async (
		q: string,
		limit = 20,
		searchTexts?: Record<string, string>,
	) =>
		(
			await timelineHtml(searchIndex, {
				limit,
				previewLength: 80,
				spamaway: false,
				textfilters: [],
				gatedUsername: "gated",
				gatedPreviewLength: 60,
				q,
				searchTexts,
			})
		).text();

	test("a paywalled cast is findable by gated text beyond its preview — the result shows only the public preview", async () => {
		// The map carries the full text; SECRET-GATED-TAIL exists nowhere an
		// unpaid visitor can read. Lowercase query: matching is
		// case-insensitive.
		const html = await render("secret-gated-tail", 20, {
			[HG]: `${gatedText} SECRET-GATED-TAIL`,
		});
		expect(html).toContain("1 result");
		// the preview shown is exactly what the feed already shows everyone:
		// the first 60 characters, then the ellipsis
		expect(html).toContain(`${gatedText.slice(0, 60)}…`);
		// plus the marker that more than the preview matched
		expect(html).toContain("full text matched");
		// and not one character past it — in the map's casing or lowercased
		// (the query echo only ever contains "secret-gated-tail", so the
		// lowercase full string has teeth here)
		expect(html).not.toContain("SECRET-GATED-TAIL");
		expect(html).not.toContain("GATED-ONLY-TAIL");
		expect(html).not.toContain("gated-only-tail");
		// the row still links to the page that sells the cast
		const basename = hash2filename(HG, new Date(T0 + 2_000));
		expect(html).toContain(
			`href="/browse/gated/${encodeURIComponent(basename)}"`,
		);
		// search mode: no spam controls, no pref-sync script
		expect(html).not.toContain("nano-farchiver:timeline:spamaway");
		expect(html).not.toContain("spamaway-toggle");
	});

	test("an open cast is findable by full text past its indexed preview", async () => {
		// the needle sits at character 201+; the map is the only place it exists
		const html = await render("secret-qq-fin", 20, {
			[HZ]: `${"z".repeat(200)} SECRET-QQ-FIN`,
		});
		expect(html).toContain("1 result");
		expect(html).toContain(`${"z".repeat(80)}…`);
		// an open row gets no paywall marker
		expect(html).not.toContain("full text matched");
		expect(html).not.toContain("SECRET-QQ-FIN");
	});

	test("an open cast shows its usual public snippet (preview fallback when the map lacks the hash)", async () => {
		const html = await render("OPEN-TAIL", 20, { [HG]: gatedText });
		expect(html).toContain(`${openText.slice(0, 80)}…`);
	});

	test("a matching reply quotes its paywalled parent's public preview", async () => {
		const html = await render("a reply to the gated");
		expect(html).toContain("a reply to the gated cast");
		expect(html).toContain("reply to");
		// the parent's 60-character cut — what the feed already shows — and
		// nothing past it
		expect(html).toContain(`${gatedText.slice(0, 60)}…`);
		expect(html).not.toContain("GATED-ONLY-TAIL");
	});

	test("every whitespace-separated term must match", async () => {
		const html = await render("reply cast");
		expect(html).toContain("a reply to the gated cast");
		expect(html).not.toContain("OPEN-HEAD");
	});

	test("no matches: 0 results, page still renders", async () => {
		const html = await render("qqqq-nothing");
		expect(html).toContain("0 results");
		expect(html).toContain('name="q"');
	});

	test("whitespace-only query: the feed, not a search", async () => {
		const html = await render("   ");
		expect(html).toContain("latest casts");
		// feed-mode controls (and their script) are back
		expect(html).toContain("nano-farchiver:timeline:spamaway");
	});

	test("the query is echoed escaped", async () => {
		const html = await render('"><script>alert(1)</script>');
		expect(html).not.toContain("<script>alert");
		expect(html).toContain("&lt;script&gt;alert(1)");
	});

	test("matches cap at the limit, newest first, with the count stated", async () => {
		// "a" hits all three casts with an 'a' in their preview; the z-cast
		// matches nothing
		const html = await render("a", 2);
		expect(html).toContain("3 results");
		expect(html).toContain("(showing the newest 2)");
		// newest first: the reply and the paywalled cast, not the older ones
		expect(html).toContain("a reply to the gated cast");
		expect(html).toContain("full text matched");
		expect(html).not.toContain("OPEN-HEAD");
	});
});
