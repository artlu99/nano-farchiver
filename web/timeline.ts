import { escapeHtml, hash2filename } from "../src/lib/helpers";
import type { ArchiveIndex } from "../src/store/indexModel";
import { renderPage } from "./page";
import { getSpamScores, type ScoreFetcher } from "./spam-scores";

export interface TimelineOptions {
	limit: number;
	previewLength: number;
	spamaway: boolean;
	textfilters: string[];
	/** Hide casts scoring ≥ this % spam (Quilcast). 0 = off. */
	spamThreshold?: number;
	/** DI: score fetcher for tests (defaults to global fetch). */
	scoreFetcher?: ScoreFetcher;
	/**
	 * The paywalled account. Its casts are sold on /browse, where an unpaid
	 * visitor gets at most `gatedPreviewLength` characters, so this page
	 * shows at most that number of their text — in the cast's own row and in
	 * the reply-hint of any reply to it. The number is measured on
	 * different things: here on the cast's plain text, on /browse on the
	 * rendered file (where a mention is `[@name](../_users_/name.md)`), so
	 * for a cast that opens with mentions /browse shows less. Unset, or
	 * without a length: none of their text.
	 */
	gatedUsername?: string;
	gatedPreviewLength?: number;
	/**
	 * ?q — a query with non-whitespace characters (it is trimmed) renders
	 * search results instead of the latest-casts feed. Matching runs over
	 * `searchTexts` — the full text the writer syncs into meta/search.json —
	 * falling back to the indexed preview for any hash the map doesn't
	 * have yet (the map is eventually consistent). The paywalled account's
	 * full text participates, so their casts are findable; the results
	 * themselves show the same preview the feed shows everyone, plus a
	 * marker on paywalled rows that the full text matched. Search ignores
	 * spamaway and the spam-score filter: a lookup must not hide its own
	 * matches.
	 */
	q?: string;
	/** Full text per hash (meta/search.json). Absent hash → preview match. */
	searchTexts?: Record<string, string>;
}

const escapeRegExp = (s: string): string =>
	s.replace(/[.*+?${}()|[\]\\]/g, "\\$&");

const spamRegex = (words: string[]): RegExp | null => {
	const cleaned = words.map((w) => w.trim()).filter(Boolean);
	if (cleaned.length === 0) return null;
	return new RegExp(`\\b(?:${cleaned.map(escapeRegExp).join("|")})\\b`, "i");
};

const snippet = (preview: string, maxLen: number): string => {
	const t = preview.replace(/\s+/g, " ").trim();
	return t.length <= maxLen ? t : `${t.slice(0, maxLen)}…`;
};

/**
 * The global timeline, computed entirely from the index (previews ride along
 * in cast entries — no per-row object GETs). Same UTC-day grouping and
 * reply-hint shape as the Bun stack's /timeline.
 */
