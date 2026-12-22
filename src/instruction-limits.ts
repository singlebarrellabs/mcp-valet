export const MAX_SERVER_INSTRUCTIONS_BYTES = 32 * 1024;
export const MAX_TOTAL_INSTRUCTIONS_BYTES = 64 * 1024;

export const usableInstructions = (
  value: unknown,
  maxBytes = MAX_SERVER_INSTRUCTIONS_BYTES,
): string | undefined => {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  if (Buffer.byteLength(value, "utf8") > maxBytes) return undefined;
  return value;
};
