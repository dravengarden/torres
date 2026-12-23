import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import { memo, useState } from "react";
import type { Block, Shown } from "./blocks.ts";
import { Markdown, prose } from "./Markdown.tsx";

export type Layout = "both" | "translation" | "source";

interface Props {
  index: number;
  block: Block;
  shown: Shown;
  layout: Layout;
  onRetry: (blocks: readonly number[]) => void;
}

function Rejected(props: { shown: Shown; block: Block; onRetry: () => void }) {
  const { shown, block, onRetry } = props;
  const [open, setOpen] = useState(false);
  return (
    <Box>
      <Typography variant="body2" sx={{ color: "warning.main" }}>
        {block.units.length > 1
          ? `${shown.rejected} of ${block.units.length} parts not translated`
          : "Not translated"}
        : {shown.reason}
      </Typography>
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, ml: -1 }}>
        <Button size="small" onClick={onRetry}>
          Try again
        </Button>
        {shown.offered !== undefined && (
          <Button size="small" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Hide unchecked text" : "Show unchecked text"}
          </Button>
        )}
      </Box>
      {open && <Markdown text={shown.offered!} definitions={block.definitions} />}
    </Box>
  );
}

/** Unchecked text, never read as Markdown, but with the place and size of the result. */
function Draft({ block, text }: { block: Block; text: string }) {
  const level = /^(#{1,6})\s/.exec(block.source)?.[1]!.length;
  const plain = <Box component={level ? (`h${level}` as "h1") : "p"}>{text}</Box>;
  return (
    <Box sx={{ ...prose, color: "text.secondary", whiteSpace: "pre-wrap" }}>
      {block.source.startsWith(">") ? <blockquote>{plain}</blockquote> : plain}
    </Box>
  );
}

function Translation({ index, block, shown, layout, onRetry }: Props) {
  const { state, text } = shown;
  if (state === "rejected")
    return (
      <Box sx={{ display: "grid", gap: 1 }}>
        {(layout === "translation" || block.units.length > 1) && (
          <Markdown text={text} definitions={block.definitions} />
        )}
        <Rejected shown={shown} block={block} onRetry={() => onRetry([index])} />
      </Box>
    );
  if (state === "draft") return <Draft block={block} text={text} />;
  // Next to its source a waiting block stays empty; alone, the source fills in.
  if (state === "waiting" && layout === "both")
    return (
      <Box
        aria-hidden
        sx={{ height: 2, width: 32, mt: 1.5, bgcolor: "divider", borderRadius: 1 }}
      />
    );
  return (
    <Box sx={{ color: state === "waiting" ? "text.disabled" : "inherit" }}>
      <Markdown text={text} definitions={block.definitions} />
    </Box>
  );
}

export const BlockView = memo(function BlockView(props: Props) {
  const { index, block, shown, layout } = props;
  const source = <Markdown text={block.source} definitions={block.definitions} />;
  const single = layout !== "both" || shown.state === "same";
  return (
    <Box
      data-block={index}
      data-state={shown.state}
      sx={{
        display: "grid",
        gridTemplateColumns: single ? "minmax(0, 1fr)" : "repeat(2, minmax(0, 1fr))",
        columnGap: 5,
        maxWidth: layout === "both" ? "none" : "44rem",
        mx: "auto",
        py: 1.25,
      }}
    >
      {single ? (
        layout === "source" || shown.state === "same" ? (
          source
        ) : (
          <div lang="zh-CN">
            <Translation {...props} />
          </div>
        )
      ) : (
        <>
          <div>{source}</div>
          <div lang="zh-CN">
            <Translation {...props} />
          </div>
        </>
      )}
    </Box>
  );
});