export const timelineHtml = async (
	index: ArchiveIndex,
	options: TimelineOptions,
): Promise<Response> => {
	const {
		limit,
		previewLength,
		spamaway,
		spamThreshold = 0,
		scoreFetcher,
	} = options;
	const rx = spamaway ? spamRegex(options.textfilters) : null;

	// Search mode: every whitespace-separated term must appear (plain,
	// case-insensitive substring) in the cast's full text — the search map's
	// entry where one exists, else the indexed preview.
	const query = (options.q ?? "").trim();
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
	const searchMode = terms.length > 0;
	const matchesQuery = (hash: string, preview: string): boolean => {
		const hay = (options.searchTexts?.[hash] ?? preview).toLowerCase();
		return terms.every((t) => hay.includes(t));
	};

	const rows = Object.entries(index.casts)
		.map(([hash, entry]) => ({
			hash,
			fid: entry[0],
			ts: entry[1],
			parentHash: entry[2],
			preview: entry[5],
		}))
		.filter((row) => index.deleted[row.hash] === undefined)
		.filter((row) => (searchMode ? matchesQuery(row.hash, row.preview) : true))
		.filter((row) => {
			if (!rx || searchMode) return true;
			return !rx.test(row.preview);
		})
		.sort((a, b) => b.ts - a.ts);

	// Score filtering (Quilcast) applies to the prefetch window only — one
	// batched lookup, ≤ 100 hashes; null/unscored casts stay visible. Search
	// results skip it entirely: no score fetch, no matches hidden.
	let window = searchMode ? rows : rows.slice(0, limit * 2);
	if (!searchMode && spamThreshold > 0 && window.length > 0) {
		const hiddenHashes = new Set<string>();
		const scores = await getSpamScores(
			window.map((row) => row.hash),
			scoreFetcher,
		);
		for (const row of window) {
			const score = scores.get(row.hash);
			if (
				score !== null &&
				score !== undefined &&
				score * 100 >= spamThreshold
			) {
				hiddenHashes.add(row.hash);
			}
		}
		window = window.filter((row) => !hiddenHashes.has(row.hash));
	}

	const visible = window.slice(0, limit);
	const totalMatches = searchMode ? rows.length : 0;
	const usernameOf = (fid: number): string =>
		index.users[String(fid)]?.username ?? `fid:${fid}`;
	// How much of a cast's text is shown. Everyone gets `previewLength`; the
	// paywalled account the preview length /browse caps its unpaid preview
	// at (this page used to show 80 characters of their casts to all).
	const shown = (fid: number, preview: string): string =>
		snippet(
			preview,
			usernameOf(fid) === options.gatedUsername
				? (options.gatedPreviewLength ?? 0)
				: previewLength,
		);

	let body = `<div class="breadcrumb"><a href="/browse">out</a> / <span>timeline</span></div>`;
	body += `<h1>Timeline</h1>`;
	// The search box is plain form-GET — it submits ?q and the server
	// re-renders, exactly how the spam controls already work. An empty
	// submit (?q=) lands back on the feed, which is the "clear".
	const searchForm = `<form class="timeline-search" role="search" method="get" action="/timeline"><input type="search" name="q" value="${escapeHtml(query)}" placeholder="search casts" aria-label="Search casts" autocomplete="off"><button type="submit">search</button></form>`;
	body += `<div class="timeline-controls">${searchForm}${searchMode ? "" : `<label class="timeline-toggle" for="spamaway-toggle"><input type="checkbox" id="spamaway-toggle" autocomplete="off"> <span>spamaway</span></label><label class="timeline-slider" for="spam-threshold">spam &ge; <span id="spam-threshold-value">${spamThreshold}</span>%</label><input type="range" id="spam-threshold" min="0" max="100" step="5" value="${spamThreshold}" autocomplete="off">`}</div>`;
	body += searchMode
		? `<p>“${escapeHtml(query)}” — ${totalMatches} result${totalMatches === 1 ? "" : "s"}${totalMatches > visible.length ? ` (showing the newest ${visible.length})` : ""}</p>`
		: `<p>Showing ${visible.length} latest casts</p>`;

	const days = new Map<string, typeof visible>();
	for (const row of visible) {
		const day = new Date(row.ts).toISOString().slice(0, 10);
		const arr = days.get(day) ?? [];
		arr.push(row);
		days.set(day, arr);
	}
	const sortedDays = [...days.keys()].sort().reverse();

	// spamaway toggle: checkbox reflects effective state; changing it rewrites
	// the URL param and reloads (server re-renders with the filter applied).
	// localStorage persists the choice across visits, mirroring the old
	// Bun stack's behavior.
	const controlsScript = `
(() => {
  const SPAMAWAY_KEY = "nano-farchiver:timeline:spamaway";
  const THRESHOLD_KEY = "nano-farchiver:timeline:spam-threshold";
  const box = document.getElementById("spamaway-toggle");
  const slider = document.getElementById("spam-threshold");
  const value = document.getElementById("spam-threshold-value");
  const url = new URL(location.href);
  const hasSpamParam = url.searchParams.has("spamaway");
  const hasThresholdParam = url.searchParams.has("spam");

  let spamEnabled = true;
  let threshold = 0;
  try {
    const s = localStorage.getItem(SPAMAWAY_KEY);
    if (s === "0") spamEnabled = false;
    if (s === "1") spamEnabled = true;
    const t = Number(localStorage.getItem(THRESHOLD_KEY));
    if (Number.isFinite(t) && t >= 0) threshold = Math.min(100, Math.round(t));
  } catch {}

  // URL param (server-rendered state) is authoritative when present;
  // Safari's form restoration otherwise reverts controls on navigation.
  const urlThreshold = Number(url.searchParams.get("spam"));
  if (Number.isFinite(urlThreshold) && url.searchParams.has("spam")) {
    threshold = Math.min(100, Math.max(0, Math.round(urlThreshold)));
  }
  const urlSpamaway = url.searchParams.get("spamaway");
  if (urlSpamaway === "0") spamEnabled = false;
  if (urlSpamaway === "1") spamEnabled = true;

  const reflect = () => {
    if (box) box.checked = spamEnabled;
    if (slider) slider.value = String(threshold);
    if (value) value.textContent = String(threshold);
  };
  reflect();
  // Safari restores form controls after navigation — re-assert on pageshow.
  window.addEventListener("pageshow", reflect);

  // Align URL with stored prefs (one navigation at most).
  const needs = [];
  if (!hasSpamParam && !spamEnabled) needs.push(["spamaway", "0"]);
  if (!hasThresholdParam && threshold > 0) needs.push(["spam", String(threshold)]);
  if (needs.length > 0) {
    for (const [k, v] of needs) url.searchParams.set(k, v);
    location.replace(url.toString());
    return;
  }

  const sync = (params) => {
    const fresh = new URL(location.href);
    for (const [k, v] of params) fresh.searchParams.set(k, v);
    location.replace(fresh.toString());
  };
  const DEBOUNCE_MS = 150;
  let timer = 0;
  const debouncedSync = (params) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => sync(params), DEBOUNCE_MS);
  };

  if (box) box.addEventListener("change", () => {
    sync([["spamaway", box.checked ? "1" : "0"]]);
  });
  if (slider) {
    slider.addEventListener("input", () => {
      if (value) value.textContent = slider.value;
    });
    slider.addEventListener("change", () => {
      debouncedSync([["spam", slider.value]]);
    });
  }
})();
`;

	for (const day of sortedDays) {
		const dayRows = days.get(day) ?? [];
		body += `<h2 class="day" id="${escapeHtml(day)}">${escapeHtml(day)}</h2>`;
		for (const row of dayRows) {
			const username = usernameOf(row.fid);
			const basename = hash2filename(row.hash, new Date(row.ts));
			const href = `/browse/${encodeURIComponent(username)}/${encodeURIComponent(basename)}`;
			// forkcaster.xyz mirrors cast URLs (short or full hash) — same
			// external permalink the Bun stack's timeline rendered
			const forkHref = `https://forkcaster.xyz/${encodeURIComponent(username)}/${row.hash}`;
			body += `<article class="cast-row">`;
			body += `<div class="cast-meta"><a href="${escapeHtml(href)}">@${escapeHtml(username)}</a> · <code><a href="${escapeHtml(forkHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(row.hash.slice(0, 10))}</a></code></div>`;
			// A result shows the same preview the feed shows everyone — for
			// the paywalled account the 60 characters an unpaid visitor may
			// read. The match itself may have hit text past that preview
			// (the map carries the full text), so a paywalled row is marked
			// to say more than the preview shows matched; the row's link is
			// where the paywall sells the rest.
			const gatedRow = username === options.gatedUsername;
			let textHtml = escapeHtml(shown(row.fid, row.preview));
			if (searchMode && gatedRow) {
				textHtml += ` <span class="gated-match">🔒 full text matched</span>`;
			}
			body += `<div class="cast-snippet">${textHtml}</div>`;

			if (row.parentHash) {
				const parent = index.casts[row.parentHash];
				if (parent && index.deleted[row.parentHash] === undefined) {
					const parentUsername = usernameOf(parent[0]);
					const parentBasename = hash2filename(
						row.parentHash,
						new Date(parent[1]),
					);
					const parentHref = `/browse/${encodeURIComponent(parentUsername)}/${encodeURIComponent(parentBasename)}`;
					body += `<p class="reply-hint">↳ reply to <a href="${escapeHtml(parentHref)}">@${escapeHtml(parentUsername)}</a> — ${escapeHtml(shown(parent[0], parent[5]))}</p>`;
				} else {
					body += `<p class="reply-hint">↳ reply (parent unavailable)</p>`;
				}
			}
			body += `</article>`;
		}
	}

	// The spam controls' pref-sync script is a feed-mode concern; a search
	// page must not redirect itself.
	if (!searchMode) body += `<script>${controlsScript}</script>`;

	return renderPage({
		title: "Timeline",
		bodyHtml: body,
		cacheControl: "no-store", // parameter-dependent page (?spam, ?spamaway, ?q)
	});
};
