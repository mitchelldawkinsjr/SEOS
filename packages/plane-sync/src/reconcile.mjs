/**
 * Source-agnostic reconciliation of canonical records into one Plane project.
 * Identity is (external_source, external_id) everywhere. Without `apply` nothing is written.
 *
 * spec = {
 *   source, project: { source?, key, name, identifier, description },  // project.source when several sources share one project
 *   itemType,                                                          // optional work item type name every item must have
 *   labels:  [{ key, name, color }],
 *   modules: [{ key, name, status, target_date }],
 *   items:   [{ key, label, name, stateGroup, labelKeys, moduleKey, parentKey, description_html }],
 * }
 * The source owns item names, states, its own labels, its parents and its module membership.
 * Plane-only labels, Plane-only module members, descriptions after create, and parents the
 * source does not set are left alone. Nothing is ever deleted.
 */

function pickState(states, group) {
  const inGroup = states.filter((s) => s.group === group);
  return (inGroup.find((s) => s.is_default) || inGroup.sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))[0])?.id;
}

// Plane caps names at 255 and trims whitespace; compare and send the same form or reruns never settle.
const planeName = (s) => String(s).slice(0, 255).trim();

const ids = (v) => (v || []).map((x) => (typeof x === "string" ? x : x.id)).sort();

