import Box from "@mui/material/Box";
import LinearProgress from "@mui/material/LinearProgress";
import Typography from "@mui/material/Typography";
import { useState } from "react";
import type { ServiceUsage, UsageRequest } from "../../src/api.ts";
import { bytes, duration, everyDay, limitUsd, plural, STOPPED, usd } from "./format.ts";

const DAYS = 30;
const tabular = { fontVariantNumeric: "tabular-nums" } as const;
const STATES: Record<UsageRequest["state"], [label: string, color: string]> = {
  running: ["Running", "info.main"],
  settled: ["Done", "text.secondary"],
  lost: ["No result", "error.main"],
  refused: ["Not started", "warning.main"],
};

function Budget(props: { label: string; spent: number; limit: number; renews: string }) {
  const { label, spent, limit, renews } = props;
  const share = Math.min(100, (100 * spent) / limit);
  return (
    <Box>
      <Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", mb: 1 }}>
        <Typography component="h2" variant="h2">
          {label}
        </Typography>
        <Typography sx={tabular}>
          <Box component="span" sx={{ fontSize: "1.375rem", fontWeight: 650 }}>
            {usd(spent)}
          </Box>{" "}
          <Box component="span" sx={{ color: "text.secondary" }}>
            of {limitUsd(limit)}
          </Box>
        </Typography>
      </Box>
      <LinearProgress
        variant="determinate"
        value={share}
        color={share >= 80 ? "warning" : "primary"}
        aria-label={`${label}: ${Math.round(share)}% spent`}
        sx={{ height: 8, borderRadius: 1, bgcolor: "divider" }}
      />
      <Typography variant="body2" sx={{ color: "text.secondary", mt: 0.75 }}>
        {renews}
      </Typography>
    </Box>
  );
}

function DailySpend({ usage }: { usage: ServiceUsage }) {
  const days = everyDay(usage.days, usage.now, DAYS);
  const [picked, setPicked] = useState<number | null>(null);
  const top = Math.max(...days.map((day) => day.usd), 1e-9);
  const day = days[picked ?? DAYS - 1] ?? days.at(-1)!;
  return (
    <Box component="section">
      <Typography variant="h2" sx={{ mb: 0.5 }}>
        Last {DAYS} days
      </Typography>
      <Typography variant="body2" sx={{ color: "text.secondary", minHeight: "3em", ...tabular }}>
        {day.day}: {usd(day.usd)}, {plural(day.requests, "request")}, {plural(day.units, "part")},{" "}
        {(day.tokensInput + day.tokensOutput).toLocaleString("en")} tokens
        {day.lost ? `, ${day.lost} without a result` : ""}
      </Typography>
      <Box
        role="group"
        aria-label="Cost by day"
        onMouseLeave={() => setPicked(null)}
        sx={{ display: "flex", height: 120, borderBottom: "1px solid", borderColor: "divider" }}
      >
        {days.map((item, i) => (
          <Box
            key={item.day}
            component="button"
            aria-label={`${item.day}: ${usd(item.usd)}`}
            onMouseEnter={() => setPicked(i)}
            onFocus={() => setPicked(i)}
            onClick={() => setPicked(i)}
            sx={{
              flex: 1,
              minWidth: 0,
              p: 0,
              px: "1px",
              border: 0,
              bgcolor: "transparent",
              display: "flex",
              alignItems: "flex-end",
              "&:focus-visible": { outline: "2px solid", outlineColor: "primary.main" },
            }}
          >
            <Box
              sx={{
                width: "100%",
                height: item.usd ? `max(3px, ${(100 * item.usd) / top}%)` : 0,
                bgcolor: "primary.main",
                opacity: picked === null || picked === i ? 1 : 0.45,
                borderRadius: "2px 2px 0 0",
              }}
            />
          </Box>
        ))}
      </Box>
      <Box
        aria-hidden
        sx={{ display: "flex", justifyContent: "space-between", color: "text.secondary", pt: 0.5 }}
      >
        <Typography variant="caption">{days[0]!.day}</Typography>
        <Typography variant="caption">Today (UTC)</Typography>
      </Box>
    </Box>
  );
}

