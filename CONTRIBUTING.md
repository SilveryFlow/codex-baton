# Contributing

Run `npm test` on Node 22.15 or later. If changing Codex integration, also run `npm run test:codex` with a compatible native executable. The integration fixture uses an isolated home and a local fake model. State whether you checked a real desktop separately. Keep examples synthetic and free of host paths, emails, thread IDs and credentials.

Preserve these invariants: no arbitrary RPC through the remote interface, no automatic resume or approval, no silent retry after ambiguous submission, no fallback to an unrelated answer, no raw message bodies written to Baton's ledger. Cover each protocol change with a regression test. Check package contents using `npm pack --dry-run --ignore-scripts` before distribution.

Contributions are under the [MIT license](LICENSE).
