# Validation history and remaining checks

Read this when assessing evidence or planning a live validation. For instructions, use the [human Start Here guide](../START-HERE.md) or the [Hermes walkthrough](../examples/claude-hermes/SETUP.md).

## Versions and release guidance

The local communication sample and Hermes kit deliberately retain published CLI **0.3.0** in their package manifests and lockfiles. Their historical live results are evidence for that baseline, not for a newer CLI. The n8n walkthrough instead uses published **0.8.0** for both the node package and the CLI; the optional Claude/Codex adapters name their own global-install version. Compatible existing global installations can be reused; they do not replace the examples' local dependencies.

An npm registry check on October 21, 2026 found CLI releases through 0.4.0 and n8n package 0.4.0. CLI versions 0.3.1 and 0.3.2 were not published; their appearance in earlier source snapshots did not make them installable releases. Package versions on the repository's default branch are not proof of npm publication.

## Historical real AI exchanges

| Path | Runtime used | Observed result | Limits |
| --- | --- | --- | --- |
| Claude Code → Hermes, revision 2 | Claude Code 2.1.285; macOS; Node 24.13.0; CLI 0.3.0; Hermes v0.21.5 on Linux VPS | Direct requester send, clean model summary and operator-confirmed automatic test-group cleanup | That run's fresh READY did not explicitly reconfirm every private-context condition. It did not test the later revision-4 runtime or an installed AGX marketplace plugin. |
| Standalone Codex desktop → Hermes, revision 4, October 17, 2026 (Chicago) | macOS; Node 24.13.0; CLI 0.3.0; Hermes v0.21.5+4911.g6ec0520.dirty on Linux VPS | One directly observed digest-bound request returned a verified clean summary and matching fresh nonce. Operator supplied complete fresh READY and matching status/process-group shutdown confirmation. | Remote readiness/shutdown were operator reports, not an independent SSH audit. No installed AGX marketplace integration or ordinary ChatGPT requester was tested. |

Between those runs, review added digest binding, public-key checksum checks, receiver overlap protection, bounded client/process-group supervision and output-failure cleanup. A Codex readiness check correctly stopped when inherited gateway settings could override the temporary workspace. Revision 4 removed the child gateway marker and pinned the effective workspace; the later successful Codex run included an operator no-model startup/configuration probe confirming that directory.

## Subsequent environment hardening

The October 21 review identified that the Hermes child still inherited `AGX_HOME`, pointing to the isolated receiver's key folder. The handler now removes **all `AGX_*` variables** from the child while preserving non-AGX provider authentication and its temporary workspace pins. The actual-child regression checks that synthetic AGX settings are absent, a synthetic provider credential and PATH survive, the parent environment is unchanged, and the temporary directory is removed.

This regression and simulated-model loopback exchanges do not establish a new real-model Hermes run. The zero-tool selection remains version-dependent and must be verified after plugin discovery for each fresh receiver, together with every private-context check in the walkthrough. Environment filtering is not an OS sandbox.

## Fresh Claude Code local-sample check, October 21, 2026

Claude Code 2.1.302 followed the current guides from a fresh source-only full checkout with spaces in its path, installed the pinned dependencies and ran the local sample once. Actual output contained `completed: true`, `DEMO-1001` / `ready-for-pickup`, `cleanedUp: true` and the final receiver/relay shutdown message. This used an explicit request to execute the sample through normal tool permissions, no installed AGX marketplace plugin, no MCP servers and no resumed session. A broader prerequisite-inspection command was denied by the test session's narrow command permissions; Claude continued using the documented sample commands. Cleanup evidence came from the runner, not a separate process audit. This checks assisted local onboarding, not a new Claude-to-Hermes exchange or native skill installation.

A local Hermes v0.14.0 startup attempt stopped on a provider authentication error before the runtime readiness probe or model invocation. No receiver was started and no real task was sent. It does not establish readiness on that runtime or change the earlier VPS evidence.

## n8n evidence

The inactive workflow originated from [PR #7](https://github.com/ellavox-ai/nostr-agx/pull/7), head `762930710957b9138232cb7d2e6757e50c588350`. Its node type, parameters and credential display name have since been checked against the published **0.4.0** package. The fictional lookup code was exercised with simulated n8n input.

On October 21, 2026, this exact workflow successfully imported through the real n8n 2.43.7 CLI in a disposable container with the published AGX 0.4.0 node files present. The container had networking disabled and only fresh temporary data mounted. Its database confirmed the imported workflow was inactive and retained both expected node types. No credentials were configured, listener activated or task exchanged. This verifies CLI import and stored configuration, not editor interaction, node execution, credential provisioning, admission, restart/replay or end-to-end behavior. The container exited and was removed.

On December 5, 2026 (UTC) a real task exchange completed on disposable self-hosted n8n in Docker (official `docker.n8n.io/n8nio/n8n` images, Docker Desktop 4.98.0 on macOS arm64). The CLI ran on Node.js 22.22.2. The run used throwaway identities, a loopback `agx relay` from the same CLI version and AGX spec draft 0.2.0. A headless browser drove the n8n screens; no person did. Node package and CLI versions were matched in each row.

| n8n | AGX node and CLI | How the node was installed | Result |
| --- | --- | --- | --- |
| 3.4.4 | 0.4.0 | Terminal command with default settings; separately, on screen with unverified packages enabled | Exchange completed both times |
| 3.4.4 | 0.8.0 | On screen, and separately by terminal command, both with unverified packages enabled | Exchange completed both times |
| 2.50.7 | 0.4.0 | On screen, default settings | Exchange completed |
| 2.50.7 | 0.8.0 | On screen, default settings | Exchange completed |

Each row returned the expected lookup result from a test run and from a published workflow, and a requester that was not allowed got no result and caused no execution. One 0.4.0 requester also completed against the 0.8.0 node. On 2.50.7 the walkthrough's terminal command also installed 0.8.0 and n8n listed the AGX nodes; no exchange was run that way. Restart and unpublish checks passed on 3.4.4 (0.4.0 and 0.8.0) and 2.50.7 (0.8.0): restarting did not rerun earlier published requests, a new request succeeded, and an unpublished workflow did not run. The final 3.4.4 pass with 0.8.0 used the walkthrough's commands with placeholders replaced, and checked missing, non-string, overlong and unknown order IDs. There, a request that had timed out while the receiver was stopped did run when the workflow was published shortly afterwards.

The earlier walkthrough did not work as written: n8n 3.4.4 offered no on-screen install by default, the install dialog had no version field, a plain `npm install` of 0.4.0 failed in both official images, no command started a relay or pointed the requester at it, and the test button inside the trigger node returned the incoming task instead of the lookup result. The workflow JSON was not changed.

Not covered: n8n Cloud, queue mode, Linux Docker Engine, n8n installed without Docker, public relays, the global `npm install -g` step (the same versions were installed into a temporary folder), the Claude and ChatGPT/Codex adapter send controls, and a crash during an execution.

## Checks still requiring live environments

- Fresh-session Hermes onboarding from complete source without the previous kit/dependencies.
- A new Claude Code run with the complete fresh READY checks and current kit.
- A real Hermes run after the child-environment filtering change.
- Gemini CLI, xAI Grok Bot and Meta Muse guided onboarding; native discovery/registration is a separate result.
- Installed Claude/Codex marketplace integration and host-specific installation/send controls.
- Ordinary ChatGPT requesting.
- n8n beyond the disposable self-hosted Docker runs above, including n8n Cloud, queue mode and Linux Docker Engine.

Keep these limits visible when describing support. Local tests, a published package, or a historical successful exchange do not substitute for the missing live checks.
