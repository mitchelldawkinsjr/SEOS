/**
 * WS1 — waiting-on-owner feed and scope-card server support.
 *
 * Wiring: call `installWaitingSupport(store)` once on the v2 store (after
 * `installPauseSupport`) so the existing `/v1/needs-you`,
 * `/v1/workstreams/:id/scope-decision` and `/v1/workstreams/:id/scope/transfer`
 * routes resolve to these implementations.
 */
import { FEED_REASONS, listWaitingFeed } from "./feed.mjs";
import { applyScopeDecision, transferScope } from "./scope.mjs";

export { FEED_REASONS, listWaitingFeed, applyScopeDecision, transferScope };

const INSTALLED = new WeakSet();

export function installWaitingSupport(store) {
  if (!store || typeof store !== "object") {
    throw new TypeError("installWaitingSupport requires a v2 store");
  }
  if (INSTALLED.has(store)) return store;
  INSTALLED.add(store);
  store.listNeedsYou = function listNeedsYou() {
    return listWaitingFeed(this);
  };
  store.scopeDecision = function scopeDecision(workstreamId, options = {}) {
    return applyScopeDecision(this, workstreamId, options);
  };
  store.transferScope = function transferScopeForOwner(workstreamId, options = {}) {
    return transferScope(this, workstreamId, options);
  };
  return store;
}
