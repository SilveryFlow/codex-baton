# Codex Baton · English quick start

Pass a message from an SSH-capable agent to an existing or newly created local Codex conversation. The human keeps the original desktop open. No public service, private IPC connection or independent CLI execution fallback. **Experimental**: an accepted queue item does not prove that the desktop displayed it. Read [Security](../SECURITY.md) first.

## Local owner

Use Node ≥22.15 and a compatible native Codex executable (tested with 0.177.1). No install or packages required. Open a new local thread in a restricted project, finish a short initial turn, leave it open and copy its UUID. Run from the source root:

```sh
node bin/codex-baton.mjs doctor THREAD_UUID
node bin/codex-baton.mjs bind THREAD_UUID --agent Muse --limit 1
node bin/codex-baton.mjs ask local-01 'Local test: reply only BATON-OK without tools.' --timeout 60
node bin/codex-baton.mjs status
```

The test uses the thread's model and quota. Check that the labeled input and the same final answer appear in the original desktop window. If they do not, pause; do not send again under a different ID. The default one-message budget intentionally closes after a successful round. Once verified, `resume --limit 3` grants up to three more submissions. `pause` blocks future submissions; use desktop Stop for running work and `cancel ID` for unchanged queued work. `resume --resolve ID` abandons a pending receipt after an explicit pause and owner review. It does not retry the message.

## Additional channels

- `bind UUID --channel review` grants an additional named alias. Omission always selects `default`; there is no global “last active” selection. All message calls take `channel`. Receipt IDs are scoped to that channel. Always retry using the original channel and ID. `channels` shows the allowed aliases.
- `policy --existing all` is a **high-trust opt-in**. Peers may use `threads` to list indexed local interactive chat IDs, titles and timestamps, then send to the exact UUID of an eligible idle thread. Prior context can be revealed through model replies. `policy --existing bound` closes the directory and automatic routes.
- `policy --new 2 --workspace ABSOLUTE_DIR --limit 3` grants two new chats with three submissions each. A peer can call `{"op":"new","channel":"plan","id":"first","title":"Plan","text":"Hello"}`. Keep the alias, ID, title and text stable on retries. `new` returns immediately unless `timeout` is supplied. Continue with `ask` on the same alias. No remote workspace overrides.
- Run `node bin/codex-baton.mjs desktop` in a local interactive terminal to open queued chats, or `open --channel plan` manually. An accepted URI is not a completed turn. `policy --locked on` disables all peer operations; it does not cancel already admitted work. Back up the ledger and stop older clients before automatic migration from v0.1.

## Peer

Run a **fixed** `node /trusted/path/bin/codex-baton.mjs relay` via restricted SSH in the desktop user's context. Pass exactly one UTF-8 JSON object via stdin, then EOF. The five message operations are `status`, `send`, `ask`, `read` and `wait`. Never interpolate prompts into remote commands. A shell-capable key is not restricted. A separate forced `mcp` entry supports the five message operations plus `channels`, `threads` and `new` as stdio MCP tools with `baton_` prefix; see [example](../examples/mcp.json).

```json
{"op":"ask","id":"stable-01","text":"Hello, Codex!","timeout":45}
```

Reuse the same ID and text after a disconnect. Only `phase: completed` with `answer` is a reply. For `queued`, `observed`, `unconfirmed` or `timedOut`, query `{"op":"wait","id":"stable-01"}`. Stop on `paused` or `held`. No human messages or full transcripts are intentionally returned; model replies may still reveal context.

`BATON_HOME` selects a private absolute ledger directory. `BATON_CODEX` selects a trusted native executable. Use one private ledger per trusted sender, with as many approved aliases as necessary. See [design and tests](DESIGN.md) for the limits of owner detection and recovery.
