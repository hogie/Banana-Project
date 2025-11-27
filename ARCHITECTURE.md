# Architecture

## Components
- **Stand Lambda** (`remote-banana.ts`): API for subscribe/peel/consume/status. Owns the banana state and subscriber registry.
- **Eater Lambda** (`remote-banana-eater-lambda.ts`): API for wait/cancel/status plus the webhook target. Drives consumption when notified.
- **Postgres**: Stand tables `banana_state` (singleton) and `subscribers`; eater table `eater_state`.
- **Webhooks**: Stand → Eater (`CALLBACK_URL`), signed with `x-banana-signature`.

## State & Invariants
- One banana row; `peeled=false` ⇒ `assigned_subscriber_id IS NULL`.
- Assignment happens only inside a transaction that locks the banana row (`FOR UPDATE`); uses `SELECT … FOR UPDATE SKIP LOCKED` to pick the oldest waiter.
- Subscriber status: `idle`/`waiting`/`assigned`; waiting subscribers are never referenced by `assigned_subscriber_id`.
- Eater is authoritative on its own `waiting` flag; peeled webhook cancels in-flight subscribe responses via a request token.

## Happy path
1) Eater `POST /wait` → sets `waiting=true`, persists, subscribes.
2) Stand `POST /peel` (idempotent) → if peeled & waiter exists, assigns and sends `peeled` webhook.
3) Eater webhook `/banana-ready` reason=peeled → sets `waiting=false`, `banana=eaten`, calls `/consume`.
4) Stand `/consume` → validates bananaId/subscriberId, resets to unpeeled/idle.

## Concurrency & Idempotence
- `/peel` idempotent: if already peeled with an ID, returns that ID without re-notifying.
- `/wait` idempotent: if already waiting, returns immediately and does not re-subscribe.
- Subscribe responses carry a request token; stale responses are ignored if the eater already advanced (e.g., via peeled webhook).
- Webhooks are retried with backoff; on repeated failures, subscriber failure counts increment and the stand may drop the subscriber after a threshold.

## Error handling
- `/consume` returns 409 on banana mismatch/already eaten; 404 if subscriber missing.
- Stand ignores peel/assign if peeled=false or no waiters.
- Eater ignores peeled webhooks when idle/eaten with the same banana already recorded.

## Observability
- Logs include request tokens for subscribe flows, bananaId, subscriberId, waiting flags.
- `standState` on `/status`: idle | peeledUnassigned | peeledAssigned | waitingForPeel.
