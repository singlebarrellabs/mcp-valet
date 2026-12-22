import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadCatalog, saveCatalog } from "../dist/catalog.js";
import { cleanupRoot, tempRoot } from "./helpers.mjs";

test("catalog saves atomically with private modes and loads back", () => {
  const root = tempRoot();
  try {
    const state = path.join(root, "state");
    const file = path.join(state, "catalog.json");
    const catalog = {
      version: 2,
      servers: {
        alpha: {
          hash: "abc123",
          tools: [{ name: "one", description: "first" }],
          instructions: "Use alpha tools.",
          updatedAt: 1234,
        },
      },
    };
    saveCatalog(catalog, file);
    assert.equal(fs.statSync(state).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(loadCatalog(file), catalog);
    const leftovers = fs.readdirSync(state).filter((name) => name.includes(".tmp"));
    assert.deepEqual(leftovers, []);
  } finally {
    cleanupRoot(root);
  }
});

test("invalid or version-mismatched catalog falls back to empty", () => {
  const root = tempRoot();
  try {
    const file = path.join(root, "catalog.json");
    assert.deepEqual(loadCatalog(file), { version: 2, servers: {} });
    fs.writeFileSync(file, "{ not json");
    assert.deepEqual(loadCatalog(file), { version: 2, servers: {} });
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, servers: { a: { hash: "x", tools: [], updatedAt: 1 } } }),
    );
    assert.deepEqual(loadCatalog(file), { version: 2, servers: {} });
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        servers: {
          good: { hash: "x", tools: [{ name: "t" }], updatedAt: 1 },
          bad: { hash: "y", tools: [{ nope: true }], updatedAt: 1 },
          badInstructions: {
            hash: "z",
            tools: [{ name: "t" }],
            instructions: 42,
            updatedAt: 1,
          },
          oversizeInstructions: {
            hash: "w",
            tools: [{ name: "t" }],
            instructions: "x".repeat(32 * 1024 + 1),
            updatedAt: 1,
          },
        },
      }),
    );
    assert.deepEqual(Object.keys(loadCatalog(file).servers), ["good"]);
  } finally {
    cleanupRoot(root);
  }
});

test("atomic replacement failure leaves no temp file and preserves old content", () => {
  const root = tempRoot();
  try {
    const state = path.join(root, "state");
    fs.mkdirSync(state, { mode: 0o700 });
    const file = path.join(state, "catalog.json");
    const original = {
      version: 2,
      servers: { a: { hash: "h", tools: [{ name: "t" }], updatedAt: 1 } },
    };
    saveCatalog(original, file);
    // Force rename failure by replacing the target with a non-empty directory right before save.
    fs.rmSync(file);
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, "blocker"), "x");
    assert.throws(() => saveCatalog({ version: 2, servers: {} }, file));
    assert.equal(fs.lstatSync(file).isDirectory(), true);
    const leftovers = fs.readdirSync(state).filter((name) => name.includes(".tmp"));
    assert.deepEqual(leftovers, []);
  } finally {
    cleanupRoot(root);
  }
});
