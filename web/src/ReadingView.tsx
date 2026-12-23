import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import LinearProgress from "@mui/material/LinearProgress";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import { useState } from "react";
import { BlockView, type Layout } from "./BlockView.tsx";
import { STOPPED } from "./format.ts";
import type { OpenDocument, SessionState } from "./session.ts";
import { useSession } from "./useSession.ts";

function notice({ status, done, rejected, total }: SessionState, lazy: boolean): string {
  if (status.connection === "refused") return "The service refuses this document.";
  if (status.connection === "offline") return "No connection to the service. Trying again…";
  if (status.degraded) return STOPPED[status.degraded];
  if (!total) return status.connection === "live" ? "Nothing to translate." : "Opening…";
  if (done === total)
    return rejected
      ? `${total - rejected} of ${total} parts translated, ${rejected} not`
      : `All ${total} parts translated`;
  return `${done} of ${total} parts${lazy ? ", more as you scroll" : ""}`;
}

export function ReadingView(props: { document: OpenDocument; onEdit: () => void }) {
  const { document, onEdit } = props;
  const { state, root, retry } = useSession(document);
  const wide = useMediaQuery("(min-width: 900px)", { noSsr: true });
  const [chosen, setLayout] = useState<Layout>("both");
  const layout = !wide && chosen === "both" ? "translation" : chosen;
  const { degraded, connection } = state.status;
  const trouble = degraded !== null || connection === "offline" || connection === "refused";
  return (
    <>
      <Box
        sx={{
          position: "sticky",
          top: 0,
          zIndex: 2,
          bgcolor: "background.default",
          pt: 1,
          mb: 1,
        }}
      >
        <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, flexWrap: "wrap", pb: 1 }}>
          <Button variant="outlined" onClick={onEdit}>
            Edit
          </Button>
          <ToggleButtonGroup
            exclusive
            size="small"
            value={layout}
            aria-label="What to show"
            onChange={(_, next: Layout | null) => next && setLayout(next)}
          >
            {wide && <ToggleButton value="both">Side by side</ToggleButton>}
            <ToggleButton value="translation">Translation</ToggleButton>
            <ToggleButton value="source">Source</ToggleButton>
          </ToggleButtonGroup>
          {/* Its room is kept, so that a message moves nothing. */}
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 1,
              minHeight: 44,
              flex: { xs: "1 0 100%", md: "1 1 0" },
              justifyContent: { md: "flex-end" },
            }}
          >
            <Typography
              role="status"
              variant="body2"
              sx={{
                color: trouble ? "warning.main" : "text.secondary",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {notice(state, document.mode === "lazy")}
            </Typography>
            {(degraded === "quota" || degraded === "authentication") && (
              <Button size="small" onClick={() => retry()}>
                Try again
              </Button>
            )}
          </Box>
        </Box>
        <LinearProgress
          variant="determinate"
          aria-label="Translated parts"
          value={state.total ? (100 * state.done) / state.total : 0}
          sx={{ height: 2, bgcolor: "divider" }}
        />
      </Box>
      <Box ref={root} component="article" sx={{ pb: 6 }}>
        {state.blocks.map((block, i) => (
          <BlockView
            key={i}
            index={i}
            block={block}
            shown={state.shown[i]!}
            layout={layout}
            onRetry={retry}
          />
        ))}
      </Box>
    </>
  );
}
