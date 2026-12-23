import Box from "@mui/material/Box";
import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const plugins = [remarkGfm];
const components: Components = {
  a: ({ children, href }) => (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ),
  // Loading it would tell another site what is being read.
  img: ({ alt, src }) => <span>[image: {alt || String(src ?? "")}]</span>,
  table: ({ children }) => (
    <div className="table">
      <table>{children}</table>
    </div>
  ),
};

export const prose = {
  fontSize: "1rem",
  lineHeight: 1.7,
  minWidth: 0,
  "& > *:first-of-type": { mt: 0 },
  "& > *:last-child": { mb: 0 },
  "& h1": { fontSize: "1.5rem", lineHeight: 1.35 },
  "& h2": { fontSize: "1.25rem", lineHeight: 1.4 },
  "& h3, & h4, & h5, & h6": { fontSize: "1.0625rem", lineHeight: 1.5 },
  "& a": { color: "primary.main", textUnderlineOffset: "0.2em" },
  "& ul, & ol": { pl: 3 },
  "& blockquote": {
    m: 0,
    pl: 2,
    borderLeft: "3px solid",
    borderColor: "divider",
    color: "text.secondary",
  },
  "& blockquote > :first-of-type": { mt: 0 },
  "& blockquote > :last-child": { mb: 0 },
  "& code": {
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    fontSize: "0.875em",
    bgcolor: "action.hover",
    borderRadius: 0.5,
    px: 0.5,
  },
  "& pre": { overflowX: "auto", p: 1.5, bgcolor: "action.hover", borderRadius: 1, lineHeight: 1.5 },
  "& pre code": { bgcolor: "transparent", p: 0 },
  "& .table": { overflowX: "auto" },
  "& table": { borderCollapse: "collapse", fontSize: "0.9375rem" },
  "& th, & td": {
    textAlign: "start",
    verticalAlign: "top",
    py: 0.75,
    pr: 2,
    borderBottom: "1px solid",
    borderColor: "divider",
    overflowWrap: "normal",
  },
} as const;

export const Markdown = memo(function Markdown(props: { text: string; definitions?: string }) {
  const { text, definitions } = props;
  return (
    <Box sx={prose}>
      <ReactMarkdown remarkPlugins={plugins} components={components}>
        {definitions ? `${text}\n\n${definitions}` : text}
      </ReactMarkdown>
    </Box>
  );
});
