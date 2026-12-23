import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import InputBase from "@mui/material/InputBase";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import { useEffect, useRef, useState } from "react";
import { type Draft, loadDraft, newDraft, saveDraft } from "./drafts.ts";
import { ReadingView } from "./ReadingView.tsx";
import { SAMPLE } from "./sample.ts";

interface EditorProps {
  draft: Draft;
  onDraft: (draft: Draft) => void;
  onTranslate: () => void;
}

function EditorView({ draft, onDraft, onTranslate }: EditorProps) {
  const picker = useRef<HTMLInputElement>(null);
  const empty = !draft.source.trim();
  const openFile = async (file: File | undefined) => {
    if (file) onDraft({ ...newDraft(await file.text(), file.name), mode: draft.mode });
  };
  return (
    <Box
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        void openFile(event.dataTransfer.files[0]);
      }}
      sx={{ display: "grid", gap: 2, pt: 3 }}
    >
      <Typography variant="h1">Translate a Markdown document</Typography>
      <InputBase
        multiline
        rows={1}
        value={draft.source}
        placeholder="Paste English Markdown here, or drop a file"
        inputProps={{ "aria-label": "Markdown source", spellCheck: false }}
        onChange={(event) => {
          const { value } = event.target;
          // An emptied editor starts another document.
          onDraft(value ? { ...draft, source: value } : { ...newDraft(), mode: draft.mode });
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !empty) onTranslate();
        }}
        sx={{
          alignItems: "flex-start",
          bgcolor: "background.paper",
          border: "1px solid",
          borderColor: "divider",
          borderRadius: 1,
          p: 0,
          // The buttons below stay on the screen.
          "& textarea": {
            boxSizing: "border-box",
            height: { xs: "calc(100dvh - 370px)", md: "calc(100dvh - 250px)" },
            minHeight: 180,
            p: 2,
          },
          fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
          // Smaller text makes iOS zoom in.
          fontSize: { xs: "1rem", md: "0.9375rem" },
          lineHeight: 1.6,
          "&.Mui-focused": {
            borderColor: "primary.main",
            outline: "1px solid",
            outlineColor: "primary.main",
          },
        }}
      />
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1.5, alignItems: "center" }}>
        <Button variant="contained" disabled={empty} onClick={onTranslate}>
          Translate
        </Button>
        <Button onClick={() => picker.current!.click()}>Open file</Button>
        <Button onClick={() => onDraft({ ...newDraft(SAMPLE, "Sample"), mode: draft.mode })}>
          Use the sample
        </Button>
        <input
          ref={picker}
          type="file"
          accept=".md,.markdown,.mdx,.txt,text/markdown,text/plain"
          hidden
          onChange={(event) => {
            void openFile(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
        <ToggleButtonGroup
          exclusive
          size="small"
          value={draft.mode}
          aria-label="What to translate"
          onChange={(_, mode: Draft["mode"] | null) => mode && onDraft({ ...draft, mode })}
          sx={{ ml: { md: "auto" } }}
        >
          <ToggleButton value="progressive">Whole document</ToggleButton>
          <ToggleButton value="lazy">Only what I read</ToggleButton>
        </ToggleButtonGroup>
      </Box>
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        After an edit, only the changed parts are translated and paid for again.
      </Typography>
    </Box>
  );
}

export function TranslatePage() {
  const [draft, setDraft] = useState(loadDraft);
  const [reading, setReading] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => saveDraft(draft), 300);
    return () => clearTimeout(timer);
  }, [draft]);
  if (reading) return <ReadingView document={draft} onEdit={() => setReading(false)} />;
  return (
    <EditorView
      draft={draft}
      onDraft={setDraft}
      onTranslate={() => {
        setDraft({ ...draft, revision: draft.revision + 1 });
        setReading(true);
        window.scrollTo(0, 0);
      }}
    />
  );
}
