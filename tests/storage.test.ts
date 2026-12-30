import { describe } from "node:test";
import { MemoryStore } from "../src/memory.ts";
import { storageConformance } from "../src/storage-conformance.ts";
import { Store } from "../src/store.ts";

describe("SQLite", () => storageConformance((now) => new Store(":memory:", now)));
describe("Memory", () => storageConformance((now) => new MemoryStore(now)));
