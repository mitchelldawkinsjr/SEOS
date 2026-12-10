/** Detect unified git diffs in Attach stream text (no highlighter dep). */

export function looksLikeDiff(text: string): boolean {
  if (/^diff --git /m.test(text)) return true;
  if (/^@@ -\d/m.test(text)) return true;
  let plus = 0;
  let minus = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) plus += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) minus += 1;
  }
  // Both sides present → likely a patch, not a prose bullet list.
  return plus >= 1 && minus >= 1 && plus + minus >= 3;
}

export type DiffLineKind = "meta" | "hunk" | "add" | "del" | "ctx";

export function diffLineKind(line: string): DiffLineKind {
  if (
    line.startsWith("diff --git") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("new file mode") ||
    line.startsWith("deleted file mode") ||
    line.startsWith("old mode") ||
    line.startsWith("new mode") ||
    line.startsWith("rename from") ||
    line.startsWith("rename to") ||
    line.startsWith("copy from") ||
    line.startsWith("copy to") ||
    line.startsWith("similarity index") ||
    line.startsWith("dissimilarity index") ||
    line.startsWith("Binary files ") ||
    line.startsWith("\\ No newline")
  ) {
    return "meta";
  }
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}
