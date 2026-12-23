const API_URL = 'http://localhost:3000';
const MOCK_URL = 'http://localhost:4001';

type Endpoint = {
  id: string;
  url: string;
};

type EventRecord = {
  id: string;
  status: string;
};

type DeliveryAttempt = {
  attempt_number: number;
  http_status: number | null;
  latency_ms: number | null;
  error_message: string | null;
};

type EventDetails = {
  event: EventRecord;
  delivery_attempts: DeliveryAttempt[];
};

type IngestResponse = {
  deduplicated: boolean;
  event: EventRecord;
};

type ScenarioResult = {
  scenario: string;
  result: 'PASS' | 'FAIL';
  details: string;
};

const results: ScenarioResult[] = [];

async function request<T>(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, init);
  const text = await response.text();
  const body = text.length > 0 ? (JSON.parse(text) as T) : ({} as T);
  return { status: response.status, body };
}

async function registerEndpoint(path: string): Promise<Endpoint> {
  const { status, body } = await request<Endpoint>(`${API_URL}/endpoints`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `${MOCK_URL}${path}` }),
  });

  if (status !== 201) {
    throw new Error(`Failed to register endpoint ${path}: HTTP ${status}`);
  }

  return body;
}

async function ingestEvent(
  endpointId: string,
  idempotencyKey: string,
  eventType: string,
): Promise<{ status: number; body: IngestResponse }> {
  return request<IngestResponse>(`${API_URL}/events`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({
      endpoint_id: endpointId,
      event_type: eventType,
      payload: { demo: true, event_type: eventType },
    }),
  });
}

async function getEvent(eventId: string): Promise<EventDetails> {
  const { status, body } = await request<EventDetails>(`${API_URL}/events/${eventId}`);
  if (status !== 200) {
    throw new Error(`Failed to fetch event ${eventId}: HTTP ${status}`);
  }
  return body;
}

