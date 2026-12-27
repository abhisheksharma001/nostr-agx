import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { effectiveProfile } from "../lib/config.js";
import { EXIT } from "../lib/errors.js";
import { configPath } from "../lib/paths.js";
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";

let box: ReturnType<typeof sandbox>;

beforeEach(async () => {
	box = sandbox();
	expect((await agx("identity", "new")).code).toBe(EXIT.ok);
});

afterEach(() => {
	box.restore();
});

async function shown(): Promise<unknown> {
	const run = await agx("--json", "config", "show");
	expect(run.code).toBe(EXIT.ok);
	return (jsonDocuments(run.stdout).at(-1) as { readReceipts?: unknown }).readReceipts;
}

describe("the readReceipts setting", () => {
	it("is off when it was never set", async () => {
		expect(effectiveProfile("default").readReceipts).toBe(false);
		expect(await shown()).toBe(false);
		expect((await agx("config", "show")).stdout).not.toContain("readReceipts");
	});

	it("config set on turns it on, and config show lists it", async () => {
		expect((await agx("config", "set", "readReceipts", "on")).code).toBe(EXIT.ok);
		expect(effectiveProfile("default").readReceipts).toBe(true);
		expect(await shown()).toBe(true);
		expect((await agx("config", "show")).stdout).toMatch(/readReceipts\s+on/);
	});

	it("config set off turns it off again", async () => {
		await agx("config", "set", "readReceipts", "on");
		expect((await agx("config", "set", "readReceipts", "off")).code).toBe(EXIT.ok);
		expect(effectiveProfile("default").readReceipts).toBe(false);
	});

	it("is per profile", async () => {
		await agx("config", "set", "readReceipts", "on");
		expect(effectiveProfile("other").readReceipts).toBe(false);
	});

	it("refuses any other value, changes nothing and does not print the value", async () => {
		for (const value of ["yes", "true", "1", "ON", "", "nsec1pastedbymistake"]) {
			const run = await agx("config", "set", "readReceipts", value);
			expect(run.code).toBe(EXIT.usage);
			expect(run.stdout + run.stderr).not.toContain("nsec1pastedbymistake");
		}
		expect(effectiveProfile("default").readReceipts).toBe(false);
		// A refused value writes nothing: there is still no config file at all.
		expect(existsSync(configPath())).toBe(false);
	});
});
