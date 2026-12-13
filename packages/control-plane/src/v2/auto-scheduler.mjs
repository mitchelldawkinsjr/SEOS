import { createScheduler } from "@seos/core/scheduler";

/**
 * Background scheduler loop. Default ON when V2 is enabled.
 * Disable with SEOS_V2_SCHEDULER_AUTO=0.
 */
export function createAutoScheduler({
  store,
  holder = "seos-auto",
  intervalMs = Number(process.env.SEOS_V2_SCHEDULER_INTERVAL_MS || 15_000),
  enabled = process.env.SEOS_V2_SCHEDULER_AUTO !== "0",
  log = console,
} = {}) {
  const scheduler = createScheduler({ store });
  let timer = null;
  let inFlight = false;
  let stopped = true;
  let last = {
    at: null,
    ok: null,
    launched: 0,
    deferred: 0,
    error: null,
    durationMs: null,
  };

  async function runOnce(reason = "interval") {
    if (inFlight) {
      return { skipped: true, reason: "in_flight" };
    }
    inFlight = true;
    const started = Date.now();
    try {
      try {
        const approved = store.sweepAutoScope?.() || [];
        for (const a of approved) log.log(`[auto-scope] ${a.key}: ${a.added ? `+${a.added.join(", ")}` : `left for owner (${a.skipped})`}`);
      } catch (err) {
        log.error?.(`[auto-scope] sweep failed: ${err?.message || err}`);
      }
      const result = await scheduler.tick({ holder });
      const launched = Array.isArray(result.launched) ? result.launched.length : 0;
      const deferred = Array.isArray(result.deferred) ? result.deferred.length : 0;
      last = {
        at: new Date().toISOString(),
        ok: true,
        launched,
        deferred,
        error: null,
        durationMs: Date.now() - started,
        reason,
      };
      if (launched || deferred) {
        log.info?.(
          `[scheduler-auto] tick launched=${launched} deferred=${deferred} ${last.durationMs}ms`
        ) ||
          log.log(
            `[scheduler-auto] tick launched=${launched} deferred=${deferred} ${last.durationMs}ms`
          );
      }
      return { skipped: false, ...last, result };
    } catch (err) {
      last = {
        at: new Date().toISOString(),
        ok: false,
        launched: 0,
        deferred: 0,
        error: err?.message || String(err),
        durationMs: Date.now() - started,
        reason,
      };
      log.error?.(`[scheduler-auto] tick failed: ${last.error}`) ||
        log.log(`[scheduler-auto] tick failed: ${last.error}`);
      return { skipped: false, ...last };
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (!enabled) {
      log.log("[scheduler-auto] disabled (SEOS_V2_SCHEDULER_AUTO=0)");
      return { enabled: false };
    }
    if (timer) return status();
    stopped = false;
    const ms = Math.max(3_000, Number(intervalMs) || 15_000);
    log.log(`[scheduler-auto] enabled interval=${ms}ms holder=${holder}`);
    // Kick once shortly after boot so ready workstreams do not wait a full interval.
    setTimeout(() => {
      if (!stopped) void runOnce("boot");
    }, 1_500);
    timer = setInterval(() => {
      if (!stopped) void runOnce("interval");
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
    return status();
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    return status();
  }

  function status() {
    return {
      enabled,
      running: Boolean(timer) && !stopped,
      intervalMs: Math.max(3_000, Number(intervalMs) || 15_000),
      holder,
      inFlight,
      last,
    };
  }

  return { start, stop, status, runOnce };
}