function Requests({ usage }: { usage: ServiceUsage }) {
  const columns = {
    display: "grid",
    gridTemplateColumns: {
      xs: "minmax(0, 1fr) auto auto",
      sm: "11rem minmax(0, 1fr) 6rem 5rem 6rem 6rem",
    },
    columnGap: 2,
    py: 1,
    borderBottom: "1px solid",
    borderColor: "divider",
    fontSize: "0.9375rem",
    ...tabular,
  } as const;
  const wide = { display: { xs: "none", sm: "block" } };
  const right = { textAlign: "right" } as const;
  return (
    <Box component="section">
      <Typography variant="h2" sx={{ mb: 1 }}>
        Newest requests
      </Typography>
      {!usage.recent.length && (
        <Typography sx={{ color: "text.secondary" }}>
          Nothing was sent to the provider in the last {DAYS} days. Stored translations cost nothing
          and are not listed.
        </Typography>
      )}
      {usage.recent.length > 0 && (
        <Box role="table" aria-label="Newest requests">
          <Box role="row" sx={{ ...columns, color: "text.secondary", fontSize: "0.8125rem" }}>
            <span role="columnheader">Started</span>
            <Box role="columnheader" sx={wide}>
              Client
            </Box>
            <Box role="columnheader" sx={{ ...right, ...wide }}>
              Parts
            </Box>
            <Box role="columnheader" sx={{ ...right, ...wide }}>
              Time
            </Box>
            <Box role="columnheader" sx={right}>
              Cost
            </Box>
            <span role="columnheader">Result</span>
          </Box>
          {usage.recent.map((request) => {
            const [label, color] = STATES[request.state];
            const started = new Date(request.startedAt).toLocaleString("en", {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23",
            });
            return (
              <Box role="row" key={request.id} sx={columns}>
                <span role="cell">{started}</span>
                <Box role="cell" sx={wide}>
                  {request.client}
                </Box>
                <Box role="cell" sx={{ ...right, ...wide }}>
                  {request.units}
                </Box>
                <Box role="cell" sx={{ ...right, ...wide }}>
                  {request.finishedAt === null
                    ? ""
                    : duration(request.finishedAt - request.startedAt)}
                </Box>
                <Box role="cell" sx={right}>
                  {usd(request.usd)}
                </Box>
                <Box role="cell" sx={{ color }}>
                  {label}
                </Box>
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}

export function UsageView({ usage, stale }: { usage: ServiceUsage | null; stale: boolean }) {
  if (!usage)
    return (
      <Typography role="status" sx={{ pt: 3, color: stale ? "error.main" : "text.secondary" }}>
        {stale ? "The service does not answer. Trying again…" : "Loading…"}
      </Typography>
    );
  const trouble = stale || usage.stopped !== null;
  const status = stale
    ? "The service does not answer. These are the last known numbers."
    : usage.stopped
      ? STOPPED[usage.stopped]
      : "The service translates normally.";
  const facts = [
    ["Model", usage.effort === "none" ? usage.model : `${usage.model}, ${usage.effort} effort`],
    ["Translates to", usage.targetLang],
    ["Documents in memory", String(usage.documents)],
    ["Open readers", String(usage.readers)],
    ["Stored translations", bytes(usage.databaseBytes)],
  ];
  return (
    <Box sx={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 5, pt: 3, pb: 6 }}>
      <Box>
        <Typography variant="h1">Usage</Typography>
        <Typography
          role="status"
          sx={{ mt: 0.5, minHeight: "3em", color: trouble ? "error.main" : "success.main" }}
        >
          {status}
        </Typography>
        <Box
          sx={{
            display: "grid",
            gridTemplateColumns: { xs: "minmax(0, 1fr)", sm: "repeat(2, minmax(0, 1fr))" },
            gap: { xs: 3, sm: 6 },
          }}
        >
          <Budget
            label="Today"
            spent={usage.spent.dayUsd}
            limit={usage.limits.dailyUsd}
            renews="Renews at midnight UTC"
          />
          <Budget
            label="This month"
            spent={usage.spent.monthUsd}
            limit={usage.limits.monthlyUsd}
            renews="Renews on the 1st, UTC"
          />
        </Box>
      </Box>
      <DailySpend usage={usage} />
      <Requests usage={usage} />
      <Box component="section">
        <Typography variant="h2" sx={{ mb: 1 }}>
          Service
        </Typography>
        <Box
          component="dl"
          sx={{
            display: "grid",
            gridTemplateColumns: "auto minmax(0, 1fr)",
            gap: 1,
            columnGap: 4,
            m: 0,
          }}
        >
          {facts.map(([name, value]) => (
            <Box key={name} sx={{ display: "contents" }}>
              <Box component="dt" sx={{ color: "text.secondary" }}>
                {name}
              </Box>
              <Box component="dd" sx={{ m: 0, ...tabular }}>
                {value}
              </Box>
            </Box>
          ))}
        </Box>
      </Box>
    </Box>
  );
}
