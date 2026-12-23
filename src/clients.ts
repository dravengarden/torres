import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";

/** One program that may call the service, such as a web application's backend. */
export interface ClientEntry {
  name: string;
  /** Lowercase hex SHA-256 of each valid token. Two allow a rotation without a gap. */
  tokenSha256: string[];
  /** The client signs its own users in, and names one with `x-torres-owner`. */
  namesOwners: boolean;
}

const MAX_FILE_BYTES = 256 * 1024;

export function parseClients(json: string): ClientEntry[] {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // The parser's message can quote the file.
    throw new Error("not JSON");
  }
  if (!Array.isArray(value)) throw new Error("not a list of clients");
  const names = new Set<string>();
  const tokens = new Set<string>();
  return value.map((entry: Partial<ClientEntry> | null, index) => {
    const { name, tokenSha256, namesOwners = false, ...rest } = entry ?? {};
    const at = `client ${index + 1}`;
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) || names.has(name))
      throw new Error(`${at} needs its own name of lowercase letters, digits and '-'`);
    names.add(name);
    if (!Array.isArray(tokenSha256) || tokenSha256.length < 1 || tokenSha256.length > 2)
      throw new Error(`${at} needs one or two token hashes`);
    for (const hash of tokenSha256 as unknown[]) {
      if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) || tokens.has(hash))
        throw new Error(`${at} has a token hash that is repeated or not SHA-256 in hex`);
      tokens.add(hash);
    }
    if (typeof namesOwners !== "boolean" || Object.keys(rest).length)
      throw new Error(`${at} has an unknown or invalid field`);
    return { name, tokenSha256, namesOwners };
  });
}

function readPrivate(path: string): string {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const { mode, size } = fstatSync(file);
    if ((mode & constants.S_IFMT) !== constants.S_IFREG || mode & 0o077)
      throw new Error("not a private regular file (chmod 600)");
    if (size > MAX_FILE_BYTES) throw new Error("too large");
    return readFileSync(file, "utf8");
  } finally {
    closeSync(file);
  }
}

/** The owner a request acts for, or null.
 *
 * The file is read again when it changes, so a new or removed token needs no restart.
 * While it cannot be used, nobody is authorized. */
export function clientsFile(
  path: string,
  report: (message: string) => void = console.error,
): (request: Pick<IncomingMessage, "headers">) => string | null {
  let version: string | undefined;
  let failure: string | undefined;
  let clients = new Map<string, ClientEntry>();

  function refresh() {
    try {
      const { dev, ino, size, ctimeNs } = statSync(path, { bigint: true });
      const current = [dev, ino, size, ctimeNs].join();
      if (current === version) return;
      const entries = parseClients(readPrivate(path));
      clients = new Map(entries.flatMap((entry) => entry.tokenSha256.map((hash) => [hash, entry])));
      version = current;
      failure = undefined;
    } catch (error) {
      // Without a version the next request tries again: the cause may pass.
      version = undefined;
      clients = new Map();
      const message = error instanceof Error ? error.message : "unknown";
      if (message !== failure) report(`The clients file is unusable: ${message}`);
      failure = message;
    }
  }

  refresh();
  return ({ headers }) => {
    refresh();
    const token = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(headers.authorization ?? "")?.[1];
    // Looking up a hash tells a caller's clock nothing about a valid token.
    const client = token && clients.get(createHash("sha256").update(token).digest("hex"));
    if (!client) return null;
    const user = headers["x-torres-owner"];
    if (!client.namesOwners) return user === undefined ? client.name : null;
    // The client's name keeps equal user IDs of two clients apart.
    return typeof user === "string" && /^[\x21-\x7e]{1,200}$/.test(user)
      ? `${client.name}/${user}`
      : null;
  };
}
