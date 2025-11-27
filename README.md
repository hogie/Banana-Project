# Banana Stand & Eater

Headless demo system that coordinates a single “banana” between a stand (server) and an eater (client). The stand peels and assigns bananas; the eater subscribes, receives webhooks, and consumes them. The system is written for AWS Lambda with a small Postgres backing store.

## How it works
- **Stand** (`remote-banana.ts`): Exposes `/subscribe`, `/peel`, `/consume`, `/status`. Keeps a single banana row. When peeled and a subscriber is waiting, it assigns exactly one subscriber and sends a webhook.
- **Eater** (`remote-banana-eater-lambda.ts`): Exposes `/wait`, `/cancel`, `/status` and the webhook endpoint `/banana-ready`. `/wait` marks itself waiting, subscribes to the stand, and only the webhook advances it to “eaten” then calls `/consume`.
- **Database** (`db.ts`/`db.js`): Tables `banana_state` (singleton) and `subscribers` for the stand; `eater_state` for the eater. Transactions with row locks enforce invariants.
- **Webhooks**: Stand POSTs to the eater’s `CALLBACK_URL` with a signed body. Reasons: `challenge`, `peeled`.

## Invariants
- Only one banana row; `peeled=false` ⇒ `assignedSubscriberId` is `NULL`.
- Assignment only happens inside a transaction that locks the banana row.
- Subscriber statuses: `idle`, `waiting`, `assigned`. A `waiting` subscriber must not be assigned elsewhere.
- Eater waits exactly once per cycle; peeled webhook is authoritative for advancing to “eaten”.

## Endpoints (stand)
- `POST /subscribe` `{ callbackUrl, subscriberId? }` → 202 with `subscriberId`.
- `POST /peel` → idempotent peel; returns `{ ok, bananaId }`.
- `POST /consume` `{ bananaId, subscriberId }` → 204, 409 on mismatch.
- `GET /status` → current banana, assigned subscriber, standState.
- `POST /unpeel` → reset to unpeeled (maintenance).

## Endpoints (eater)
- `POST /wait` → idempotent; moves to waiting once, then subscribes.
- `POST /cancel` → unsubscribe/reset to idle.
- `GET /status` → eater view of banana/waiting/subscriberId.
- `POST /banana-ready` → webhook target; signature-verified.

## Build & Deploy
1) Install deps: `npm install`
2) Build Lambdas: `npm run build` (or `npx tsc`)
3) Deploy CDK stack: `cd infra && npx cdk deploy BananaInfraStack`
4) Verify: tail logs for fresh INIT lines:
   - Stand: `aws logs tail /aws/lambda/BananaInfraStack-BananaStandLambda...`
   - Eater: `aws logs tail /aws/lambda/BananaInfraStack-BananaEaterLambda...`

## Quick smoke (once deployed)
```bash
curl -X POST -H "x-api-key: $BANANA_API_KEY" "$BANANA_API/peel"
curl "$BANANA_EATER/status"
curl -X POST "$BANANA_EATER/wait"
```

## Repo layout
- `remote-banana.ts` / `remote-banana.js` – stand Lambda
- `remote-banana-eater-lambda.ts` / `.js` – eater Lambda
- `db.ts` / `.js` – DB accessors and transactional helpers
- `infra/` – CDK stack
- `Scratchpad.md` – ad-hoc logs/commands
