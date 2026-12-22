import fs from "node:fs";
import path from "node:path";
import type { ToolDef } from "./config.ts";
import { writeFileAtomicPrivate } from "./fs-utils.ts";
import { usableInstructions } from "./instruction-limits.ts";
import { parseJsonc } from "./jsonc.ts";
import { catalogPath, ensurePrivateDir } from "./paths.ts";

export type CatalogEntry = {
  hash: string;
  tools: ToolDef[];
  instructions?: string;
  updatedAt: number;
};

export type Catalog = {
  version: 2;
  servers: Record<string, CatalogEntry>;
};

export const emptyCatalog = (): Catalog => ({ version: 2, servers: {} });

const isCatalogEntry = (value: unknown): value is CatalogEntry => {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.hash === "string" &&
    typeof entry.updatedAt === "number" &&
    Array.isArray(entry.tools) &&
    entry.tools.every(
      (tool) =>
        tool &&
        typeof tool === "object" &&
        typeof (tool as Record<string, unknown>).name === "string",
    ) &&
    (entry.instructions === undefined || usableInstructions(entry.instructions) !== undefined)
  );
};

export const loadCatalog = (file = catalogPath()): Catalog => {
  try {
    const text = fs.readFileSync(file, "utf8");
    const parsed = parseJsonc(text, "catalog JSON") as Record<string, unknown>;
    if (parsed.version !== 2 || !parsed.servers || typeof parsed.servers !== "object") {
      return emptyCatalog();
    }
    const servers: Record<string, CatalogEntry> = {};
    for (const [name, entry] of Object.entries(parsed.servers as Record<string, unknown>)) {
      if (isCatalogEntry(entry)) servers[name] = entry;
    }
    return { version: 2, servers };
  } catch {
    return emptyCatalog();
  }
};

export const saveCatalog = (catalog: Catalog, file = catalogPath()): void => {
  ensurePrivateDir(path.dirname(file));
  writeFileAtomicPrivate(file, JSON.stringify(catalog, null, 2));
};
