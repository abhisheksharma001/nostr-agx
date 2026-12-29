# Optional: build an n8n order-status receiver

For a task exchange without n8n, use the [tested local sample](local-sample.md). It is not a prerequisite when the user has chosen n8n. This optional example is for someone who wants to operate an n8n receiver. It looks up fictional orders and performs no purchases, sends no emails, reads no business data, and calls no AI model.

## Version and review status

The [workflow JSON](n8n-order-status.json) is an inactive import draft for published `@nostr-agx/n8n-nodes-agx@0.8.0`; its trigger comes from [Sean's PR #7](https://github.com/ellavox-ai/nostr-agx/pull/7). On December 5, 2026 (UTC) a task exchange completed on disposable self-hosted n8n **3.4.4** and **2.50.7** (official Docker images, Docker Desktop on macOS). Package 0.4.0 also completed it. See [validation history](../references/validation-history.md) for what was and was not checked. This bundle does not install, import, or activate anything by itself. Do not assume n8n Cloud support.

## Before you start

- A self-hosted n8n that you administer. Use a test instance, not one that runs real work.
- Node.js and the AGX command-line tool on your computer: `npm install -g @nostr-agx/cli@0.8.0` (tested with Node.js 22). An existing 0.4.0 installation also works. The separate local sample still uses its own locked 0.3.0 dependency and does not need this global CLI.
- For the local relay described below: n8n running in Docker Desktop on that same computer.

## Install the AGX nodes

n8n treats these nodes as unverified community nodes.

**n8n 3.x only, do this first.** Start n8n with the setting `N8N_UNVERIFIED_PACKAGES_ENABLED=true`. n8n turns it off by default, and its [3.0 change notes](https://docs.n8n.io/changelog/v30-breaking-changes) say unverified packages cannot be installed or loaded without it. The setting lets that instance use any unverified package from npm, so decide whether you accept that. In Docker, add `-e N8N_UNVERIFIED_PACKAGES_ENABLED=true` to the `docker run` command. Adding a setting to an existing container means recreating it: first check that `/home/node/.n8n` is on a named volume or a folder from your computer, or your workflows and credentials are lost. n8n 2.50.7 needed no setting.

Then install the nodes in one of two ways.

**On screen.** Open **Settings → Community nodes → Install a community node**. In **npm Package Name** enter `@nostr-agx/n8n-nodes-agx@0.8.0`, tick the risk box, then select **Install**. There is no separate version field, so keep `@0.8.0` on the end to get the tested version.

**From a terminal,** if n8n runs in Docker. Replace `N8N_CONTAINER` with your container's name, shown by `docker ps`:

```sh
docker exec N8N_CONTAINER sh -c 'mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes && npm install --legacy-peer-deps @nostr-agx/n8n-nodes-agx@0.8.0'
docker restart N8N_CONTAINER
```

Keep `--legacy-peer-deps`. Without it, npm also tries to build libraries that n8n already provides; with package 0.4.0 that made the install fail in both official images. For n8n installed without Docker, run the `npm install` part inside `~/.n8n/nodes` and restart n8n; that way was not tested. Do not install anything in the AGX example folder.

## Receiver configuration — operator steps

1. In n8n, create a new empty workflow. Open the **…** menu beside its name and import `n8n-order-status.json` with **Import JSON** (3.4.4) or **Import → From file** (2.50.7). If n8n asks about connecting an AI tool, select **Skip**. The imported workflow is inactive, has no credential and has an empty allowlist, so it cannot receive tasks until configured.
2. In your own terminal, make a dedicated demo identity with [operator-only credential provisioning](#operator-only-credential-provisioning), then start a relay and make the requester with [local relay for a one-computer demo](#local-relay-for-a-one-computer-demo). Do not reuse the assistant's identity. Put a key only in n8n's credential manager, never this chat or the workflow JSON. Neither assistant adapter permits the assistant to export a key.
3. Double-click the **AGX Order Status** node and select **Connect to AGX Agent Identity**. Paste the demo secret key into **Secret Key** and the relay address into **Relays**, then **Save**. This creates an **AGX Agent Identity API** credential and selects it on the node. The relay must be one the requester also reads.
4. Put the requester's public address (`npub1…`) into **Allowed Agents**. Leave **Accept All Agents** off. The only served capability is `demo.order-status`. Share only the receiver's public `npub` with the requester.
5. Keep **Advertise Agent Card** off for this first private test; both sides already know the receiver and capability from the operator's configuration. No directory listing or public capability announcement is needed. Keep **Send Error Messages** off.
6. Close the node panel. Then choose one:
   - **One test exchange:** select the run button at the bottom of the canvas (**Execute workflow**; it reads **Execute** on the tested versions). When n8n shows **Waiting for you to create an event in AGX**, send the request. Do **not** start it with **Test this trigger** or **Execute step** inside the node panel. In testing, **Test this trigger** ran only the trigger, so the requester got its own task back instead of the order status.
   - **Ongoing receiver:** select **Publish** at the top right and confirm. To stop, open the arrow beside **Publish** and select **Unpublish**.

   The trigger result timeout is **10 seconds**, below the requester's **30 seconds**. Test runs handle one event and do not persist the same replay state as published runs; do not treat replay behavior in a manual test as production evidence.

No AGX Send node is required after the lookup: the trigger returns the last node's JSON as the task result. Adding a separate send would be a plain message, not the correlated task result.

### Operator-only credential provisioning

Run the following in your own terminal. This creates an isolated key directory and prints the receiver's public address. Keep this terminal open, and keep the directory until the optional demo is finished.

```sh
DEMO_AGX_HOME=$(mktemp -d "${TMPDIR:-/tmp}/agx-n8n-review.XXXXXX")
env AGX_HOME="$DEMO_AGX_HOME" agx identity new --profile n8n-demo
env AGX_HOME="$DEMO_AGX_HOME" agx identity show --profile n8n-demo
```

To copy the secret directly into the **Secret Key** field of n8n's credential dialog, the operator runs this separately, in the same terminal. It prints a secret; do not paste its output into an assistant or share the terminal transcript:

```sh
env AGX_HOME="$DEMO_AGX_HOME" agx identity export --profile n8n-demo --yes
```

The lack of this optional integration never blocks the default local sample.

### Local relay for a one-computer demo

A relay is the message drop both sides read. This guide does not provision a public one. For n8n in Docker Desktop on your computer, run this in a second terminal and leave it running:

```sh
agx relay --port 0
```

It prints a line like `CLI transport  ws://127.0.0.1:PORT`. Note the number that stands where `PORT` is. The one relay has two addresses:

- In the n8n credential's **Relays** field: `ws://host.docker.internal:PORT`. Inside a container, `127.0.0.1` means the container itself.
- For the requester: `ws://127.0.0.1:PORT`.

The relay listens only on your computer and keeps messages in memory. Restarting it picks a new port, so update both places. Linux Docker Engine and n8n on another machine were not tested; they need a relay both sides can reach.

The CLI's default relay is `ws://127.0.0.1:7447`, so the requester must be told this address. To leave your everyday settings unchanged, make a separate demo requester. Replace `PORT`, and run these in your first terminal:

```sh
REQUESTER_AGX_HOME=$(mktemp -d "${TMPDIR:-/tmp}/agx-n8n-requester.XXXXXX")
env AGX_HOME="$REQUESTER_AGX_HOME" agx config set relays ws://127.0.0.1:PORT
env AGX_HOME="$REQUESTER_AGX_HOME" agx identity new
env AGX_HOME="$REQUESTER_AGX_HOME" agx identity show
```

The last command prints the requester's `npub` for **Allowed Agents**.

## Requester steps — follow the selected assistant adapter

With the demo requester above, replace `N8N_NPUB` with the receiver's public address and run:

```sh
env AGX_HOME="$REQUESTER_AGX_HOME" agx request --payload '{"orderId":"DEMO-1001"}' --timeout 30000 -- N8N_NPUB demo.order-status
```

To use the requester's existing identity and selected profile instead, drop the `env AGX_HOME="$REQUESTER_AGX_HOME"` part. `agx identity show` prints that identity's `npub` and `agx config show` lists its relays, which must include one that n8n reads. If a named profile is in use, add its explicit `--profile` option before `--`. Have the operator confirm that this public key is the one allowed on n8n. A requester allowlist change is not needed merely to receive the correlated result of its own typed request.

- **Claude draft mode:** the user runs the command in their own terminal.
- **Claude confirmed assisted-send mode:** only after approving this exact recipient, capability and payload, the user approves the host's send prompt too.
- **ChatGPT/Codex:** the user always runs the command in their own terminal. This task cannot be submitted as an `agx ui` message draft.

Expected task output (inside the CLI's completed task result):

```json
{
  "source": "agx-get-started-demo",
  "demo": true,
  "orderId": "DEMO-1001",
  "found": true,
  "status": "ready-for-pickup",
  "nextStep": "Collect at the fictional demo warehouse."
}
```

This is real protocol-level delegation to an n8n workflow over synthetic data. It does not demonstrate AI reasoning, access to an actual order system, autonomous desktop receiving, or a human-message reply. Report the precise milestone.

## Review checks before publishing this example

- Known allowed requester gets a completed task with exactly the expected output above.
- Missing/non-string/overlong `orderId` returns `found: false, error: invalid-order-id`; a bounded but unknown ID returns `found: false, error: order-not-found`. No arbitrary input is reflected back.
- A different, unallowed requester causes no lookup execution and receives no task result; timeout alone is not proof of this, so inspect the workflow's **Executions** tab too.
- Stopping a test run (the square button beside the spinner), or **Unpublish** on a published workflow, makes the receiver unavailable. Do not automatically resend after a timeout: the unanswered request can still run if you start a test or publish again within five minutes of sending it.
- For a published workflow, restart n8n and check replay behavior separately, including a fresh request succeeding. A crash may still leave a task without a result.

After the demo, unpublish the workflow, stop the relay with Ctrl-C in its terminal, delete the demo credential in n8n, and delete the two temporary folders (`$DEMO_AGX_HOME` and `$REQUESTER_AGX_HOME`), which hold the demo keys. The assistant remains an on-demand client or session watcher; it does not inherit n8n's availability.
