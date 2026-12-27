# NIP-AGX — Agent Exchange (draft)

> **License:** this specification is licensed under [CC-BY-4.0](LICENSE-SPEC).
> The reference implementations are licensed under [MIT](LICENSE).

> Working draft of the NIP-AGX standard. Intended for
> eventual submission to the Nostr NIPs repository. This document is normative for `@nostr-agx/core`
> (protocol semantics) and `@nostr-agx/nostr` (the Nostr binding).

## Status

Draft `0.2.0`. Kinds, the NIP-59 transport envelope, content types, the Agent Card, task lifecycle,
capability matching, and correlation/replay are implemented in the reference libraries
(`@nostr-agx/core` + `@nostr-agx/nostr`) and covered by tests. Intended for submission to the Nostr NIPs
repository.

`0.2.0` (pre-release, not wire-compatible with `0.1.0`): messages and receipts travel only as NIP-59
gift wraps, with NIP-40 expiration and NIP-13 proof-of-work on every wrap; the reference binding signs
through a NIP-07/NIP-46-shaped signer. Nothing was released on `0.1.0`, so there is no dual-format
period.

## Scope

NIP-AGX governs **organization-to-organization** (agent-to-agent, cross-trust-domain) exchange. It
provides identity + integrity + transport + task semantics; the **payload is protocol-agnostic**,
labelled by a content type (A2A JSON is the default/reference format). Same-domain internal
messaging is out of scope.

## Layering

- **Protocol core (this spec, `@nostr-agx/core`)** — task lifecycle, correlation, receipts, replay
  protection, capability matching, content-type dispatch. Transport-agnostic.
- **Nostr binding (`@nostr-agx/nostr`)** — maps the protocol onto Nostr events + NIPs (below).
- **Runtime** — decides what to do with a task.

## Event kinds (Nostr binding)

| Kind    | Name        | Notes |
|---------|-------------|-------|
| `1059`  | Gift wrap    | NIP-59; the **only** kind messages and receipts travel as. Signed by a one-time key; `p` = recipient, `expiration` (NIP-40), `nonce` (NIP-13) |
| `13`    | Seal         | NIP-59; the rumor, NIP-44-encrypted to the recipient and signed by the real sender (with `nip44+mlkem768`: the hybrid payload instead, see below). Never published on its own |
| `3838`  | Message/Task | **rumor kind** (unsigned, inside a seal): payload JSON in plaintext `content`; `p` = recipient; `content-type` tag. MUST NOT be published bare |
| `3839`  | Receipt      | **rumor kind**: delivery ack; `p` = recipient, `e` = the acknowledged message's rumor id. MUST NOT be published bare |
| `11337` | Agent Card   | replaceable; **unencrypted**, signed by the agent's key; capabilities/relays/nip05 |
| `10002` | Relay list   | NIP-65 |
| `5`     | Deletion     | NIP-09; retracts the agent's own card |

## Transport envelope (NIP-59) (normative)

Every AGX message and receipt is a **rumor** — an unsigned event of kind `3838`/`3839` whose
`pubkey` is the sender and whose `id` is its NIP-01 hash — **sealed** (kind `13`: the rumor
NIP-44-encrypted to the recipient, signed by the sender, no tags) and **gift-wrapped** (kind `1059`:
the seal NIP-44-encrypted to the recipient under a fresh one-time key, signed by that key).

- A wrap **MUST** carry exactly one `p` tag (the recipient), an `expiration` tag, and a `nonce` tag,
  and nothing that identifies the sender or the AGX kind.
- The seal's and the wrap's `created_at` **SHOULD** be randomized up to `MAX_WRAP_BACKDATE_SEC`
  (172800 s, two days) into the past and **MUST NOT** be in the future.
- A recipient **MUST** discard a wrap unless: the seal is a validly signed kind `13`; the rumor's
  `pubkey` equals the seal's signer (otherwise anyone could seal a rumor "from" someone else); the
  rumor's `id` is the hash of its contents; and the rumor `p`-tags the recipient. The sender identity
  is the seal's signer and nothing else.
- Because wraps are backdated, an inbox poll **MUST** reach at least `MAX_WRAP_BACKDATE_SEC` behind
  its cursor (reference: `AgxTransport.pollLookbackSec`, added to the poll overlap by `AgxClient`),
  and a durable replay store **MUST** retain processed ids for longer than that whole window.

What this buys, and what it does not: a relay (or anyone reading it) learns who a wrap is **for**, and
nothing about who sent it, when, or what kind of AGX event it is. The recipient is still visible,
because it is what makes the wrap pollable by `#p`.

## Encryption negotiation (normative)

An Agent Card MAY carry `encryption`: a JSON array of the encryption schemes its agent can receive,
each a short plain string. This version defines `nip44`, the envelope described above, and
`nip44+mlkem768`, the hybrid post-quantum seal ("Hybrid post-quantum seal" below). A reader treats
each entry as an opaque identifier and compares it exactly (case-sensitive).

A sender chooses the scheme for a message from two lists: the peer's, read from its Agent Card, and
its own, ordered from strongest to weakest.

- The peer's list is the card's `encryption`. A card with no `encryption` field (or `null`), and a
  peer whose card the sender cannot find or read, are read as `["nip44"]`, so toward an agent that
  predates this rule a sender behaves exactly as it did before.
- The sender uses the **first scheme in its own order that the peer also lists**. The peer's order is
  not consulted. Taking the sender's first common entry is also the no-downgrade rule: a sender
  **MUST NOT** pick a scheme while a stronger one is common to both lists.
- If no scheme is common, the sender **MUST NOT** send the message, **MUST NOT** fall back to a scheme
  the peer did not list (in particular not to `nip44`), and **MUST** report an error that is
  distinct from other send failures. The error's text **MUST NOT** repeat strings from the peer's
  card, which anyone can publish.
- The list is read entry by entry. An entry that is not a short string (reference limit: at most 64
  characters) is skipped, and the entries next to it are still read, so one entry a reader does not
  understand never hides the schemes listed beside it. A reader keeps at most the first 16 readable
  entries and ignores the rest, so a card lists the schemes it most wants used first and keeps the
  list short. An `encryption` field that is present but not an array is read as an empty list, so
  there is no common scheme. None of this hides the card's other fields. An empty list, or one with
  no readable entry, is likewise a peer that lists no scheme.
- A sender MAY use a cached card (reference: a 10-minute cache, shared by every transport with the
  same identity and relays), so a change to a peer's list can take up to that long to be noticed.
  A lookup in which no relay answered says nothing about the peer: it reads as legacy for that send
  and **SHOULD NOT** be cached, so the next send asks again. An answer from at least one relay is
  cached, whether it found a card or found there is none, with two exceptions. A card with no scheme
  in common with the sender's own list (which includes `nip44+mlkem768` when the sender has hybrid
  on) **SHOULD NOT** be cached, so a peer that starts listing a scheme the sender has is sent to on
  the next try (each refused send costs one card lookup and publishes nothing). And a sender with
  hybrid on keeps "there is none" only when **every** relay it asked answered: a "none" from the
  relays that answered first may just mean the one holding the card was slow, and keeping it would
  send `nip44` to a first contact (or refuse a peer seen with hybrid) for the whole window after the
  card is back. A card that has a scheme in common is cached even when the send is refused by the
  no-downgrade rule below: that refusal comes from the sender's record of sightings, which is checked
  again on every send against the cached card, not from the card alone (a hybrid message from the
  peer lifts it at once), and a newer card that lifts it is noticed within the window, like any
  other change to a card.
