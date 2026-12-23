// A web console for one service: node src/console.ts <config.json>
//
// It serves the pages built from web/ and passes their requests on with its own token,
// so that a browser never holds one. It does not sign anybody in: whoever can open it can
// read its documents and spend the service's budget. See docs/console.md.
import { readdirSync, readFileSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type RequestListener,
  type Server,
  type ServerResponse,
} from "node:http";
import { extname, join, sep } from "node:path";
import { count, fields, isPrivate, origin, path } from "./config.ts";
import { readPrivate } from "./files.ts";

export interface ConsoleConfig {
  host: string;
  port: number;
  /** The service, such as `http://127.0.0.1:8799`. */
  service: string;
  /** The console's token as a client of the service. */
  tokenFile: string;
  /** The names a browser may use, with a port unless it is the scheme's own. Another
   * site could otherwise point its own name here and read everything. */
  allowedHosts: string[];
}

export function parseConsoleConfig(json: string): ConsoleConfig {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // The parser's message would quote a token file given by mistake.
    throw new Error("the configuration is not JSON");
  }
  const config = fields(value, "the configuration", [
    "host",
    "port",
    "service",
    "tokenFile",
    "allowedHosts",
  ]);
  const { host, allowedHosts } = config;
  if (typeof host !== "string" || !isPrivate(host))
    throw new Error("host must be a loopback or overlay (100.64.0.0/10) address");
  if (
    !Array.isArray(allowedHosts) ||
    !allowedHosts.length ||
    !allowedHosts.every((name) => typeof name === "string" && /^[a-z0-9.-]+(:\d+)?$/.test(name))
  )
    throw new Error("allowedHosts must list host names such as torres.example.com");
  return {
    host,
    port: count(config.port, "port", 65_535),
    service: origin(config.service, "service"),
    tokenFile: path(config.tokenFile, "tokenFile"),
    allowedHosts,
  };
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

const HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; " +
    "form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
};

/** The built pages, read once: a request never becomes a file name. */
function pages(directory: string): Map<string, { body: Buffer; type: string }> {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true });
  return new Map(
    files
      .filter((file) => file.isFile() && TYPES[extname(file.name)])
      .map((file) => {
        const full = join(file.parentPath, file.name);
        const url = full.slice(directory.length).split(sep).join("/");
        return [url, { body: readFileSync(full), type: TYPES[extname(file.name)]! }];
      }),
  );
}

const API =
  /^\/api(\/v1\/(?:usage|translations(?:\/[0-9a-f]{32}(?:\/(?:events|focus|retranslate))?)?))$/;

export function createConsole(
  config: Pick<ConsoleConfig, "service" | "allowedHosts">,
  token: string,
  directory: string,
): RequestListener {
  const files = pages(directory.replace(/[/\\]$/, ""));
  if (!files.has("/index.html")) throw new Error("the console's pages are not built");
  const hosts = new Set(config.allowedHosts);

  const refuse = (response: ServerResponse, status: number, error: string) =>
    response
      .writeHead(status, { ...HEADERS, "content-type": "application/json" })
      .end(JSON.stringify({ error }));

  function forward(request: IncomingMessage, response: ServerResponse, target: string) {
    const { "content-type": type, "content-length": length } = request.headers;
    const onward = httpRequest(
      new URL(target, config.service),
      {
        method: request.method ?? "GET",
        headers: {
          authorization: `Bearer ${token}`,
          ...(type === undefined ? {} : { "content-type": type }),
          ...(length === undefined ? {} : { "content-length": length }),
        },
      },
      (answer) => {
        // The page cannot repair the console's own token.
        const status = answer.statusCode === 401 ? 502 : (answer.statusCode ?? 502);
        response.writeHead(status, {
          ...HEADERS,
          "cache-control": "no-store",
          "x-accel-buffering": "no",
          ...(answer.headers["content-type"]
            ? { "content-type": answer.headers["content-type"] }
            : {}),
        });
        answer.pipe(response);
        answer.on("error", () => response.destroy());
      },
    );
    onward.on("error", () => {
      if (response.headersSent) response.destroy();
      else refuse(response, 502, "the service does not answer");
    });
    response.on("close", () => onward.destroy());
    request.pipe(onward);
  }

  return (request, response) => {
    if (request.url === "/healthz") return response.writeHead(204).end();
    if (!hosts.has(request.headers.host ?? "")) return refuse(response, 421, "unknown host");
    const url = URL.parse(request.url ?? "/", "http://console");
    if (!url) return refuse(response, 400, "bad address");
    const api = API.exec(url.pathname)?.[1];
    if (api) {
      // Another site cannot send this header without asking, and nobody answers it.
      if (request.headers["x-torres-console"] !== "1")
        return refuse(response, 403, "only the console's own pages may call this");
      return forward(request, response, api + url.search);
    }
    if (request.method !== "GET" && request.method !== "HEAD")
      return refuse(response, 405, "method not allowed");
    const name = url.pathname === "/" ? "/index.html" : url.pathname;
    const file = files.get(name);
    if (!file) return refuse(response, 404, "unknown path");
    response.writeHead(200, {
      ...HEADERS,
      "content-type": file.type,
      "content-length": file.body.length,
      // Names below /assets/ change with their content.
      "cache-control": name.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    });
    response.end(request.method === "HEAD" ? undefined : file.body);
  };
}

export async function startConsole(config: ConsoleConfig, directory: string): Promise<Server> {
  const token = readPrivate(config.tokenFile, 4_096).trim();
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(token)) throw new Error("the token file must hold one token");
  const server = createServer(createConsole(config, token, directory));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, resolve);
  });
  return server;
}

if (import.meta.main) {
  try {
    const file = process.argv[2];
    if (!file || process.argv.length > 3) throw new Error("usage: torres-console <config.json>");
    const config = parseConsoleConfig(readFileSync(file, "utf8"));
    const server = await startConsole(config, join(import.meta.dirname, "../web/dist"));
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.once(signal, () => {
        server.close(() => process.exit(0));
        server.closeAllConnections();
      });
    console.log(`Torres console listens on ${config.host} port ${config.port}`);
  } catch (error) {
    console.error(
      `Torres console cannot start: ${error instanceof Error ? error.message : "unknown"}`,
    );
    process.exit(1);
  }
}
