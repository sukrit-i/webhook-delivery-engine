import dotenv from 'dotenv';
import express from 'express';

dotenv.config();

const app = express();
const port = Number.parseInt(process.env.MOCK_PORT ?? '4001', 10);
const flakyAttempts = new Map<string, number>();

app.use(express.json());

app.post('/webhook/ok', (req, res) => {
  console.log('Received webhook on /webhook/ok', {
    eventId: req.header('X-Webhook-Event-Id'),
    signature: req.header('X-Webhook-Signature'),
  });
  res.status(200).json({ status: 'ok' });
});

app.post('/webhook/fail', (_req, res) => {
  res.status(500).json({ error: 'Internal Server Error' });
});

app.post('/webhook/flaky', (req, res) => {
  const eventId = req.header('X-Webhook-Event-Id') ?? 'unknown';
  const attempt = (flakyAttempts.get(eventId) ?? 0) + 1;
  flakyAttempts.set(eventId, attempt);

  if (attempt < 3) {
    res.status(500).json({ error: 'Internal Server Error', attempt });
    return;
  }

  res.status(200).json({ status: 'ok', attempt });
});

app.post('/webhook/slow', async (_req, res) => {
  await new Promise((resolve) => {
    setTimeout(resolve, 7000);
  });
  res.status(200).json({ status: 'ok' });
});

app.listen(port, () => {
  console.log(`Mock receiver listening on port ${port}`);
});