export async function reconcile({ plane, spec, apply = false, identifierOverride, log = () => {} }) {
  const { source } = spec;
  const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
  const warnings = [];
  const errors = [];
  const mine = (r, key, from = source) => r.external_source === from && String(r.external_id) === String(key);
  const projectSource = spec.project.source ?? source;

  const tally = async (kind, name, existing, desired, same, write) => {
    if (existing && same) return counts.unchanged++, existing;
    const action = existing ? "update" : "create";
    if (!apply) {
      counts[action === "create" ? "created" : "updated"]++;
      log(`would ${action} ${kind} ${name}`);
      return existing;
    }
    try {
      const { data, outcome } = await write(desired);
      counts[outcome === "created" ? "created" : "updated"]++;
      return data;
    } catch (err) {
      counts.failed++;
      errors.push(`${kind} ${name}: ${err.message}`);
      return existing;
    }
  };

  // Project: matched only by external id, never by name.
  const projects = await plane.listProjects();
  let project = projects.find((p) => mine(p, spec.project.key, projectSource));
  const ident = project?.identifier || identifierOverride || spec.project.identifier;
  const clash = !project && projects.find((p) => p.identifier?.toUpperCase() === ident.toUpperCase());
  if (clash) throw new Error(`identifier ${ident} is already used by Plane project "${clash.name}"; pass --identifier`);
  const projectBody = {
    name: spec.project.name,
    identifier: ident,
    external_source: projectSource,
    external_id: String(spec.project.key),
    ...(project ? {} : { network: 0, description: spec.project.description || "" }),
  };
  project = await tally("project", spec.project.name, project, projectBody, project?.name === spec.project.name, (b) =>
    plane.upsertProject(b)
  );
  const result = (extra = {}) => ({ counts, warnings, errors, identifier: project?.identifier || ident, ...extra });
  if (!project) {
    counts.skipped += spec.labels.length + spec.modules.length + spec.items.length;
    log(
      `dry run: project does not exist yet, so ${spec.labels.length} labels, ${spec.modules.length} modules and ${spec.items.length} work items would be created`
    );
    return result();
  }

  const pid = project.id;
  const [states, planeLabels, planeModules, items] = await Promise.all([
    plane.listStates(pid),
    plane.listLabels(pid),
    plane.listModules(pid).catch((err) => {
      if (err.status !== 404 && err.status !== 402) throw err;
      warnings.push(`modules unavailable (${err.status}); milestones skipped`);
      return null;
    }),
    plane.listWorkItems(pid),
  ]);

  // Resolved before any label or item write: an item of the wrong type is worse than no item.
  let typeId;
  if (spec.itemType) {
    const types = await plane.listWorkItemTypes(pid);
    typeId = types.find((t) => t.is_active !== false && t.name?.toLowerCase() === spec.itemType.toLowerCase())?.id;
    if (!typeId) {
      throw new Error(`Plane project ${project.identifier} has no active "${spec.itemType}" work item type; turn it on in the project's settings in Plane, then retry`);
    }
  }

  // Labels
  const labelId = new Map();
  for (const l of spec.labels) {
    const existing = planeLabels.find((p) => mine(p, l.key));
    // Another source's (or a hand-made) label with this name is shared as is; label names are one per project.
    const shared = !existing && planeLabels.find((p) => p.external_source !== source && p.name === l.name);
    if (shared) {
      counts.unchanged++;
      labelId.set(String(l.key), shared.id);
      continue;
    }
    const body = { name: l.name, color: l.color, external_source: source, external_id: String(l.key) };
    const same = existing && existing.name === l.name && existing.color?.toLowerCase() === l.color.toLowerCase();
    const got = await tally("label", l.name, existing, body, same, (b) => plane.upsertLabel(pid, b));
    if (got?.id) labelId.set(String(l.key), got.id);
  }
  const managedLabelIds = new Set([...labelId.values(), ...planeLabels.filter((p) => p.external_source === source).map((p) => p.id)]);

  // Modules
  const moduleId = new Map();
  if (planeModules) {
    for (const m of spec.modules) {
      const existing = planeModules.find((p) => mine(p, m.key));
      const body = { name: planeName(m.name), status: m.status, external_source: source, external_id: String(m.key), ...(m.target_date ? { target_date: m.target_date } : {}) };
      const same = existing && existing.name === body.name && existing.status === m.status && (existing.target_date || null) === (m.target_date || null);
      const got = await tally("module", m.name, existing, body, same, (b) => plane.upsertModule(pid, b));
      if (got?.id) moduleId.set(String(m.key), got.id);
    }
  } else counts.skipped += spec.modules.length;

  // Work items, pass 1: name, state, labels (description only on create).
  const itemId = new Map();
  const existingByKey = new Map();
  for (const it of spec.items) {
    let stateId = pickState(states, it.stateGroup);
    if (!stateId && it.stateGroup === "cancelled") stateId = pickState(states, "completed");
    if (!stateId) warnings.push(`${it.label}: no "${it.stateGroup}" state in project; left on the project default`);
    const existing = items.find((w) => mine(w, it.key));
    existingByKey.set(String(it.key), existing);
    const unmanaged = ids(existing?.label_ids ?? existing?.labels).filter((id) => !managedLabelIds.has(id));
    const labelIds = [...unmanaged, ...it.labelKeys.map((k) => labelId.get(String(k))).filter(Boolean)].sort();
    const body = {
      name: planeName(it.name),
      external_source: source,
      external_id: String(it.key),
      label_ids: labelIds,
      ...(stateId ? { state_id: stateId } : {}),
      ...(typeId ? { type_id: typeId } : {}),
      ...(existing ? {} : { description_html: it.description_html }),
    };
    const same =
      existing &&
      existing.name === body.name &&
      (!stateId || (existing.state_id ?? existing.state) === stateId) &&
      (!typeId || (existing.type_id ?? existing.type?.id ?? existing.type) === typeId) &&
      ids(existing.label_ids ?? existing.labels).join() === labelIds.join();
    const got = await tally("work item", it.label, existing, body, same, (b) => plane.upsertWorkItem(pid, b));
    if (got?.id) itemId.set(String(it.key), got.id);
  }

  // Pass 2: parents, once every item has an id. Only parents the source sets are written.
  for (const it of spec.items) {
    if (!it.parentKey) continue;
    const id = itemId.get(String(it.key));
    const parent = itemId.get(String(it.parentKey));
    if (!id || !parent) {
      if (apply || existingByKey.get(String(it.key))) warnings.push(`${it.label}: parent not in this project; link not set`);
      continue;
    }
    const existing = existingByKey.get(String(it.key));
    const same = existing && existing.parent_id === parent;
    const body = { name: planeName(it.name), external_source: source, external_id: String(it.key), parent_id: parent };
    await tally("parent link", it.label, { ...existing, id }, body, same, (b) => plane.upsertWorkItem(pid, b));
  }

  // Module membership: add/remove only items this source manages; Plane-only members stay.
  if (planeModules) {
    for (const m of spec.modules) {
      const mid = moduleId.get(String(m.key));
      if (!mid) continue;
      const want = new Set(spec.items.filter((i) => String(i.moduleKey) === String(m.key)).map((i) => itemId.get(String(i.key))).filter(Boolean));
      const managedItems = items.filter((w) => w.external_source === source);
      const have = new Set(managedItems.filter((w) => (w.module_ids || []).includes(mid)).map((w) => w.id));
      const add = [...want].filter((x) => !have.has(x));
      const remove = [...have].filter((x) => !want.has(x));
      if (!add.length && !remove.length) continue;
      if (!apply) {
        counts.updated++;
        log(`would change module ${m.name}: +${add.length} −${remove.length}`);
        continue;
      }
      try {
        await plane.setModuleItems(pid, mid, { add, remove });
        counts.updated++;
      } catch (err) {
        counts.failed++;
        errors.push(`module ${m.name} membership: ${err.message}`);
      }
    }
  }

  return result({ url: plane.projectUrl(pid) });
}
