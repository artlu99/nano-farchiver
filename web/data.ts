import {
	type ArchiveIndex,
	emptyIndex,
	getJSON,
	loadIndex,
	type SearchIndexFile,
	searchIndexKey,
	textfiltersKey,
} from "../src/store/indexModel";
import { type ArchiveStore, bytesToText } from "../src/store/types";
import { type Env, getStore } from "./env";

/**
 * Per-isolate index cache with a short TTL (MIGRATION.md §4.2). Every cache
 * miss is one index GET; page-level object GETs are on top of this. The
 * conditional-GET (If-None-Match) revalidation is a later refinement —
 * plain TTL revalidation keeps v1 simple and correct (≤60 s staleness).
 */
const INDEX_TTL_MS = 60_000;

let cache: { index: ArchiveIndex; at: number } | null = null;
let inflight: Promise<ArchiveIndex> | null = null;

export const getIndex = async (env: Env): Promise<ArchiveIndex> => {
	if (cache && Date.now() - cache.at < INDEX_TTL_MS) return cache.index;
	if (inflight) return inflight;
	inflight = (async () => {
		try {
			const index = (await loadIndex(getStore(env)))?.index ?? emptyIndex();
			cache = { index, at: Date.now() };
			return index;
		} finally {
			inflight = null;
		}
	})();
	return inflight;
};

/**
 * meta/search.json — the full-text search map (hash → text) the writer's
 * per-run sync maintains. Same per-isolate TTL pattern as the index, and
 * fetched only by search routes: feed pages never load it. Eventually
 * consistent by design — up to one run behind the archive.
 */
let textsCache: { texts: Record<string, string>; at: number } | null = null;
let textsInflight: Promise<Record<string, string>> | null = null;

export const getSearchTexts = async (
	env: Env,
): Promise<Record<string, string>> => {
	if (textsCache && Date.now() - textsCache.at < INDEX_TTL_MS) {
		return textsCache.texts;
	}
	if (textsInflight) return textsInflight;
	textsInflight = (async () => {
		try {
			const file = await getJSON<SearchIndexFile>(
				getStore(env),
				searchIndexKey,
			);
			const texts = file?.texts ?? {};
			textsCache = { texts, at: Date.now() };
			return texts;
		} finally {
			textsInflight = null;
		}
	})();
	return textsInflight;
};

/**
 * config/textfilters.jsonl — one JSON-encoded string per line, matched
 * case-insensitively against cast text by /timeline's spamaway filter.
 * Malformed lines are skipped.
 */
export const getTextfilters = async (
	store: ArchiveStore,
): Promise<string[]> => {
	const obj = await store.get(textfiltersKey);
	if (!obj) return [];
	const filters: string[] = [];
	for (const line of bytesToText(obj.body).split(/\r?\n/)) {
		const t = line.trim();
		if (!t) continue;
		try {
			const parsed: unknown = JSON.parse(t);
			if (typeof parsed === "string" && parsed.trim()) {
				filters.push(parsed.trim());
			}
		} catch {
			// skip malformed filter lines
		}
	}
	return filters;
};
