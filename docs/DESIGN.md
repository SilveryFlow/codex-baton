# Design notes and evidence

The bridge treats a **message**, a **queue receipt**, a **turn** and a **final answer** as separate facts. This prevents misdelivery when the owner types while the peer is waiting. It does not edit Codex databases or rollout files.

1. `doctor` calls `thread/read`, `thread/queue/list` and `thread/turns/list`. `bind` records the UUID and fingerprint of the last settled turn with an empty queue. The directory returns sanitized indexed metadata, never a preview. Title search cannot send: select an exact UUID or immutable alias. No implicit latest thread.
2. Before submission: compare the baseline and queue, check the budget, generate a random client message UUID, save a reservation in Baton's own SQLite ledger. A short `BEGIN IMMEDIATE` transaction compares revisions across processes; no network operation runs under that lock. Duplicate IDs reuse the receipt, never the write. An ambiguous write is not automatically retried.
3. `thread/queue/add` carries a host-generated label, the unabridged text (CRLF normalized), and `clientUserMessageId`. The owner's process consumes it; the production bridge never starts a turn. Current polling of the two newest turns uses `itemsView: full` to check for additional user messages. `watch` reports receipt changes, not desktop live output.
4. The next turn must follow the exact anchor (or be the very first turn in a newly created chat) and include a single matching `userMessage.clientId` and matching input hash. The turn must be `completed` with a unique, nonempty, unmoderated `final_answer`. No commentary, terminal dump, fallback to the latest answer or model-selected destination. Newer or edited input fails closed. A later `read` re-verifies the turn, client ID, body and final digest (16 pages × 8 turns maximum).
5. `interrupted` with no end time was also observed during live execution from a separate process. That snapshot alone cannot attest that the human stopped the turn. A processed message may therefore remain `observed`; new messages stay blocked. After inspecting the desktop, the owner can explicitly resolve a held receipt. Failed or ambiguous delivery consumes a slot until review.

```text
reserve → unconfirmed → queued → observed → completed
             │             │         │           └─ budget reached → pause
             └─────────────┴─────────┴─ conflicting evidence → held + pause
                           └─ exact queue item + owner cancel → cancelled
owner review + resolve → abandoned (not resubmitted)
```

Transitions may skip intermediate states. No background process polls chat content when nobody is calling. An optional foreground launcher watches only the local wake table. If no consumer is online a queued message remains pending. Pause applies to **new** admissions, not already accepted work. The read/submit gap and the check/delete gap cannot be made transactional with the desktop.

## Multiple routes and first-turn ownership

- One private home per trusted peer. SQLite uniqueness protects (channel, request ID) and thread UUID separately. The original channel becomes `default`; no mutable global selection. A UUID already mapped to an alias uses the same receipt, budget and pause gate. In `all` mode a first send can claim an eligible, idle, indexed interactive thread. Remote history listing is never exposed; the optional directory returns IDs, names and timestamps only.
- Before `new`, reserve a fresh alias and one creation slot in a single transaction. Hash the canonical request. A concurrent or ambiguous attempt cannot create a second thread with the same alias. A separate, short-lived `thread/start` client requests read-only startup in a host-selected directory, names the thread with `thread/name/set`, unsubscribes and exits. On the tested version, a bare unmaterialized start disappeared, while naming yielded a durable blank chat. Independently inspect for zero turns and zero queued items. Queue the labeled first message only after the original creator has exited.
- A separate foreground desktop command can consume one local launch request per queue receipt for up to 120 seconds. It passes a validated `codex://threads/<UUID>` URI to the OS, never arbitrary text or paths. Success is only a launch request, not proof of rendering. Desktop attachment and inference happen separately. [Official app deep links](https://learn.chatgpt.com/docs/app/commands).
- Isolated integration coverage: remote directory gating, creation and replay, metadata-only search by title, owner attachment in the fixture, cross-thread duplicate request IDs with distinct answers over MCP, and revocation of automatic routes. No real prompts or user IDs in fixtures.

## Reproduce the checks

- `npm test` uses synthetic snapshots and local temporary ledgers. Includes simultaneous writers, lost acknowledgements, changed text, wrong IDs, owner steering, stop ambiguity, cancellation, replay, stale answers, RPC failures and restricted JSON/MCP inputs.
- `npm run test:codex` is opt-in. It starts a loopback HTTP model fixture, creates a fresh temporary `CODEX_HOME` and `BATON_HOME`, selects the mock provider explicitly and verifies it before the first turn. It starts a real Codex owner and drives the production CLI, JSON relay and MCP over separate pipes. A second test checks withdrawal when the owner has exited. Temporary directories are removed after each test. No SSH login, desktop automation or real provider is needed. The lab is not a general network isolation sandbox.
- Windows baseline: Codex 0.177.1 + Node 26.13.0. At this baseline `thread/queue/add` was consumed across processes and the submitted client ID survived in history. Exact times are not contractual. Separate live tests on Windows validated existing-thread delivery and a new thread’s first turn with the actual model via a local relay; matching input and output were read back from the desktop thread. This does not verify real SSH transport, rendering on every client, other Codex releases or other OSes.

## References and compatibility

- [Codex App Server](https://developers.openai.com/codex/app-server/), [queue processor at 0.177.1](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server/src/request_processors/thread_queue_processor.rs), [external queue watcher](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/ext/queue/src/service.rs). Queue methods require `experimentalApi`. Inspect your version with `codex app-server generate-json-schema --experimental --out <temporary-directory>`.
- [MCP lifecycle](https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle) and [tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools). Only the stdio tools subset is implemented.
- Design comparisons: [dsh-baton](https://github.com/JialaoLiu/dsh-baton), [Codex-QQ](https://github.com/IIMovoMII/Codex-QQ), [codex-auto-resume-windows](https://github.com/songyb111-gachon/codex-auto-resume-windows). No runtime dependency or private desktop IPC requirement.
