import { holdsSecretKey } from "@nostr-agx/nostr";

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
