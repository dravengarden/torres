import type { ModelRequest, Provider, ProviderError, Usage } from "../src/provider.ts";
const USAGE: Usage = { input: 100, cachedInput: 0, cacheWrite: 0, output: 50, reasoning: 0 };
/** Answers each block with "译：" and its source, once released. */
export function fakeProvider(options: { hold?: boolean; edit?: (source: string) => string } = {}) {
  const requests: ModelRequest[] = [];
  const waiting: (() => void)[] = [];
  const failures: ProviderError[] = [];
  const provider: Provider = {
    id: "fake",
    enforcesOutputCap: true,
    async *stream(request) {
      requests.push(request);
      if (options.hold) await new Promise<void>((resolve) => waiting.push(resolve));
      const failure = failures.shift();
      if (failure) throw failure;
      const code = /<<(\w+) 1>>/.exec(request.input)![1]!;
      for (const [index, source] of blocksOf(request)) {
        yield { type: "delta", text: `<<${code} ${index}>>\n译：` };
        yield { type: "delta", text: `${options.edit?.(source) ?? source}\n` };
      }
      yield { type: "delta", text: `<<${code} end>>` };
      yield { type: "done", truncated: false, usage: USAGE };
    },
  };
  return { provider, requests, failures, release: () => waiting.shift()?.() };
}
function blocksOf(request: ModelRequest): [string, string][] {
  const code = /<<(\w+) 1>>/.exec(request.input)![1]!;
  const block = new RegExp(`<<${code} (\\d+)>>\\n([\\s\\S]*?)(?=\\n<<${code} |$)`, "g");
  return [...request.input.matchAll(block)].map((match) => [match[1]!, match[2]!]);
}
export const sentTo = (requests: readonly ModelRequest[]) =>
  requests.map((request) => blocksOf(request).map(([, source]) => source));
