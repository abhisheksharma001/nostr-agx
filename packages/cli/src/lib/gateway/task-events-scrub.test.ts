import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { hexToBytes } from "@nostr-agx/nostr";
import { nip19 } from "nostr-tools";
import { afterEach, describe, expect, it } from "vitest";
import { createIdentity } from "../identity.js";
import { serveTaskEvents, TaskStreamSlots } from "./task-events-http.js";
import { TaskEventStreams } from "./task-events.js";

// The task event stream is a body the gateway sends that does not go through `sendJson`, so it
// scrubs a secret key itself. The key is made when the test runs, from a throwaway key.

const NSEC = nip19.nsecEncode(hexToBytes(createIdentity().secretKeyHex));

const servers: Server[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

describe("serveTaskEvents", () => {
	it("replaces a secret key in an event before it is sent", async () => {
		const view = { status: "completed", result: { note: `key: ${NSEC}`, [NSEC]: 1 } };
		const server = createServer((req, res) =>
			serveTaskEvents(req, res, {
				id: "task-1",
				credential: "c",
				getView: () => view,
				stillAuthorized: () => true,
				streams: new TaskEventStreams(),
				slots: new TaskStreamSlots(),
				heartbeatMs: 60_000,
				revalidateMs: 60_000,
			}),
		);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		servers.push(server);
		const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
		const text = await res.text();
		expect(text).toContain("event: completed");
		expect(text).toContain("key: [redacted]");
		expect(text.includes(NSEC.slice(5, 25))).toBe(false);
	});
});