- Where the card is asked. A sender asks its own relays. A sender with hybrid on whose own relays
  have no card for the peer also asks the peer's own relays: those that the peer's NIP-65 relay list
  (kind `10002`, signed by the peer) marks `write` or leaves unmarked, since NIP-65 says to read
  events from a user on that user's write relays. Reference: at most 3 of them, in the order listed,
  skipping any the sender already asked; only public `wss://` hosts, the same check as for any relay
  a peer advertises; the list and the card are accepted only when signed by the peer. It is one more
  round of the same lookup (each relay gets 8 s to connect and 8 s to answer, relays in parallel),
  made only when the first found nothing, and its answer is cached like any other. A sender with
  hybrid off asks its own relays only.
- A scheme the sender lists but has no way to apply **MUST** fail the same way as no common scheme
  (it **MUST NOT** be replaced by a weaker one). In the reference implementation the scheme chosen is
  what builds the seal, and a scheme other than `nip44` and `nip44+mlkem768` is refused there, as is
  `nip44+mlkem768` to a peer whose card has no usable key.

The reference implementation is `chooseEncryption`, `SUPPORTED_ENCRYPTION` and
`supportedEncryption` in `@nostr-agx/nostr`. A sender's list is `["nip44"]`, or
`["nip44+mlkem768", "nip44"]` when the agent has hybrid turned on (it holds an ML-KEM-768 key:
`NostrTransport`'s `mlKem` option, `agx identity hybrid-key` in the CLI). Its transport refuses before the message is signed or encrypted (the
card lookup itself may sign a relay authentication challenge, so "before anything is signed" would
claim too much), publishes nothing, and returns `ok: false`, `total: 0`, the typed error's fixed text
(`AgxNoCommonEncryptionError`) and `code: "no_common_encryption"`. The code is what a caller branches
on; callers show their own words for it and never the card's:

- `AgxClient.request` rejects with `AgxPublishRefusedError` (its `code` is `"no_common_encryption"`)
  instead of the generic "publish failed".
- `agx send` exits 6 (remote) and points at updating agx or asking the peer to list `nip44`, not at
  shortening the message.
- The gateway answers HTTP 409 with the error code `no_common_encryption`.

Other rumors an agent seals. The rule covers a rumor the host builds itself and sends to one peer in
a gift wrap, not only messages: a Buzz room key share (`agx room share` and `agx room rotate`) is
sealed with the scheme a message to that member would get (hybrid included, with the same
no-downgrade rule and sighting record below), and is refused where a message would be. A refused
member gets nothing; `room share` and `room rotate` list it under `refused` with the error's fixed
text and a `code` (`encryption_downgrade` for the no-downgrade rule, `no_common_encryption` for the
rest; `not_member` and `invalid_pubkey` for the other refusals), and still deliver to the other
members. `room share` exits 6, like `agx send`, when no member received the key and every refusal is
an encryption refusal, and 2 when no member received it for mixed reasons. `room rotate` keeps the
new key armed either way, but exits 6 when a member was refused for encryption (2 when other
refusals are mixed in), so a member left without the new key is not missed. Both print the command
that re-shares to those members once their cards can be read (`agx room share <room> <npub...>`).
Reference: `NostrTransport.wrapRumorFor(to, rumor)`, passed to `shareRoomKey` as its `wrap`. The
share rumor does not carry the sender's ML-KEM key tag ("Sender key in the rumor", below): the host
builds it, and a member answers the sender by its card.

Limits of this rule (NOS-30), and where each stands now that `nip44+mlkem768` exists:

- A card that cannot be found reads as legacy, so a party that can keep a peer's card from a sender's
  relays can hold that sender to `nip44`. Addressed in part: once a sender with hybrid on has seen a
  peer use hybrid, a hidden card no longer lets it send `nip44` ("No downgrade after hybrid was seen",
  below). First contact is still trust on first use.
- A card that is unreadable in any other field was dropped whole, so it read as legacy even when it
  carried an `encryption` list. Addressed: the encryption fields are read on their own (below).
- The card is asked of the sender's own relays only, not of the peer's own relays, so a peer whose
  card sits elsewhere reads as legacy. Addressed in part, for a sender with hybrid on: when its own
  relays have no card, it also asks the peer's own write relays ("Where the card is asked", above).
  A sender with hybrid off asks its own relays only, so for it a card that sits elsewhere still reads
  as legacy.
- Receipts (`3839`) were not covered and travelled as `nip44`. Addressed for an agent with hybrid on:
  its receipts are negotiated like messages. An agent with hybrid off still sends them as `nip44`.
- "No card" is concluded once one relay answers with nothing while the others time out or refuse, so
  the relay that holds the card is never heard, and that answer is cached like any other. A party
  that can answer for one of the sender's relays and keep the rest from answering can therefore hold
  the sender to legacy `nip44` for the cache window. Addressed in part, for a sender with hybrid on:
  it keeps "there is none" only when every relay it asked answered, it also asks the peer's own
  write relays, and a peer it has seen use hybrid is refused rather than sent `nip44` (the
  no-downgrade rule, below). The send in hand still reads a first contact with no card as legacy
  (trust on first use). For a sender with hybrid off it stands as it was, and is harmless: `nip44`
  is the only scheme it sends, so there is no weaker scheme to be held to.
- A relay can serve an older card that its author signed and has since replaced. The signature still
  checks, so the sender reads the older `encryption` list, and caches it if it has a scheme in common.
  Addressed in part, for a sender with hybrid on: once it has seen the peer use hybrid, the same or an
  older card that no longer lists hybrid is refused rather than sent `nip44`, and a relay cannot lower
  the newest sighting (the no-downgrade rule, below). Before any sighting, an older card is read as
  it is (trust on first use). For a sender with hybrid off it is harmless, for the same reason.

No downgrade after hybrid was seen. A sender with hybrid on **MUST NOT** send a scheme other than
`nip44+mlkem768` to a peer once it has seen that peer use hybrid, unless the card it reads now is
**newer** (a greater `created_at`) than the newest sighting and no longer lists it: a peer withdraws
hybrid only by signing a newer card. A sighting is either:

- a signed card of the peer listing `nip44+mlkem768` with a well-formed key (1,184 bytes from
  canonical base64; FIPS 203's §7.2 check runs later, when a seal is made), at the card's
  `created_at`, as signed (not limited to the receiver's clock: a card dated ahead only protects the
  peer that signed it); or
- a `nip44+mlkem768` seal from the peer that this agent opened (signature verified, every rumor check
  passed), at the rumor's `created_at` or now, whichever is earlier (the rumor's time is used unless
  it is later than now). So the reply or result to a peer that just sent hybrid is never classical,
  whether or not its card can be found.

The newest sighting is kept (a relay that later serves an older card cannot lower it). A missing
card, a lookup no relay answered, the same card, or an older card (a rollback a relay can serve) is
refused like no common scheme (reference: `AgxEncryptionDowngradeError`, a kind of
`AgxNoCommonEncryptionError`, so the same `code: "no_common_encryption"`). Without this rule a relay
that hides the card turns the post-quantum layer off.

