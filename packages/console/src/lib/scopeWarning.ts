import type { InScopeChoice } from "../api/client";

/** The files a 409 scope_gap answer lists (none when the request names no file), or null for any other error. */
export function filesOutsideScope(err: unknown): string[] | null {
  const body = (err as { body?: { code?: string; files?: unknown } } | null)?.body;
  if (body?.code !== "scope_gap" || !Array.isArray(body.files)) return null;
  return body.files.map(String);
}

export function scopeWarningText(files: string[]): string {
  if (files.length === 0) {
    return [
      "The review says this stream needs a wider scope, but SEOS sees no file left to add.",
      "",
      "Choose OK to run a round that fixes only what the scope already allows, or Cancel to add files first.",
    ].join("\n");
  }
  const one = files.length === 1;
  return [
    `This stream asked for ${one ? "a file" : `${files.length} files`} it may not change yet:`,
    "",
    ...files.map((f) => `  ${f}`),
    "",
    `Without ${one ? "it" : "them"}, the next round will most likely stop here again.`,
    `Choose OK to go on without ${one ? "it" : "them"}, or Cancel to add ${one ? "it" : "them"} first.`,
  ].join("\n");
}

/**
 * Run an action that starts another round. When the server says that named files are still
 * outside the scope, show them and ask; only a yes sends it again with inScope.
 * Returns false when the owner chose to add the files first.
 */
export async function withScopeWarning(
  action: (choice: InScopeChoice) => Promise<unknown>,
  confirm: (text: string) => boolean = (text) => window.confirm(text),
): Promise<boolean> {
  try {
    await action({});
  } catch (err) {
    const files = filesOutsideScope(err);
    if (!files) throw err;
    if (!confirm(scopeWarningText(files))) return false;
    await action({ inScope: true });
  }
  return true;
}
