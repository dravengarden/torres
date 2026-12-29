# Run Torres as a service

```bash
node src/serve.ts /etc/torres/config.json      # or: nix run github:dravengarden/torres -- <config>
```

[`config.example.json`](../config.example.json) shows every setting; all are required.

- **API key.** `apiKeyFile` names a file that holds only the key and that only the
  service's user can read. It is read once at start, so a new key needs a restart. The
  key never reaches a log, a reply or the configuration.
- **Limits.** `limits` counts money by UTC day and month, using `price` in USD per
  million tokens. Check the prices against your provider's list: a price that is too low
  lets the service spend more than the limit. Set a limit at the provider too.
- **Address.** `host` must be loopback or in `100.64.0.0/10`, which overlay networks use.
- **Database.** It holds the text of translated documents. Files are created for the
  service's user only.
- **Telemetry.** `GET /metrics` has counters, latency and the spent budget for
  Prometheus. With `telemetryEndpoint`, such as `http://127.0.0.1:4318`, each opened
  document, provider request and rejection is also sent as an OTLP log record of the
  service `torres`. Neither has document text, paths or user IDs.
- `GET /healthz` answers 204. It and `/metrics` need no token. SIGTERM stops the service once the
  replies in progress are stored. It gives up on a reply that is silent for 30 seconds.

## Who may call

A caller is a program, such as your web application's backend, and proves itself with a
random token. The service keeps only the token's SHA-256, in a private file:

```bash
TOKEN=$(openssl rand -hex 32)      # goes into the caller's own private file
printf %s "$TOKEN" | sha256sum     # goes into clients.json, mode 600
node src/dev.ts --key-file ~/.config/torres-openai.key --clients clients.json
```

```json
[{ "name": "my-app", "tokenSha256": ["<64 hex digits>"], "namesOwners": true }]
```

- With `namesOwners`, the caller signs its own users in and sends the user's ID as
  `x-torres-owner` with every request. Nobody sees or continues another owner's
  documents, and callers do not share owners. Without it, the caller is one owner and may
  not send the header.
- A changed file takes effect at once. To rotate a token, list both hashes, change the
  caller, then remove the old one. A removed token also ends its open streams, within
  15 seconds.
- Requests are plain HTTP. Keep them on loopback or in an encrypted private network, and
  never let a browser hold the token.

Another scheme can replace `clientsFile`: `createHandler` in
[`src/http.ts`](../src/http.ts) takes any `authenticate` function.

## Models

Any model behind the OpenAI Responses API works through
[`src/openai.ts`](../src/openai.ts). For another API, implement the one-method `Provider`
in [`src/provider.ts`](../src/provider.ts). The [design notes](design.md) have
measurements for GPT-6 Luna: about $0.02 per 200 blocks, without reasoning.
