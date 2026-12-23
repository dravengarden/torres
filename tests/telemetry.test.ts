import assert from "node:assert/strict";
import { test } from "node:test";
import { type Observation, Telemetry } from "../src/telemetry.ts";

interface Record {
  eventName: string;
  severityNumber: number;
  attributes: { key: string; value: { stringValue?: string; intValue?: string } }[];
}

const GAUGES = {
  dayUsd: 0.25,
  monthUsd: 1,
  dailyLimitUsd: 1,
  monthlyLimitUsd: 5,
  databaseBytes: 4096,
  documents: 2,
  readers: 1,
};
const REQUEST: Observation = {
  type: "request",
  owner: "app/user-7",
  model: "m",
  effort: "none",
  outcome: "ok",
  units: 3,
  verified: 1,
  rejected: ["numbers: missing 4711", "numbers: missing 12"],
  durationMs: 1_500,
  firstTextMs: 700,
  usage: { input: 100, cachedInput: 10, cacheWrite: 0, output: 50, reasoning: 0 },
  usd: 0.000123,
};

function collector() {
  const batches: Record[][] = [];
  const state = { status: 200, batches };
  const send = (async (_url: URL, init: RequestInit) => {
    if (!state.status) throw new Error("away");
    const body = JSON.parse(String(init.body));
    if (state.status === 200) batches.push(body.resourceLogs[0].scopeLogs[0].logRecords);
    return new Response("{}", { status: state.status });
  }) as unknown as typeof fetch;
  return Object.assign(state, { send });
}

test("records and metrics carry numbers and kinds, never users or document text", async () => {
  const vela = collector();
  const telemetry = new Telemetry("http://127.0.0.1:4318", vela.send);
  telemetry.observe({
    type: "document",
    owner: "app/user-7",
    mode: "lazy",
    units: 5,
    cached: 2,
    durationMs: 3,
  });
  telemetry.observe(REQUEST);
  telemetry.observe({ type: "degraded", reason: "budget" });
  await telemetry.close();
  const records = vela.batches.flat();
  assert.deepEqual(
    records.map(({ eventName, severityNumber }) => [eventName, severityNumber]),
    [
      ["document.opened", 9],
      ["translation.request", 9],
      ["translation.rejected", 9],
      ["translation.stopped", 13],
    ],
  );
  const request = Object.fromEntries(
    records[1]!.attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue]),
  );
  assert.equal(request.client, "app");
  assert.equal(request.cost_microusd, "123");
  assert.equal(request.units_rejected, "2");

  const metrics = telemetry.metrics(GAUGES);
  for (const line of [
    'torres_requests_total{model="m",outcome="ok"} 1',
    'torres_units_total{result="cached"} 2',
    'torres_units_total{result="rejected"} 2',
    'torres_rejections_total{reason="numbers"} 2',
    'torres_tokens_total{model="m",kind="output"} 50',
    'torres_request_duration_seconds_bucket{le="1"} 0',
    'torres_request_duration_seconds_bucket{le="2"} 1',
    'torres_request_duration_seconds_bucket{le="+Inf"} 1',
    'torres_spent_usd{period="day"} 0.25',
    'torres_stopped{reason="budget"} 1',
  ])
    assert.ok(metrics.split("\n").includes(line), line);
  assert.doesNotMatch(JSON.stringify(records) + metrics, /user-7|4711/);
});

test("records wait for an absent collector, and a refused batch is dropped", async () => {
  const vela = collector();
  const telemetry = new Telemetry("http://127.0.0.1:4318", vela.send);
  vela.status = 0;
  telemetry.observe(REQUEST);
  await telemetry.flush();
  vela.status = 503;
  await telemetry.flush();
  assert.equal(vela.batches.length, 0);
  vela.status = 200;
  await telemetry.flush();
  assert.equal(vela.batches.flat().length, 2);
  vela.status = 400;
  telemetry.observe(REQUEST);
  await telemetry.flush();
  vela.status = 200;
  await telemetry.close();
  assert.equal(vela.batches.flat().length, 2);
  assert.match(telemetry.metrics(GAUGES), /^torres_telemetry_dropped_total 2$/m);
});
