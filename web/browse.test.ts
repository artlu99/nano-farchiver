import { describe, expect, test } from "bun:test";
import { renderMarkdown } from "./browse";

// Archived cast text is written by hundreds of people, and the embed
// metadata scraped into the files comes from arbitrary sites. The page must
// render the archive's OWN markup (embed <img> tags, links) and treat
// everything else as text.
describe("renderMarkdown — untrusted markup escaped, archive markup kept", () => {
	test("script and event-handler HTML in cast text is shown as text", () => {
		const html = renderMarkdown(
			`<script>alert(1)</script>\n\n<img src=x onerror=alert(1)> <a href="javascript:alert(2)">x</a>`,
		);
		expect(html).not.toContain("<script");
		expect(html).not.toContain("<img src=x");
		expect(html).not.toContain('<a href="javascript:');
		expect(html).toContain("&lt;script&gt;");
		expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
	});

	test("the archive's own embed <img> tags survive", () => {
		const preview = `<img src="https://example.com/pv.png" height="31" width="31" alt="preview" />`;
		const channel = `<img src="https://example.com/c.png" height="20" width="20" alt="chan" />`;
		const plain = `<img src="https://example.com/a.png" alt="a" />`;
		expect(renderMarkdown(preview)).toContain(preview);
		expect(renderMarkdown(channel)).toContain(channel);
		expect(renderMarkdown(plain)).toContain(plain);
	});

	test("an alt that could break out of its attribute is not trusted", () => {
		const injected = `<img src="https://example.com/p.png" alt="x" onerror="alert(1)" />`;
		const quoted = `<img src="https://example.com/p.png" alt="He said "hi"" />`;
		for (const tag of [injected, quoted]) {
			const html = renderMarkdown(tag);
			expect(html).not.toContain('<img src="https://example.com/p.png"');
			expect(html).toContain("&lt;img");
		}
		expect(renderMarkdown(injected)).not.toContain("<img");
	});

	test("non-http(s) img sources in archive-style tags are not trusted", () => {
		const html = renderMarkdown(`<img src="javascript:alert(1)" alt="x" />`);
		expect(html).toContain("&lt;img");
	});

	test("javascript: links and images are neutralised, their text kept", () => {
		const html = renderMarkdown(
			`[click](javascript:alert(1)) and ![pic](javascript:alert(2)) and [d](data:text/html,x)`,
		);
		expect(html).not.toContain("javascript:");
		expect(html).not.toContain("data:text/html");
		expect(html).toContain("click");
		expect(html).toContain("pic");
	});

	test("http(s) and archive-relative links and images are kept", () => {
		expect(renderMarkdown(`[a](https://example.com/x "t")`)).toContain(
			`<a href="https://example.com/x" title="t">a</a>`,
		);
		expect(renderMarkdown(`[u](../_users_/artlu.md)`)).toContain(
			`<a href="../_users_/artlu.md">u</a>`,
		);
		expect(
			renderMarkdown(`![embedded image](https://example.com/y.png)`),
		).toContain(`<img src="https://example.com/y.png" alt="embedded image">`);
		expect(renderMarkdown(`<https://example.com>`)).toContain(
			`href="https://example.com"`,
		);
	});

	test("ordinary markdown still renders", () => {
		const html = renderMarkdown(`hello **world**\n\n> quote: [@a](../a/x.md)`);
		expect(html).toContain("<strong>world</strong>");
		expect(html).toContain("<blockquote>");
	});

	test("the archive's own layout keeps its images: an avatar line followed directly by `---` is one HTML block", async () => {
		// every _users_ page is shaped like this (the image line, then the
		// frontmatter rule with no blank line between): judged as a whole, the
		// block failed the image check and the avatar showed as raw text
		const userPage = [
			"username: joysender",
			"fid: 2726056",
			"",
			'<img src="https://i.imgur.com/2oKIQwVh.jpg" height="100" width="100" alt="JoySender" />',
			"---",
			"bio: Sharing gifts and joy — just tag me",
		].join("\n");
		const html = renderMarkdown(userPage);
		expect(html).toContain(
			'<img src="https://i.imgur.com/2oKIQwVh.jpg" height="100" width="100" alt="JoySender" />',
		);
		expect(html).not.toContain("&lt;img");
	});

	test.each([
		// [markup, how many live <img> the page may contain]
		// the archive's own image, next to one that is not
		[
			'<img src="https://ok.example/a.png" height="100" width="100" alt="ok" />\n<img src=x onerror="alert(1)">',
			1,
		],
		// the archive's own image, followed by a script in the same block
		[
			'<img src="https://ok.example/a.png" height="100" width="100" alt="ok" />\n<script>alert(1)</script>',
			1,
		],
		// the archive's shape with an extra attribute slipped in
		[
			'<img src="https://ok.example/a.png" height="100" width="100" alt="ok" onerror="alert(1)" />',
			0,
		],
		// a `>` inside a quoted value
		['<img src="https://ok.example/a>b.png" onerror="alert(1)" />', 0],
		// an image inside what looks like a raw-text element (the element itself is escaped)
		[
			'<style>\n<img src="https://ok.example/a.png" height="1" width="1" alt="a" />\n</style>',
			1,
		],
	])("judged per tag, nothing else gets through: %j", async (markup, live) => {
		const html = renderMarkdown(markup);
		// every other tag is escaped — no live script, style, or handler anywhere
		expect(html).not.toContain("<script");
		expect(html).not.toContain("<style");
		expect(html).not.toMatch(/onerror="alert/);
		expect((html.match(/<img /g) ?? []).length).toBe(live);
	});
});
