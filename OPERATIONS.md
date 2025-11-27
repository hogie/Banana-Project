# Operations

## Deploy
1) `npm install`
2) `npm run build` (or `npx tsc`) to refresh compiled Lambdas.
3) `cd infra && npx cdk deploy BananaInfraStack`

## Logs
- Stand: `aws logs tail /aws/lambda/BananaInfraStack-BananaStandLambda... --since 5m --follow`
- Eater: `aws logs tail /aws/lambda/BananaInfraStack-BananaEaterLambda... --since 5m --follow`

## Health checks
- Stand status: `curl "$BANANA_API/status"`
- Eater status: `curl "$BANANA_EATER/status"`

## Common actions
- Peel manually (idempotent): `curl -X POST -H "x-api-key: $BANANA_API_KEY" "$BANANA_API/peel"`
- Wait from eater: `curl -X POST "$BANANA_EATER/wait"`
- Cancel eater: `curl -X POST "$BANANA_EATER/cancel"`
- Reset stand to unpeeled: `curl -X POST -H "x-api-key: $BANANA_API_KEY" "$BANANA_API/unpeel"`

## Failure hints
- Peeled with no waiter: stand holds peeled banana (status `peeledUnassigned`) until a waiter appears.
- Eater stuck waiting: check logs for stale subscribe responses; `/wait` is idempotent, so duplicates should be no-ops.
- Webhook failures: stand retries 3x with backoff, then increments `failure_count`; repeated failures can evict a subscriber.
- Consume 409: indicates bananaId mismatch or already eaten.

## Reset procedures
- Remove a problematic subscriber: call `/unsubscribe` on the stand (or let failure counts evict it).
- Clear stand state: `/unpeel` sets banana to unpeeled and clears assignment.
