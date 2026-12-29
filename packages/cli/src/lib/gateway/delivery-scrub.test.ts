import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { hexToBytes } from "@nostr-agx/nostr";
import { nip19 } from "nostr-tools";
import { encrypt } from "nostr-tools/nip49";
import { afterEach, describe, expect, it } from "vitest";
import { createIdentity, loadIdentityFile, saveIdentity } from "../identity.js";
import { DeliveryQueue, deliver, signDelivery } from "./delivery.js";
import type { Subscription } from "./subscriptions.js";

// B-149: what the gateway POSTs to a webhook goes through the same scrub as every body it answers with
// (`http.ts`): a secret key in an event is replaced by one fixed marker before the event is signed and sent.
// The signature covers the bytes the webhook receives, and an event that holds no key is sent exactly as before.
//
// Every key here is made when the test runs, from a throwaway key.

const stranger = createIdentity();
const NSEC = nip19.nsecEncode(hexToBytes(stranger.secretKeyHex));
const NCRYPTSEC = encrypt(hexToBytes(stranger.secretKeyHex), "throwaway-password", 4);
/** The profile's own key: once its identity file is read (as the gateway does when it starts), the CLI knows its exact value. */
const own = createIdentity();
saveIdentity("b149-own", own);
loadIdentityFile("b149-own");
const MARK = "[redacted]";

const subscription: Subscription = {
	id: "sub_1",
	secret: "s3cret",
	createdAt: 0,
	label: null,
	url: "http://127.0.0.1:1/hook",
	events: ["message", "task"],
	capabilities: [],
	acceptAll: true,
	allowedPeers: [],
	includeUnlisted: false,
	maxTaskAgeSec: 600,
	resultTimeoutSec: 5,
	advertise: false,
};

function escapeAll(text: string): string {
	return [...text].map((ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`).join("");
}

/** True when `text` holds any 10-character stretch of `key` after its first `prefix` characters, in any case, as written or %xx-decoded. */
function leaksKey(text: string, key: string, prefix: number): boolean {
	const data = key.toLowerCase().slice(prefix);
	const decoded = text.replace(/%([0-9a-f]{2})/gi, (_all, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
	const texts = [text.toLowerCase(), decoded.toLowerCase()];
	for (let i = 0; i + 10 <= data.length; i++) {
		if (texts.some((shown) => shown.includes(data.slice(i, i + 10)))) {
			return true;
		}
	}
	return false;
}

const servers: Server[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) {
		server.close();
		server.closeAllConnections();
	}
});

/** A webhook on loopback that answers 200 and keeps what it was sent. */
async function webhook() {
	const received: { headers: IncomingMessage["headers"]; body: string }[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			received.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{}");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, received };
}

describe("a webhook delivery", () => {
	it("replaces a secret key in any field, or used as a name, and is signed over what is sent", async () => {
		const hook = await webhook();
		const event = {
			event: "message",
			text: `here is my key ${NSEC}`,
			subject: NCRYPTSEC,
			contextId: `nostr:${NSEC.toUpperCase()}`,
			nested: { list: [`x ${escapeAll(NSEC)} y`], [NSEC]: 1 },
			fromPubkey: stranger.publicKey,
		};
		await deliver({ ...subscription, url: hook.url }, event, "evt1", 5_000);
		const [{ headers, body }] = hook.received;
		expect(leaksKey(body, NSEC, 5)).toBe(false);
		expect(leaksKey(body, NCRYPTSEC, 11)).toBe(false);
		expect(body).toContain(MARK);
		const parsed = JSON.parse(body) as Record<string, unknown>;
		// A public key is not a secret: it is sent as it was.
		expect(parsed.fromPubkey).toBe(stranger.publicKey);
		expect(parsed.event).toBe("message");
		expect(headers["x-agx-signature"]).toBe(signDelivery("s3cret", Number(headers["x-agx-timestamp"]), body));
	});

	it("replaces the profile's own key written as 64 hex digits, in either case", async () => {
		const hook = await webhook();
		const event = {
			event: "task",
			payload: { note: own.secretKeyHex, shout: own.secretKeyHex.toUpperCase() },
			fromPubkey: own.publicKey,
		};
		await deliver({ ...subscription, url: hook.url }, event, "evt2", 5_000);
		const [{ body }] = hook.received;
		expect(leaksKey(body, own.secretKeyHex, 0)).toBe(false);
		expect((JSON.parse(body) as { payload: Record<string, string> }).payload).toEqual({ note: MARK, shout: MARK });
		expect((JSON.parse(body) as { fromPubkey: string }).fromPubkey).toBe(own.publicKey);
	});

	it("does the same for a message or receipt sent from the background queue", async () => {
		const hook = await webhook();
		const queue = new DeliveryQueue({ retryDelaysMs: [] });
		queue.enqueue({ ...subscription, url: hook.url }, { event: "message", text: NSEC }, "evt3");
		await queue.idle();
		const [{ body }] = hook.received;
		expect(leaksKey(body, NSEC, 5)).toBe(false);
		expect(JSON.parse(body)).toEqual({ event: "message", text: MARK });
	});

	it("sends an event that holds no key exactly as JSON.stringify writes it", async () => {
		const hook = await webhook();
		const event = { event: "message", text: "line one\nline two \u2028 \"quoted\"", fromPubkey: stranger.publicKey, n: 3, ok: true, none: null };
		await deliver({ ...subscription, url: hook.url }, event, "evt4", 5_000);
		expect(hook.received[0]?.body).toBe(JSON.stringify(event));
	});
});
