const TAG_CHARS = /[\u{E0000}-\u{E007F}]/gu;

const cleanString = (value: string): string => value.replace(TAG_CHARS, "");

const clean = (value: unknown): unknown => {
  if (typeof value === "string") return cleanString(value);
  if (Array.isArray(value)) return value.map(clean);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        cleanString(key),
        clean(entry),
      ]),
    );
  }
  return value;
};

export const sanitizeToolResult = (value: unknown): unknown => clean(value);
