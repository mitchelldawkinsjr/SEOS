/** Reads unified diffs out of agent output, and the notes the Mac worker adds to them (no highlighter dep). */

export type DiffRow = {
  kind: "add" | "del" | "ctx" | "hunk" | "note";
  oldNo: number | null;
  newNo: number | null;
  text: string;
};

export type DiffFile = {
  path: string;
  oldPath: string | null;
  status: "added" | "deleted" | "renamed" | "copied" | "modified";
  rows: DiffRow[];
  added: number;
  removed: number;
};

export type OutputPart =
  | { type: "text"; text: string }
  | { type: "diff"; files: DiffFile[]; note: string | null };

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const META = /^(index |old mode |new mode |similarity index |dissimilarity index )/;

/** `a/src/x.ts`, `"a/odd\tname"`, `/dev/null` or a name followed by a tab and a date. */
function cleanPath(raw: string): string | null {
  const p = raw.replace(/\t.*$/, "").replace(/^"(.*)"$/, "$1");
  return p === "/dev/null" ? null : p.replace(/^[ab]\//, "");
}

/** Both names on a `diff --git` line. Unquoted names may hold spaces, so equal halves are tried first. */
function gitPaths(line: string): [string, string] {
  const rest = line.slice("diff --git ".length);
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest.slice(2, half) === rest.slice(half + 3)) return [rest.slice(2, half), rest.slice(2, half)];
  const m = /^("?a\/.*?"?) ("?b\/.*)$/.exec(rest);
  return m ? [cleanPath(m[1]) || "", cleanPath(m[2]) || ""] : [rest, rest];
}

const newFile = (path: string, oldPath: string | null = null): DiffFile => ({ path, oldPath, status: "modified", rows: [], added: 0, removed: 0 });

/** Split one piece of output into plain text and the diffs inside it, in order. */
export function splitDiffs(text: string): OutputPart[] {
  const lines = text.split("\n");
  const parts: OutputPart[] = [];
  let plain: string[] = [];
  let diff: { type: "diff"; files: DiffFile[]; note: string | null } | null = null;
  let file: DiffFile | null = null;
  let inHeader = false;
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;

  const endPlain = () => {
    if (plain.some((l) => l.trim())) parts.push({ type: "text", text: plain.join("\n").replace(/^\n+|\s+$/g, "") });
    plain = [];
  };
  const open = (f: DiffFile) => {
    if (!diff) {
      endPlain();
      diff = { type: "diff", files: [], note: null };
      parts.push(diff);
    }
    diff.files.push(f);
    file = f;
    oldLeft = newLeft = 0;
  };
  const close = () => {
    diff = null;
    file = null;
    inHeader = false;
    oldLeft = newLeft = 0;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const cur = file as DiffFile | null;

    if (cur && (oldLeft > 0 || newLeft > 0) && !line.startsWith("\\")) {
      const sign = line[0] ?? " ";
      if (sign === "+") {
        cur.rows.push({ kind: "add", oldNo: null, newNo: newNo++, text: line.slice(1) });
        cur.added += 1;
        newLeft -= 1;
        continue;
      }
      if (sign === "-") {
        cur.rows.push({ kind: "del", oldNo: oldNo++, newNo: null, text: line.slice(1) });
        cur.removed += 1;
        oldLeft -= 1;
        continue;
      }
      if (sign === " ") {
        cur.rows.push({ kind: "ctx", oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
        oldLeft -= 1;
        newLeft -= 1;
        continue;
      }
    }

    if (line.startsWith("diff --git ")) {
      const [from, to] = gitPaths(line);
      open(newFile(to, from === to ? null : from));
      inHeader = true;
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      if (!cur) open(newFile(""));
      inHeader = false;
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[3]);
      oldLeft = Number(hunk[2] ?? 1);
      newLeft = Number(hunk[4] ?? 1);
      (file as DiffFile | null)?.rows.push({ kind: "hunk", oldNo: null, newNo: null, text: line });
      continue;
    }
    // `diff -u` output has no "diff --git" line: two name lines and then a hunk.
    if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ") && (inHeader || HUNK.test(lines[i + 2] ?? ""))) {
      const from = cleanPath(line.slice(4));
      const to = cleanPath(lines[i + 1].slice(4));
      if (!inHeader) open(newFile(to ?? from ?? ""));
      const f = file as DiffFile | null;
      if (f) {
        f.path = to ?? from ?? f.path;
        if (from === null) f.status = "added";
        if (to === null) f.status = "deleted";
      }
      i += 1;
      continue;
    }
    if (cur && line.startsWith("\\ ")) {
      const note = line.slice(2).replace(/^(Cut|Hidden): /, "");
      if (/^\d+ more files? not shown$/.test(note) && diff) (diff as { note: string | null }).note = note;
      else cur.rows.push({ kind: "note", oldNo: null, newNo: null, text: note[0].toUpperCase() + note.slice(1) });
      if (/^\\ (Cut|Hidden): /.test(line)) oldLeft = newLeft = 0;
      continue;
    }
    if (cur && inHeader) {
      if (line.startsWith("new file mode")) cur.status = "added";
      else if (line.startsWith("deleted file mode")) cur.status = "deleted";
      else if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
        cur.oldPath = line.replace(/^(rename|copy) from /, "");
        cur.status = line.startsWith("rename") ? "renamed" : "copied";
      } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) cur.path = line.replace(/^(rename|copy) to /, "");
      else if (line.startsWith("Binary files ")) cur.rows.push({ kind: "note", oldNo: null, newNo: null, text: "Binary file, not shown" });
      else if (!META.test(line)) {
        close();
        plain.push(line);
      }
      continue;
    }
    if (cur) close();
    plain.push(line);
  }
  endPlain();
  return parts;
}