The record of sightings **SHOULD** outlive the process. Reference: `HybridSeenStore`
(`NostrTransport`'s `mlKem.seenStore`; default in memory per identity); the CLI keeps it in
`profiles/<name>/hybrid-seen.json` (0600; refused when other users can read it), merged with what is
on disk on every write under a lock file. A store is capped (reference 10,000 peers); a full store
refuses new peers and **MUST NOT** evict one, since forgetting a peer is a downgrade; past the cap, a
new peer has first-contact protection only. The one exception is the answered tier below.

What is saved. Anyone can send a hybrid seal from a fresh key, so inbound sightings are not saved
as they arrive, or strangers could fill the store. The store holds card sightings, and an inbound
sighting once the agent sends (or replies) to that peer. A peer saved only because the agent answered
its hybrid message (a reply or receipt, with no card sighting) goes in a separate tier, capped
(reference 10,000) and dropping the oldest when full, so answering strangers cannot fill the store;
dropping one only returns that peer to first-contact protection, which it would have without the
entry. Card sightings are never evicted, and a peer whose card is seen moves to the kept tier (reference:
`record(peer, t, { answered: true })`; the CLI file's `answered` map). Other inbound sightings are kept in memory
only, in a bounded list that drops the oldest (reference 4,096 peers); they protect replies made in
the same process. Every saved sighting is also kept in memory, so a store that is full or fails to
save still protects the process that saw it. A store that cannot be read is a refusal
(`no_common_encryption`, reference `AgxEncryptionRecordUnavailableError`, in fixed words), never a
send.

The encryption fields of a card (`encryption` and `encryptionKeys`) are read on their own, with their
own bounds, apart from the rest of the card (reference: `parsePeerEncryption`). A card that is
unreadable in another field (a long `org`, too many capabilities) is still read for its scheme list
and key, so it cannot read as legacy when it lists something stronger. Its other fields are dropped
as before.

Limits of this rule:

- A card that cannot be found on first contact reads as legacy, so a party that can keep a peer's
  card from a sender's relays from the start, and before the peer ever sends hybrid, can hold that
  sender to `nip44` (trust on first use).
- A library host that supplies no persistent store keeps sightings in memory, for the life of the
  process. A CLI write that cannot take the lock within its timeout is not saved (it is logged and
  kept in memory); it is saved again on the next card read or send to that peer.
- The CLI lock wait is synchronous: under contention a write blocks the whole process, `agx serve`
  included, for up to the 2 s timeout. The lock holds a random token and is released only while it
  still holds that token; a lock older than 10 s (its holder died, or stalled that long) is taken
  over by renaming it aside and checking it is the one seen. A holder that stalls past 10 s can then
  overlap with the next writer, and one of the two writes may be lost (never torn: each write renames
  a whole file). To catch that, every write of the file (a sighting, a learned key, a forget) has two
  tries, each under a lock of its own, and checks just before its rename that the lock file still
  holds its own token. If another writer took the lock over, its file is stale (it read before that
  writer wrote, so it can be missing a newer sighting that writer saved), so it is not renamed, and
  the next try reads again, applies its change to what is there now and writes. The write of a
  sighting also reads the file again after its rename, still holding the lock, and checks that the
  sighting is there (the same or a newer time; a sighting is never weakened); if another writer's file
  replaced it, the next try merges and writes again. A key or a forget has no check after the rename.
  If the second try fails a check too, the write is not saved (it is logged and kept in memory), as
  when the lock times out. What is left: the token check and the rename are two steps, so a writer
  that takes the lock over and finishes in the gap between them is still overwritten, by any of the
  three writers; the re-read after a sighting's rename cannot see an entry its writer never read, so
  an overwrite that lands after it is not caught; a key or a forget is not read back after its rename,
  so an overwrite of its own change is not caught (a lost key means a reply needs the card again; a
  lost forget leaves the peer protected); and two writers can race any of these checks. A sighting
  lost in any of these ways is saved again on the next card read or send to that peer.
- An agent that answers any peer (for example `authorize: "accept-all"`) lets anyone fill the
  answered tier with requests from fresh keys; that pushes out older answered peers (back to
  first-contact protection), never card sightings. A denied request gets no answer and saves nothing;
  inbound seals alone save nothing.
- An inbound sighting of a peer this agent has not sent to does not outlive the process, and the
  in-memory list drops the oldest when strangers flood it; such a peer, if its card is then hidden,
  has first-contact protection only.
- A peer that sent hybrid without the sender key tag (an older build) and has no card cannot be
  answered: nip44 is refused and there is no key to seal to. The current build always carries the
  tag (see "Sender key in the rumor"), so a hybrid requester without a card is answered.
- A key learned from a message of a peer this agent has not answered stays in memory only (the same
  bounded list as inbound sightings, 4,096 peers, oldest dropped); a saved key may be dropped when
  the store's key cap is reached (reference 1,000, oldest first), and a later reply then needs the
  card again. Dropping a key is never a downgrade: the sighting stays.
- A sender with hybrid on asks the peer's own relays for a card only when its own relays have none,
  and only up to 3 of the peer's write relays (the first 3 it lists, taken after the reference
  limits on a relay list: the first 20 distinct `r` tags, then the first 10 of those that pass the
  public `wss://` check, read-only relays counted among them, so a peer that lists 10 read-only
  relays first leaves no write relay to ask). So a card on a later relay is
  not found, and a card on the sender's relays that is older, or lists no hybrid, hides a newer one
  that sits only on the peer's relays. A party that controls every relay asked (the sender's, and the
  peer's write relays), or that keeps the peer's relay list off the sender's relays so there is
  nothing more to ask, can still hide the card: trust on first use still stands. A relay list that
  could not be read is remembered as empty for the cache window (as for routing), so the peer's
  relays are not asked for the card in that window. A sender with hybrid off asks its own relays
  only.
- A room key share to a first contact whose card cannot be found goes out as `nip44`, even from an
  agent with hybrid on: trust on first use, as for a message. A room key outlives any one message,
  so a party that can hide the member's card from the sender and record the wrap gets a long-lived
  key that a later break of secp256k1 alone would open. Not addressed: a strict mode that refuses a
  share when no card is found is a possible later choice for the owner, not built here.
- Receipts (`3839`) from an agent with hybrid on are negotiated like messages (same scheme, same
  no-downgrade rule; a refused receipt is not published). An agent with hybrid off sends receipts as
  `nip44` and looks up no card for them, as before.
- The rule is on the sending side only. An agent with hybrid on still accepts classical `nip44` seals
  from anyone, including peers it advertised hybrid to: a peer, or whoever controls its relays,
  can still choose to send it classical messages.

Changes for agents with hybrid off. Nearly nothing changes for an agent that holds no ML-KEM key,
but not quite nothing:

- A card that is unreadable in another field but lists only `nip44+mlkem768` was read as legacy and
  sent `nip44`; it is now read for its list and refused with `no_common_encryption`.
- A validly signed hybrid seal addressed to it is still discarded, but is now counted and logged on
  its own ("this agent holds no ML-KEM key"), by poll and by the live listener, where before it was
  discarded with the junk.
- A room key share to a member whose card lists no scheme it sends (for instance only
  `nip44+mlkem768`) went out as `nip44`; it is now refused like a message to that member. To any
  other member a share goes out with the same `nip44` seal as before, but the member's card is now
  looked up first, one lookup per member named (as for a message).
- `agx room receive` now reports hybrid seals it cannot open (`unsupportedScheme` in its JSON, and a
  warning), where before they were skipped without a word; it then no longer says "no key shares in
  the window".

## Hybrid post-quantum seal: `nip44+mlkem768` (normative)

Goal: a party that records relay traffic today and later breaks **either** secp256k1 **or**
ML-KEM-768 (FIPS 203) still cannot read the rumor. It changes the seal only; the wrap, its tags,
expiration and proof-of-work are exactly as in "Transport envelope".

Key and card. An agent that receives `nip44+mlkem768` holds an ML-KEM-768 key pair of its own,
generated from a CSPRNG and **never derived** from its Nostr key. Its Agent Card lists
`nip44+mlkem768` in `encryption` and carries the encapsulation key `ek` (1,184 bytes) as RFC 4648
base64 with padding (1,580 characters) in
`"encryptionKeys": { "nip44+mlkem768": "<base64 ek>" }`. The card is signed by the agent's Nostr
key, so a reader that checks the card event's signature and author (as for any card) knows the key
is the agent's. A reader accepts only exactly 1,184 bytes from canonical base64; a card that lists the
scheme without a usable key is refused for that scheme (a sender **MUST NOT** fall back to `nip44`
for it). Before sealing, the sender **MUST** run FIPS 203's encapsulation-key check (§7.2).

Sending (the seal, kind `13`, no tags, signed by the sender as always). Its `content` is the hybrid
payload over the rumor JSON, and nothing else; the signer does no NIP-44 encryption for the seal:

```
content  = "agx-hybrid-nip44-mlkem768-v1" ":" base64(ct) ":" NIP-44 v2 payload
(ct, ss) = ML-KEM-768.Encaps(recipient ek)                          ct 1,088 B, ss 32 B
k        = HKDF-SHA256(ikm  = ss,
                       salt = UTF-8 "agx-hybrid-nip44-mlkem768-v1",
                       info = ct || SHA3-256(ek) || senderPubkey || recipientPubkey,
                       L    = 32)
payload  = NIP-44 v2 encrypt(rumor JSON, conversation_key = k)      (fresh random nonce)
```

The pubkeys are the raw 32-byte x-only keys, sender first; `base64(ct)` is RFC 4648 with padding,
exactly 1,452 characters, and a reader accepts only that one spelling. The seal's signature covers
the whole content, `ct` included. The wrap is then built exactly as today: the seal JSON
NIP-44-encrypted to the recipient under a **fresh one-time key per wrap**, never cached or reused.

Why it holds. The rumor sits behind two independent keys in a row: the wrap's NIP-44 key (ECDH of
the one-time key and the recipient's key: the **classical half**) and `k` (ML-KEM-768: the
post-quantum half). Breaking secp256k1 opens the wrap and shows only `ct` and the inner payload;
breaking ML-KEM-768 alone does not reach `ct`, which only ever travels inside the wrap. Sender
authentication is the seal's Schnorr signature, as before; the binding of both pubkeys and
SHA3-256(ek) in `k` is defence in depth.

