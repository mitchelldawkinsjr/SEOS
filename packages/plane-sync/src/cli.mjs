import { createPlaneClient } from "./plane.mjs";
import { createGithubSource, resolveGithubToken } from "./github.mjs";
import { importRepo, withRepoLock, SOURCE } from "./import.mjs";
import { reconcile } from "./reconcile.mjs";
import { githubRemote, readManifest, initManifest, localSpec, MANIFEST } from "./local.mjs";
import { resolve } from "node:path";

const HELP = `seos plane <command>

  doctor                       check config and credentials (no writes)
  discover --owner <login>     list repos you could import (forks/archived hidden; --all shows them)
  import --repo <owner/name>   preview an import (default: --dry-run)
         [--apply] [--include-bodies] [--identifier KEY]
  status                       list Plane projects imported from GitHub
  local init --path <dir> --name <name> [--identifier KEY]
                               write .seos/plane.json (commit it; no credentials inside)
  local import --path <dir> [--apply]
                               import the manifest's tasks; a GitHub-backed checkout
                               imports its GitHub repo instead (same Plane project)

Env: PLANE_API_KEY, PLANE_WORKSPACE_SLUG, PLANE_API_BASE_URL (default https://api.plane.so),
     GITHUB_TOKEN or GH_TOKEN (else the local \`gh auth token\`).
Exit: 0 ok · 1 failed or partial · 2 config/auth error.`;

function parse(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) opts._.push(a);
    else if (["--owner", "--repo", "--identifier", "--path", "--name"].includes(a)) opts[a.slice(2)] = argv[++i];
    else opts[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = true;
  }
  return opts;
}

/** Keeps secrets out of anything printed, even inside error messages. */
export function redactor(secrets) {
  const list = secrets.filter((s) => s && s.length >= 6);
  return (text) => list.reduce((t, s) => t.split(s).join("[redacted]"), String(text));
}

