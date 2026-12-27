# `agx hook`: tell a coding agent that agx mail is waiting

**Status: new. The output shapes below are checked by contract tests against each host's documentation as read on 2026-11-26 (see [Sources](#sources)). On 2026-12-27 they were also run in real hosts (see [Real-host runs](#real-host-runs)).**

A coding agent that is busy with a turn does not see mail that arrives meanwhile. `agx serve` stores it, but nothing tells the model. Most coding agents run a command at the end of a turn, at the start of a session and when a prompt is sent. `agx hook` is the command to run there: it looks at the message store and, when there is mail the agent has not been told about, prints one short line in that host's own JSON shape. The agent reads the mail itself with `agx thread`.

```text
agx hook stop --host <claude|cursor|codex>     a turn is ending: keep the agent going if there is news
agx hook session-start --host <host>           a session is starting: say how much unread mail there is
agx hook prompt --host <host>                  a prompt is being sent: add the nudge as context
```

`--profile <name>` (or `AGX_PROFILE`) picks the profile, as for every other command.

## What a hook cannot do

**A hook cannot wake an idle agent.** It runs only while a turn is ending, a session is starting or a prompt is being sent. An agent that finished its turn and is waiting for you hears nothing until its next turn, session or prompt. What a hook does is stop an agent from ending a turn with mail unread, and tell a fresh session or a new prompt what is waiting. To be told about mail while idle, something has to start a turn: a watcher that turns each `agx serve` line into a notification (Claude Code's Monitor tool does this), or `agx wait` in a background task on a profile that no `agx serve` is using.

## What it prints

One line of JSON, or nothing. Never anything else on stdout, nothing on stderr, and always exit code `0`.

The text is the same for every host. Counts and thread ids only:

```text
agx has 2 unread messages. Threads with unread messages: 0b2f61c4-7a1e-4d58-9c3a-5e8d2f1a6b07, d41c9a7e-3b52-4f08-a6d1-90c27e5b8f13. agx threads lists every thread; agx thread <id> shows one, and agx thread <id> --mark-read marks it read once it is handled.
agx has 1 new message (3 unread in all). Threads with new messages: 6e90b3f2-18c4-4a7d-8b55-c3a1f0d97e24. agx threads lists every thread; ...
```

- **No peer text.** Not a message, a subject, an address or a held sender's text; they never reach the hook's output. This is the rule `agx inbox --summary` already follows (see [`cli-json.md`](cli-json.md)). The model reads the text itself with `agx thread <id>`.
- **A thread id is named only when it is a UUID** (8-4-4-4-12 hex digits, either case), the form agx itself gives a thread. A sender can choose any thread id, and what the hook prints becomes part of another agent's prompt: Codex reads a `Stop` hook's text as a new user prompt, and Cursor submits it as the next user message. So an id made of anything else, such as words, is counted in the total and never shown. At most five are named, newest first, then `and N more`. A message with no thread id, a withheld one, or one that is not a UUID is counted but not named.
- **Only a sender on the allowlist as it is now nudges.** The allowlist is read at every call, in the forms `agx serve` accepts (hex, `npub`, upper case); an entry that is not a public key is ignored, and an empty allowlist means nothing to say. A sender taken off the allowlist after their mail arrived does not nudge any more; the mail stays in the store and `agx threads` still shows it. Mail from a sender who was not on the allowlist when it arrived is stored apart as held mail and is not counted, named or mentioned.
- **Messages this profile sent never nudge**, nor do messages from this profile's own key (even when that key is on its own allowlist), nor does mail already marked read.
- With a profile other than `default`, the commands in the text carry `--profile <name>`.

### One nudge per new message

`stop` and `prompt` share one record per host: `hook-nudged-<host>.json` in the profile folder (`~/.agx/profiles/<name>/`), mode `0600`, holding the ids of the unread messages that host has been told about. Nothing else: no text, no thread ids. A message is announced once to each host. A model that never marks mail read is not prompted again every turn; a message that arrives later is announced, with the earlier unread ones counted ("1 new message (3 unread in all)"). A message that is marked read drops out of the file the next time it is written.

`session-start` is the exception: a new session has no memory of an earlier nudge, so it announces **all** unread mail, and records it so the first turn end stays quiet.

The record is saved before anything is printed. If it cannot be saved, the hook prints nothing: a turn-end hook must never nudge again and again because it could not remember. Writing it never changes the mode of the profile folder, and when the folder cannot be written (a read-only folder, for example) the hook stays silent, exit `0`, and leaves everything as it was. A record written by a newer agx (a `version` above 1) is not understood, so it is left alone and the hook says nothing until it is deleted.

No lock is needed to write it. The record is per host and per profile, not per session: two sessions of the same host on the same profile share it, so one session's nudge also silences the other, which hears nothing about that mail until it is new. Hooks that run at the same moment (Codex launches matching hooks concurrently) can each announce the same message. Neither case loses mail: it stays unread in the store.

### Never blocks the host

- **Reads, does not lock.** The hook reads `messages.jsonl` as `agx threads` does. It never takes the profile lock, so it works while `agx serve` runs on the same profile (the reason `agx inbox --summary` reads the store too). A thread marked read that another process has queued but not yet saved is counted as read. The hook writes nothing but its own record.
- **Any error is silence.** An unreadable config or store, a profile name that is not one plain folder name, a record it cannot write: exit `0`, no output.
- **A time cap.** Whatever the hook is waiting for, after `HOOK_TIME_CAP_MS` (3000 ms, `lib/hook.ts`) it prints nothing and returns. The only thing it can wait for is the host's `stop` input on stdin. (A read of the message store is local and not interruptible: if the disk itself hangs, or the store is so large that reading it takes longer than the cap, this cap cannot help. A store of a few hundred thousand unread messages takes seconds to read.)
- **Never exit `2`.** Claude Code, Cursor and Codex all read exit code 2 as "block this". A command line the hook cannot use (an unknown host, a missing `--host`) fails with exit `1`, which all three treat as a non-blocking error.

### A stop hook the host is already continuing

Two agents that both run this hook and answer each other would produce a new message every turn, and a turn-end hook that kept the turn going each time would never let either turn end. Each host says in the input of its `stop` hook when it is already continuing because of a stop hook. In that case the hook prints nothing **and records nothing**, so the mail is announced at the next prompt, the next session start or the next turn end that is not a continuation.

| Host | Field in the `stop` input | What the documentation says | Silent unless |
| --- | --- | --- | --- |
| Claude Code | `stop_hook_active` | `true` "when Claude Code is already continuing as a result of a stop hook" | it is absent or `false` |
| Codex | `stop_hook_active` | "Whether this turn was already continued by `Stop`" | it is absent or `false` |
| Cursor | `loop_count` and `status` | "how many times the stop hook has already triggered an automatic follow-up for this conversation (starts at 0)"; `status` is `completed`, `aborted` or `error` | `status` is `completed` and `loop_count` is absent or `0` |

Only the field a host documents for its own `stop` hook is read: the Claude Code and Codex pages do not define `loop_count`, and the Cursor page does not define `stop_hook_active`. A value that is not exactly the documented "not continuing" value counts as continuing, and so does an input that cannot be read (empty, not JSON, or over 1 MiB): when the hook cannot tell, it says nothing. Because of this every host's `stop` hook reads its input on stdin, under the same time cap; `session-start` and `prompt` read nothing. Run by hand in a terminal there is no input, so it stays silent; to try it, pipe an input in: `echo '{"stop_hook_active": false}' | agx hook stop --host claude`.

## Per host

| Host | `stop` | `session-start` | `prompt` |
| --- | --- | --- | --- |
| Claude Code | `{"decision":"block","reason":"<text>"}` | `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"<text>"}}` | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"<text>"}}` |
| Codex | the same as Claude Code | the same as Claude Code | the same as Claude Code |
| Cursor | `{"followup_message":"<text>"}` | `{"additional_context":"<text>"}` | **nothing**: `beforeSubmitPrompt` can only allow or block a prompt, it has no field that adds context |

Notes:

- **Claude Code `Stop`** with `decision: "block"` keeps the turn going and gives `reason` to the model. The documentation also offers `hookSpecificOutput.additionalContext` on `Stop`, which is shown as feedback rather than as a hook error; this command uses `decision` and `reason`, which is what the issue asked for and works the same on every version. (Open question for the maintainer: a review recommended the other shape for Claude Code, because it is the one the page names for guidance when a hook is "working as designed", it is not shown as a hook error, and it follows the same loop protection. Codex has no `additionalContext` on `Stop`, so `decision` and `reason` stay there.)
- **Cursor `stop`**: `followup_message` is submitted as the next user message, at most `loop_limit` times (default 5). Cursor also runs `stop` after a turn the user stopped or that failed; the input then says `"status": "aborted"` or `"error"`, and the hook stays silent so a follow-up never overrides a stop. It speaks only for `"status": "completed"` with `loop_count` 0 (see above). If the input is missing or unreadable, it stays silent.
- **Cursor `sessionStart`** is documented as fire-and-forget: it adds `additional_context` to the conversation's initial context and the agent does not wait for it.
- **Codex** needs each hook reviewed and trusted once with `/hooks` before it runs; a hook that is new or changed is skipped until then.
- **Exit code `0` with no output** is a success in all three: the host carries on as if there were no hook.

## Setting it up

The easy way is `agx link install --agent <claude|cursor|codex>`, described below. By hand, these are the documented file locations and shapes; `agx` must be on the `PATH` the host runs hooks with.

**Claude Code**: `~/.claude/settings.json` (all projects) or `.claude/settings.json` (one project):

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "agx hook stop --host claude" }] }],
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "agx hook session-start --host claude" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "agx hook prompt --host claude" }] }]
  }
}
```