async function pollEvent(
  eventId: string,
  predicate: (details: EventDetails) => boolean,
  timeoutMs: number,
): Promise<EventDetails> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const details = await getEvent(eventId);
    if (predicate(details)) {
      return details;
    }
    await sleep(500);
  }

  const latest = await getEvent(eventId);
  throw new Error(
    `Timed out waiting for event ${eventId}. status=${latest.event.status} attempts=${latest.delivery_attempts.length}`,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function record(scenario: string, passed: boolean, details: string): void {
  results.push({
    scenario,
    result: passed ? 'PASS' : 'FAIL',
    details,
  });
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${scenario}: ${details}`);
}

async function assertServicesReady(): Promise<void> {
  const health = await request<{ status: string }>(`${API_URL}/health`);
  if (health.status !== 200) {
    throw new Error(`API health check failed with HTTP ${health.status}`);
  }

  const mock = await fetch(`${MOCK_URL}/webhook/ok`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ping: true }),
  });
  if (!mock.ok) {
    throw new Error(`Mock receiver is not reachable at ${MOCK_URL}`);
  }
}

async function demoIdempotency(): Promise<void> {
  const endpoint = await registerEndpoint('/webhook/ok');
  const key = `demo-idempotency-${Date.now()}`;
  const first = await ingestEvent(endpoint.id, key, 'demo.idempotency');
  const second = await ingestEvent(endpoint.id, key, 'demo.idempotency');

  const passed =
    first.status === 202 &&
    first.body.deduplicated === false &&
    second.status === 200 &&
    second.body.deduplicated === true &&
    first.body.event.id === second.body.event.id;

  record(
    'Idempotency',
    passed,
    `first=${first.status}/deduplicated=${String(first.body.deduplicated)}, second=${second.status}/deduplicated=${String(second.body.deduplicated)}`,
  );
}

async function demoHappyPath(): Promise<void> {
  const endpoint = await registerEndpoint('/webhook/ok');
  const ingested = await ingestEvent(endpoint.id, `demo-ok-${Date.now()}`, 'demo.ok');
  if (ingested.status !== 202) {
    throw new Error(`Happy path ingest returned HTTP ${ingested.status}`);
  }

  const details = await pollEvent(
    ingested.body.event.id,
    (current) => current.event.status === 'DELIVERED',
    15000,
  );

  const passed =
    details.event.status === 'DELIVERED' && details.delivery_attempts.length === 1;
  record(
    'Happy path /webhook/ok',
    passed,
    `status=${details.event.status}, attempts=${details.delivery_attempts.length}`,
  );
}

async function demoFlakyRecovery(): Promise<void> {
  const endpoint = await registerEndpoint('/webhook/flaky');
  const ingested = await ingestEvent(endpoint.id, `demo-flaky-${Date.now()}`, 'demo.flaky');
  if (ingested.status !== 202) {
    throw new Error(`Flaky ingest returned HTTP ${ingested.status}`);
  }

  const details = await pollEvent(
    ingested.body.event.id,
    (current) => current.event.status === 'DELIVERED',
    30000,
  );

  const passed =
    details.event.status === 'DELIVERED' && details.delivery_attempts.length === 3;
  record(
    'Flaky recovery /webhook/flaky',
    passed,
    `status=${details.event.status}, attempts=${details.delivery_attempts.length}`,
  );
}

async function demoTimeoutHandling(): Promise<void> {
  const endpoint = await registerEndpoint('/webhook/slow');
  const ingested = await ingestEvent(endpoint.id, `demo-slow-${Date.now()}`, 'demo.slow');
  if (ingested.status !== 202) {
    throw new Error(`Timeout ingest returned HTTP ${ingested.status}`);
  }

  const details = await pollEvent(
    ingested.body.event.id,
    (current) =>
      current.delivery_attempts.some(
        (attempt) =>
          attempt.http_status === null &&
          typeof attempt.error_message === 'string' &&
          attempt.error_message.length > 0,
      ),
    20000,
  );

  const timeoutAttempt = details.delivery_attempts.find(
    (attempt) => attempt.http_status === null && attempt.error_message,
  );
  const passed = Boolean(timeoutAttempt);
  record(
    'Timeout handling /webhook/slow',
    passed,
    timeoutAttempt
      ? `attempt=${timeoutAttempt.attempt_number}, error=${timeoutAttempt.error_message}`
      : 'no timeout attempt recorded',
  );
}

async function demoDlqAndReplay(): Promise<void> {
  const endpoint = await registerEndpoint('/webhook/fail');
  const ingested = await ingestEvent(endpoint.id, `demo-fail-${Date.now()}`, 'demo.fail');
  if (ingested.status !== 202) {
    throw new Error(`DLQ ingest returned HTTP ${ingested.status}`);
  }

  const details = await pollEvent(
    ingested.body.event.id,
    (current) => current.event.status === 'FAILED_DLQ',
    60000,
  );

  const dlq = await request<EventRecord[]>(`${API_URL}/dlq`);
  const inDlq = dlq.body.some((event) => event.id === details.event.id);
  const replay = await request<EventRecord>(`${API_URL}/dlq/${details.event.id}/replay`, {
    method: 'POST',
  });

  const passed =
    details.event.status === 'FAILED_DLQ' &&
    dlq.status === 200 &&
    inDlq &&
    replay.status === 202;
  record(
    'DLQ and replay /webhook/fail',
    passed,
    `status=${details.event.status}, listed=${String(inDlq)}, replay=${replay.status}`,
  );
}

function printSummary(): void {
  console.log('\nDemo summary');
  console.table(results);
}

async function main(): Promise<void> {
  console.log('Starting webhook delivery demo');
  await assertServicesReady();

  const scenarios = [
    demoIdempotency,
    demoHappyPath,
    demoFlakyRecovery,
    demoTimeoutHandling,
    demoDlqAndReplay,
  ];

  for (const scenario of scenarios) {
    try {
      await scenario();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      record(scenario.name, false, message);
    }
  }

  printSummary();

  if (results.some((result) => result.result === 'FAIL')) {
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
