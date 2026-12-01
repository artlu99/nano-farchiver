import { describe, expect, test } from "bun:test";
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
