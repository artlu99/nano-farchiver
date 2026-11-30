import { describe, expect, test } from "bun:test";
import { composeFlushFailure, messageOf } from "./flushFailure";

describe("composeFlushFailure", () => {
	test("names the flush failure first and keeps the run's error as the cause", () => {
		const flushError = new Error("S3 PUT meta/index.json: HTTP 503");
		const runError = new Error("No response received from API");

		const composed = composeFlushFailure(flushError, runError);

		// a new error: neither failure thrown on its own
		expect(composed).not.toBe(flushError);
		expect(composed).not.toBe(runError);
		expect(composed.message).toContain("S3 PUT meta/index.json: HTTP 503");
		expect(composed.message).toContain("No response received from API");
		// the dropped index writes are the bigger loss, so the flush leads
		expect(composed.message.indexOf("HTTP 503")).toBeLessThan(
			composed.message.indexOf("No response"),
		);
		expect(composed.cause).toBe(runError);
	});

	test.each([
		["strings", "S3 PUT meta/index.json: HTTP 503", "feed down"],
		["numbers", 503, 42],
		["undefined", undefined, undefined],
	])("reasons that are not Errors (%s) still appear", (_kind, flushError, runError) => {
		const composed = composeFlushFailure(flushError, runError);

		expect(composed.message).toContain(`dropped: ${String(flushError)}`);
		expect(composed.message).toContain(`also failed: ${String(runError)}`);
		expect(composed.cause).toBe(runError);
	});
});

describe("messageOf", () => {
	test("an Error reports its message, anything else its string form", () => {
		expect(messageOf(new Error("boom"))).toBe("boom");
		expect(messageOf("plain string")).toBe("plain string");
		expect(messageOf(42)).toBe("42");
		expect(messageOf(undefined)).toBe("undefined");
	});
});
