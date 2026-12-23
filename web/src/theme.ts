import { createTheme } from "@mui/material/styles";

// The only place with color values. See docs/console.md.
const light = {
  background: { default: "#f6f8f8", paper: "#ffffff" },
  text: { primary: "#182023", secondary: "#4f5b60", disabled: "#667277" },
  divider: "#d9e0e2",
  primary: { main: "#0b6b6f", contrastText: "#ffffff" },
  success: { main: "#23743f" },
  warning: { main: "#8f5a00" },
  error: { main: "#b3261e" },
  info: { main: "#1f5fa8" },
};
const dark = {
  background: { default: "#121617", paper: "#1a2022" },
  text: { primary: "#e6ebec", secondary: "#adb8bc", disabled: "#8b979b" },
  divider: "#2e373a",
  primary: { main: "#62c9c6", contrastText: "#0a1f20" },
  success: { main: "#7ccf96" },
  warning: { main: "#e6b35c" },
  error: { main: "#f2938c" },
  info: { main: "#8fbdf0" },
};

const touch = "@media (pointer: coarse)";

export const theme = createTheme({
  cssVariables: { colorSchemeSelector: "data-scheme" },
  colorSchemes: { light: { palette: light }, dark: { palette: dark } },
  shape: { borderRadius: 6 },
  typography: {
    fontFamily:
      'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif',
    h1: { fontSize: "1.375rem", fontWeight: 650, lineHeight: 1.3, textWrap: "balance" },
    h2: { fontSize: "1.0625rem", fontWeight: 650, lineHeight: 1.4 },
    button: { textTransform: "none", fontWeight: 600 },
  },
  components: {
    MuiButton: {
      defaultProps: { disableElevation: true },
      styleOverrides: { root: { minHeight: 36, [touch]: { minHeight: 44 } } },
    },
    MuiToggleButton: {
      styleOverrides: { root: { minHeight: 36, padding: "4px 12px", [touch]: { minHeight: 44 } } },
    },
    MuiPaper: { styleOverrides: { root: { backgroundImage: "none" } } },
    MuiCssBaseline: {
      styleOverrides: {
        html: { scrollbarGutter: "stable", WebkitTextSizeAdjust: "100%" },
        body: { overflowWrap: "anywhere" },
        "@media (prefers-reduced-motion: reduce)": {
          "*": { transition: "none !important", animation: "none !important" },
        },
      },
    },
  },
});
