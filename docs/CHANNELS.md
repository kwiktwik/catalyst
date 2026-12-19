# Channels

No channel kind is registered yet. Webhook, WhatsApp, and email are later issues.

A kind is one file in `src/worker/channels/`, one registration in `src/worker/channels/index.ts`, and a section in this document. The pipeline, the routes, and the screens read the registry. They do not name a kind.

`src/worker/channels/types.ts` is the place for the adapter shape. It is empty of kinds on purpose.
