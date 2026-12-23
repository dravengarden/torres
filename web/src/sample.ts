export const SAMPLE = `# Retry policy

The worker retries a failed job with exponential backoff. A job that keeps failing moves
to the dead-letter queue, where an operator decides what happens to it.

> Retries hide problems. Watch the retry rate, not only the failure rate.

## Defaults

| Setting | Default | Meaning |
|---|---|---|
| \`max_attempts\` | 5 | Attempts before the job is given up |
| \`base_delay\` | 200 ms | Delay before the second attempt |
| \`jitter\` | 0.5 | Share of the delay that is random |

- The delay doubles after every attempt, up to 30 seconds.
- A job MUST be idempotent: the worker may run it twice.
- Cancelling a job stops further attempts, but not one that is already running.

\`\`\`ts
const delay = Math.min(30_000, base * 2 ** attempt);
\`\`\`

## When not to retry

Do not retry a request that the server refused as invalid. The answer will not change, and
every attempt costs time and money. See [the error list](#errors) for the codes that are
worth another try.
`;
