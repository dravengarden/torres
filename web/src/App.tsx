import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import { useColorScheme } from "@mui/material/styles";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { TranslatePage } from "./TranslatePage.tsx";
import { UsageView } from "./UsageView.tsx";
import { useUsage } from "./useUsage.ts";

const PAGES = [
  ["translate", "Translate"],
  ["usage", "Usage"],
] as const;
type Page = (typeof PAGES)[number][0];

const pageOf = (): Page => (location.hash === "#/usage" ? "usage" : "translate");

/** Where each page was scrolled to: they share the window. */
const scrolled: Record<Page, number> = { translate: 0, usage: 0 };
let current = pageOf();
const onHash = (run: () => void) => {
  const change = () => {
    scrolled[current] = window.scrollY;
    current = pageOf();
    run();
  };
  window.addEventListener("hashchange", change);
  return () => window.removeEventListener("hashchange", change);
};

const MODES = { system: "Auto", light: "Light", dark: "Dark" } as const;
const NEXT = { system: "light", light: "dark", dark: "system" } as const;

function ThemeButton() {
  const { mode, setMode } = useColorScheme();
  const now = mode ?? "system";
  return (
    <Button
      color="inherit"
      onClick={() => setMode(NEXT[now])}
      aria-label={`Theme: ${MODES[now]}. Change`}
      sx={{ color: "text.secondary", minWidth: 64 }}
    >
      {MODES[now]}
    </Button>
  );
}

function Links({ page, phone }: { page: Page; phone?: boolean }) {
  return PAGES.map(([id, label]) => (
    <Box
      key={id}
      component="a"
      href={`#/${id}`}
      aria-current={page === id ? "page" : undefined}
      sx={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        minHeight: 48,
        flex: phone ? 1 : "none",
        px: 1.5,
        textDecoration: "none",
        fontWeight: 600,
        color: page === id ? "primary.main" : "text.secondary",
        boxShadow: page === id ? `inset 0 ${phone ? "" : "-"}2px 0 currentColor` : "none",
        "&:focus-visible": { outline: "2px solid", outlineOffset: -2 },
      }}
    >
      {label}
    </Box>
  ));
}

function UsagePage() {
  return <UsageView {...useUsage()} />;
}

export function App() {
  const page = useSyncExternalStore(onHash, () => current);
  useLayoutEffect(() => {
    // Not returned: in some browsers it is a promise.
    window.scrollTo(0, scrolled[page]);
  }, [page]);
  const edges = {
    pl: "max(env(safe-area-inset-left), 16px)",
    pr: "max(env(safe-area-inset-right), 16px)",
  };
  const bar = {
    bgcolor: "background.paper",
    borderColor: "divider",
    borderStyle: "solid",
    ...edges,
  };
  return (
    <>
      <Box
        component="header"
        sx={{ ...bar, borderWidth: "0 0 1px", pt: "env(safe-area-inset-top)" }}
      >
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 2,
            maxWidth: 1120,
            mx: "auto",
            minHeight: 48,
          }}
        >
          <Box component="span" sx={{ fontWeight: 700, fontSize: "1.0625rem", mr: 1 }}>
            Torres
          </Box>
          <Box component="nav" aria-label="Pages" sx={{ display: { xs: "none", sm: "flex" } }}>
            <Links page={page} />
          </Box>
          <Box sx={{ ml: "auto" }}>
            <ThemeButton />
          </Box>
        </Box>
      </Box>
      <Box component="main" sx={edges}>
        <Box
          sx={{
            maxWidth: 1120,
            mx: "auto",
            pb: { xs: "calc(56px + env(safe-area-inset-bottom))", sm: 0 },
          }}
        >
          {/* A document stays open while its reader looks at the usage. */}
          <Box hidden={page !== "translate"}>
            <TranslatePage />
          </Box>
          {page === "usage" && <UsagePage />}
        </Box>
      </Box>
      <Box
        component="nav"
        aria-label="Pages"
        sx={{
          ...bar,
          borderWidth: "1px 0 0",
          display: { xs: "flex", sm: "none" },
          position: "fixed",
          insetInline: 0,
          bottom: 0,
          zIndex: 3,
          pb: "env(safe-area-inset-bottom)",
        }}
      >
        <Links page={page} phone />
      </Box>
    </>
  );
}
