import { createServer } from "node:net";
import kleur from "kleur";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { updateProfile } from "../lib/config.js";
import { createIdentity, saveIdentity } from "../lib/identity.js";
import { setTailscaleStarterForTests, type TailscaleExit } from "../lib/tailscale/index.js";
import { runCli } from "../program.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { sandbox } from "../test/helpers.js";

// `agx serve --tailscale` itself, run in-process with a stand-in launcher whose
// end the test reports. Throwaway identity and key generated here.

const KEY = "tskey-auth-k1234567890THROW-abcdefghijklmnop";
const WAIT = { timeout: 10_000 };
const LAUNCHER_NOTICE = "The Tailscale launcher stopped on its own";

let box: ReturnType<typeof sandbox>;
let relay: RunningRelay;
let output: string[];
let restoreStarter: (() => void) | undefined;
let removeSignalListeners: (() => void) | undefined;

/** A loopback port nothing listens on, so the stand-in proxy is never reached. */
async function closedPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

beforeAll(() => {
	kleur.enabled = false;
});

beforeEach(async () => {
	box = sandbox();
	process.env.AGX_TAILSCALE_AUTH_KEY = KEY;
	relay = await startRelay({ port: 0 });
	saveIdentity("default", createIdentity());
	updateProfile("default", { relays: [`ws://127.0.0.1:${relay.port}`] });
	output = [];
	const record = (...args: unknown[]) => {
		output.push(args.map(String).join(" "));
	};
	vi.spyOn(console, "log").mockImplementation(record);
	vi.spyOn(console, "error").mockImplementation(record);
});

afterEach(async () => {
	removeSignalListeners?.();
	removeSignalListeners = undefined;
	restoreStarter?.();
	restoreStarter = undefined;
	vi.restoreAllMocks();
	await relay.close();
	box.restore();
}, 25_000);

/**
 * Start `agx serve --tailscale`, let the launcher end with `exit` once serve
 * runs, then send serve `signals` Ctrl-Cs at once, and return the first status
 * serve exits with.
 */
async function serveWhoseLauncherEnds(exit: TailscaleExit, signals = 0): Promise<number> {
	let launcherEnded: ((exit: TailscaleExit) => void) | undefined;
	const port = await closedPort();
	restoreStarter = setTailscaleStarterForTests(async () => ({
		url: `socks5h://agx:throwaway@127.0.0.1:${port}`,
		stop: async () => undefined,
		onExit: (listener) => {
			launcherEnded = listener;
			return () => undefined;
		},
	}));
	const exitCalls = vi
		.spyOn(process, "exit")
		.mockImplementation((() => undefined) as unknown as typeof process.exit);
	const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
	const added = (signal: "SIGINT" | "SIGTERM") =>
		process.listeners(signal).filter((listener) => !before[signal].includes(listener));
	removeSignalListeners = () => {
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			for (const listener of added(signal)) {
				process.removeListener(signal, listener);
			}
		}
	};

	const done = runCli(["serve", "--tailscale", "--no-reply", "--no-tasks", "--poll-interval", "100"]);
	// serve's own signal handlers are in place once it watches the launcher's end.
	await vi.waitFor(() => {
		expect(launcherEnded, output.join("\n")).toBeDefined();
		expect(added("SIGTERM"), output.join("\n")).toHaveLength(1);
	}, WAIT);
	launcherEnded!(exit);
	for (let sent = 0; sent < signals; sent += 1) {
		added("SIGINT")[0]?.("SIGINT");
	}
	await done;
	// The first status serve exits with is the end of its stop.
	await vi.waitFor(() => expect(exitCalls, output.join("\n")).toHaveBeenCalled(), { timeout: 20_000 });
	return exitCalls.mock.calls[0]![0] as number;
}

describe("agx serve when its Tailscale launcher ends", () => {
	it.each([
		["exits with code 0", { code: 0, signal: null }],
		["is ended by SIGINT", { code: null, signal: "SIGINT" }],
		["is ended by SIGTERM", { code: null, signal: "SIGTERM" }],
	] as const)("stops normally, with status 0 and no notice, when the launcher %s", async (_name, exit) => {
		// A Ctrl-C or a systemd stop can reach the launcher before serve.
		const status = await serveWhoseLauncherEnds(exit);
		expect(status, output.join("\n")).toBe(0);
		expect(output.join("\n")).not.toContain(LAUNCHER_NOTICE);
	}, 30_000);

	it("finishes its stop when the same Ctrl-C reaches serve after the launcher", async () => {
		const status = await serveWhoseLauncherEnds({ code: 0, signal: null }, 1);
		expect(status, output.join("\n")).toBe(0);
		expect(output.join("\n")).not.toContain(LAUNCHER_NOTICE);
	}, 30_000);

	it("still ends at once, with 130, on a second Ctrl-C", async () => {
		const status = await serveWhoseLauncherEnds({ code: 0, signal: null }, 2);
		expect(status, output.join("\n")).toBe(130);
	}, 30_000);

	it.each([
		["exit code 7", { code: 7, signal: null }],
		["signal SIGKILL", { code: null, signal: "SIGKILL" }],
	] as const)("still reports a launcher that ended with %s and exits 5", async (words, exit) => {
		const status = await serveWhoseLauncherEnds(exit);
		expect(status, output.join("\n")).toBe(5);
		expect(output.join("\n")).toContain(`${LAUNCHER_NOTICE} (${words})`);
	}, 30_000);
});
