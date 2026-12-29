# Console

A small web application for one service: paste or open a document and read its
translation as it arrives, and see what the service does and spends.

## Run it

The console is another client of the service. Give it a token as the
[service guide](service.md#who-may-call) describes, without `namesOwners`, and write the token
to a private file. Then:

```bash
npm ci --prefix web && npm run build --prefix web
node src/console.ts /etc/torres/console.json   # or: nix run .#console -- <config>
```

[`console.config.example.json`](../console.config.example.json) shows every setting.
`allowedHosts` lists the names a browser may use, such as `torres.example.com` behind a
reverse proxy with TLS.

**The console does not sign anybody in.** Whoever can open it can read the documents that
were opened in it and spend the service's budget. Keep it on loopback or in a private
network, or behind a proxy that signs people in.

- Browsers never see the token: the console's server adds it.
- Pages of other sites cannot use it. Requests need a header that browsers send across
  sites only with permission, and unknown host names are refused.
- Links open without a referrer. Images are named, not loaded.

The text being edited stays in the browser's local storage. A submitted document is
stored by the service like any other.

## Work on it

`node tests/demo.ts` serves the built pages with an invented translation. It needs no key
and costs nothing. One block of the sample fails its check on purpose.

| Files in `web/src` | Role |
|---|---|
| `blocks.ts`, `session.ts`, `format.ts`, `drafts.ts`, `api.ts` | State and rules, without React |
| `useSession.ts`, `useUsage.ts` | Connect them to the page |
| `*View.tsx`, `Markdown.tsx` | Views: properties in, callbacks out |
| `theme.ts` | The only place with color values |

- What arrives by itself moves nothing above it: messages have reserved room, and
  `DisplayGate` holds results back during a gesture or below a selection.
- A draft is plain text. Only checked text is read as Markdown.
- Behind another page a document asks for nothing.
- Color carries one meaning each: green works, amber needs attention, red is broken.
  The accent marks actions and the current place.
- Phones navigate at the bottom and show one language; from 900 pixels the source and
  the translation stand side by side.
