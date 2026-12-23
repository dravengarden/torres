import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

/** Reads a small file that holds secrets, and refuses one that others can read. */
export function readPrivate(path: string, maxBytes = 256 * 1024): string {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const { mode, size } = fstatSync(file);
    if ((mode & constants.S_IFMT) !== constants.S_IFREG || mode & 0o077)
      throw new Error("not a private regular file (chmod 600)");
    if (size > maxBytes) throw new Error("too large");
    return readFileSync(file, "utf8");
  } finally {
    closeSync(file);
  }
}

/** A provider's API key: one line in a private file. */
export function readApiKey(path: string): string {
  const key = readPrivate(path, 4_096).trim();
  // It becomes an HTTP header.
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Error("the API key file must hold one key");
  return key;
}