**Cursor**: `~/.cursor/hooks.json` (user) or `<project>/.cursor/hooks.json` (project):

```json
{
  "version": 1,
  "hooks": {
    "stop": [{ "command": "agx hook stop --host cursor" }],
    "sessionStart": [{ "command": "agx hook session-start --host cursor" }]
  }
}
```

**Codex**: `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`) or `<project>/.codex/hooks.json`; then open `/hooks` and trust the entries:

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "agx hook stop --host codex" }] }],
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "agx hook session-start --host codex" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "agx hook prompt --host codex" }] }]
  }
}
```

Add `--profile <name>` before `hook` when the agent should read a profile other than the default one.

## `agx link install`

```text
agx link install --agent <claude|cursor|codex> [--profile <name>] [--dry-run]
```

Adds the entries shown above to that agent's own user-level file, and nothing else:

| Agent | File | Entries |
| --- | --- | --- |
| `claude` | `settings.json` in the folder `CLAUDE_CONFIG_DIR` names (an absolute path; any other value is refused), or `~/.claude/settings.json` when it is not set | `Stop`, `SessionStart`, `UserPromptSubmit` |
| `cursor` | `~/.cursor/hooks.json` | `stop`, `sessionStart` (and `"version": 1` when the file names none) |
| `codex` | `$CODEX_HOME/hooks.json`, or `~/.codex/hooks.json` when `CODEX_HOME` is not set | `Stop`, `SessionStart`, `UserPromptSubmit` |

- **It prints the change and one line to undo it.** When it created the file, the undo is `rm <file>`. When the file was there already, the undo names the entries it added, so you can delete them. It makes no backup file.
- **`--dry-run` writes nothing**: no file, no folder. It prints what a real run would print from the file as it is at that moment, and refuses what a real run would refuse from it, a folder it could not write into included (a link to nothing, a read-only folder). A write that fails for another reason, such as a full disk, can only be found by the real run. It does not take the lock.
- **It never replaces an entry that is not the one it would write.** A command counts as an agx entry when `agx` or this CLI's npm package `@nostr-agx/cli` is the command or a path component, in any case. `agx` counts after the start, white space, a slash, a backslash, a quote, a colon (`npm:agx`) or a shell separator (`;`, `&`, `|`, a bracket or brace, a backtick) and before the end, white space, a quote, a shell character (`; | & < > ( ) } ` ' " ,`), an `@version`, a backslash or caret that ends a line (a line continuation), or a file ending (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.cmd`, `.exe`, `.com`, `.ps1`, `.bat`, `.sh`; the CLI's own entry files, `src/bin/agx.ts` and `dist/agx.js`, are among them). If an event already has such a command and it is not exactly the one this would write, in the forms this recognises (another `--profile`, another host, a quoted path with spaces, `npx agx`, `npx -y agx@latest`, `pnpm dlx @nostr-agx/cli`, `env X=y agx`, `sh -c '...'`, `$(agx ...)`, `agx>/dev/null`, `agx.mjs`, `deno run -A npm:agx`, `powershell -Command "& {agx hook}"`, `tsx packages/cli/src/bin/agx.ts`), it stops with exit `3`, reports "a different agx entry" with the file, the host and the event with the position of the command ("Stop (command 2 of 3)"), and changes nothing, not even the other events. Other tools whose command only has those letters inside a longer name (`tagx`, `/home/magx/bin/tool`, `~/nostr-agx/scripts/lint.sh`, `AGX_DONE`, `agx-helper`, `x-agx`) are not agx entries and are left alone. The rule leans cautious: another tool's hook that only mentions a folder named exactly `agx` (`cd ~/agx && ./run.sh`), `agx` in quotes (`echo 'agx'`) or `agx` as an argument (`grep agx log`) is refused too, and has to be moved out of the way by hand. So is anything after `agx@` (`ssh agx@buildbox`, an email address `agx@example.com`: the `@` is taken as the start of a version), and a non-breaking space before `agx` or a byte order mark after it (JavaScript counts both as white space, a shell does not). The match covers these spellings. A command that builds the name from a variable (`${AGX_BIN:-agx} hook`), one that names the package with no `agx` word (`npm exec --package=@nostr-agx/cli hook`), and a script with another name that calls agx, are not seen: this adds its own entry after them, and you end up with two. It does not print the command: it can hold a secret in an environment prefix or terminal control codes, so the message says the entry is not shown. Open the file to see it, and delete it to let this write a new one. A file that is not a JSON object, or whose `hooks` or event is the wrong kind of value, is refused the same way.
- **It refuses a file it cannot write back exactly.** Writing is a JSON rewrite, so it stops with exit `3` and changes nothing when the file holds a number that would change (`12345678901234567890`, `1e400`, a long decimal, `-0`), a key repeated inside one object (a rewrite would keep only one), or JSON nested more than 200 levels. It stops, in a dry run too, when a folder on the way to the file is a file (`~/.claude` being a file, for example), or is a link to a folder that does not exist, or is read-only (the nearest folder that exists, when the folder is not there yet). It also stops on a file that is read-only (`0444`: the owner locked it, and a rename would ignore that) and on a file with more than one hard link (the other names would keep the old content). Numbers that keep their value but not their spelling (`1.0`, `1e5`) are written as JSON writes them.
- **Running it again changes nothing**: when every entry is there it says so and writes nothing. When only some are, it adds the missing ones.
- **The rest of the file stays as it was**: other settings, other hooks and other entries under the same event are kept, in order, and the entries go last. The file is read and written back as JSON in its own indentation and its own line endings (a file that uses CRLF keeps CRLF), so the line layout of an inline list can change. A link to the file is kept (the file it points at is rewritten), and so are the file's permissions; a new file gets `0644`. The new text is written to a temporary file beside it and forced to disk, then renamed over the file in one step, so a failed write or a power loss leaves the old file, and no temporary file is left behind.
- **`--profile <name>`** writes `agx --profile <name> hook ...`, so the hook reads that profile. Without it the hook reads whatever profile `agx` would use when the host runs it (`AGX_PROFILE`, then the stored active profile). Only the global `--profile` flag counts. A value that looks like a secret key (`nsec1...`, `ncryptsec1...` or 64 hexadecimal characters, any case) is refused with exit `2` before anything is written or printed, and the value is not shown: the hook command goes into a file other tools read. A value that is not a profile name for any other reason (spaces around a key, a line break, a `nostr:` or `0x` prefix, 65 characters) is refused with exit `2` too, and this command never shows a `--profile` value in a refusal.
- **Two installs at once are meant to be safe.** It takes a lock file beside the settings file (`.settings.json.agx-lock`, or the same name for the other hosts), reads the file again under the lock and writes from that, so an entry another run or tool added in between is kept. It waits up to 5 seconds for another install; if that one is still running it stops with exit `3` and changes nothing. A lock left by a run that died, or that is more than 60 seconds old, is taken over by one install at a time, through a second short-lived file (`<lock>.takeover`), and only while the lock is still the one that was judged left over. A lock more than 60 seconds old is taken over even when its process is still alive, for example an install that was paused, because a lock left by a crash can name a process number that something else has since taken. Each lock records the process number, the name of the computer and a random token. "The process has ended" is judged only for a lock made on this computer: a process number means nothing on another one, so a lock made on another computer (a home folder shared between computers) or one with no computer name (an earlier format) is judged by its age alone, and is taken over after 60 seconds, never at once. A lock or takeover file that is not a plain file (a named pipe, a link, a folder) is not read: the install stops at once with exit `3`, naming it. Each install checks, right before the rename that publishes the file and again before it removes the lock, that the lock is still its own (its token). An install that finds its lock was taken over writes nothing, removes its temporary file, leaves the other install's lock and file alone, and stops with exit `3` saying so; run it again. Two gaps remain. One is a pause between that last check and the rename itself: about 62 microseconds at the median and 151 at most, and an install that is stopped for more than a minute exactly there can still lose another install's entries. The other is between reading a `.takeover` file and removing it: about 32 microseconds at the median and 122 at most. Both were measured once, on 100 installs on one busy machine, so treat them as the order of magnitude. If no install is running and a wait message persists, delete the lock file it names (and the `.takeover` file when the message names it).
- **`AGX_HOME` and `AGX_PROFILE` are not carried into the hook commands.** When either is set in the shell that runs this (and `--profile` is not given, for `AGX_PROFILE`), it prints one line saying so (the names, never the values): an agent started without them reads another profile. Add them to the commands by hand if that matters. With `--json` the same names are in the `warnings` array.
- **Codex** skips a hook it has not been told to trust: after installing, open `/hooks` in Codex and trust the new entries.

What it does not do: it does not look at project-level files (`.claude/settings.json`, `.cursor/hooks.json`, `.codex/hooks.json` in a project), it does not check that `agx` is on the `PATH` the host uses, and its lock only holds against another `agx link install`: a host or tool that rewrites the same file without taking it can still overwrite a change made in the same instant. A dry run says what a real run would do from the file as it is then; a file changed in between can make the real run differ. On 2026-12-27 the files it writes for `claude` and `codex` were loaded from a throwaway home by Claude Code 2.1.358 and Codex CLI 0.167.0; the `cursor` file was not loaded by any host (the Grok terminal app skips it unless `cursor_hook_entries` is on, see [Real-host runs](#real-host-runs)). Whether Cursor's command-line agent loads `~/.cursor/hooks.json` is not confirmed (see Sources).

## Real-host runs

Run on macOS on 2026-12-27, each host with a throwaway home folder, project-level hook files and a local stand-in for the model API, so what reached the model could be read.

| Host | `stop` | `session-start` | `prompt` |
| --- | --- | --- | --- |
| Claude Code 2.1.358, `--host claude` | nudge reached the model, once | reached the model | reached the model, once |
| Codex CLI 0.167.0, `--host codex` | nudge reached the model, once | reached the model | reached the model, once |
| Grok 2.0.25 terminal app, `--host cursor` | nudge reached the model, once | ran, **text did not reach the model** | not supported |
| Cursor desktop app | not run | not run | not supported |

Cursor's products are now called Grok Build, and the Cursor hook page redirects to https://docs.grok.com/build/agents-window/hooks (read 2026-12-27). Its output fields for `stop`, `sessionStart` and `beforeSubmitPrompt` are the ones used here.

Known limits of the Grok terminal app (the `grok` command, also installed as `cursor-agent`):

- It runs `.cursor/hooks.json` entries only with `cursor_hook_entries = true` under `[features]` in its `config.toml`.
- It also runs Claude Code's hook files. It honoured a Claude `Stop` block, but dropped the text of Claude `SessionStart` and `UserPromptSubmit` hooks. `agx hook` had already recorded those messages as announced to `claude`, so Claude Code on the same profile is not told about them by `stop` or `prompt` (its next `session-start` still lists them, and the mail stays unread in the store).
- The same applies to `--host cursor session-start`: the messages are recorded as announced to `cursor` even though the model did not get them.

## Sources

Every host shape above was read from the host's own documentation, live (not from a cache), on 2026-11-26 between about 03:30 and 03:55 IST:

- Claude Code, hooks reference: https://code.claude.com/docs/en/hooks (published 2026-11-25): `Stop` decision control, `additionalContext`, `SessionStart` and `UserPromptSubmit` output, exit codes, hook locations.
- Cursor, hooks: https://cursor.com/docs/hooks (`stop`, `sessionStart`, `beforeSubmitPrompt`, exit codes, locations, `loop_limit`) and https://cursor.com/docs/reference/third-party-hooks (what Cursor accepts from Claude Code's format: documented for `PreToolUse` and `Stop` only, so nothing here relies on it).
- Codex, hooks: https://developers.openai.com/codex/hooks.md (it redirected to https://learn.chatgpt.com/docs/hooks.md): `Stop`, `SessionStart`, `UserPromptSubmit`, trust review, locations.

The file locations `agx link install` writes to come from the same pages, read live on 2026-11-26 (Codex and Cursor again at about 04:12 IST; Claude Code's environment-variable and settings pages at about 22:30 IST, https://code.claude.com/docs/en/env-vars and https://code.claude.com/docs/en/settings, both dated 2026-11-25, where `CLAUDE_CONFIG_DIR` overrides the configuration directory, default `~/.claude`, and settings are stored under it): Claude Code lists `~/.claude/settings.json` (all projects), `.claude/settings.json` and `.claude/settings.local.json`; Cursor lists `~/.cursor/hooks.json` (user) and `<project>/.cursor/hooks.json`; Codex lists `$CODEX_HOME/hooks.json` (user, `~/.codex/hooks.json` when `CODEX_HOME` is unset) and `.codex/hooks.json` for a trusted project. Codex also reads hooks declared inline in `config.toml` and combines every source, so a command registered in two places can run twice; `agx link install` only looks at `hooks.json`.

The loop-guard fields (`stop_hook_active` for Claude Code and Codex, `loop_count` and `status` for Cursor) were read from the same three pages live on 2026-11-26 at about 22:22 IST; the Claude Code page was still dated 2026-11-25.

What was not verified: that Cursor's user-level `~/.cursor/hooks.json` loads in its command-line agent (the issue that proposed this command reports it does not; the documentation says it loads), and any behaviour of the three hosts when the hook is actually run. Hook documentation changes often; re-read the pages before relying on a shape.