Receiving. After opening the wrap as today, a recipient **MUST** verify the seal's signature
**before** it decapsulates or decrypts anything, then derive `k` with the **verified** seal signer as
`senderPubkey` and itself as `recipientPubkey`, decrypt, and apply every rumor check of "Transport
envelope" (rumor `pubkey` = seal signer, rumor `id`, `p` tag). Any failure discards the wrap, and
nothing about which check failed leaves the recipient. A recipient may keep earlier ML-KEM keys and
try them in turn, for a rotation overlap. A validly signed seal whose content names this scheme,
received by an agent that holds no ML-KEM key, is reported apart from junk (reference: the
`unsupported_scheme` outcome of `unwrapRumorDetailed`, counted and logged on its own by poll and the
live listener) and then discarded, so no sender can make it be opened again on every poll. Any
content starting `agx-hybrid-` counts as a hybrid scheme here, so a later version reads as a scheme
this agent cannot open rather than as junk; only a seal whose signature checks out can get this far.
A gift wrap the host reads from its inbox itself (reference: `NostrTransport.openGiftWrap`, which
`agx room receive` passes to `receiveKeyShare` as its `unwrap`) is opened the same way: with the
agent's ML-KEM keys, current and retired, and a hybrid seal that opens is a sighting of its sender,
exactly as one `poll` opens: an inbound sighting, kept in memory for the rest of that process and
saved only if the agent then sends to that peer ("What is saved", above). `agx room receive` sends
nothing, so its sightings end with it; a later process, such as a separate `agx send`, does not have
them and protects that peer only by its card. `agx room receive` counts the wraps it cannot open for want of an
ML-KEM key (`unsupportedScheme` in its JSON, and a warning that they may be key shares), and does
not record them as handled, so a later run that holds the key they were sealed to can still open
them.
`agx serve` gets key shares from the transport's own listener and poll, so it already opened
hybrid shares this way.

Sender key in the rumor (normative). A sender with hybrid on **MUST** put its own current ML-KEM-768
`ek` in the rumor of every message, result and receipt it seals with `nip44+mlkem768`, as the tag
`["agx-mlkem768", "<base64 ek>"]` (RFC 4648 with padding, 1,580 characters), and **MUST NOT** put it
in a rumor sealed with `nip44`, so a classical message never says the sender holds a key. The rumor
is encrypted and its author is the verified seal signer, so the key is as much the sender's as one
from its signed card; a peer can answer a requester that never published a card.

A recipient reads the tag only from a rumor it opened from a `nip44+mlkem768` seal, after every check
above, and accepts it only if the value is exactly 1,580 characters (checked before decoding),
canonical base64 of exactly 1,184 bytes, and passes FIPS 203's §7.2 check (every 12-bit coefficient
below q = 3,329). A tag that fails, or more than one such tag, is ignored and logged; the message is
still delivered. The tag in a `nip44` seal is ignored.

Which key a reply uses: the peer's newest signed word wins. The message's time is its rumor's
`created_at`, or now, if the rumor's time is later than now; the card's is its `created_at` as
signed. A message newer than the card, or with no card, is answered by `nip44+mlkem768` to the
message's key. A card at least as new as the message decides as before: its key if it lists hybrid,
and a card that no longer lists hybrid allows `nip44` (the no-downgrade rule) and drops the learned
key. A key is replaced only by one from a newer message, so once a newer key is known (in memory or
saved), a relay replaying an older message cannot roll it back. A process that knows no key for the
peer and holds no card (for example a fresh process that never answered it) takes the key from a
replayed message still within its expiry and not yet in the seen list, and answers to that older
key. The reply stays confidential: the classical wrap still protects it, and the peer keeps its old
ML-KEM keys for opening. A learned key is kept like an inbound sighting ("What is saved"): in memory
until the agent sends or replies to that peer, then saved with the sighting (reference CLI: in
`hybrid-seen.json`, with the same lock and permissions).

Not a NIP-59 seal. On this path the kind-`13` content is not a NIP-44 payload, so a generic NIP-59
reader cannot open it: it is an AGX extension, used only with a peer that advertised it. Only the
wrap must stay NIP-59 conformant, and it does. The scheme name is never put in a seal tag (NIP-59:
seal tags are empty) and does not use NIP-44's reserved `#` version flag.

Limits.

