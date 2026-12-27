import { createWaitingFixture as baseCreateWaitingFixture } from "../v2/fixtures/m1-waiting.mjs";
import { installScopeCardSupport } from "../../src/ws2-scope/index.mjs";

/** The shared M1 fixture with the WS2 scope-card installer applied, as wiring will do. */
export async function createWaitingFixture(t) {
  const fixture = await baseCreateWaitingFixture(t);
  installScopeCardSupport(fixture.store);
  return fixture;
}

export {
  FEED_REASONS,
  FEED_ACTION_PATTERNS,
  actionTextOf,
  assertFeedAge,
  assertFeedEnvelope,
  assertFeedItem,
  assertSingleFeedItemForPlan,
  assertSingleFeedItemForWorkstream,
  auditRowsMentioning,
  createOtherTenantStore,
  feedItemsForPlan,
  feedItemsForWorkstream,
  reasonOf,
  scopeAuditRows,
} from "../v2/fixtures/m1-waiting.mjs";
export { withEnv, readAuditLog } from "../v2/fixtures/m1.mjs";
