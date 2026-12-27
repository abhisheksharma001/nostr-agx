import { describe, expect, it, vi } from "vitest";
import { buildProgram } from "../program.js";
import { startRelay } from "../relay/server.js";
import { relayCommand } from "./relay.js";

// Stops the command at the point of interest: nothing is bound and nothing is written under ~/.agx.
vi.mock("../relay/server.js", () => ({
	startRelay: vi.fn(async () => {
		throw new Error("not started");
	}),
}));

describe("agx relay --allow-browser", () => {
	it("is an option of the relay command", () => {
		const relay = buildProgram().commands.find((cmd) => cmd.name() === "relay");
		expect((relay?.options ?? []).map((option) => option.long)).toContain("--allow-browser");
	});

	it.each([
		[{ allowBrowser: true }, true],
		[{}, false],
	])("hands %j to the relay as allowBrowser %j", async (options, allowBrowser) => {
		vi.mocked(startRelay).mockClear();
		await expect(relayCommand(options)).rejects.toThrow("not started");
		expect(vi.mocked(startRelay).mock.calls[0]?.[0]?.allowBrowser).toBe(allowBrowser);
	});
});
