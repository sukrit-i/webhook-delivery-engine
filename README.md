# Webhook Delivery Engine

A fault-tolerant webhook delivery service that accepts events over HTTP, stores them in PostgreSQL, and delivers them asynchronously through a BullMQ worker. Duplicate submissions are collapsed with a database uniqueness constraint, outbound payloads are signed with HMAC-SHA256, and failed deliveries retry with exponential backoff before landing in a replayable dead-letter queue.

## Architecture

```mermaid
flowchart LR
  Producer[Producer] --> API[Express API<br/>Idempotency]
  API --> PG[(PostgreSQL)]
  API --> Queue[BullMQ / Redis]
  Queue --> Worker[Delivery Worker<br/>HMAC-SHA256 + Timeout]
  Worker --> Subscriber[Subscriber]
  Worker --> DLQ[DLQ]
  DLQ --> API
```

The API writes the event, enqueues a `webhook-deliveries` job, and returns immediately. The worker loads the event and endpoint, signs the JSON body, POSTs to the subscriber, and records every attempt in `delivery_attempts`.

## Retry and DLQ lifecycle

```mermaid
sequenceDiagram
  participant Producer
  participant API as Express API
  participant Queue as BullMQ
  participant Worker as Delivery Worker
  participant Subscriber
  participant DLQ as GET /dlq

  Producer->>API: POST /events + Idempotency-Key
  API-->>Producer: 202 Accepted
  API->>Queue: enqueue { eventId }
  Queue->>Worker: deliver job
  Worker->>Subscriber: signed POST
  Subscriber-->>Worker: non-2xx / timeout
  Worker->>Queue: throw, retry with exponential backoff
  Queue->>Worker: retry after 2s, 4s, 8s
  Worker->>Subscriber: signed POST
  Subscriber-->>Worker: still failing
  Worker->>API: status = FAILED_DLQ
  Producer->>DLQ: GET /dlq
  Producer->>API: POST /dlq/:id/replay
  API-->>Producer: 202 Accepted
  API->>Queue: re-enqueue { eventId }
```

Default retry settings are `MAX_RETRY_ATTEMPTS=4` and exponential backoff starting at 2 seconds. Each outbound request is aborted after `DELIVERY_TIMEOUT_MS` (default 5000).

## API reference

| Method | Path | Required headers | Success | Other statuses |
| --- | --- | --- | --- | --- |
| `GET` | `/health` | none | `200` when Postgres and Redis respond | `503` if either check fails |
| `POST` | `/endpoints` | `Content-Type: application/json` | `201` with the created endpoint, including `secret` | `400` invalid JSON or body |
| `GET` | `/endpoints` | none | `200` list without secrets | |
| `POST` | `/events` | `Content-Type: application/json`, `Idempotency-Key` | `202` `{ deduplicated: false, event }` | `200` `{ deduplicated: true, event }` on duplicate key; `400` missing header or invalid body; `404` inactive or unknown endpoint |
| `GET` | `/events/:id` | none | `200` `{ event, delivery_attempts }` | `400` invalid UUID; `404` unknown event |
| `GET` | `/dlq` | none | `200` events with `status = FAILED_DLQ` | |
| `POST` | `/dlq/:id/replay` | none | `202` event reset to `PENDING` and re-enqueued | `400` invalid UUID; `404` unknown event; `409` event is not in the DLQ |

`POST /endpoints` accepts `{ "url": "https://..." }` and an optional `secret`. If `secret` is omitted, the API generates a 32-byte hex secret.

`POST /events` accepts `{ "endpoint_id": "<uuid>", "event_type": "<string>", "payload": { ... } }`.

## Key engineering decisions

**Async decoupling (202 Accepted).** `POST /events` persists the event and enqueues delivery, then returns `202` without waiting for the subscriber. Ingestion latency stays independent of subscriber response time.

**DB-enforced idempotency.** `events.idempotency_key` is `UNIQUE`. A repeated key raises PostgreSQL unique violation `23505`; the API then returns the existing event with `200` and `{ deduplicated: true }` and does not enqueue a second job.

**HMAC-SHA256 payload signing.** The worker signs the exact JSON body with the endpoint secret and sends `X-Webhook-Signature: sha256=<hex>`, along with `X-Webhook-Event-Id` and `X-Webhook-Event-Type`.

**Bounded timeouts and exponential backoff.** Each delivery uses `AbortSignal.timeout(DELIVERY_TIMEOUT_MS)`. Non-2xx responses, timeouts, and network errors throw so BullMQ retries with exponential backoff (`2s → 4s → 8s` after the first three failures when four attempts are configured).

**DLQ replayability.** After the configured attempts are exhausted, the worker sets `events.status = 'FAILED_DLQ'`. `GET /dlq` lists those events, and `POST /dlq/:id/replay` resets the event to `PENDING` and enqueues it again.

## Local setup and demo

Requirements: Node.js 20+, Docker, and Docker Compose.

```bash
cp .env.example .env
docker compose up -d
npm install
```

Start the three processes in separate terminals:

```bash
npm run dev:api
npm run dev:worker
npm run dev:mock
```

Then run the demo:

```bash
npm run demo
```

Run the unit tests with:

```bash
npm test
```

The demo talks to `http://localhost:3000` and `http://localhost:4001`. It covers idempotent ingestion, a successful `/webhook/ok` delivery, recovery from `/webhook/flaky` on attempt 3, timeout recording against `/webhook/slow`, and DLQ listing plus replay after `/webhook/fail`.

Postgres applies `src/db/schema.sql` on first container start. Redis publishes port `6379`. Postgres publishes host port `5433` by default so it can run beside a local PostgreSQL install on `5432`. Override the host port with `POSTGRES_HOST_PORT` if needed. Local Compose uses Postgres trust authentication, matching `DATABASE_URL` in `.env.example`.