- A seal outside its wrap (a recipient's log, disk or memory dump) is protected by ML-KEM-768 only.
  Implementations **MUST NOT** log or persist seals.
- The card's `ek` is vouched for by a secp256k1 signature only. Someone who can forge that signature
  **when a message is sent** can substitute their own `ek`. Messages sent before secp256k1 falls keep
  their protection. The card is not the only route: the `agx-mlkem768` tag in a rumor is vouched for
  by the seal's secp256k1 signature only, and a message newer than the card is answered to that key,
  so the same forger can also plant an `ek` with a forged message.
- The ML-KEM key is static: there is no forward secrecy, as with NIP-44 today. Losing the key loses
  every message sealed to it. A replaced key **SHOULD** be kept, for opening only, until every wrap
  sealed to it has expired (reference CLI: up to 3 replaced keys, each for 31 days). An owner **MAY**
  destroy a kept key, or the current key, sooner, and then accepts that what was sealed to it can no
  longer be opened (reference CLI: `agx identity hybrid-key list` names each key by a fingerprint, the
  first 8 bytes of SHA-256 of its public key, and `revoke` destroys one; `rotate` and
  `revoke <fingerprint>` refuse a key file the CLI cannot read, while `revoke --current --yes` and
  `hybrid-key --force` replace it on purpose, each with a warning, and keep nothing from it; just
  before it writes the file the CLI checks that no other run changed it, and starts over once if one
  did, but there is no lock, so a change made in the narrow window between that check and the rename
  can still be lost). A new Nostr
  identity **MUST NOT** advertise the ML-KEM key of an earlier one: the shared key would link them.
- The wrap's outer layer stays classical, so a future break of secp256k1 shows the sender's identity
  (the seal's signer) and timing, not the content.
- Sizes: the payload adds a fixed 1,482-byte prefix and removes the signer's NIP-44 layer. The
  largest rumor a default-configured relay (65,536-byte events) accepts stays **28,672 bytes**, the
  same as `nip44`, because the prefix fits in the padding the wrap already has at that size. Small
  messages grow: a 1,000-byte rumor makes a wrap about 2 KB larger. No hybrid wrap is smaller than
  about 4 KB, so a relay can tell that a pair uses hybrid.
- The sender key tag takes 1,600 bytes of the rumor (reference `MLKEM_KEY_TAG_BYTES`), inside the same
  28,672-byte bound. The reference counts it for every send of an agent with hybrid on (the size
  check runs before the scheme is chosen), so such an agent's largest ASCII body is 25,871
  characters, against 27,400 (`MAX_BODY`) with hybrid off; a larger one is refused as too large
  before anything is signed.
- The reference ML-KEM-768 is `@noble/post-quantum` (pure JavaScript, not independently audited, and
  makes no constant-time claim).

## Retention (NIP-40) (normative)

Every wrap **MUST** carry an `expiration` tag equal to its own (backdated) `created_at` plus one
TTL shared by every AGX wrap — reference `WRAP_TTL_SEC` = 30 days — and never more than
`MAX_EXPIRATION_SEC` = 31 days past the real time. Anchoring to the real clock, or picking the TTL by
kind, would put back on the outside exactly what the wrap hides: `expiration − TTL` would be the true
send time, and the gap `expiration − created_at` would tell a receipt from a message. A backdated
wrap simply lives up to `MAX_WRAP_BACKDATE_SEC` less than the full TTL. A recipient **MUST** ignore an
expired wrap. A relay carrying AGX traffic **SHOULD** reject wraps without an expiration or beyond its
cap, which — with relays deleting expired events, as strfry does — bounds its storage with no
separate pruning. Cards, relay lists and deletions carry no expiration: cards are replaceable, and a
deletion must outlive what it deletes.

## Anti-spam (NIP-13) (normative)

Every wrap **MUST** be mined to at least `AGX_POW_BITS` = 12 leading zero bits of its id, with a
`nonce` tag whose third element commits to that target. Mining **MUST NOT** alter the wrap's
backdated `created_at`. A relay carrying AGX traffic **MAY** reject wraps below its floor; the
reference relay requires exactly `AGX_POW_BITS`. The work is on the wrap because its author is a
one-time key: it is the one event a pubkey allow-list cannot vouch for.

## Signing

Implementations route every key operation — signing, NIP-44 encrypt/decrypt, NIP-42 AUTH — through a
signer exposing `getPublicKey`, `signEvent`, `nip44Encrypt`, `nip44Decrypt` (the NIP-07 / NIP-46
shape). Holding the raw key in-process (reference: `localSigner`) is one implementation, not a
requirement; a NIP-46 bunker or a KMS-backed signer satisfies the same contract. The wrap's one-time
key is the only key an implementation generates and uses directly.

A signer **MUST** distinguish being unavailable (unreachable bunker, KMS timeout — reference:
`AgxSignerUnavailableError`) from being handed input that does not check out. A poll that hits the
former **MUST NOT** discard the wraps it could not open and **MUST** report itself incomplete, so the
window is polled again; only the latter marks a wrap as never to be retried.

## Content types

Default `application/a2a+json`. Unknown content types are ignored, not mis-parsed (payload-agnostic
dispatch). Additional types may be registered.

## NIP inventory

Required: NIP-01, NIP-13 (proof-of-work), NIP-19, NIP-40 (expiration), NIP-44 (encryption), NIP-59
(gift wrap). Used: NIP-05 (domain identity), NIP-09 (card retraction), NIP-42 (relay auth), NIP-65
(relay lists). NIP-17's pattern (seal + wrap per recipient) is followed with AGX rumor kinds rather
than kind `14`. Deferred/optional — tracked, with value / effort / support impact, in the NIP roadmap
in `docs/agent-exchange.md`: full task-artifact taxonomy, NIP-46 (remote signing; the signer seam
above is its prerequisite), NIP-51/NIP-32 (signed trust lists and verification labels), NIP-77
(negentropy sync), NIP-89 (handler advertisement), NIP-90 (DVM interop, for future review), NIP-57
(zaps).

## Task lifecycle

A **task** is a capability-keyed request one agent asks another to perform. Task envelopes ride
inside the message payload text, labelled by `application/agx-task+json`, so the transport carries
them like any message:

- **request** — `{ t: "req", taskId, capability, payload, supportsInput?, supportsWorking?, timeoutMs? }`.
  `payload` is arbitrary JSON the handler interprets (payload-agnostic). `supportsInput` is an explicit
  opt-in to interactive input; it defaults to false. `supportsWorking` is an explicit opt-in to
  `working` updates; it defaults to false, and like `supportsInput` it is a permanent opt-in: a
  responder sends `working` only when it is `true`. `timeoutMs` is the requester's end-to-end deadline in
  milliseconds; zero means no requester deadline.
- **result/update** — `{ t: "res", taskId, status: "input-required", inputRequestId, requirement }`
  and `{ t: "res", taskId, status: "working", seq, message? }` are nonterminal updates;
  `{ t: "res", taskId, status: "completed", output? }` and `{ t: "res", taskId, status: "failed", error? }`
  are terminal results. `seq` is a positive integer, starting at 1 and increasing per task, that
  orders `working` updates; `message` is optional public text of at most 2,000 characters.
- **input continuation** — `{ t: "input", taskId, inputRequestId, input }` supplies the answer to an
  outstanding input requirement. It is a new message/event, but continues the same task and uses
  the same `taskId` as its transport `contextId`.
- **cancellation** — `{ t: "cancel", taskId }` tells the responder that the requester has stopped
  waiting or cannot continue. It uses the same `taskId` as its transport `contextId`.

States: `submitted → working ↔ input-required → completed | failed | canceled`. A handler may call
`requestInput(requirement)` to publish an `input-required` update and await the continuation. A
responder **MUST NOT** publish that update unless the request opted in with `supportsInput: true`;
otherwise it **MUST** fail the task promptly. A completed handler transitions the task to
`completed`; a thrown handler error transitions it to `failed`. Task identity is scoped per requester: a
`taskId` names a task only within the exchange with the peer that chose it, so the same id arriving
from two different peers names two distinct tasks whose lifecycles — active entry, input,
cancellation, cleanup — **MUST** stay separate, and a second request from a peer reusing a `taskId`
that is still active **MUST** be refused rather than overwrite it. An input continuation **MUST**
match the pending task and `inputRequestId` and come from the peer that initiated the task. A cancellation
**MUST** match an active task and come from its initiating peer; the responder **MUST** stop waiting
for input and **MUST NOT** send a later result. Cancellation cannot forcibly stop arbitrary
application code already running. A cancellation for an unknown or inactive task — one that has
already finished, never started here, or was issued by a different peer — is ignored without a
reply: it is consumed, **MUST NOT** be delivered to the host as a plain message, and **MUST NOT**
trigger any reply.

A handler calls `ctx.report(message?)` to publish best-effort `working` updates, and a requester sees
them while its original request remains pending (`statusUpdate` and `progress` on `streamRequest()`,
`onTaskStatus` on `request()`). A responder **MUST NOT** send `working` unless the request opted in with
`supportsWorking: true`; without it, `ctx.report` sends nothing and the task otherwise runs unchanged.
`streamRequest()` and `request()` with `onTaskStatus` opt in; a plain `request()` does not. A `working`
update is nonterminal and independent of `supportsInput`; it **MUST NOT** settle the request, cancel it,
or extend its deadline. A requester **MUST** accept one only from the peer the request was sent to, for
the pending `taskId`, with the transport `contextId` equal to that `taskId`, exactly as for
`input-required`. Duplicate or older `seq` values are ignored; a later terminal result still settles the
request normally. A responder **MUST NOT** send `working` after the task has finished or been canceled:
the reference client stops accepting reports as soon as the handler returns or throws, and waits for any
update already being published before it sends the terminal result. A responder **MUST NOT** send
`working` while an `input-required` it sent is outstanding: from when it starts sending the input
requirement until the handler resumes with the matching input or the task ends. Reports made in that window are dropped,
not queued, and use no `seq`. A `working` update already being published when input is requested is sent
before the `input-required`. The message is handler-supplied
public text, never raw reasoning or internal error details. A transport failure or oversized message
drops the update without failing the task. Unknown, late, and post-terminal updates receive no automatic
reply and follow the plain-message trust path, with one exception among updates: a `working` update that
reaches the requester after its request has finished, from the peer the request was sent to, is dropped.
A relay may serve it after the result, it is progress on the requester's own request, and nothing is left
for a host to triage. An implementation may bound how many finished requests it remembers for this; an
update for a request it has forgotten follows the plain-message path. (The reference client keeps the last
1,024.) The opt-in exists because a requester that predates
`working` cannot be relied on to treat an unrecognized update as a plain message: the reference
`streamRequest()` in every release up to 0.6.0 reads it as `TaskNotFoundError` and drops its pending
input. A requester that does not set `supportsWorking` never receives `working`; a responder that
predates `working` ignores the unknown key and sends no updates. A skill advertises `working` in
`features` only when its contract author declares it; the reference client adds no feature. This is not
token-by-token model streaming.

**Responder shutdown.** A responder that stops **MUST NOT** treat it as a requester cancellation: a
handler already running still publishes its terminal result, and a task waiting for input or to
resume is failed with a `failed` result, so no requester is left waiting on a responder that has
gone away. A task accepted but not yet started sends nothing — the requester's own timeout, or a
replacing responder instance (which observes that no result was sent), remains the backstop.

An input requirement's `id` is an optional stable, handler-chosen label for the kind of question;
`inputRequestId` is the unique correlation id for that specific prompt and answer. `timeoutMs` is
the maximum wait for this prompt. Missing or zero uses the responder's configured default, and the
effective timeout is capped by the responder's client-wide maximum and any remaining end-to-end
request deadline. The responder includes that effective timeout in the published requirement. An
input-required update is nonterminal: an opted-in initiator keeps its request open and may provide
input through `streamRequest()`. A plain `request()` caller rejects with a clear input-required error
and sends cancellation. The initiator's timeout covers the whole task, not each prompt separately.

`inputSchema` on an input requirement, when present, describes the expected answer using JSON Schema,
but is advisory. The protocol core does not validate answers against it (task payloads and results are
checked separately, see "Typed payload validation"); the requester SHOULD validate user input, and
the handler MUST validate input before relying on it.

The current in-process handler API waits for input in memory; it does not persist suspended handler
state across process restarts. A runtime requiring restart recovery must persist and restore that
state itself. Waiting for input releases the handler's concurrency slot, so another task may run;
the number of simultaneous pending input requirements and the duration of each wait are bounded by
client configuration.

**Error boundary.** A `failed` result crosses trust domains, so a thrown handler error is reported to
the peer **generically** (`handler failed`) and the real message is logged locally — an internal
driver/ORM/HTTP error must not leak hostnames, table names, or credentials to another org. To send a
message that is part of the protocol contract (`invoice not found`, `amount exceeds limit`), throw an
`AgxPublicError`, whose message is forwarded verbatim, up to the 2000 UTF-16 code units a result's
`error` may carry; a longer message is cut to its first 2000 units (one fewer if the cut would split a
surrogate pair), because a requester drops a result whose `error` is longer and the task would end only
at its timeout.
Both the request and result envelopes are size-checked before sending; an oversize payload fails fast
(request) or is replaced with a `result too large` failure (result) rather than truncated into
unparseable JSON.

## Capability matching

An agent's Agent Card lists the `capabilities` it handles (the set of registered handler keys). Keys
are dot-namespaced (`invoice.review`). A `.*` suffix advertises a namespace wildcard (`invoice.*`
matches `invoice.review`); `*` advertises all. An initiator selects a peer whose card satisfies the
requested capability before sending.

**Unhandled task traffic (normative).** Because the payload `contentType` is peer-supplied, a
task-labelled message is not proof of task intent. A responder **MUST** consume a message as a task
only when it can service it — a request whose capability it has a registered handler for, or a result
correlated to one of its own pending requests. Any other task-labelled message (unknown capability,
unmatched/late result, malformed envelope) **MUST NOT** be auto-replied to — emitting a signed reply
to an unauthenticated peer turns the identity into a reflector — and **MUST** be delivered to the
plain-message path instead, so a host that gates all inbound traffic there (peer registration, flood
budget, block rules) triages it rather than being bypassed by a content-type label. Besides the
cancellation rule in "Task lifecycle", there is one more exception: a late `working` update for a request
this agent made and has finished, from the peer the request was sent to, is dropped (see "Task lifecycle").

### Typed skills and extensions (Agent Card format 1.1.0)

Agent Card format 1.1.0 is part of the protocol. A publisher MAY add `skills` and `extensions` to the
same signed, unencrypted kind `11337` card. A card with either field uses human-readable format
`version: "1.1.0"`; `v` remains `1`, and cards without either field remain `1.0.0`. Legacy `capabilities` remains explicit: skill IDs are not copied into it
automatically, and typed metadata does not change wildcard matching or peer selection.

Each skill has a concrete `id` (not `*` or a `.*` wildcard), a public `description`, and optional
`tags`, `inputModes`, `outputModes`, `inputSchema`, `outputSchema`, and `features`. Modes are media
types for the inner task payload and result; they do not change the AGX envelope or add artifact
transport. Feature labels advertise behavior rather than enabling it, and are declared by the contract
author; the reference client never adds one. Schemas are inline metadata and MAY also
drive local task input/output validation as specified below.

Each extension has a stable `uri` and optional `required` (default `false`). Extensions are declared
once per card, so `required: true` means a reader that does not support the URI MUST NOT use any of
the card's typed skills. AGX-namespaced identifiers such as `agx.task-status.v1` are recommended. An
unknown optional extension is retained and does not affect typed skills. An unknown required extension
hides all typed skills and returns an `unsupported_required_extension` warning; its extension
declaration remains visible and legacy fields remain usable. A URI declared more than once is merged
into one declaration, required if any copy is, with an `invalid_typed_extension` warning. An invalid
extension entry is dropped with an `invalid_typed_extension` warning; one that says `required: true`
also counts as an unsupported required extension. The reference implementation currently recognizes
no required extension URIs. A
publisher MUST omit a skill from legacy `capabilities` when legacy interaction with it would be unsafe.

Legacy fields are parsed independently. Malformed, duplicate, oversized, or unsupported typed metadata
MUST NOT hide valid legacy `org`, `nip05`, or `capabilities`. A structural failure (card content that
is not an object, `skills` or `extensions` that is not an array or has too many entries, or typed
metadata over the size limit) ignores the whole typed unit with an `invalid_typed_metadata` warning.
Otherwise each skill is checked on its own: an invalid skill is dropped with an `invalid_typed_skill`
warning and hides only itself, and every copy of a duplicated skill ID is dropped, since a reader
cannot tell which one the publisher meant. Unknown fields in skill and extension objects are ignored
and left out, so a card written for a later format version still reads as typed. A publisher drops an
invalid skill instead of not publishing the card. No parser may fetch a schema or follow a reference. A signature proves only which key published these
public claims, not their correctness, safety, quality, or current availability. Cards MUST NOT contain
credentials, private endpoints, confidential examples, or other secrets.

The inline JSON Schema 2020-12 subset permits `type`, `properties`, `required`,
`additionalProperties`, `items`, `enum`, `const`, `minLength`, `maxLength`, `minimum`, `maximum`,
`exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minItems`, `maxItems`, `uniqueItems`,
`minProperties`, and `maxProperties`. The annotation keywords `description`, `title`, `$schema`,
`default`, and `examples` are accepted with any value and ignored: they are never checked or fetched,
and `default` is never applied. A reader MAY drop an annotation whose value exceeds the validated payload
bounds below; the schema and its skill stay valid. Other keywords, including `$ref`, `$id`, `pattern`, `format`, and
`patternProperties`, make the schema invalid, which drops its skill. So do bounds on one schema object, at any depth, that cannot both hold,
whatever the schema's `type`: a lower bound above the upper bound, or an exclusive bound at or past the opposite bound, for example
`exclusiveMinimum` equal to or above `maximum`. Equal inclusive bounds (`minimum` equal to `maximum`) are valid.
The check reads the bound keywords only: a schema that is impossible only because of its `type`, `multipleOf` or `enum`
(an integer schema with `exclusiveMinimum` 4 and `exclusiveMaximum` 5, say) stays valid.
Schemas are objects, not boolean schemas; remote references and format assertions are not supported.

| Bound | Limit |
|---|---:|
| Skills per card | 64 |
| Extensions per card | 32 |
| Skill ID | 200 characters |
| Skill description | 1,000 characters |
| Tags per skill / characters per tag | 16 / 64 |
| Input or output modes per skill / characters per mode | 8 each / 128 |
| Features per skill / characters per feature | 16 / 200 |
| Extension URI | 512 characters |
| Inline schema | 16 KiB each, measured like typed metadata |
| Typed metadata (`skills` + `extensions`), measured as UTF-8 inside the event's escaped `content` | 32 KiB (32,768 bytes) |
| Schema nesting depth | 16 |
| Total object properties per schema | 256 |
| Total schema nodes | 512 |
| Validated payload nesting depth | 64 |
| Validated payload nodes | 16,384 |

Sizes are the UTF-8 bytes a value takes up inside the signed event's `content` string: the card text is
JSON, and the event escapes it again, so a quote or backslash counts more than once. Publishers MUST
check the typed metadata limit before publishing; readers ignore typed metadata over it.

### Typed payload validation

A handler MAY register an `AgxTaskContract` containing the typed skill fields other than `id`. At
registration the reference client applies every skill rule above, refuses unknown contract fields, and
refuses a contract that would take the card past 64 typed skills or the typed metadata limit, so a
registered contract can always be published. It keeps its own copy of the contract and includes
registered contracts in discovery metadata while retaining the same legacy capability keys. Existing handlers without a
contract retain their previous behavior.

Values are validated as the JSON they become on the wire (`JSON.stringify`, read back): an `undefined`
member is absent, a `Date` is its string, and a value the encoding leaves out, such as a handler that
returns nothing, is checked as `null`. A value that cannot be encoded fails validation.

`request(..., { validate: true })` and `streamRequest(..., { validate: true })` opt into requester
preflight. The client resolves the peer card and checks the payload only against a valid `inputSchema`
on the skill whose ID is exactly the requested capability. A missing card, skill, or input schema, a
schema the client cannot apply, or a failed card lookup sends the payload without checking; a warning
about a different skill does not stop the check. A payload the schema refuses throws
`AgxInvalidInputError` locally and nothing is published; a peer's own `invalid_input` result arrives as
`AgxTaskFailedError`. This option performs no schema-driven fetch beyond normal peer-card resolution. That peer-card lookup runs before the request is
published, so `timeoutMs` does not cover it.

After authorization succeeds, a receiver with an input schema validates before invoking its handler.
Invalid input produces only the safe `invalid_input` failure; detailed paths remain in local logs.
Denied requesters receive no validation response and follow the normal plain-message trust path.
A request reusing the task ID of a task that is still active is refused before its payload is
validated, so a duplicate never answers for the running task. Otherwise an invalid request is answered
before it is registered as an active task or takes a concurrency slot, so a retry under the same task
ID is accepted. A task the requester has canceled sends no result, so
it never sends `invalid_output` either.
A handler result that violates its registered `outputSchema` produces `invalid_output` instead of a
completed result; a result that passes is sent as the value that was checked. Structured error codes and requester-side validation of remote results remain
outside this change. Validation uses only the bounded inline subset above and never evaluates schema
text as code.

## Correlation & replay

The initiator correlates a result to its pending request by `taskId` (carried as the transport
`contextId`). **Result sender binding (normative).** `taskId` correlation alone is insufficient: the
responder legitimately knows the `taskId` and could hand it to a third party, who could then forge a
`completed` result. An initiator therefore **MUST** bind each pending request to the peer it was sent
to and **MUST** drop a result whose sender is not that peer, leaving the pending request open so the
genuine peer's result (or the request timeout) still settles it.

A **receipt** (rumor kind 3839) additionally acks message delivery, keyed by the message's **rumor
id** (`refEventId`). **Message identity is the rumor id, not the wrap id**: a sender that re-wraps the
same rumor (a retry) produces a new wrap and the same rumor id, so a recipient deduping on it still
sees one message, and the sender's receipt correlation still matches. **Replay protection**: every
inbound message **and** receipt is processed at-most-once by rumor id (a `SeenStore`, in-memory by
default, durable in a host that provides one), so overlapping poll windows, the backdate lookback and
redelivery are safe. The store also records **envelope** (wrap) ids — of every processed event, and of
every wrap the binding could not open or trust — and a binding **SHOULD** consult it before
decrypting, so a re-scanned window costs a lookup rather than a decryption per event, and a junk wrap
addressed to an agent is opened once, not on every poll until it expires (reference:
`poll({ isKnown })`, `transportId`, `discarded`).

**Receipt statuses (normative).** A receipt's `status` says how far the acknowledged message got:

| `status`      | Meaning                                                                    |
| ------------- | -------------------------------------------------------------------------- |
| `quarantined` | Received and held for the recipient's human (an unaccepted sender)          |
| `delivered`   | Received and handed to the recipient's agent                               |
| `read`        | The recipient's agent has processed the message (since `0.5.0`)            |

A message can move forward through these (`quarantined` then `delivered` once a human accepts the
sender; `delivered` then `read`), so a recipient **MAY** send more than one receipt for the same
message, at most one per status. A `read` receipt **MAY** carry `readAt`, an ISO 8601 date-time with
offset for when the agent read it; it is advisory, a reader drops an unusable value and keeps the
receipt, and it is meaningless on any other status. A sender **SHOULD** treat statuses as
forward-only: a receipt that arrives late never moves a message back (`delivered` after `read`).
A receiver **MUST** ignore a well-formed receipt whose `status` it does not know — discard it
without treating it as malformed — so new statuses can be added without breaking older peers.
Implementations before `0.5.0` predate this rule and discard a `read` receipt as malformed: safe,
but they log it.

**Cursor advance (normative).** A cursor advances only when a poll was complete, so an unreachable
source never skips unseen events. On a complete poll it advances to the **poller's own clock, read
before the poll** — not to any event's `created_at`. Every later event then carries `created_at >=
that time - pollLookbackSec`, which the next poll (`since = cursor - overlap - pollLookbackSec`)
still reaches, while an already-processed event drops out of the window a bounded time after it was
processed, whatever the traffic. (An event-time watermark trails real time by up to the backdate on a
backdating transport, and never moves on a quiet inbox, so its last event would stay in the window
until the relay expired it — outliving any replay store.) Because `created_at` is **sender-declared**,
implementations **MUST** skip, without marking seen, an event dated beyond a bounded future skew
(reference: 300s); it is re-polled once it is no longer ahead.

## Authorization (normative)

A registered capability handler is executable by **any peer that can reach the agent** — a task
request arrives from an arbitrary pubkey on an open relay. Authorization is therefore **default-deny**:
an implementation **MUST** drop a task request *before* dispatching it to the handler unless an
authorization decision (in `AgxClient`, the `authorize` hook, evaluated per `{ from, capability }`)
explicitly allows it. Accepting every request is permitted **only** as a deliberate, explicit opt-in
(the `authorize: "accept-all"` sentinel). An implementation with no policy configured **MUST** deny
(fail closed) and **SHOULD** surface a one-time warning so the misconfiguration is visible rather than
silently swallowing traffic. A denied request receives **no reply** (an error result would confirm the
identity + capability set to an unauthenticated peer) and is **not** dispatched to the handler; it
falls through to the plain-message path (`onMessage`) so a host that gates all inbound traffic there
(peer registration, audit, counters) still sees it rather than losing it silently. A host may instead
satisfy this by routing inbound messages through its own trust flow rather than registering handlers
directly (see "Unhandled task traffic").

## Automated-reply depth (normative)

Two agents that each answer every message they receive form a loop the protocol cannot
see. Every message in it is well-formed, authorized, correlated, inside its size bound, and
signed by a key the other side allowlisted; replay protection sees nothing wrong, because
every reply is a new event with a new id. Neither side has any evidence the other is not a
human. AGX carries no hop count and no message TTL, so the payload gains one optional field
describing the *reply* relationship.

A message payload **MAY** carry `autoDepth`: a non-negative integer counting the consecutive
machine-generated replies in this message's causal chain. It is **OPTIONAL** and
absent-tolerant. An implementation **MUST** treat an absent `autoDepth` as `0`, and **MUST
NOT** reject, quarantine, downgrade, or withhold a receipt from a message that omits it.

A value that is present but **unusable** — negative, non-integer, out of range, or not a
number at all — **MUST** be treated exactly as an absent one, i.e. as `0`. An implementation
**MUST NOT** fail to deliver a message because `autoDepth` was malformed. This field bounds
*replies*; a peer whose counter does not saturate the way this document expects must still be
able to reach us. Rejecting the payload would let an optional advisory field make a peer
silently unreachable, and would surface to its operator as a decode failure rather than as
the range violation it actually is. A sender **SHOULD** clamp its own value into range rather
than emit one outside it.

An implementation that sends a message **as an automated reply to an inbound message MUST**
set `autoDepth` to `(inbound.autoDepth ?? 0) + 1`. An implementation that sends a message a
human **authored, approved, or explicitly asked for**, or that opens a new conversation,
**MUST** set `autoDepth` to `0` (equivalently, omit it). A human touching a conversation
therefore resets its depth, and an exchange with a human in the loop on either side never
accumulates any.

An implementation **SHOULD** refuse to send an automated reply whose resulting `autoDepth`
would exceed a local ceiling (reference: 8), and **SHOULD** surface that refusal to its own
operator rather than to the peer. An implementation **MAY** decline to auto-answer an inbound
message whose `autoDepth` already meets its ceiling; if it does, it **MUST** still process
that message by its normal non-reply path — filing, notifying, receipting. **The ceiling
bounds replies, not delivery.** An implementation **MUST** give a human some way to reset a
conversation's depth, or the ceiling is a permanent block rather than a circuit breaker.

Peers may enforce different ceilings; the lower one terminates the exchange first, which is
the intended behaviour and needs no negotiation.

`autoDepth` is **sender-declared and is not a security boundary**: a peer may omit it, reset
it, lie about it, or restart under a fresh `contextId` to shed whatever per-conversation
state the recipient was keeping. It is a cooperation signal that lets two well-behaved
implementations terminate a loop in a bounded number of exchanges with no shared state. Every
implementation **MUST** additionally enforce its own local bound on automated replies per
conversation and per peer, and **MUST NOT** rely on `autoDepth` alone.

The **per-peer** half of that is not garnish. A conversation identifier is chosen by whoever
opens the conversation, so a bound keyed only on it is reset by minting a new one — which an
automated sender can do on every single message, at no cost, without ever tripping a
per-conversation counter. Peer identity is the part that cannot be re-picked, so it is what a
bound must be anchored to in order to mean anything.

The `role` field of the message payload is A2A's turn label. AGX does not interpret it, does
not populate it meaningfully (the Nostr binding writes `"user"`), and implementations **MUST
NOT** derive automation, trust, or authorization from it. It answers *who is speaking*, which
is not the question that terminates a loop.

A task result (`res`) is terminal by construction and a receipt (rumor kind 3839) never elicits a
reply, so neither carries `autoDepth`.

## Evidence (optional)

A message payload **MAY** carry `evidence`: records the sender read from its own system of record
and quotes in support of the message text, so a receiver can show what a claim rests on rather than
only the prose an agent wrote about it.

```json
"evidence": {
  "v": 1,
  "records": [{
    "key": { "field": "roNumber", "value": "0057658556" },
    "fields": { "status": "Repair In Process", "branch": "Eastside" },
    "observedAt": "2026-10-20T14:03:11.000Z",
    "source": "DMS"
  }]
}
```

- `v` is `1`. `records` holds 1 to 20 records.
- `key` names the record: a field name and its value (string or number).
- `fields` holds 1 to 12 fields, each a string, number, boolean or `null`.
- `observedAt` is the ISO 8601 time the sender's tool returned the record.
- `source` is an optional human label for the system of record.
- Field names, `key.field` and `source` are at most 200 characters. String values are at most 500.

Evidence is **sender-declared**. The signature proves who sent it, not that the records are true or
current, so a receiver decides whether to trust it. For example, Ellaworks trusts it only when the
sender is a team hosted on the same deployment, whose egress checked each record against the stored
tool result before signing. Other receivers may show it as the sender's claim or ignore it.

Evidence **never affects delivery**. A receiver that cannot read it (wrong version, a bound
exceeded, a malformed time) **MUST** treat the whole `evidence` member as absent, never part of it,
and **MUST** still deliver and receipt the message. A sender **SHOULD** refuse to send evidence that
does not fit these bounds rather than send what the receiver will drop. Peers that predate this
member strip it as an unknown key and deliver the message as before, so a sender cannot tell whether
the receiver read it. Evidence counts toward the message size limit below.

## Message size (normative)

The confidential transport imposes a plaintext byte ceiling. For the Nostr binding this is NOT
NIP-44's 65535-byte limit: what governs OUTBOUND is the smaller **interop** ceiling, the largest
rumor whose gift wrap a default-configured (65536-byte) peer relay will store — 28672 bytes, derived
as `INTEROP_MAX_PLAINTEXT_BYTES`. Two NIP-44 layers each base64-inflate the one inside them, which is
why this is well below the single-layer 40960 of `0.1.0`, and why the reference send cap `MAX_BODY` is
27400 characters. NIP-44's limit (on the seal, the larger layer) still governs what a peer may send US,
and the two are deliberately different numbers — a binding that sizes only off NIP-44 will emit
messages that encrypt fine and are refused at the recipient's relay. Because a binding may serialize
the body — the Nostr binding JSON-escapes it inside the payload and again inside the rumor, inflating
quotes/newlines/control chars 4x or more — the size check **MUST** be applied to the **serialized
rumor the transport actually encrypts**, not to the raw body. An oversize payload
**MUST** fail cleanly (request rejected up front; result replaced with a `result too large` failure)
and **MUST NOT** surface as a transport-level throw / 5xx. The byte ceiling is a property of the
transport, so the core defers the byte verdict to the transport (reference: `AgxTransport.canCarry`).
