import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { AgxClient } from "@nostr-agx/core";
import { generateKeypair, hexToBytes, localSigner, NostrTransport } from "@nostr-agx/nostr";
import { nip19 } from "nostr-tools";
import WebSocket from "ws";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type RunningRelay, startRelay } from "../../relay/server.js";
import { agx, sandbox } from "../../test/helpers.js";
import { resolveProfileName, updateProfile } from "../config.js";
import { createIdentity, type IdentityFile, saveIdentity } from "../identity.js";
import { type RunningGateway, startGateway } from "./gateway.js";
import { createGatewayKey } from "./keys.js";

// A task's result goes back to the peer that asked for it, whoever produced it: the webhook behind
// `agx gateway`, or a handler of `agx serve`. A secret key in it is replaced first, by the same
// scrub the gateway's own answers go through. A public key, an event id and a signature are not
// touched.
//
// Every key here is made when the test runs, from a throwaway key.

const MARK = "[redacted]";

let box: ReturnType<typeof sandbox>;
let relay: RunningRelay;
let own: IdentityFile;
let ownNsec: string;
const clients: AgxClient[] = [];
const servers: Server[] = [];

beforeAll(async () => {
	box = sandbox();
	relay = await startRelay({ port: 0 });
	own = createIdentity();
	ownNsec = nip19.nsecEncode(hexToBytes(own.secretKeyHex));
	saveIdentity("default", own);
}, 30_000);

afterEach(async () => {
	for (const client of clients.splice(0)) {
		await client.stop();
	}
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

afterAll(async () => {
	await relay?.close();
	box?.restore();
});

/** An AGX agent on the test relay, with a key of its own. */
async function peer() {
	const { secretKey, publicKey } = generateKeypair();
	const transport = await NostrTransport.create({
		signer: localSigner(secretKey),
		relays: [`ws://127.0.0.1:${relay.port}`],
		ws: WebSocket,
	});
	const client = new AgxClient({ transport, startCursor: Math.floor(Date.now() / 1000) - 60 });
	clients.push(client);
	return { client, publicKey };
}

/** Pump `client` until `promise` settles. */
async function pumping<T>(promise: Promise<T>, client: AgxClient): Promise<T> {
	let settled = false;
	const watched = promise.finally(() => {
		settled = true;
	});
	watched.catch(() => undefined);
	while (!settled) {
		await client.pump();
		await new Promise((r) => setTimeout(r, 150));
	}
	return watched;
}

/** An answer that carries the profile's own secret key in the ways a workflow could write it. */
function withSecret() {
	return {
		hex: own.secretKeyHex,
		upper: own.secretKeyHex.toUpperCase(),
		nsec: ownNsec,
		list: [`first line\n${ownNsec}`, `nostr:${ownNsec.toUpperCase()}`],
		nested: { [ownNsec]: "used as a name" },
		pubkey: own.publicKey,
	};
}

const SCRUBBED = () => ({
	hex: MARK,
	upper: MARK,
	nsec: MARK,
	list: [`first line\n${MARK}`, `nostr:${MARK}`],
	nested: { [MARK]: "used as a name" },
	pubkey: own.publicKey,
});

/** An answer with the 64-hex values and key names a result can rightly carry. */
function withoutSecret() {
	return {
		pubkey: own.publicKey,
		npub: own.npub,
		eventId: "ab".repeat(32),
		sha256: "CD".repeat(32),
		sig: "ef".repeat(64),
		text: "café — 😀 a\u2028b\n100% %20 the word nsec1 alone",
	};
}

describe("agx gateway: the result of a task, as the peer gets it", () => {
	let gateway: RunningGateway;
	let key: string;

	beforeAll(async () => {
		updateProfile("default", { relays: [`ws://127.0.0.1:${relay.port}`] });
		const profile = resolveProfileName();
		key = createGatewayKey(profile, "test").key;
		gateway = await startGateway({ profile, port: 0, pollIntervalMs: 200 });
	}, 30_000);

	afterAll(async () => {
		await gateway?.close();
	});

	/** Serves `capability` with a webhook that answers `answer`, and asks the gateway for it as a peer. */
	async function resultOf(capability: string, answer: unknown): Promise<unknown> {
		const server = createServer((req, res) => {
			req.resume();
			req.on("end", () => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(answer));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		servers.push(server);
		const requester = await peer();
		const subscribed = await fetch(`${gateway.url}/v1/subscriptions`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
			body: JSON.stringify({
				url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook`,
				events: ["task"],
				capabilities: [capability],
				allowedPeers: [requester.publicKey],
			}),
		});
		expect(subscribed.status).toBe(201);
		return pumping(requester.client.request(gateway.npub, capability, {}, { timeoutMs: 30_000 }), requester.client);
	}

	it("has the profile's own secret key replaced, as hex and as nsec", async () => {
		expect(await resultOf("secret.answer", withSecret())).toEqual(SCRUBBED());
	}, 60_000);

	it("keeps a public key, an event id, a hash and a signature as they are", async () => {
		expect(await resultOf("plain.answer", withoutSecret())).toEqual(withoutSecret());
	}, 60_000);
});

describe("agx serve: the result of a task, as the peer gets it", () => {
	/** Runs `serve --once` with `handler` as the body of its one capability, and returns what the asking peer got. */
	async function outcomeOf(capability: string, handler: string): Promise<{ output?: unknown; error?: string }> {
		const requester = await peer();
		updateProfile("default", { relays: [`ws://127.0.0.1:${relay.port}`], allow: [requester.publicKey] });
		const path = join(box.home, `${capability}.mjs`);
		writeFileSync(path, `export default { ${JSON.stringify(capability)}: async () => { ${handler} } };\n`);

		const before = relay.events().length;
		const outcome = requester.client.request(own.publicKey, capability, {}, { timeoutMs: 30_000 }).then(
			(output) => ({ output }),
			(error: Error) => ({ error: error.message }),
		);
		const deadline = Date.now() + 20_000;
		while (relay.events().length === before) {
			if (Date.now() > deadline) {
				throw new Error("the task never reached the relay");
			}
			await new Promise((r) => setTimeout(r, 25));
		}
		const run = await agx("serve", "--once", "--no-reply", "--handler", path);
		expect(run.code, run.stderr).toBe(0);
		return pumping(outcome, requester.client);
	}

	it("has the profile's own secret key replaced in what a handler returns", async () => {
		const got = await outcomeOf("secret.work", `return ${JSON.stringify(withSecret())};`);
		expect(got).toEqual({ output: SCRUBBED() });
	}, 60_000);

	it("has a secret key replaced in the public error message of a handler", async () => {
		const message = `no such key ${ownNsec} (${own.secretKeyHex})`;
		const got = await outcomeOf(
			"secret.fail",
			`const error = new Error(${JSON.stringify(message)}); error.name = "AgxPublicError"; error[Symbol.for("@nostr-agx/core:AgxPublicError")] = true; throw error;`,
		);
		expect(got).toEqual({ error: `no such key ${MARK} (${MARK})` });
	}, 60_000);

	it("keeps a public key, an event id, a hash and a signature as they are", async () => {
		const got = await outcomeOf("plain.work", `return ${JSON.stringify(withoutSecret())};`);
		expect(got).toEqual({ output: withoutSecret() });
	}, 60_000);
});
