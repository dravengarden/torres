# Browser client

`src/client.ts` and `src/viewport.ts` need no UI framework and use only standard web
APIs:

```ts
const reader = new TranslationReader({
    url: "/translate/v1/translations",
    schedule: requestAnimationFrame,
    onRows: (rows) => draw(gate.release(rows, now())),
});
reader.open(submission, focusFor(measure(), viewport()) ?? undefined);
onScroll(() => {
    const focus = focusFor(measure(), viewport());
    if (focus) reader.focus(focus);
});
```

- `TranslationReader` submits, follows events, reconnects, and submits again when the
  service has forgotten the document. `row(index)` says what to show for a block.
- `focusFor` turns measured rows and scroll speed into a focus, or null during a fling.
- `assembleRange` in `src/compose.ts` puts translated units back into a part of the
  source, for readers that render larger blocks.
- `DisplayGate` holds back results that would move text under the reader's eyes.

Show `provisional` text as plain text, never as Markdown: it is unchecked and may stop
inside a link or code span.
