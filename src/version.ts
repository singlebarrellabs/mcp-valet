import fs from "node:fs";

const readPackageVersion = (): string => {
  try {
    const raw = fs.readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fall back when package metadata is unavailable.
  }
  return "0.0.0";
};

export const VERSION = readPackageVersion();
