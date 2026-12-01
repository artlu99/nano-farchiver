import { hash2filename, normalizeHash } from "../src/lib/helpers";
import {
	DEFAULT_MIN_AGE_DAYS,
	type PurgePolicy,
	policyFromEnvValue,
	policyFromStored,
} from "../src/lib/policy";
import { backupManifestKey, outKey, settingKey } from "../src/store/indexModel";
import { bytesToText } from "../src/store/types";
import { getIndex } from "./data";
import type { Env } from "./env";
import { archiverFid, getStore } from "./env";
import { type ArchiveStats, statsFromIndex } from "./page";

/** A cast's rendered file, as the index places it. */
export interface CastFile {
	username: string;
	filename: string;
}

/**
 * GET /api/cast/:hash, step one: WHERE the rendered file is. Only the index
 * is read — nothing of the cast itself — so the route can tell the author
 * (and so, whether the file is paywalled) before anything is fetched. An
 * unknown hash is answered here, with the one answer it gets whoever asks.
 */
export const castFile = async (
	env: Env,
	rawHash: string,
): Promise<CastFile | Response> => {
	const index = await getIndex(env);
	const hash = normalizeHash(rawHash);
	const entry = index.casts[hash];
	if (!entry) {
		return Response.json({ error: "cast not found" }, { status: 404 });
	}
	const username = index.users[String(entry[0])]?.username ?? `fid:${entry[0]}`;
	return {
		username,
		filename: hash2filename(hash, new Date(entry[1])),
	};
};

/** Step two: the file, as {markdown, filename}. */
export const castFileJson = async (
	env: Env,
	file: CastFile,
	cacheControl?: string,
): Promise<Response> => {
	const obj = await getStore(env).get(outKey(file.username, file.filename));
	if (!obj) {
		return Response.json(
			{ error: "markdown file not found in bucket" },
			{ status: 404 },
		);
	}
	return Response.json(
		{ markdown: bytesToText(obj.body), filename: file.filename },
		cacheControl ? { headers: { "Cache-Control": cacheControl } } : undefined,
	);
};

/** GET /status — {outstanding, completed} from the index (+ optional ?fid=). */
export const status = async (
	env: Env,
	fidParam?: string,
): Promise<Response> => {
	const index = await getIndex(env);
	const fid = fidParam !== undefined ? Number(fidParam) : undefined;
	const completed = Object.values(index.rendered).reduce(
		(sum, files) => sum + Object.keys(files).length,
		0,
	);
	const casts = Object.entries(index.casts);
	const total =
		fid !== undefined && Number.isFinite(fid)
			? casts.filter(([, entry]) => entry[0] === fid).length
			: casts.length;
	const completedForFid =
		fid !== undefined && Number.isFinite(fid)
			? Object.entries(index.rendered)
					.filter(([username]) => {
						// usernames↔fids: count only files whose owner matches
						const user = index.users[String(fid)]?.username;
						return username === user;
					})
					.reduce((sum, [, files]) => sum + Object.keys(files).length, 0)
			: completed;
	const payload = {
		outstanding: Math.max(0, total - completedForFid),
		completed: completedForFid,
	};
	return Response.json(payload, {
		headers: {
			ETag: `"${await sha1Hex(JSON.stringify(payload))}"`,
			"Cache-Control": "private, max-age=0, must-revalidate",
		},
	});
};

/** GET /api/archive/stats — same shape as the Bun stack's. */
export const archiveStats = async (env: Env): Promise<ArchiveStats> => {
	const index = await getIndex(env);
	const store = getStore(env);
	const p = await policy(env);
	const manifestObj = await store.get(backupManifestKey);
	const manifest: { verifiedHash: boolean; verifiedSig: boolean }[] = [];
	if (manifestObj) {
		for (const line of bytesToText(manifestObj.body).split("\n")) {
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line) as {
					verified?: { hash?: boolean; sig?: boolean };
				};
				manifest.push({
					verifiedHash: parsed.verified?.hash === true,
					verifiedSig: parsed.verified?.sig === true,
				});
			} catch {
				// skip malformed manifest lines
			}
		}
	}
	return statsFromIndex(index, p, manifest);
};

/** Purge policy from settings objects — same pure core as lib/config.ts. */
export const policy = async (env: Env): Promise<PurgePolicy> => {
	const store = getStore(env);
	const fid = archiverFid(env);
	const values: (string | undefined)[] = [];
	for (const key of [`purge_min_age_days:${fid}`, "purge_min_age_days"]) {
		const obj = await store.get(settingKey(key));
		if (!obj) continue;
		values.push(JSON.parse(bytesToText(obj.body)).value);
	}
	return (
		policyFromStored(values) ??
		policyFromEnvValue(env.PURGE_MIN_AGE_DAYS) ?? {
			minAgeDays: DEFAULT_MIN_AGE_DAYS,
			source: "default",
		}
	);
};

/** Web-worker SHA-1 for the /status ETag (WebCrypto — async, Workers-safe). */
const sha1Hex = async (input: string): Promise<string> => {
	const digest = await crypto.subtle.digest(
		"SHA-1",
		new TextEncoder().encode(input),
	);
	return [...new Uint8Array(digest)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
};
