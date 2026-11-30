import { Marked, type Tokens } from "marked";
import { escapeHtml } from "../src/lib/helpers";

import type { ArchiveStore } from "../src/store/types";
import {
	breadcrumb,
	extractCastText,
	parseFrontmatter,
	renderPage,
	type StatTile,
	statsHtml,
} from "./page";

/**
 * The archive renders markdown that embeds UNTRUSTED text: every archived
 * cast's text (hundreds of authors), plus link/image metadata scraped from
 * arbitrary sites. marked passes raw HTML through untouched and no longer
 * checks link schemes, so without this a cast containing
 * `<img src=x onerror=…>` — or an og:title crafted to break out of the
 * `alt="…"` attribute the embed renderer writes — would execute on the
 * archive's origin.
 *
 * Allowed: exactly what the archive's own renderer emits.
 *   - `<img src="https://…" [height="N"] [width="N"] alt="…">` — embed
 *     previews, channel icons, avatars (src/lib/markdown.ts). Matched
 *     strictly: an alt containing `"` or `<>` breaks the shape and the
 *     whole tag is shown as text instead of trusted — judged per tag, since
 *     the parser hands over whole blocks (see safeHtml).
 *   - http(s) and relative (archive-internal) links and images.
 * Everything else is escaped, never dropped, so nothing is silently lost.
 */
