import { bytesToHex, generateKeypair, toNpub } from "@nostr-agx/nostr";
import type { IDataObject, IRun, ITriggerResponse } from "n8n-workflow";
import { nip19 } from "nostr-tools";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AgxTrigger } from "../nodes/AgxTrigger/AgxTrigger.node";
import {
	finishedRun,
	newAgent,
	peerClient,
	pumpUntil,
	type RunningRelay,
	startTestRelay,
	triggerContext,
	waitFor,
} from "./helpers";

/**
 * A task result goes back to the peer that asked for it, whatever the workflow
 * put in it. A secret key in it is replaced first. A public key, an event id, a
 * hash and a signature are not touched.
 *
 * Every key here is made when the test runs, from a throwaway key.
 */

const MARK = "[redacted]";

let relay: RunningRelay;
beforeAll(async () => {
	relay = await startTestRelay();
});
afterAll(async () => {
	await relay.close();
});

const open: ITriggerResponse[] = [];
afterEach(async () => {
	for (const response of open.splice(0)) {
		await response.closeFunction?.();
	}
});

type Agent = ReturnType<typeof newAgent>;

/** Asks a trigger for a task, finishes its workflow with `finish`, and returns
 * what the asking peer got. `typed` is how the credential's secret key was typed. */
async function resultOf(
	finish: (agent: Agent) => IRun,
	{ forwardErrors = false, typed }: { forwardErrors?: boolean; typed?: (agent: Agent) => string } = {},
): Promise<unknown> {
	const n8nAgent = newAgent(relay);
	const requester = newAgent(relay);
	const { ctx, emitted } = triggerContext({
		credentials: typed
			? { ...n8nAgent.credentials, secretKey: typed(n8nAgent) }
			: n8nAgent.credentials,
		params: {
			events: ["task"],
			capabilities: "invoice.review",
			allowedPeers: requester.publicKey,
			options: { pollInterval: 1, forwardErrors },
		},
	});
	open.push(await new AgxTrigger().trigger.call(ctx));
	const client = await peerClient(relay, requester);
	const result = client.request(n8nAgent.publicKey, "invoice.review", {}, { timeoutMs: 60_000 });
	const run = pumpUntil(result, [client]);
	const event = await waitFor(() => emitted[0], 60_000);
	event.done?.resolve(finish(n8nAgent));
	return run;
}

describe("AGX Trigger: the result of a task, as the peer gets it", () => {
	it("has the node's own secret key replaced, as hex and as nsec, and any other nsec", async () => {
		let pubkey = "";
		const got = await resultOf((agent) => {
			pubkey = agent.publicKey;
			const hex = bytesToHex(agent.secretKey);
			const nsec = nip19.nsecEncode(agent.secretKey);
			return finishedRun([
				{
					hex,
					upper: hex.toUpperCase(),
					inside: `Bearer ${hex}.`,
					nsec,
					list: [`first line\n${nsec}`, `nostr:${nsec.toUpperCase()}`],
					nested: { [nsec]: "used as a name", deeper: [{ [hex]: hex }] },
					other: nip19.nsecEncode(generateKeypair().secretKey),
					pubkey,
				},
			]);
		});
		expect(got).toEqual({
			hex: MARK,
			upper: MARK,
			inside: `Bearer ${MARK}.`,
			nsec: MARK,
			list: [`first line\n${MARK}`, `nostr:${MARK}`],
			nested: { [MARK]: "used as a name", deeper: [{ [MARK]: MARK }] },
			other: MARK,
			pubkey,
		});
	}, 120_000);

	it("has a secret key replaced in a forwarded error message", async () => {
		const failed = resultOf(
			(agent) =>
				finishedRun(
					[],
					`401 for key ${bytesToHex(agent.secretKey)} (${nip19.nsecEncode(agent.secretKey)})`,
				),
			// Typed as an nsec: the hex form must still be known.
			{ forwardErrors: true, typed: (agent) => nip19.nsecEncode(agent.secretKey) },
		);
		await expect(failed).rejects.toThrow(`401 for key ${MARK} (${MARK})`);
	}, 120_000);

	it("keeps a public key, an event id, a hash and a signature as they are", async () => {
		let sent: IDataObject = {};
		const got = await resultOf((agent) => {
			sent = {
				pubkey: agent.publicKey,
				npub: toNpub(agent.publicKey),
				eventId: "ab".repeat(32),
				sha256: "CD".repeat(32),
				sig: "ef".repeat(64),
				text: "café — 😀 a\u2028b 100% %20 the word nsec1 alone",
				// A line feed before "sec1" is not a key, though the wire text reads `\nsec1…`.
				lines: "total\nsec1qqqqqqqq",
				values: [1e21, 0, true, null, [], {}],
			};
			return finishedRun([sent]);
		});
		expect(got).toEqual(sent);
	}, 120_000);
});
