// Benchmark-only provider: the official `codex app-server` with this user's own
// ChatGPT login. The program handles its credential itself; nothing here reads or
// copies it. Threads are ephemeral, offer no tools and get an empty directory.
import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type ModelEvent, type Provider, ProviderError, type Usage } from "../src/provider.ts";

const FEATURES_OFF =
  "multi_agent goals shell_tool unified_exec view_image image_generation apps plugins remote_plugin browser_use computer_use " +
  "in_app_browser tool_suggest sleep_tool hooks collaboration_modes in_app_chat in_app_local_automation worktrees skill_mcp_dependency_install memories";

interface Message {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

const record = (value: unknown) => (value ?? {}) as Record<string, unknown>;
const count = (value: unknown) => (typeof value === "number" ? value : 0);

/** The model's own catalog entry without tools. */
function writeCatalog(home: string, directory: string, model: string): string {
  const cache = JSON.parse(readFileSync(join(home, "models_cache.json"), "utf8")) as {
    models: Record<string, unknown>[];
  };
  const entry = cache.models.find((item) => item.slug === model);
  if (!entry) throw new Error(`Codex does not list ${model}`);
  const path = join(directory, "catalog.json");
  const lean = {
    ...entry,
    shell_type: "disabled",
    tool_mode: "direct",
    apply_patch_tool_type: null,
    supports_search_tool: false,
    experimental_supported_tools: [],
    multi_agent_version: null,
  };
  writeFileSync(path, JSON.stringify({ models: [lean] }));
  return path;
}

export class CodexLogin implements Provider {
  readonly id = "codex";
  readonly enforcesOutputCap = false;
  private readonly directory = mkdtempSync(join(tmpdir(), "torres-codex-"));
  private readonly child: ChildProcess;
  private readonly replies = new Map<number, (message: Message) => void>();
  private readonly threads = new Map<string, (message: Message | null) => void>();
  private readonly ready: Promise<unknown>;
  private nextId = 1;

  constructor(home: string, model: string) {
    const servers = [
      ...readFileSync(join(home, "config.toml"), "utf8").matchAll(/^\[mcp_servers\.([\w-]+)\]/gm),
    ].map((match) => `mcp_servers.${match[1]}.enabled=false`);
    const settings = [
      ...FEATURES_OFF.split(" ").map((name) => `features.${name}=false`),
      ...servers,
      `model_catalog_json=${JSON.stringify(writeCatalog(home, this.directory, model))}`,
      "include_permissions_instructions=false",
      "include_environment_context=false",
      "include_apps_instructions=false",
      "skills.include_instructions=false",
      "project_doc_max_bytes=0",
      'web_search="disabled"',
      "agents.enabled=false",
      "analytics.enabled=false",
    ];
    // Codex adds the user's global AGENTS.md to every request and has no setting
    // against it, so this process alone sees an empty one.
    const guidance = ["AGENTS.md", "AGENTS.override.md"]
      .map((name) => join(home, name))
      .filter((path) => existsSync(path))
      .flatMap((path) => ["--ro-bind", "/dev/null", realpathSync(path)]);
    const command = ["codex", "app-server", "--stdio", ...settings.flatMap((s) => ["-c", s])];
    this.child = spawn(
      "bwrap",
      ["--dev-bind", "/", "/", "--die-with-parent", ...guidance, "--", ...command],
      {
        cwd: this.directory,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, CODEX_HOME: home },
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    createInterface({ input: this.child.stdout! }).on("line", (line) => this.receive(line));
    this.child.once("exit", () => {
      for (const reply of this.replies.values()) reply({ error: { message: "closed" } });
      for (const listener of this.threads.values()) listener(null);
    });
    this.ready = this.request("initialize", {
      clientInfo: { name: "torres-bench", title: "Benchmark", version: "1" },
      capabilities: { experimentalApi: true },
    }).then(() => this.write({ method: "initialized", params: {} }));
  }

  private write(message: object) {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string) {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      return;
    }
    if (message.id !== undefined && !message.method) {
      this.replies.get(message.id)?.(message);
      this.replies.delete(message.id);
    } else if (message.id !== undefined) {
      // No tool or approval is ever expected.
      this.write({ id: message.id, error: { code: -32601, message: "not supported" } });
    } else this.threads.get(String(message.params?.threadId))?.(message);
  }

  private async request(method: string, params: object): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const reply = new Promise<Message>((resolve) => this.replies.set(id, resolve));
    this.write({ id, method, params });
    const { result, error } = await reply;
    if (error)
      throw new ProviderError("rejected", `${method}: ${error.message ?? ""}`.slice(0, 300), true);
    return result ?? {};
  }

  async *stream(request: Parameters<Provider["stream"]>[0]): AsyncGenerator<ModelEvent> {
    await this.ready;
    const started = await this.request("thread/start", {
      ephemeral: true,
      model: request.model,
      approvalPolicy: "never",
      sandbox: "read-only",
      cwd: this.directory,
      environments: [],
      baseInstructions: request.instructions,
    });
    const threadId = String(record(started.thread).id);
    const queue: (Message | null)[] = [];
    let wake: (() => void) | undefined;
    this.threads.set(threadId, (message) => {
      queue.push(message);
      wake?.();
    });
    try {
      await this.request("turn/start", {
        threadId,
        model: request.model,
        effort: request.effort,
        approvalPolicy: "never",
        input: [{ type: "text", text: request.input }],
      });
      let usage: Usage | null = null;
      const deadline = AbortSignal.timeout(180_000);
      deadline.addEventListener("abort", () => {
        queue.push(null);
        wake?.();
      });
      for (;;) {
        while (!queue.length) await new Promise<void>((resolve) => (wake = resolve));
        const message = queue.shift();
        if (!message) throw new ProviderError("interrupted", "Codex stopped answering", true);
        const params = message.params ?? {};
        if (message.method === "item/agentMessage/delta") {
          yield { type: "delta", text: String(params.delta) };
        } else if (message.method === "thread/tokenUsage/updated") {
          const total = record(record(params.tokenUsage).total);
          usage = {
            input: count(total.inputTokens),
            cachedInput: count(total.cachedInputTokens),
            cacheWrite: 0,
            output: count(total.outputTokens),
            reasoning: count(total.reasoningOutputTokens),
          };
        } else if (message.method === "turn/completed") {
          const error = record(params.turn).error;
          if (error)
            throw new ProviderError("rejected", String(record(error).message).slice(0, 300), true);
          yield { type: "done", truncated: false, usage };
          return;
        } else if (message.method === "item/started") {
          const type = String(record(params.item).type);
          if (!["userMessage", "agentMessage", "reasoning"].includes(type))
            throw new ProviderError("rejected", `Unexpected ${type} item`, true);
        }
      }
    } finally {
      this.threads.delete(threadId);
    }
  }

  close() {
    this.child.kill("SIGTERM");
    rmSync(this.directory, { recursive: true, force: true });
  }
}
