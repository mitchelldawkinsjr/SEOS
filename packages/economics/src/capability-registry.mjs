import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REGISTRY = join(
  HERE,
  "../../../docs/specs/seos-v2/fixtures/capability-registry.json"
);

export function loadCapabilityRegistry(path = REGISTRY) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Admission: only explicitly enabled routes may be selected for live work. */
export function isRouteEnabled(registry, routeId) {
  const route = registry.routes.find((r) => r.routeId === routeId);
  return Boolean(route?.enabled);
}

export function listEnabledRoutes(registry) {
  return registry.routes.filter((r) => r.enabled);
}

/**
 * Map a concrete model id (or routeId) to a registry route.
 * Matches modelId, routeId, or fallbackFreeId on an enabled/disabled route.
 */
export function findRouteForModel(registry, modelId) {
  const m = String(modelId || "");
  if (!m) return null;
  const routes = registry?.routes || [];
  return (
    routes.find((r) => r.modelId === m) ||
    routes.find((r) => r.routeId === m) ||
    routes.find((r) => r.fallbackFreeId === m) ||
    null
  );
}

/**
 * Fail-closed model admission against the capability registry.
 * Unknown models and disabled/paid-off routes are denied.
 */
export function admitModelId(registry, modelId) {
  const m = String(modelId || "");
  if (!m) {
    return { ok: false, code: "model_missing", message: "Model id required" };
  }
  const route = findRouteForModel(registry, m);
  if (!route) {
    return {
      ok: false,
      code: "route_unknown",
      message: `No capability-registry route for model ${m}`,
    };
  }
  if (!route.enabled) {
    return {
      ok: false,
      code: "route_disabled",
      message: `Route ${route.routeId} is disabled in capability-registry`,
      routeId: route.routeId,
      paid: Boolean(route.paid),
    };
  }
  return {
    ok: true,
    routeId: route.routeId,
    modelId: route.modelId || m,
    paid: Boolean(route.paid),
    harness: route.harness,
  };
}

export function summarizeProviderGates(registry) {
  const byStatus = {};
  for (const r of registry.routes) {
    const key = r.verificationStatus || "unknown";
    byStatus[key] = (byStatus[key] || 0) + 1;
  }
  return {
    accountVerification: registry.account?.verificationStatus || "unknown",
    enabledCount: listEnabledRoutes(registry).length,
    routeCount: registry.routes.length,
    byStatus,
    autoEnablePaidRoutes: Boolean(registry.policy?.autoEnablePaidRoutes),
  };
}
