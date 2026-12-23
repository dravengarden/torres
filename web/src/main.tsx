import CssBaseline from "@mui/material/CssBaseline";
import { ThemeProvider } from "@mui/material/styles";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { theme } from "./theme.ts";

createRoot(document.getElementById("root")!).render(
  <ThemeProvider theme={theme} modeStorageKey="torres-theme">
    <CssBaseline enableColorScheme />
    <App />
  </ThemeProvider>,
);
