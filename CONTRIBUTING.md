# Contributing

Open an issue before a large change. For a pull request:

1. Run `nix develop -c just verify`. Without Nix, `npm ci && node --test "tests/*.test.ts"`
   runs the tests on Node 24.
2. After a change to the segmenter or the checks, also run
   `just corpus-check <git repository>...` on repositories with much Markdown.
3. Add a test that fails without your change.

The rules that keep stored translations correct are in [AGENTS.md](AGENTS.md). They
apply to people too.

## Benchmark

`bench/run.ts` compares fresh with incremental translation on real edits from Git
history and stops at a cost limit:

```bash
node bench/run.ts --key-file ~/.config/torres-openai.key --max-usd 1 <repository>...
node bench/run.ts --codex --max-usd 0.5 <repository>...
```

`--codex` uses your own Codex login through the official `codex app-server` and needs
Linux with `bwrap`. It spends subscription quota. Results go to `bench/out/`, which Git
ignores because they contain document text.
