import { type IncomingHttpHeaders, request } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGX_CLI_VERSION } from "../lib/version.js";
import { type RunningRelay, startRelay } from "./server.js";

interface Answer {
	status: number;
	headers: IncomingHttpHeaders;
	body: string;
}

/** One plain HTTP request; null when nothing came back in time. */
function ask(
	host: string,
	port: number,
	options: { method?: string; headers?: Record<string, string> } = {},
): Promise<Answer | null> {
	return new Promise((resolve) => {
		const req = request(
			{ host, port, method: options.method ?? "GET", headers: options.headers, timeout: 300 },
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					body += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
			},
		);
		req.on("timeout", () => {
			req.destroy();
			resolve(null);
		});
		req.on("error", () => resolve(null));
		req.end();
	});
}

const NIP11 = { accept: "application/nostr+json" };

let relay: RunningRelay;

beforeEach(async () => {
	relay = await startRelay({ port: 0 });
});

afterEach(async () => {
	await relay.close();
});

describe("a relay asked what it is (NIP-11)", () => {
	it("answers with its software and the version of this agx", async () => {
		const answer = await ask("127.0.0.1", relay.port, { headers: NIP11 });
		expect(answer?.status).toBe(200);
		expect(answer?.headers["content-type"]).toContain("application/nostr+json");
		expect(JSON.parse(answer?.body ?? "null")).toEqual({
			software: "https://github.com/ellavox-ai/nostr-agx",
			version: AGX_CLI_VERSION,
		});
	});

	it("answers on every plain address it listens on", async () => {
		const plain = relay.addresses.filter((address) => !address.includes("(wss)"));
		expect(plain.length).toBeGreaterThan(0);
		for (const address of plain) {
			const split = address.lastIndexOf(":");
			const host = address.slice(0, split).replace(/^\[|\]$/g, "");
			const answer = await ask(host, Number(address.slice(split + 1)), { headers: NIP11 });
			expect(answer?.status).toBe(200);
		}
	});

	it("gives a web page nothing it could read", async () => {
		const answer = await ask("127.0.0.1", relay.port, {
			headers: { ...NIP11, origin: "https://example.test" },
		});
		expect(answer?.status).toBe(200);
		const names = Object.keys(answer?.headers ?? {});
		expect(names.filter((name) => name.startsWith("access-control-"))).toEqual([]);
	});

	it.each([
		["a request that does not ask for it", { headers: {} }],
		["a request for something else", { headers: { accept: "text/html" } }],
		["a POST", { method: "POST", headers: NIP11 }],
	])("does not serve it to %s", async (_label, options) => {
		const answer = await ask("127.0.0.1", relay.port, options);
		expect(answer?.body ?? "").not.toContain(AGX_CLI_VERSION);
	});
});