const ARCHIVE_IMG =
	/^<img src="(https:\/\/[^"<>]+)"(?: height="\d+")?(?: width="\d+")? alt="[^"<>]*" \/>$/;

/** marked's own URL encoding, behind an http(s)-or-relative scheme check. */
const safeHref = (href: string | null): string | null => {
	if (href === null) return null;
	const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(href);
	if (hasScheme && !/^https?:/i.test(href)) return null;
	try {
		return encodeURI(href).replace(/%25/g, "%");
	} catch {
		return null;
	}
};

/**
 * Untrusted raw HTML, escaped — except the archive's own <img>, judged ONE
 * TAG AT A TIME. The Markdown parser hands over whole blocks, and in the
 * archive's own layout an avatar line is followed directly by `---`, which
 * makes the two one block: judged as a whole, that block failed the image
 * check and every user page showed its avatar as raw text. Per tag the
 * guarantee is the same as before — every other tag is escaped, so no
 * raw-text element (script, style, textarea, title) is ever open for an
 * image to break out of — and an image that does not match the archive's
 * exact shape exactly is escaped with the rest.
 */
const safeHtml = (text: string): string =>
	text
		.split(/(<[^>]*>)/)
		.map((part) => (ARCHIVE_IMG.test(part) ? part : escapeHtml(part)))
		.join("");

const archiveMarked = new Marked({
	renderer: {
		html({ text }: Tokens.HTML | Tokens.Tag): string {
			return safeHtml(text);
		},
		link({ href, title, text, tokens, autolink }: Tokens.Link): string {
			const inner = autolink
				? escapeHtml(text)
				: this.parser.parseInline(tokens);
			const safe = safeHref(href);
			if (safe === null) return inner;
			const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
			return `<a href="${escapeHtml(safe)}"${titleAttr}>${inner}</a>`;
		},
		image({ href, title, text, tokens }: Tokens.Image): string {
			const alt = tokens
				? this.parser.parseInline(tokens, this.parser.textRenderer)
				: text;
			const safe = safeHref(href);
			if (safe === null) return escapeHtml(alt);
			const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
			return `<img src="${escapeHtml(safe)}" alt="${escapeHtml(alt)}"${titleAttr}>`;
		},
	},
});

/** Markdown → HTML for an archived file, with untrusted markup escaped (see above). */
export const renderMarkdown = (body: string): string =>
	archiveMarked.parse(body) as string;

/** Username directories under out/ (ListObjectsV2 with a delimiter). */
export const listUsernames = async (store: ArchiveStore): Promise<string[]> => {
	const page = await store.list("out/", { delimiter: "/" });
	return page.prefixes
		.map((prefix) => prefix.replace(/^out\//, "").replace(/\/$/, ""))
		.sort((a, b) => a.localeCompare(b));
};

/** Rendered files for one user, newest first (names start with YYYYMMDD). */
export const listUserFiles = async (
	store: ArchiveStore,
	username: string,
): Promise<string[]> => {
	const prefix = `out/${username}/`;
	const keys: string[] = [];
	let token: string | undefined;
	do {
		const page = await store.list(prefix, { maxKeys: 1000, token });
		for (const key of page.keys) {
			if (key.endsWith(".md")) keys.push(key.slice(prefix.length));
		}
		token = page.truncated ? page.nextToken : undefined;
	} while (token);
	return keys.sort((a, b) => b.localeCompare(a));
};

const entryLink = (
	username: string,
	filename: string,
	isDir: boolean,
): string => {
	const href = `/browse/${encodeURIComponent(username)}${filename ? `/${encodeURIComponent(filename)}` : "/"}`;
	const cls = isDir ? ` class="dir"` : "";
	return `<li${cls}><a href="${href}">${escapeHtml(isDir ? `${username}/` : filename)}</a></li>`;
};

export const browseRootHtml = (
	usernames: string[],
	tiles: StatTile[],
	histogram: { month: string; count: number }[],
	totalFiles: number,
): Response => {
	let body = breadcrumb([]);
	try {
		body += statsHtml(tiles, histogram);
	} catch {
		// glance is best-effort — never break the listing
	}
	body += `<h1>out</h1><p>${usernames.length} entries · ${totalFiles} rendered casts</p>`;
	body += `<ul class="entries">${usernames
		.map((u) => entryLink(u, "", true))
		.join("")}</ul>`;
	return renderPage({ title: "out", bodyHtml: body });
};

export const browseUserHtml = (username: string, files: string[]): Response => {
	let body = breadcrumb([username]);
	body += `<h1>${escapeHtml(username)}</h1><p>${files.length} ${
		files.length === 1 ? "entry" : "entries"
	}</p>`;
	body += `<ul class="entries">${files
		.map((f) => entryLink(username, f, false))
		.join("")}</ul>`;
	return renderPage({ title: username, bodyHtml: body });
};

/**
 * Cache policy for everything served below the paywall (preview, paid page):
 * one visitor's answer is not the next one's. A paid page is a 200 for the
 * same URL an unpaid visitor requests, so a cache that stored it would hand
 * the paid content to whoever asked next.
 */
export const GATED_PAGE_CACHE = "private, no-store";

/** Markdown file → HTML page (frontmatter table + marked body). */
export const browseFileHtml = (
	markdown: string,
	username: string,
	filename: string,
	cacheControl?: string,
): Response => {
	const { frontmatter, body } = parseFrontmatter(markdown);
	const title = filename.replace(/\.md$/, "");

	let html = breadcrumb([username, filename]);
	html += renderMarkdown(body);

	if (Object.keys(frontmatter).length > 0) {
		html += `<dl>`;
		for (const [key, value] of Object.entries(frontmatter)) {
			html += `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`;
		}
		html += `</dl>`;
	}
	return renderPage({
		title,
		bodyHtml: html,
		...(cacheControl ? { cacheControl } : {}),
	});
};

/** Truncated preview + x402 pay link (pre-paywall state of a gated file). */
export const browsePreviewHtml = (
	markdown: string,
	username: string,
	filename: string,
	previewLength: number,
	cacheControl?: string,
): Response => {
	const { frontmatter, body } = parseFrontmatter(markdown);
	const castText = extractCastText(body);
	const truncated = castText.slice(0, previewLength);
	const href = `/browse/${encodeURIComponent(username)}/${encodeURIComponent(filename)}?pay=1`;

	let html = breadcrumb([username, filename]);
	html += `<div class="preview">`;
	html += `<p class="preview-text">${escapeHtml(truncated)}${castText.length > previewLength ? "..." : ""}</p>`;
	html += `<a class="pay-link" href="${escapeHtml(href)}">Read full cast via x402</a>`;
	html += `</div>`;
	if (Object.keys(frontmatter).length > 0) {
		html += `<dl>${Object.entries(frontmatter)
			.map(
				([key, value]) =>
					`<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`,
			)
			.join("")}</dl>`;
	}
	return renderPage({
		title: filename.replace(/\.md$/, ""),
		bodyHtml: html,
		...(cacheControl ? { cacheControl } : {}),
	});
};

export const notFoundHtml = (): Response =>
	new Response("not found", { status: 404 });
