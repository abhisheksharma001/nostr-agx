import { bytesToHex, holdsSecretKey, scrubSecretKeys } from "@nostr-agx/nostr";

/** True when `text` holds something that looks like a secret key. The same rule
 * as the CLI's: it lives in `@nostr-agx/nostr`. */
export { holdsSecretKey };

/** `text` as it may be quoted in an error: never one that holds a secret key.
 * An n8n error lands in the execution log and in the editor. */
export function shown(text: string): string {
	return holdsSecretKey(text) ? "(a value with a secret key, not shown)" : text;
}

/**
 * A capability is a name such as `invoice.review`. It goes to the other agent
 * inside the request and onto the Agent Card, so a pasted secret key is refused
 * before anything is sent, and is never repeated.
 */
export function refuseSecretCapability(capability: string): void {
	if (holdsSecretKey(capability)) {
		throw new Error(
			"The capability must be a name such as invoice.review, not a secret key (nsec1…), which is not shown here.",
		);
	}
}

const REDACTED = "[redacted]";

/**
 * The last check on a task message before it is sent. In a result, which goes
 * to the peer that asked for it, every secret key is replaced: anything shaped
 * like one, by the rule the CLI uses (`scrubSecretKeys`), and this agent's own
 * key written as hex, which has no shape to know it by. Another task message,
 * and a result with no key in it, come out byte for byte.
 */
export function resultScrubber(secretKey: Uint8Array): (text: string) => string {
	const ownHex = new RegExp(bytesToHex(secretKey), "gi");
	const scrub = (value: string) =>
		scrubSecretKeys(value, REDACTED).replace(ownHex, REDACTED);
	return (text) => {
		const envelope = JSON.parse(text) as { t?: unknown };
		if (envelope.t !== "res") {
			return text;
		}
		// Each value and name, not the finished text: there a line feed is a
		// backslash and an `n`, and that `n` could start a match and break the JSON.
		return JSON.stringify(envelope, (_name, value: unknown) => {
			if (typeof value === "string") {
				return scrub(value);
			}
			if (typeof value !== "object" || value === null || Array.isArray(value)) {
				return value;
			}
			return Object.fromEntries(
				Object.entries(value).map(([name, entry]) => [scrub(name), entry]),
			);
		});
	};
}