export async function runPlaneCli(argv, { env = process.env, out = console.log, err = console.error, fetch, sleep, exec } = {}) {
  const opts = parse(argv);
  const cmd = opts._[0];
  if (!cmd || opts.help) return out(HELP), opts.help || cmd ? 0 : 2;

  const ghToken = resolveGithubToken(env, exec);
  const redact = redactor([env.PLANE_API_KEY, ghToken]);
  const say = (s) => out(redact(s));
  const fail = (s, code) => (err(redact(s)), code);

  const github = () => {
    if (!ghToken) throw Object.assign(new Error("no GitHub token: set GITHUB_TOKEN or run `gh auth login`"), { config: true });
    return createGithubSource({ token: ghToken, apiBase: env.GITHUB_API_URL, fetch, sleep });
  };
  const plane = () => {
    if (!env.PLANE_API_KEY) throw Object.assign(new Error("PLANE_API_KEY is not set"), { config: true });
    try {
      return createPlaneClient({
        baseUrl: env.PLANE_API_BASE_URL || "https://api.plane.so",
        workspace: env.PLANE_WORKSPACE_SLUG,
        apiKey: env.PLANE_API_KEY,
        fetch,
        sleep,
      });
    } catch (e) {
      throw Object.assign(e, { config: true });
    }
  };

  try {
    if (cmd === "doctor") {
      let ok = true;
      const check = async (name, fn) => {
        try {
          say(`✓ ${name}: ${await fn()}`);
        } catch (e) {
          ok = false;
          say(`✗ ${name}: ${e.status === 402 ? "not enabled on this Plane plan (402)" : e.message}`);
        }
      };
      await check("GitHub", async () => `signed in as ${(await github().viewer()).login}`);
      await check("Plane", async () => {
        const p = plane();
        return `workspace ${p.workspace}, ${(await p.listProjects()).length} projects visible (v2 API)`;
      });
      say("Upsert endpoints are not write-tested; the first `import --apply` exercises them.");
      return ok ? 0 : 2;
    }

    if (cmd === "discover") {
      if (!opts.owner) return fail("discover needs --owner <login>", 2);
      const repos = await github().listOwnerRepos(opts.owner);
      const shown = repos.filter((r) => opts.all || (!r.fork && !r.archived));
      for (const r of shown) {
        const tags = [r.private ? "private" : "public", r.fork && "fork", r.archived && "archived"].filter(Boolean);
        say(`${r.full_name}  (${tags.join(", ")}, ${r.open_issues_count} open issues+PRs)`);
      }
      say(`${shown.length} shown, ${repos.length - shown.length} forks/archived hidden. Nothing is imported until you run import.`);
      return 0;
    }

    const report = (result, apply) => {
      const c = result.counts;
      say(`${apply ? "Applied" : "Dry run (no writes)"}: ${result.repo} → Plane project ${result.identifier} (private)`);
      if (result.private) say("Note: this is a private repo; issue titles and label names will be copied to Plane.");
      say(`Issue bodies: ${opts.includeBodies ? "included" : "not exported (title + GitHub link only)"}`);
      say(`created ${c.created} · updated ${c.updated} · unchanged ${c.unchanged} · skipped ${c.skipped} · failed ${c.failed}`);
      for (const w of result.warnings) say(`warning: ${w}`);
      for (const e of result.errors) say(`error: ${e}`);
      if (result.url) say(result.url);
      if (!apply) say("Run again with --apply to write.");
      return c.failed ? 1 : 0;
    };
    const apply = Boolean(opts.apply) && !opts.dryRun;
    const importGithub = async (repo) => {
      const p = plane();
      const result = await withRepoLock(p.workspace, repo, () =>
        importRepo({ github: github(), plane: p, repo, apply, includeBodies: Boolean(opts.includeBodies), identifier: opts.identifier, log: say })
      );
      return report(result, apply);
    };

    if (cmd === "import") {
      if (!opts.repo || !/^[\w.-]+\/[\w.-]+$/.test(opts.repo)) return fail("import needs --repo <owner/name>", 2);
      return await importGithub(opts.repo);
    }

    if (cmd === "local") {
      const sub = opts._[1];
      if (!opts.path || !["init", "import"].includes(sub)) return fail("usage: seos plane local <init|import> --path <dir>", 2);
      const dir = resolve(opts.path);
      if (sub === "init") {
        if (!opts.name) return fail("local init needs --name", 2);
        const identifier = opts.identifier || opts.name.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5);
        initManifest(dir, { name: opts.name, identifier });
        say(`wrote ${MANIFEST}; add your tasks, commit it, then: seos plane local import --path ${opts.path}`);
        return 0;
      }
      const remote = githubRemote(dir);
      if (remote) {
        say(`GitHub-backed checkout: importing ${remote} by its GitHub identity (${MANIFEST} is not used).`);
        return await importGithub(remote);
      }
      const manifest = readManifest(dir);
      const p = plane();
      const result = await withRepoLock(p.workspace, `local:${manifest.project_id}`, () =>
        reconcile({ plane: p, spec: localSpec(manifest), apply, log: say })
      );
      return report({ ...result, repo: `${manifest.name} (local manifest)` }, apply);
    }

    if (cmd === "status") {
      const p = plane();
      const mine = (await p.listProjects()).filter((x) => x.external_source === SOURCE);
      for (const x of mine) say(`${x.identifier}  ${x.name}  (github repo id ${x.external_id})  ${p.projectUrl(x.id)}`);
      say(`${mine.length} Plane projects imported from GitHub.`);
      return 0;
    }

    return fail(`unknown command: ${cmd}\n\n${HELP}`, 2);
  } catch (e) {
    if (e.message.includes(MANIFEST) || e.message.includes("ambiguous GitHub remotes")) e.config = true;
    const auth = e.status === 401 || e.status === 403;
    return fail(`error: ${e.message}`, e.config || auth ? 2 : 1);
  }
}
