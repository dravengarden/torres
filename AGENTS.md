# Torres guidance

A Markdown translation service in TypeScript, run by Node without a build step. Read the
[README](README.md) and the [design](docs/design.md) first. Run `nix develop -c just
verify` before a commit.

- Never log, print or commit document text, translations or API keys. Provider errors
  carry a code, never the provider's text.
- `segment`, `translationKey` and `rejection` decide what stored text means. When a
  change makes stored translations wrong, raise `COMPATIBILITY_REVISION`. When it only
  changes how units are cut, raise `SEGMENTER_VERSION`.
- The prompt prefix must stay the same for every request of a profile. Put data that
  varies after the prefix. Keep wiki normalization in `wiki.ts` and automatic choices
  in `terms.ts`. Only matching wiki terms affect translation keys. Preserve old SQLite
  tables and use separate tables for wiki provenance and choices.
- Short unprotected blocks stay drafts until the complete ordered reply ends normally.
  A mismatch in code, links, identifiers or numbers anywhere in the batch also
  prevents their verification. Keep this rule in the shared batch translator.
- Telemetry has no document text, paths or user IDs. Labels come from fixed sets.
- Every request to a provider goes through `Storage.startAttempt`. An attempt whose result
  is unknown counts in full and is never repeated after a restart.
- `api.ts`, `client.ts`, `compose.ts`, `sse.ts` and `viewport.ts` must run in a browser:
  no `node:` imports, and no imports from other modules. Projects copy these files.
- `web/` is the console. Read [docs/console.md](docs/console.md) before changing it, and look
  at the result on a phone and a desktop, light and dark.
- `site/` is the website, in English and Chinese. It runs the real segmenter, alignment and
  checks on an invented document in `document.ts`. Change both languages together.
- Credentials and access control need the maintainer's approval before anyone implements
  them.
- This repository is public. Keep private repository names, hosts, paths and document
  text out of code, tests and commits.
