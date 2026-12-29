// The document of the website and its Chinese, written by hand. The page runs the real
// segmenter, alignment and checks on it, but calls no model.

export interface Edits {
  limit: boolean;
  rule: boolean;
  added: boolean;
  wrapped: boolean;
}

export const UNEDITED: Edits = { limit: false, rule: false, added: false, wrapped: false };

function wrap(paragraph: string, width: number): string {
  let length = 0;
  return paragraph.replace(/(\s?)(\S+)/g, (_, space: string, word: string) => {
    const breaks = space && length + word.length >= width;
    length = breaks ? word.length : length + space.length + word.length;
    return (breaks ? "\n" : space) + word;
  });
}

export function documentWith({ limit, rule, added, wrapped }: Edits): string {
  const prose = (text: string) => (wrapped ? wrap(text, 34) : text);
  return [
    "# Retry policy",
    prose(
      "The worker retries a failed job up to 5 times. A job that keeps failing moves to the `dead_letter` queue.",
    ),
    "## Rules",
    `- The delay doubles after every attempt, up to ${limit ? 60 : 30} seconds.`,
    `- A job ${rule ? "SHOULD" : "MUST"} be idempotent, because the worker may run it twice.`,
    ...(added ? ["- Cancelling a job stops its next attempt, not the running one."] : []),
    "```ts\nconst delay = Math.min(cap, base * 2 ** attempt);\n```",
    "## When not to retry",
    prose(
      "Do not retry a request that the server refused as invalid. The [error list](errors.md) names the codes worth another try.",
    ),
  ].join("\n\n");
}

/** By the unit's normalized source. */
export const CHINESE: Readonly<Record<string, string>> = {
  "Retry policy": "重试策略",
  "The worker retries a failed job up to 5 times. A job that keeps failing moves to the `dead_letter` queue.":
    "Worker 最多重试失败的任务 5 次。一直失败的任务会转入 `dead_letter` 队列。",
  Rules: "规则",
  "The delay doubles after every attempt, up to 30 seconds.":
    "每次尝试后，等待时间加倍，最长 30 秒。",
  "The delay doubles after every attempt, up to 60 seconds.":
    "每次尝试后，等待时间加倍，最长 60 秒。",
  "A job MUST be idempotent, because the worker may run it twice.":
    "任务 MUST 是幂等的，因为 worker 可能会把它运行两次。",
  "A job SHOULD be idempotent, because the worker may run it twice.":
    "任务 SHOULD 是幂等的，因为 worker 可能会把它运行两次。",
  "Cancelling a job stops its next attempt, not the running one.":
    "取消任务会阻止下一次尝试，但不会中断正在进行的这一次。",
  "When not to retry": "什么时候不该重试",
  "Do not retry a request that the server refused as invalid. The [error list](errors.md) names the codes worth another try.":
    "如果服务器认定请求无效并拒绝，就不要重试。[错误列表](errors.md)列出了值得再试的错误码。",
};

export type Slip = "number" | "code" | "rule";

/** What a careless model could answer. */
export const SLIPS: Readonly<Record<Slip, { hits: RegExp; spoil: (chinese: string) => string }>> = {
  number: {
    hits: /^The delay doubles/,
    spoil: (text) => text.replace("30 秒", "半分钟").replace("60 秒", "一分钟"),
  },
  code: { hits: /^The worker retries/, spoil: (text) => text.replace("`dead_letter`", "死信") },
  rule: { hits: /^A job (MUST|SHOULD)/, spoil: (text) => text.replace(/MUST|SHOULD/, "最好") },
};
