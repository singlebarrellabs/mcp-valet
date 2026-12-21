export const stripJsonc = (text: string): string => {
  let withoutComments = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (inString) {
      withoutComments += char;
      if (char === "\\") {
        withoutComments += text[i + 1] ?? "";
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      withoutComments += char;
      continue;
    }
    if (char === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) withoutComments += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    withoutComments += char;
  }
  let clean = "";
  inString = false;
  for (let i = 0; i < withoutComments.length; i += 1) {
    const char = withoutComments[i];
    if (inString) {
      clean += char;
      if (char === "\\") {
        clean += withoutComments[i + 1] ?? "";
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      clean += char;
      continue;
    }
    if (char === ",") {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j])) j += 1;
      if (withoutComments[j] === "}" || withoutComments[j] === "]") continue;
    }
    clean += char;
  }
  return clean;
};

export const parseJsonc = (text: string, label = "JSONC"): unknown => {
  try {
    return JSON.parse(stripJsonc(text));
  } catch (error) {
    throw new Error(`invalid ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
};
