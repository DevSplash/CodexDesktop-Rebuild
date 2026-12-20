#!/usr/bin/env node
/**
 * Post-build optional patch: per-conversation auto-continue after quota recovery.
 *
 * Adds a compact persistent (in-memory, non-persisted across restarts) toggle in the
 * conversation composer footer ("额度恢复后继续" / "Continue on reset") scoped strictly
 * to the current conversation. It stays armed across normal completions without sending
 * unsolicited messages, and triggers only in these cases:
 *
 * - Scenario 1 (Quota interruption):
 *   - While armed, if a turn hits `usageLimitExceeded` (or a Goal enters `usageLimited` /
 *     quota-induced `paused` / stalled `active`), waits passively for official quota recovery
 *     and sends trimmed composer text (or `"continue"` if empty/whitespace; in Goal mode
 *     reactivates the Goal first + 2.5s `"continue"` fallback if no turn starts).
 *   - On normal turn completion or Goal completion, stays armed in idle watching state
 *     without sending `"continue"`.
 * - Scenario 2 (Already out of quota):
 *   - If the toggle was already ON while idle, going out of quota does NOT trigger sending.
 *   - Manually toggling OFF -> ON while already out of quota (or on an already
 *     quota-interrupted thread) schedules one resume once quota is available.
 * - Scenario 3 (Quota interruption + queued messages):
 *   - Resumes the interrupted turn first (trimmed draft text or `"continue"`), then after
 *     that turn completes, resumes any queued messages paused by the interruption so the
 *     entire queue drains cleanly across quota windows while the toggle remains ON.
 * - Manual stop / pause & safety:
 *   - User manual Stop or manual Pause Goal turns the toggle OFF automatically.
 *   - Never overrides `"blocked"` Goals (human approval/input required).
 * - Compliance (pure passive):
 *   - Strictly waits for official server quota recovery via Codex's own native channels
 *     (Celcius `usage.snapshot` push, `/wham/usage` responses, `account/rateLimits/updated`
 *     notifications, and composer `disabledReasons` unblock); never spoofs or bypasses limits.
 *   - Zero periodic polling loops and zero `account/rateLimits/read` probes. If the server
 *     reports an explicit `reset_at` and Codex has not yet received a post-reset update by
 *     `reset_at + 4-9s`, triggers at most one single `rate-limit-status` cache invalidation.
 *
 * Usage:
 *   node scripts/patch-auto-continue.js [mac-arm64|mac-x64|win|unix] [--check]
 */
const fs = require("fs");
const path = require("path");
const { parse } = require("acorn");
const { SRC_DIR, relPath, listJavaScriptFiles } = require("./patch-util");

const CORE_MARKER = "/* Codex auto-continue patch */";
const COMPOSER_MARKER = "/* Codex auto-continue composer bridge */";
const PLATFORMS = ["mac-arm64", "mac-x64", "win", "unix"];

// ─── Embedded Renderer Runtime (also exported directly for unit tests) ──────

function createAutoContinueController(env) {
  const clockNow = env && env.now ? env.now : () => Date.now();
  const scheduleTimeout = env && env.setTimeout ? env.setTimeout : (fn, ms) => setTimeout(fn, ms);
  const cancelTimeout = env && env.clearTimeout ? env.clearTimeout : (id) => clearTimeout(id);
  const scheduleInterval = env && env.setInterval ? env.setInterval : (fn, ms) => setInterval(fn, ms);
  const cancelInterval = env && env.clearInterval ? env.clearInterval : (id) => clearInterval(id);
  const randomFn = env && env.random ? env.random : () => Math.random();
  const doc = env && "document" in env ? env.document : (typeof document !== "undefined" ? document : null);

  const NEW_KEY = "__new__";
  const RESET_FALLBACK_MIN_JITTER_MS = 4000;
  const RESET_FALLBACK_JITTER_SPAN_MS = 5000;
  const DISPATCH_COOLDOWN_MS = 5000;
  const GOAL_KICK_DELAY_MS = 2500;
  const QUEUE_RESUME_DELAY_MS = 900;
  const IMMEDIATE_RESUME_DELAY_MS = 600;
  const USER_ACTION_WINDOW_MS = 15000;

  const entries = new Map(); // key -> Entry
  const managersByHost = new Map(); // hostId -> AppServerManager | RpcAdapter
  const wrappedManagers = new WeakSet();
  const quotaByHost = new Map(); // hostId -> QuotaState
  const goalByThread = new Map(); // conversationId -> latest threadGoal
  const usageScopes = new Set();
  const bridgesByRoot = new Map(); // rootEl -> BridgeSnapshot
  const recentUserStop = new Map(); // conversationId -> timestamp
  const recentUserPause = new Map(); // conversationId -> timestamp
  const listeners = new Set();

  let countdownIntervalId = null;

  function notifyListeners() {
    for (const fn of listeners) {
      try { fn(); } catch {}
    }
    syncCountdownInterval();
  }

  function normalizeEpochMs(raw) {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }

  function getQuotaState(hostId) {
    const key = hostId || "local";
    let q = quotaByHost.get(key);
    if (!q) {
      q = {
        exhausted: false,
        nextResetAtMs: null,
        updatedAtMs: 0,
        resetFallbackTimer: null,
        resetFallbackFiredForMs: null,
        composerQuotaBlocked: false,
      };
      quotaByHost.set(key, q);
    }
    return q;
  }

  function isRecent(map, key) {
    const ts = map.get(key);
    if (!ts) return false;
    if (clockNow() - ts > USER_ACTION_WINDOW_MS) {
      map.delete(key);
      return false;
    }
    return true;
  }

  function getTurns(conv) {
    if (!conv) return [];
    if (
      conv.turnHistory &&
      Array.isArray(conv.turnHistory.islands) &&
      conv.turnHistory.entitiesByKey
    ) {
      const out = [];
      for (const island of conv.turnHistory.islands) {
        if (!Array.isArray(island?.entries)) continue;
        for (const item of island.entries) {
          const turn = conv.turnHistory.entitiesByKey[item?.value];
          if (turn) out.push(turn);
        }
      }
      if (out.length > 0) return out;
    }
    return Array.isArray(conv.turns) ? conv.turns : [];
  }

  function disposeRpcHandle(handle) {
    if (!handle || typeof Symbol === "undefined") return;
    try {
      if (typeof handle[Symbol.dispose] === "function") {
        handle[Symbol.dispose]();
      }
    } catch {}
  }

  async function callRpc(target, method, ...args) {
    if (!target || typeof target[method] !== "function") return undefined;
    const ret = target[method](...args);
    try {
      return await ret;
    } finally {
      disposeRpcHandle(ret);
    }
  }

  function isUsageLimitErrorInfo(info) {
    if (!info) return false;
    if (typeof info === "string") {
      const s = info.toLowerCase();
      return (
        s === "usagelimitexceeded" ||
        s === "usage_limit_exceeded" ||
        s === "work_usage_limit_exceeded" ||
        s === "usage_limit" ||
        s === "model_cap_exceeded" ||
        s === "chat_workspace_spend_limit_reached"
      );
    }
    if (typeof info === "object") {
      return isUsageLimitErrorInfo(info.type || info.code || info.kind || info.error_code);
    }
    return false;
  }

  function hasQuotaErrorItem(turn) {
    if (!turn) return false;
    if (isUsageLimitErrorInfo(turn.error?.codexErrorInfo)) return true;
    if (turn.status === "failed" && turn.error && isQuotaErrorObject(turn.error)) return true;
    if (Array.isArray(turn.items)) {
      return turn.items.some(
        (it) =>
          it &&
          (it.type === "error" || it.type === "system-error") &&
          !it.willRetry &&
          (isUsageLimitErrorInfo(it.errorInfo) ||
            isUsageLimitErrorInfo(it.codexErrorInfo) ||
            isQuotaErrorObject(it)),
      );
    }
    return false;
  }

  function isLastTurnQuotaError(conv) {
    const turns = getTurns(conv);
    if (turns.length === 0) return false;
    const last = turns[turns.length - 1];
    if (!last || last.status === "inProgress") return false;
    if (last.status === "completed") return false;
    return hasQuotaErrorItem(last);
  }

  function isBridgeLastTurnQuotaError(bridge) {
    if (!bridge) return false;
    if (bridge.lastTurnStatus === "inProgress" || bridge.lastTurnStatus === "completed") {
      return false;
    }
    if (!bridge.lastTurnError) return false;
    return (
      isUsageLimitErrorInfo(bridge.lastTurnError?.codexErrorInfo) ||
      isQuotaErrorObject(bridge.lastTurnError)
    );
  }

  function isTurnInProgress(conv, bridge) {
    if (bridge && bridge.isResponseInProgress) return true;
    if (conv && conv._execState && conv._execState.inProgress) return true;
    if (
      conv &&
      Array.isArray(conv.unconfirmedTurnSubmissions) &&
      conv.unconfirmedTurnSubmissions.some((u) => u && u.terminal !== true)
    ) {
      return true;
    }
    if (
      conv &&
      conv.resumeState === "needs_resume" &&
      conv.threadRuntimeStatus?.type === "active"
    ) {
      return true;
    }
    const turns = getTurns(conv);
    return turns.some((t) => t && t.status === "inProgress");
  }

  function getSyncConversation(mgr, convId) {
    if (!mgr || mgr.isRpc || !convId || typeof mgr.getConversation !== "function") return null;
    try {
      const conv = mgr.getConversation(convId);
      if (!conv || typeof conv.then === "function") return null;
      if (conv.threadGoal) goalByThread.set(convId, conv.threadGoal);
      return conv;
    } catch {
      return null;
    }
  }

  async function readConversation(mgr, convId) {
    if (!mgr || !convId) return null;
    if (!mgr.isRpc) {
      return getSyncConversation(mgr, convId);
    }
    try {
      const conv = await callRpc(mgr.rpc, "getConversation", convId);
      if (conv && typeof conv === "object") {
        if (conv.threadGoal) goalByThread.set(convId, conv.threadGoal);
        else goalByThread.delete(convId);
        return conv;
      }
    } catch {}
    try {
      const execState = await callRpc(mgr.rpc, "getThreadExecutionState", convId);
      if (execState && typeof execState === "object") {
        return {
          id: convId,
          threadGoal: goalByThread.get(convId) || null,
          turns: [],
          _execState: execState,
        };
      }
    } catch {}
    return null;
  }

  function syncCachedUsageFromScope(hostId, scope, minUpdatedAtMs = 0) {
    if (!scope || typeof scope !== "object") return false;
    const qc = scope.queryClient;
    if (!qc || typeof qc.getQueriesData !== "function") return false;
    try {
      const rows = qc.getQueriesData({ queryKey: ["rate-limit-status"] });
      if (!Array.isArray(rows) || rows.length === 0) return false;
      let bestData = null;
      let bestUpdatedAt = -1;
      for (const pair of rows) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const [qk, data] = pair;
        if (Array.isArray(qk) && qk[1] === "image-generation") continue;
        if (!data || typeof data !== "object" || !("rate_limit" in data)) continue;
        const state = typeof qc.getQueryState === "function" ? qc.getQueryState(qk) : null;
        const updatedAt = typeof state?.dataUpdatedAt === "number" ? state.dataUpdatedAt : 0;
        if (minUpdatedAtMs > 0 && updatedAt < minUpdatedAtMs) continue;
        if (updatedAt >= bestUpdatedAt) {
          bestUpdatedAt = updatedAt;
          bestData = data;
        }
      }
      if (!bestData) return false;
      const parsed = parseWhamUsagePayload(bestData);
      if (parsed) {
        applyQuotaUpdate(hostId || "local", parsed);
        return true;
      }
    } catch {}
    return false;
  }

  function syncCachedUsageForHost(hostId) {
    const key = hostId || "local";
    const mgr = managersByHost.get(key) || managersByHost.get("local");
    if (mgr?.scope && syncCachedUsageFromScope(key, mgr.scope)) return true;
    for (const scope of usageScopes) {
      if (syncCachedUsageFromScope(key, scope)) return true;
    }
    return false;
  }

  function hasActiveGoalObject(conv) {
    const g = conv?.threadGoal;
    return Boolean(g && g.status && g.status !== "complete");
  }

  function isQuotaReasonString(reasons) {
    if (typeof reasons !== "string" || !reasons) return false;
    return /(?:^|,)(?:usage-limit|reserve-limit)(?:,|$)/.test(reasons);
  }

  function isHostQuotaExhausted(hostId) {
    const q = getQuotaState(hostId);
    return Boolean(q.exhausted || q.composerQuotaBlocked);
  }

  function findBridgeForKey(key) {
    let fallback = null;
    for (const [rootEl, bridge] of bridgesByRoot) {
      if (rootEl && rootEl.isConnected === false) {
        bridgesByRoot.delete(rootEl);
        continue;
      }
      const bridgeKey = bridge.conversationId || NEW_KEY;
      if (bridgeKey === key) {
        if (!fallback) fallback = bridge;
        if (rootEl && rootEl.offsetParent !== null) return bridge;
      }
    }
    return fallback;
  }

  function readBridgeText(bridge) {
    if (!bridge) return "";
    try {
      if (typeof bridge.getText === "function") {
        const val = bridge.getText();
        if (typeof val === "string") return val;
      }
      if (bridge.composerController && typeof bridge.composerController.getText === "function") {
        const val = bridge.composerController.getText();
        if (typeof val === "string") return val;
      }
      const dom =
        bridge.composerController?.view?.dom ||
        bridge.rootEl?.querySelector?.('.ProseMirror, [contenteditable="true"], textarea');
      if (dom) {
        if (typeof dom.value === "string") return dom.value;
        if (typeof dom.innerText === "string") return dom.innerText;
        if (typeof dom.textContent === "string") return dom.textContent;
      }
    } catch {}
    return "";
  }

  function getDraftText(key) {
    const bridge = findBridgeForKey(key);
    if (bridge) {
      const live = readBridgeText(bridge).trim();
      const entry = entries.get(key);
      if (entry) entry.lastDraftText = live;
      return live;
    }
    const entry = entries.get(key);
    return entry && typeof entry.lastDraftText === "string" ? entry.lastDraftText.trim() : "";
  }

  function clearComposerEditor(bridge) {
    const ctrl = bridge?.composerController;
    if (ctrl) {
      try {
        if (typeof ctrl.setPromptText === "function") { ctrl.setPromptText(""); return; }
        if (typeof ctrl.setText === "function") { ctrl.setText(""); return; }
        if (typeof ctrl.clear === "function") { ctrl.clear(); return; }
      } catch {}
    }
    try {
      const dom = bridge?.rootEl?.querySelector?.('.ProseMirror, [contenteditable="true"], textarea');
      if (!dom) return;
      if (typeof dom.value === "string") {
        dom.value = "";
        dom.dispatchEvent(new Event("input", { bubbles: true }));
      } else if (doc && typeof doc.execCommand === "function") {
        dom.focus();
        doc.execCommand("selectAll", false);
        doc.execCommand("delete", false);
      }
    } catch {}
  }

  function clearEntryTimers(entry) {
    if (!entry) return;
    if (entry.goalKickTimer != null) {
      cancelTimeout(entry.goalKickTimer);
      entry.goalKickTimer = null;
    }
    if (entry.immediateResumeTimer != null) {
      cancelTimeout(entry.immediateResumeTimer);
      entry.immediateResumeTimer = null;
    }
    if (entry.submitRetryTimer != null) {
      cancelTimeout(entry.submitRetryTimer);
      entry.submitRetryTimer = null;
    }
    if (entry.queueResumeTimer != null) {
      cancelTimeout(entry.queueResumeTimer);
      entry.queueResumeTimer = null;
    }
  }

  function getPausedQueuedMessages(bridge) {
    const msgs = bridge?.queuedMessageList?.messages;
    if (!Array.isArray(msgs) || msgs.length === 0) return [];
    return msgs.filter(
      (m) => m && typeof m.pausedReason === "string" && m.pausedReason.trim().length > 0,
    );
  }

  function hasQuotaOrInterruptedPausedQueue(bridge) {
    const paused = getPausedQueuedMessages(bridge);
    return paused.some(
      (m) => m.pausedReason === "interrupted" || isQuotaErrorObject(m.pausedReason),
    );
  }

  async function resumePausedQueue(entry) {
    if (!entry || entry.key === NEW_KEY || entries.get(entry.key) !== entry) return false;
    const convId = entry.key;
    const hostKey = entry.hostId || "local";
    if (isHostQuotaExhausted(hostKey)) {
      entry.state = "waiting_quota";
      entry.resumeQueueAfterTurn = true;
      scheduleOneShotResetFallback(hostKey);
      notifyListeners();
      return false;
    }

    const mgr = managersByHost.get(hostKey) || managersByHost.get("local");
    const conv = mgr ? await readConversation(mgr, convId) : null;
    if (entries.get(convId) !== entry) return false;
    const bridge = findBridgeForKey(convId);
    if (isTurnInProgress(conv, bridge)) return false;

    const paused = getPausedQueuedMessages(bridge);
    const actions = bridge?.queuedMessageList?.actions;

    // 1. Interrupted-paused queued messages (works via composer queue actions)
    if (paused.some((m) => m.pausedReason === "interrupted")) {
      if (actions && typeof actions.resumeInterruptedSteers === "function") {
        try {
          await actions.resumeInterruptedSteers();
          return true;
        } catch {}
      }
    }

    // 2. Head paused queued message (e.g. paused by quota/replayAdmission error)
    const headPaused = paused[0] || null;
    if (
      headPaused &&
      (entry.resumeQueueAfterTurn ||
        headPaused.pausedReason === "interrupted" ||
        isQuotaErrorObject(headPaused.pausedReason)) &&
      actions &&
      typeof actions.start === "function" &&
      bridge?.queuedFollowUpSubmission
    ) {
      const scope = mgr?.scope || [...usageScopes][0] || null;
      try {
        await actions.start({
          scope,
          conversationId: convId,
          executionHostId: hostKey,
          messageId: headPaused.id,
          submission: bridge.queuedFollowUpSubmission,
        });
        return true;
      } catch (err) {
        if (isQuotaErrorObject(err)) {
          applyQuotaUpdate(hostKey, { exhausted: true, nextResetAtMs: null });
          entry.state = "waiting_quota";
          entry.resumeQueueAfterTurn = true;
          scheduleOneShotResetFallback(hostKey);
          notifyListeners();
        }
        return false;
      }
    }

    // 3. Background tab fallback (no mounted composer bridge): resume interrupted steers via RPC
    if (!bridge && entry.resumeQueueAfterTurn && mgr && typeof mgr.resumeInterruptedQueuedMessages === "function") {
      try {
        await mgr.resumeInterruptedQueuedMessages(convId);
        return true;
      } catch {}
    }

    if (paused.length === 0) {
      entry.resumeQueueAfterTurn = false;
    }
    return false;
  }

  function scheduleQueueResume(entry) {
    if (!entry || entry.key === NEW_KEY || entries.get(entry.key) !== entry) return;
    if (entry.queueResumeTimer != null) return;
    entry.queueResumeTimer = scheduleTimeout(() => {
      entry.queueResumeTimer = null;
      resumePausedQueue(entry);
    }, QUEUE_RESUME_DELAY_MS);
  }

  function clearResetFallbackIfIdle(hostId) {
    const key = hostId || "local";
    const hasWaiting = [...entries.values()].some(
      (e) => (e.hostId || "local") === key && e.state === "waiting_quota",
    );
    if (!hasWaiting) {
      const q = getQuotaState(key);
      if (q.resetFallbackTimer != null) {
        cancelTimeout(q.resetFallbackTimer);
        q.resetFallbackTimer = null;
      }
    }
  }

  function disarm(key) {
    const entry = entries.get(key);
    if (!entry) return false;
    clearEntryTimers(entry);
    entries.delete(key);
    clearResetFallbackIfIdle(entry.hostId);
    notifyListeners();
    return true;
  }

  function syncCountdownInterval() {
    const anyWaiting = [...entries.values()].some((e) => e.state === "waiting_quota");
    if (anyWaiting && countdownIntervalId == null) {
      countdownIntervalId = scheduleInterval(() => {
        const stillWaiting = [...entries.values()].some((e) => e.state === "waiting_quota");
        if (!stillWaiting) {
          cancelInterval(countdownIntervalId);
          countdownIntervalId = null;
          return;
        }
        for (const fn of listeners) {
          try { fn(); } catch {}
        }
      }, 1000);
    } else if (!anyWaiting && countdownIntervalId != null) {
      cancelInterval(countdownIntervalId);
      countdownIntervalId = null;
    }
  }

  function extractResetMsFromWhamWindow(winObj, nowMs) {
    if (!winObj || typeof winObj !== "object") return null;
    const fromAt = normalizeEpochMs(winObj.reset_at);
    if (fromAt) return fromAt;
    if (typeof winObj.reset_after_seconds === "number" && winObj.reset_after_seconds > 0) {
      return nowMs + Math.round(winObj.reset_after_seconds * 1000);
    }
    return null;
  }

  function parseWhamUsagePayload(payload) {
    if (!payload || typeof payload !== "object") return null;
    const nowMs = clockNow();
    const hasCredits = Boolean(payload.credits?.has_credits || payload.credits?.unlimited);
    const overageLimited = Boolean(
      payload.spend_control?.reached || payload.credits?.overage_limit_reached,
    );
    const rl = payload.rate_limit;
    const primaryLimited = Boolean(
      rl && (rl.allowed === false || rl.limit_reached === true),
    );
    const exhausted = overageLimited || (!hasCredits && primaryLimited);

    const resetCandidates = [];
    if (overageLimited) {
      const spendReset = normalizeEpochMs(payload.spend_control?.individual_limit?.reset_at);
      if (spendReset) resetCandidates.push(spendReset);
    }
    if (rl) {
      const p = extractResetMsFromWhamWindow(rl.primary_window, nowMs);
      const s = extractResetMsFromWhamWindow(rl.secondary_window, nowMs);
      if (p && (rl.primary_window?.used_percent == null || rl.primary_window.used_percent >= 100 || !rl.allowed)) {
        resetCandidates.push(p);
      }
      if (s && (rl.secondary_window?.used_percent == null || rl.secondary_window.used_percent >= 100)) {
        resetCandidates.push(s);
      }
      if (resetCandidates.length === 0) {
        if (p) resetCandidates.push(p);
        if (s) resetCandidates.push(s);
      }
    }
    if (resetCandidates.length === 0 && Array.isArray(payload.additional_rate_limits)) {
      for (const extra of payload.additional_rate_limits) {
        const erl = extra?.rate_limit;
        if (!erl || (erl.allowed !== false && erl.limit_reached !== true)) continue;
        const ep = extractResetMsFromWhamWindow(erl.primary_window, nowMs);
        const es = extractResetMsFromWhamWindow(erl.secondary_window, nowMs);
        if (ep) resetCandidates.push(ep);
        if (es) resetCandidates.push(es);
      }
    }
    // Choose the latest reset among exhausted windows (both primary and secondary must allow).
    const futureResets = resetCandidates.filter((ts) => ts > nowMs);
    const nextResetAtMs =
      futureResets.length > 0
        ? Math.max(...futureResets)
        : resetCandidates.length > 0
          ? Math.max(...resetCandidates)
          : null;

    return { exhausted, nextResetAtMs };
  }

  function parseRpcRateLimitsPayload(rateLimits) {
    if (!rateLimits || typeof rateLimits !== "object") return null;
    if ("rate_limit" in rateLimits) return parseWhamUsagePayload(rateLimits);
    const rl = rateLimits.rateLimits || rateLimits;
    if (!rl || typeof rl !== "object") return null;

    const hasCredits = Boolean(rl.credits?.hasCredits || rl.credits?.unlimited);
    const spendReached = Boolean(rl.spendControlReached);
    const windows = [rl.primary, rl.secondary].filter((w) => w && typeof w === "object");
    if (windows.length === 0 && !spendReached) return null;

    const exhaustedWindows = windows.filter(
      (w) => typeof w.usedPercent === "number" && w.usedPercent >= 100,
    );
    const exhausted = spendReached || (!hasCredits && exhaustedWindows.length > 0);
    const resets = (exhaustedWindows.length > 0 ? exhaustedWindows : windows)
      .map((w) => normalizeEpochMs(w.resetsAt))
      .filter(Boolean);
    if (spendReached) {
      const indReset = normalizeEpochMs(rl.individualLimit?.resetsAt);
      if (indReset) resets.push(indReset);
    }
    const nextResetAtMs = resets.length > 0 ? Math.max(...resets) : null;
    return { exhausted, nextResetAtMs };
  }

  function applyQuotaUpdate(hostId, parsed) {
    if (!parsed) return;
    const key = hostId || "local";
    const q = getQuotaState(key);
    q.exhausted = Boolean(parsed.exhausted);
    if (!q.exhausted) {
      q.composerQuotaBlocked = false;
      q.nextResetAtMs = null;
      q.resetFallbackFiredForMs = null;
      if (q.resetFallbackTimer != null) {
        cancelTimeout(q.resetFallbackTimer);
        q.resetFallbackTimer = null;
      }
    } else if (parsed.nextResetAtMs) {
      if (q.nextResetAtMs !== parsed.nextResetAtMs) {
        q.resetFallbackFiredForMs = null;
      }
      q.nextResetAtMs = parsed.nextResetAtMs;
    }
    q.updatedAtMs = clockNow();

    if (!q.exhausted) {
      evaluateWaitingEntries(key);
    } else {
      scheduleOneShotResetFallback(key);
    }
    notifyListeners();
  }

  function observeUsage(hostId, payload, scope) {
    if (scope && typeof scope === "object") {
      usageScopes.add(scope);
    }
    const parsed = parseWhamUsagePayload(payload);
    if (parsed) applyQuotaUpdate(hostId || "local", parsed);
  }

  function observeRateLimits(hostId, payload) {
    const parsed = parseRpcRateLimitsPayload(payload);
    if (parsed) applyQuotaUpdate(hostId || "local", parsed);
  }

  // Strictly passive: zero periodic polling loops. Only if the server provided an
  // explicit `reset_at` in the future and Codex's own push/query channel still has
  // not delivered a post-reset update by `reset_at + 4-9s`, trigger a single native
  // `rate-limit-status` cache invalidation once for that reset window.
  function scheduleOneShotResetFallback(hostId) {
    const key = hostId || "local";
    const hasWaiting = [...entries.values()].some(
      (e) => (e.hostId || "local") === key && e.state === "waiting_quota",
    );
    if (!hasWaiting) {
      clearResetFallbackIfIdle(key);
      return;
    }

    const q = getQuotaState(key);
    const resetAt = q.nextResetAtMs;
    if (!resetAt || q.resetFallbackFiredForMs === resetAt) {
      return;
    }

    const nowMs = clockNow();
    if (resetAt <= nowMs) {
      return;
    }

    if (q.resetFallbackTimer != null) {
      cancelTimeout(q.resetFallbackTimer);
      q.resetFallbackTimer = null;
    }

    const jitterMs =
      RESET_FALLBACK_MIN_JITTER_MS + Math.floor(randomFn() * RESET_FALLBACK_JITTER_SPAN_MS);
    const delayMs = Math.max(RESET_FALLBACK_MIN_JITTER_MS, resetAt - nowMs + jitterMs);

    q.resetFallbackTimer = scheduleTimeout(async () => {
      q.resetFallbackTimer = null;
      if (q.resetFallbackFiredForMs === resetAt) return;
      const stillWaiting = [...entries.values()].some(
        (e) => (e.hostId || "local") === key && e.state === "waiting_quota",
      );
      if (!stillWaiting || !isHostQuotaExhausted(key)) return;
      if (q.updatedAtMs >= resetAt) return;
      q.resetFallbackFiredForMs = resetAt;
      const triggerMs = clockNow();
      for (const scope of usageScopes) {
        try {
          if (scope?.queryClient?.invalidateQueries) {
            await scope.queryClient.invalidateQueries({ queryKey: ["rate-limit-status"] });
            syncCachedUsageFromScope(key, scope, triggerMs);
          }
        } catch {}
      }
    }, delayMs);
  }

  function isQuotaErrorObject(err) {
    if (!err) return false;
    if (isUsageLimitErrorInfo(err.codexErrorInfo) || isUsageLimitErrorInfo(err.errorInfo)) {
      return true;
    }
    const msg = String(err.message || err.content || err).toLowerCase();
    return (
      msg.includes("usagelimitexceeded") ||
      msg.includes("usage_limit_exceeded") ||
      msg.includes("usage limit") ||
      msg.includes("rate limit") ||
      msg.includes("429")
    );
  }

  function findNativeSubmitButton(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== "function") return null;
    const actionsContainers = rootEl.querySelectorAll('[class*="FooterActions-"], [class*="FooterControls-"]');
    const searchRoot = actionsContainers.length > 0 ? actionsContainers[actionsContainers.length - 1] : rootEl;
    const buttons = [...searchRoot.querySelectorAll("button")].filter(
      (b) => !b.hasAttribute("data-codex-auto-continue-toggle"),
    );
    if (buttons.length === 0) return null;
    return buttons[buttons.length - 1];
  }

  function tryNativeComposerSubmit(bridge) {
    if (!bridge) return false;
    if (typeof bridge.triggerSubmit === "function") {
      return Boolean(bridge.triggerSubmit());
    }
    const rootEl = bridge.rootEl;
    if (!rootEl || rootEl.isConnected === false) return false;
    if (bridge.isResponseInProgress) return false;
    if (isQuotaReasonString(bridge.disabledReasons)) return false;
    const btn = findNativeSubmitButton(rootEl);
    if (!btn || btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
    btn.click();
    return true;
  }

  function evaluateWaitingEntries(hostId) {
    const key = hostId || "local";
    if (isHostQuotaExhausted(key)) return;
    for (const entry of [...entries.values()]) {
      if ((entry.hostId || "local") !== key) continue;
      if (entry.state !== "waiting_quota") continue;
      dispatchEntry(entry);
    }
  }

  async function dispatchEntry(entry) {
    if (!entry || entries.get(entry.key) !== entry) return;
    if (entry.state === "dispatching") return;
    const hostKey = entry.hostId || "local";
    if (isHostQuotaExhausted(hostKey)) {
      entry.state = "waiting_quota";
      scheduleOneShotResetFallback(hostKey);
      notifyListeners();
      return;
    }

    const nowMs = clockNow();
    if (entry.lastDispatchAt && nowMs - entry.lastDispatchAt < DISPATCH_COOLDOWN_MS) {
      return;
    }

    clearEntryTimers(entry);
    entry.state = "dispatching";
    entry.lastDispatchAt = nowMs;
    notifyListeners();

    try {
      // Case 1: Brand-new unsent conversation (`__new__`)
      if (entry.key === NEW_KEY) {
        const bridge = findBridgeForKey(NEW_KEY);
        const trimmed = getDraftText(NEW_KEY);
        if (!trimmed) {
          // Stay armed in idle watching state; never send "continue" on a blank new chat.
          entry.state = "watching";
          entry.dispatchAttempts = 0;
          notifyListeners();
          return;
        }
        if (!bridge) {
          // User switched away from Home; keep waiting until mounted or disarmed.
          entry.state = "waiting_quota";
          notifyListeners();
          return;
        }
        const submitted = tryNativeComposerSubmit(bridge);
        if (submitted) {
          // Keep entry in "dispatching" briefly so conversationId transition migrates it.
          entry.submitRetryTimer = scheduleTimeout(() => {
            entry.submitRetryTimer = null;
            if (entries.get(NEW_KEY) === entry && entry.state === "dispatching") {
              entry.state = "watching";
              notifyListeners();
            }
          }, 15000);
          return;
        }
        // Native Send button may still be updating from React render; retry local DOM check briefly.
        // Reset lastDispatchAt because nothing was actually submitted yet.
        entry.lastDispatchAt = 0;
        entry.dispatchAttempts += 1;
        if (entry.dispatchAttempts <= 8) {
          entry.state = "waiting_quota";
          entry.submitRetryTimer = scheduleTimeout(() => {
            entry.submitRetryTimer = null;
            if (entries.get(NEW_KEY) === entry) dispatchEntry(entry);
          }, 500);
          notifyListeners();
          return;
        }
        // Still disabled after 4s; fall back passively to waiting for native unblock.
        entry.dispatchAttempts = 0;
        entry.state = "waiting_quota";
        scheduleOneShotResetFallback(hostKey);
        notifyListeners();
        return;
      }

      // Existing conversation
      const convId = entry.key;
      const mgr = managersByHost.get(hostKey) || managersByHost.get("local");
      if (!mgr) {
        entry.state = "waiting_quota";
        scheduleOneShotResetFallback(hostKey);
        notifyListeners();
        return;
      }

      const conv = await readConversation(mgr, convId);
      if (entries.get(convId) !== entry) return;
      const bridge = findBridgeForKey(convId);
      const goal = conv?.threadGoal || goalByThread.get(convId) || null;

      // Refresh mode from live conversation
      if (goal && goal.status === "budgetLimited") {
        // Persistent toggle: never bypass budget limit; settle cleanly to watching.
        entry.mode = "normal";
        entry.state = "watching";
        entry.hadQuotaError = false;
        entry.resumeQueueAfterTurn = false;
        notifyListeners();
        return;
      }
      if (goal && goal.status === "complete" && entry.mode === "goal") {
        // Goal finished before we dispatched -> settle cleanly to watching without sending "continue".
        entry.mode = "normal";
        entry.state = "watching";
        entry.hadQuotaError = false;
        entry.resumeQueueAfterTurn = false;
        notifyListeners();
        return;
      }
      if (goal && goal.status === "blocked") {
        // Compliance & safety: never auto-resume a Goal waiting for human approval/input.
        entry.mode = "goal";
        entry.state = "watching";
        notifyListeners();
        return;
      }

      const inGoalMode = Boolean(
        goal && goal.status && goal.status !== "complete" && goal.status !== "budgetLimited",
      );
      entry.mode = inGoalMode ? "goal" : "normal";

      if (isTurnInProgress(conv, bridge)) {
        entry.state = "watching";
        entry.hadTurnWhileArmed = true;
        entry.hadQuotaError = false;
        notifyListeners();
        return;
      }

      const trimmed = getDraftText(convId);
      const lastTurnQuotaErr =
        isLastTurnQuotaError(conv) || isBridgeLastTurnQuotaError(bridge);
      const hasPausedQueue = getPausedQueuedMessages(bridge).length > 0;

      if (inGoalMode) {
        if (trimmed.length > 0) {
          if (goal.status !== "active" && typeof mgr.setThreadGoalStatus === "function") {
            await mgr.setThreadGoalStatus(convId, {
              status: "active",
              __codexAutoContinueInternal: true,
            });
          }
          if (!tryNativeComposerSubmit(bridge)) {
            await mgr.sendFollowUpMessage(convId, { prompt: trimmed });
            entry.lastDraftText = "";
            clearComposerEditor(bridge);
          } else {
            entry.lastDraftText = "";
          }
          entry.state = "watching";
          entry.hadTurnWhileArmed = true;
          entry.hadQuotaError = false;
          entry.dispatchAttempts = 0;
          if (hasPausedQueue) entry.resumeQueueAfterTurn = true;
          notifyListeners();
          return;
        }

        // Goal mode with empty/whitespace composer: activate Goal first, then verify a turn starts.
        if (typeof mgr.setThreadGoalStatus === "function") {
          await mgr.setThreadGoalStatus(convId, {
            status: "active",
            __codexAutoContinueInternal: true,
          });
        }
        entry.state = "watching";
        entry.hadQuotaError = false;
        entry.dispatchAttempts = 0;
        if (hasPausedQueue) entry.resumeQueueAfterTurn = true;
        notifyListeners();

        // Handle upstream's native quirk where active Goal stays idle after quota pause:
        // wait 2.5s; if no turn started on its own, gently kick with "continue".
        entry.goalKickTimer = scheduleTimeout(async () => {
          entry.goalKickTimer = null;
          if (entries.get(convId) !== entry) return;
          if (entry.state !== "watching") return;
          if (isHostQuotaExhausted(hostKey)) return;
          const liveConv = await readConversation(mgr, convId);
          if (entries.get(convId) !== entry) return;
          if (entry.state !== "watching") return;
          if (isHostQuotaExhausted(hostKey)) return;
          const liveBridge = findBridgeForKey(convId);
          const liveGoal = liveConv?.threadGoal || goalByThread.get(convId) || null;
          if (!liveGoal || liveGoal.status !== "active") return;
          if (isTurnInProgress(liveConv, liveBridge)) return;
          try {
            await mgr.sendFollowUpMessage(convId, { prompt: "continue" });
            entry.hadTurnWhileArmed = true;
          } catch (err) {
            if (isQuotaErrorObject(err)) {
              applyQuotaUpdate(hostKey, { exhausted: true, nextResetAtMs: null });
              entry.state = "waiting_quota";
              entry.hadQuotaError = true;
              scheduleOneShotResetFallback(hostKey);
              notifyListeners();
            }
          }
        }, GOAL_KICK_DELAY_MS);
        return;
      }

      // Non-Goal mode
      if (trimmed.length > 0) {
        if (!tryNativeComposerSubmit(bridge)) {
          await mgr.sendFollowUpMessage(convId, { prompt: trimmed });
          entry.lastDraftText = "";
          clearComposerEditor(bridge);
        } else {
          entry.lastDraftText = "";
        }
        if (hasPausedQueue || entry.hadQuotaError || lastTurnQuotaErr) {
          entry.resumeQueueAfterTurn = true;
        }
      } else if (!entry.hadQuotaError && !lastTurnQuotaErr && hasQuotaOrInterruptedPausedQueue(bridge)) {
        // No interrupted active turn, only paused queued messages -> resume the queue directly.
        entry.resumeQueueAfterTurn = true;
        entry.state = "watching";
        entry.dispatchAttempts = 0;
        notifyListeners();
        await resumePausedQueue(entry);
        return;
      } else {
        await mgr.sendFollowUpMessage(convId, { prompt: "continue" });
        // After finishing the interrupted turn, drain any paused queued messages automatically.
        if (hasPausedQueue || entry.hadQuotaError || lastTurnQuotaErr) {
          entry.resumeQueueAfterTurn = true;
        }
      }
      entry.state = "watching";
      entry.hadTurnWhileArmed = true;
      entry.hadQuotaError = false;
      entry.dispatchAttempts = 0;
      notifyListeners();
    } catch (err) {
      if (entries.get(entry.key) !== entry) return;
      if (isQuotaErrorObject(err)) {
        applyQuotaUpdate(hostKey, { exhausted: true, nextResetAtMs: null });
        entry.state = "waiting_quota";
        entry.hadQuotaError = true;
        scheduleOneShotResetFallback(hostKey);
        notifyListeners();
      } else {
        // Non-quota failure -> settle cleanly back to watching instead of polling.
        clearEntryTimers(entry);
        entry.state = "watching";
        entry.hadQuotaError = false;
        entry.resumeQueueAfterTurn = false;
        notifyListeners();
      }
    }
  }

  async function hydrateArmedEntry(entry) {
    if (!entry || entry.key === NEW_KEY || entries.get(entry.key) !== entry) return;
    const convId = entry.key;
    const hostKey = entry.hostId || "local";
    const mgr = managersByHost.get(hostKey) || managersByHost.get("local");

    const qBefore = getQuotaState(hostKey);
    if (qBefore.updatedAtMs === 0) {
      syncCachedUsageForHost(hostKey);
    }

    const conv = mgr ? await readConversation(mgr, convId) : null;
    if (entries.get(convId) !== entry) return;
    entry.hydratedOnce = true;
    if (entry.state === "dispatching") return;

    const bridge = findBridgeForKey(convId);
    const goal = conv?.threadGoal || goalByThread.get(convId) || null;

    if (goal && goal.status === "budgetLimited") {
      entry.mode = "normal";
      clearEntryTimers(entry);
      entry.state = "watching";
      notifyListeners();
      return;
    }
    if (goal && goal.status === "blocked") {
      entry.mode = "goal";
      clearEntryTimers(entry);
      entry.state = "watching";
      notifyListeners();
      return;
    }

    const inGoalMode = Boolean(
      goal && goal.status && goal.status !== "complete" && goal.status !== "budgetLimited",
    );
    entry.mode = inGoalMode ? "goal" : "normal";

    const running = isTurnInProgress(conv, bridge);
    if (running) {
      entry.hadTurnWhileArmed = true;
      if (entry.state === "waiting_quota" && !entry.hadQuotaError && !isHostQuotaExhausted(hostKey)) {
        clearEntryTimers(entry);
        entry.state = "watching";
      }
      notifyListeners();
      return;
    }

    const lastTurnQuotaErr =
      isLastTurnQuotaError(conv) || isBridgeLastTurnQuotaError(bridge);
    const pausedQueue = hasQuotaOrInterruptedPausedQueue(bridge);
    const quotaOut =
      isHostQuotaExhausted(hostKey) ||
      Boolean(bridge && isQuotaReasonString(bridge.disabledReasons));

    if (inGoalMode) {
      if (goal.status === "usageLimited") {
        entry.hadQuotaError = true;
        entry.state = "waiting_quota";
        if (quotaOut) {
          if (entry.immediateResumeTimer != null) {
            cancelTimeout(entry.immediateResumeTimer);
            entry.immediateResumeTimer = null;
          }
          scheduleOneShotResetFallback(hostKey);
        } else if (entry.immediateResumeTimer == null) {
          entry.immediateResumeTimer = scheduleTimeout(() => {
            entry.immediateResumeTimer = null;
            dispatchEntry(entry);
          }, IMMEDIATE_RESUME_DELAY_MS);
        }
      } else if (goal.status === "paused" || goal.status === "active") {
        if (quotaOut) {
          entry.hadQuotaError = true;
          entry.state = "waiting_quota";
          if (entry.immediateResumeTimer != null) {
            cancelTimeout(entry.immediateResumeTimer);
            entry.immediateResumeTimer = null;
          }
          scheduleOneShotResetFallback(hostKey);
        } else if (lastTurnQuotaErr) {
          entry.hadQuotaError = true;
          entry.state = "waiting_quota";
          if (entry.immediateResumeTimer == null) {
            entry.immediateResumeTimer = scheduleTimeout(() => {
              entry.immediateResumeTimer = null;
              dispatchEntry(entry);
            }, IMMEDIATE_RESUME_DELAY_MS);
          }
        }
      }
      notifyListeners();
      return;
    }

    // Non-Goal mode (explicit manual Off -> On)
    if (quotaOut) {
      entry.state = "waiting_quota";
      if (lastTurnQuotaErr) entry.hadQuotaError = true;
      if (pausedQueue) entry.resumeQueueAfterTurn = true;
      if (entry.immediateResumeTimer != null) {
        cancelTimeout(entry.immediateResumeTimer);
        entry.immediateResumeTimer = null;
      }
      scheduleOneShotResetFallback(hostKey);
    } else if (lastTurnQuotaErr || pausedQueue) {
      if (lastTurnQuotaErr) entry.hadQuotaError = true;
      if (pausedQueue) entry.resumeQueueAfterTurn = true;
      entry.state = "waiting_quota";
      if (entry.immediateResumeTimer == null) {
        entry.immediateResumeTimer = scheduleTimeout(() => {
          entry.immediateResumeTimer = null;
          dispatchEntry(entry);
        }, IMMEDIATE_RESUME_DELAY_MS);
      }
    }
    notifyListeners();
  }

  function arm(conversationId, hostId) {
    const key = conversationId || NEW_KEY;
    const hostKey = hostId || "local";
    const mgr = managersByHost.get(hostKey) || managersByHost.get("local");
    if (getQuotaState(hostKey).updatedAtMs === 0) {
      syncCachedUsageForHost(hostKey);
    }
    const conv = key !== NEW_KEY ? getSyncConversation(mgr, key) : null;
    const bridge = findBridgeForKey(key);
    const goal = conv?.threadGoal || (key !== NEW_KEY ? goalByThread.get(key) || null : null);
    const inGoalMode = Boolean(
      goal && goal.status && goal.status !== "complete" && goal.status !== "budgetLimited",
    );
    const running = isTurnInProgress(conv, bridge);
    const quotaOut =
      isHostQuotaExhausted(hostKey) ||
      Boolean(bridge && isQuotaReasonString(bridge.disabledReasons));
    const syncLastTurnQuotaErr =
      isLastTurnQuotaError(conv) || isBridgeLastTurnQuotaError(bridge);
    const syncPausedQueue = hasQuotaOrInterruptedPausedQueue(bridge);
    const draft = bridge ? readBridgeText(bridge).trim() : "";
    const needsAsyncHydration = key !== NEW_KEY && (Boolean(mgr && mgr.isRpc) || conv == null);

    const entry = {
      key,
      hostId: hostKey,
      state: "watching",
      mode: inGoalMode ? "goal" : "normal",
      armedAt: clockNow(),
      hydratedOnce: !needsAsyncHydration,
      hadTurnWhileArmed: running,
      hadQuotaError: false,
      resumeQueueAfterTurn: false,
      lastDraftText: draft,
      dispatchAttempts: 0,
      lastDispatchAt: 0,
      goalKickTimer: null,
      immediateResumeTimer: null,
      submitRetryTimer: null,
      queueResumeTimer: null,
    };

    entries.set(key, entry);

    if (key === NEW_KEY) {
      if (quotaOut) {
        entry.state = "waiting_quota";
        scheduleOneShotResetFallback(hostKey);
      }
      notifyListeners();
      return entry;
    }

    if (inGoalMode) {
      if (goal.status === "usageLimited") {
        entry.hadQuotaError = true;
        entry.state = "waiting_quota";
        if (quotaOut) {
          scheduleOneShotResetFallback(hostKey);
        } else if (!needsAsyncHydration) {
          entry.immediateResumeTimer = scheduleTimeout(() => {
            entry.immediateResumeTimer = null;
            dispatchEntry(entry);
          }, IMMEDIATE_RESUME_DELAY_MS);
        }
      } else if ((goal.status === "paused" || goal.status === "active") && !running) {
        if (quotaOut) {
          entry.hadQuotaError = true;
          entry.state = "waiting_quota";
          scheduleOneShotResetFallback(hostKey);
        } else if (syncLastTurnQuotaErr) {
          entry.hadQuotaError = true;
          entry.state = "waiting_quota";
          if (!needsAsyncHydration) {
            entry.immediateResumeTimer = scheduleTimeout(() => {
              entry.immediateResumeTimer = null;
              dispatchEntry(entry);
            }, IMMEDIATE_RESUME_DELAY_MS);
          }
        }
      }
      notifyListeners();
      if (needsAsyncHydration) hydrateArmedEntry(entry);
      return entry;
    }

    // Non-Goal mode (explicit manual Off -> On)
    if (!running) {
      if (quotaOut) {
        entry.state = "waiting_quota";
        if (syncLastTurnQuotaErr) entry.hadQuotaError = true;
        if (syncPausedQueue) entry.resumeQueueAfterTurn = true;
        scheduleOneShotResetFallback(hostKey);
      } else if (syncLastTurnQuotaErr || syncPausedQueue) {
        if (syncLastTurnQuotaErr) entry.hadQuotaError = true;
        if (syncPausedQueue) entry.resumeQueueAfterTurn = true;
        entry.state = "waiting_quota";
        if (!needsAsyncHydration) {
          entry.immediateResumeTimer = scheduleTimeout(() => {
            entry.immediateResumeTimer = null;
            dispatchEntry(entry);
          }, IMMEDIATE_RESUME_DELAY_MS);
        }
      }
    }
    notifyListeners();
    if (needsAsyncHydration) hydrateArmedEntry(entry);
    return entry;
  }

  function toggle(conversationId, hostId) {
    const key = conversationId || NEW_KEY;
    if (entries.has(key)) {
      disarm(key);
      return false;
    }
    arm(conversationId, hostId);
    return true;
  }

  function migrateNewEntryTo(newConversationId) {
    if (!newConversationId) return;
    const newEntry = entries.get(NEW_KEY);
    if (!newEntry) return;
    if (entries.has(newConversationId)) {
      disarm(NEW_KEY);
      return;
    }
    clearEntryTimers(newEntry);
    entries.delete(NEW_KEY);
    newEntry.key = newConversationId;
    newEntry.state = "watching";
    newEntry.hadTurnWhileArmed = true;
    newEntry.hadQuotaError = false;
    newEntry.lastDraftText = "";
    newEntry.dispatchAttempts = 0;
    entries.set(newConversationId, newEntry);
    notifyListeners();
  }

  function onUserStop(conversationId) {
    if (!conversationId) return;
    recentUserStop.set(conversationId, clockNow());
    disarm(conversationId);
  }

  function onUserPauseGoal(conversationId) {
    if (!conversationId) return;
    recentUserPause.set(conversationId, clockNow());
    disarm(conversationId);
  }

  function onGoalCleared(conversationId) {
    if (!conversationId) return;
    goalByThread.delete(conversationId);
    const entry = entries.get(conversationId);
    if (!entry) return;
    // Persistent toggle: cancel Goal wait and return cleanly to green watching state.
    clearEntryTimers(entry);
    entry.mode = "normal";
    entry.state = "watching";
    entry.hadQuotaError = false;
    entry.resumeQueueAfterTurn = false;
    clearResetFallbackIfIdle(entry.hostId);
    notifyListeners();
  }

  function finishTurnCompleted(hostKey, threadId, params, entry, conv) {
    if (entries.get(threadId) !== entry) return;
    if (isRecent(recentUserStop, threadId)) {
      disarm(threadId);
      return;
    }

    const goal = conv?.threadGoal || goalByThread.get(threadId) || null;
    const inGoalMode = Boolean(
      goal && goal.status && goal.status !== "complete" && goal.status !== "budgetLimited",
    );
    entry.mode = inGoalMode ? "goal" : "normal";

    const turn = params.turn || {};
    const status = turn.status;
    const isQuotaFailure =
      entry.hadQuotaError ||
      isUsageLimitErrorInfo(turn.error?.codexErrorInfo) ||
      hasQuotaErrorItem(turn);
    const bridge = findBridgeForKey(threadId);
    const hasPausedQueue = getPausedQueuedMessages(bridge).length > 0;

    if (inGoalMode) {
      if (isQuotaFailure || isHostQuotaExhausted(hostKey) || goal.status === "usageLimited") {
        clearEntryTimers(entry);
        entry.hadQuotaError = true;
        entry.state = "waiting_quota";
        const q = getQuotaState(hostKey);
        q.exhausted = true;
        q.updatedAtMs = clockNow();
        scheduleOneShotResetFallback(hostKey);
        notifyListeners();
        return;
      }
      if (status === "completed") {
        entry.state = "watching";
        entry.hadQuotaError = false;
        notifyListeners();
        return;
      }
      if (status === "failed" && !isQuotaFailure) {
        clearEntryTimers(entry);
        entry.state = "watching";
        entry.hadQuotaError = false;
        entry.resumeQueueAfterTurn = false;
        notifyListeners();
        return;
      }
      return;
    }

    // Non-Goal mode
    if (isQuotaFailure) {
      clearEntryTimers(entry);
      entry.hadQuotaError = true;
      entry.state = "waiting_quota";
      const q = getQuotaState(hostKey);
      q.exhausted = true;
      q.updatedAtMs = clockNow();
      scheduleOneShotResetFallback(hostKey);
      notifyListeners();
      return;
    }
    if (status === "completed") {
      // Persistent toggle: stay armed in idle watching state without sending "continue".
      // If queued messages were paused by a prior quota interruption, drain them cleanly.
      clearEntryTimers(entry);
      entry.state = "watching";
      entry.hadTurnWhileArmed = false;
      entry.hadQuotaError = false;
      clearResetFallbackIfIdle(hostKey);
      if (entry.resumeQueueAfterTurn || hasPausedQueue) {
        scheduleQueueResume(entry);
      }
      notifyListeners();
      return;
    }
    if (status === "interrupted") {
      if (isHostQuotaExhausted(hostKey) && !isRecent(recentUserStop, threadId)) {
        clearEntryTimers(entry);
        entry.hadQuotaError = true;
        entry.state = "waiting_quota";
        scheduleOneShotResetFallback(hostKey);
        notifyListeners();
      } else {
        // Non-quota interruption without user-stop -> return cleanly to watching.
        clearEntryTimers(entry);
        entry.state = "watching";
        entry.hadQuotaError = false;
        entry.resumeQueueAfterTurn = false;
        notifyListeners();
      }
      return;
    }
    if (status === "failed") {
      // Non-quota failure -> stay watching without auto-sending "continue".
      clearEntryTimers(entry);
      entry.state = "watching";
      entry.hadQuotaError = false;
      entry.resumeQueueAfterTurn = false;
      notifyListeners();
    }
  }

  function finishGoalPaused(hostKey, threadId, entry, conv) {
    if (entries.get(threadId) !== entry) return;
    if (isRecent(recentUserPause, threadId) || isRecent(recentUserStop, threadId)) {
      disarm(threadId);
      return;
    }
    const bridge = findBridgeForKey(threadId);
    if (
      entry.hadQuotaError ||
      isHostQuotaExhausted(hostKey) ||
      isLastTurnQuotaError(conv) ||
      isBridgeLastTurnQuotaError(bridge)
    ) {
      clearEntryTimers(entry);
      entry.hadQuotaError = true;
      entry.state = "waiting_quota";
      scheduleOneShotResetFallback(hostKey);
      notifyListeners();
    } else {
      // Non-quota pause (e.g., manual pause from another view/client) -> disarm.
      disarm(threadId);
    }
  }

  function onNotification(hostId, notif) {
    if (!notif || typeof notif !== "object") return;
    const hostKey = hostId || "local";
    const method = notif.method;
    const params = notif.params || {};

    if (method === "account/rateLimits/updated") {
      observeRateLimits(hostKey, params.rateLimits || params);
      return;
    }

    const threadId = params.threadId;
    if (!threadId) return;

    if (method === "turn/started") {
      const newEntry = entries.get(NEW_KEY);
      if (newEntry) {
        const shouldMigrate =
          newEntry.state === "dispatching" ||
          (newEntry.state === "watching" && findBridgeForKey(threadId) != null);
        if (shouldMigrate) {
          migrateNewEntryTo(threadId);
        }
      }
      const entry = entries.get(threadId);
      if (!entry) return;
      clearEntryTimers(entry);
      entry.state = "watching";
      entry.hadTurnWhileArmed = true;
      entry.hadQuotaError = false;
      entry.dispatchAttempts = 0;
      notifyListeners();
      return;
    }

    if (method === "error") {
      const errObj = params.error || {};
      const willRetry = Boolean(params.willRetry);
      if (isUsageLimitErrorInfo(errObj.codexErrorInfo) && !willRetry) {
        const q = getQuotaState(hostKey);
        q.exhausted = true;
        q.updatedAtMs = clockNow();
        const entry = entries.get(threadId);
        if (entry) {
          clearEntryTimers(entry);
          entry.hadQuotaError = true;
          entry.state = "waiting_quota";
          scheduleOneShotResetFallback(hostKey);
          notifyListeners();
        }
        return;
      }
      if (!willRetry && errObj.codexErrorInfo === "misalignmentPolicyViolation") {
        disarm(threadId);
      }
      return;
    }

    if (method === "turn/completed") {
      const entry = entries.get(threadId);
      if (!entry) return;
      if (isRecent(recentUserStop, threadId)) {
        disarm(threadId);
        return;
      }
      const mgr = managersByHost.get(hostKey) || managersByHost.get("local");
      if (mgr && mgr.isRpc) {
        readConversation(mgr, threadId).then((conv) => {
          finishTurnCompleted(hostKey, threadId, params, entry, conv);
        });
      } else {
        const conv = getSyncConversation(mgr, threadId);
        finishTurnCompleted(hostKey, threadId, params, entry, conv);
      }
      return;
    }

    if (method === "thread/goal/updated") {
      const goal = params.goal;
      if (goal && typeof goal === "object") {
        goalByThread.set(threadId, goal);
      } else {
        goalByThread.delete(threadId);
      }
      const entry = entries.get(threadId);
      if (!entry) return;
      if (!goal || goal.status === "complete" || goal.status === "budgetLimited") {
        // Persistent toggle: keep armed in idle watching state after Goal finishes.
        clearEntryTimers(entry);
        entry.mode = "normal";
        entry.state = "watching";
        entry.hadQuotaError = false;
        entry.resumeQueueAfterTurn = false;
        clearResetFallbackIfIdle(hostKey);
        notifyListeners();
        return;
      }
      entry.mode = "goal";
      if (goal.status === "blocked") {
        clearEntryTimers(entry);
        entry.state = "watching";
        notifyListeners();
        return;
      }
      if (goal.status === "usageLimited") {
        clearEntryTimers(entry);
        entry.hadQuotaError = true;
        entry.state = "waiting_quota";
        const q = getQuotaState(hostKey);
        q.exhausted = true;
        q.updatedAtMs = clockNow();
        scheduleOneShotResetFallback(hostKey);
        notifyListeners();
        return;
      }
      if (goal.status === "paused") {
        if (isRecent(recentUserPause, threadId) || isRecent(recentUserStop, threadId)) {
          disarm(threadId);
          return;
        }
        const mgr = managersByHost.get(hostKey) || managersByHost.get("local");
        if (mgr && mgr.isRpc) {
          readConversation(mgr, threadId).then((conv) => {
            finishGoalPaused(hostKey, threadId, entry, conv);
          });
        } else {
          const conv = getSyncConversation(mgr, threadId);
          finishGoalPaused(hostKey, threadId, entry, conv);
        }
        return;
      }
      if (goal.status === "active" && entry.state !== "waiting_quota") {
        entry.state = "watching";
        notifyListeners();
      }
      return;
    }

    if (method === "thread/goal/cleared") {
      onGoalCleared(threadId);
    }
  }

  function registerRpcClient(hostId, rpc, scope) {
    if (!rpc || (typeof rpc !== "object" && typeof rpc !== "function")) return () => {};
    const hostKey = hostId || "local";
    if (scope && typeof scope === "object") {
      usageScopes.add(scope);
      syncCachedUsageFromScope(hostKey, scope);
    }

    let active = true;
    let subPromise = null;
    let subStub = null;

    const adapter = {
      isRpc: true,
      hostId: hostKey,
      rpc,
      scope: scope || null,
      getConversation: (convId) => callRpc(rpc, "getConversation", convId),
      getThreadExecutionState: (convId) => callRpc(rpc, "getThreadExecutionState", convId),
      sendFollowUpMessage: (convId, opts) => callRpc(rpc, "sendFollowUpMessage", convId, opts),
      setThreadGoalStatus: (convId, opts) => {
        if (opts && opts.__codexAutoContinueInternal) {
          const clean = { ...opts };
          delete clean.__codexAutoContinueInternal;
          return callRpc(rpc, "setThreadGoalStatus", convId, clean);
        }
        return callRpc(rpc, "setThreadGoalStatus", convId, opts);
      },
      resumeInterruptedQueuedMessages: async (convId) => {
        const tc = await callRpc(rpc, "getTurnCoordinator");
        if (!tc) return undefined;
        try {
          return await callRpc(tc, "resumeInterruptedQueuedMessages", convId);
        } finally {
          disposeRpcHandle(tc);
        }
      },
    };

    managersByHost.set(hostKey, adapter);

    const cleanupSub = () => {
      if (!active) return;
      active = false;
      disposeRpcHandle(subPromise);
      disposeRpcHandle(subStub);
      subPromise = null;
      subStub = null;
    };

    if (typeof rpc.subscribe === "function") {
      try {
        subPromise = rpc.subscribe({
          type: "notification",
          key: { hostId: hostKey },
          methods: [
            "turn/started",
            "turn/completed",
            "error",
            "thread/goal/updated",
            "thread/goal/cleared",
            "account/rateLimits/updated",
          ],
          listener: (notif) => {
            if (active) onNotification(hostKey, notif);
          },
        });
        if (subPromise && typeof subPromise.onRpcBroken === "function") {
          subPromise.onRpcBroken(cleanupSub);
        }
        if (subPromise && typeof subPromise.then === "function") {
          subPromise.then(
            (sub) => {
              if (!active) {
                disposeRpcHandle(sub);
                return;
              }
              subStub = sub;
              if (sub && typeof sub.onRpcBroken === "function") {
                sub.onRpcBroken(cleanupSub);
              }
            },
            () => cleanupSub(),
          );
        }
      } catch {
        cleanupSub();
      }
    }

    // Re-hydrate only entries armed before RPC finished connecting (never re-trigger settled idle toggles).
    let shouldEvaluateWaiting = false;
    for (const entry of [...entries.values()]) {
      if ((entry.hostId || "local") === hostKey && entry.key !== NEW_KEY) {
        if (entry.state === "waiting_quota" && !isHostQuotaExhausted(hostKey)) {
          shouldEvaluateWaiting = true;
        } else if (entry.state === "watching" && !entry.hydratedOnce) {
          hydrateArmedEntry(entry);
        }
      }
    }
    if (shouldEvaluateWaiting) {
      evaluateWaitingEntries(hostKey);
    }

    return () => {
      cleanupSub();
      if (managersByHost.get(hostKey) === adapter) {
        managersByHost.delete(hostKey);
      }
    };
  }

  function registerManager(mgr) {
    if (!mgr || typeof mgr !== "object") return;
    const hostKey = mgr.hostId || (typeof mgr.getHostId === "function" ? mgr.getHostId() : "local") || "local";
    managersByHost.set(hostKey, mgr);
    if (wrappedManagers.has(mgr)) return;
    wrappedManagers.add(mgr);

    if (typeof mgr.addNotificationCallback === "function") {
      mgr.addNotificationCallback(
        [
          "turn/started",
          "turn/completed",
          "error",
          "thread/goal/updated",
          "thread/goal/cleared",
          "account/rateLimits/updated",
        ],
        (notif) => onNotification(hostKey, notif),
      );
    }

    if (typeof mgr.setThreadGoalStatus === "function") {
      const origSetGoal = mgr.setThreadGoalStatus.bind(mgr);
      mgr.setThreadGoalStatus = function (conversationId, options, ...rest) {
        const isInternal = Boolean(options && options.__codexAutoContinueInternal);
        if (!isInternal && options && options.status === "paused") {
          onUserPauseGoal(conversationId);
        }
        if (isInternal && options) {
          const clean = { ...options };
          delete clean.__codexAutoContinueInternal;
          return origSetGoal(conversationId, clean, ...rest);
        }
        return origSetGoal(conversationId, options, ...rest);
      };
    }

    if (typeof mgr.clearThreadGoal === "function") {
      const origClearGoal = mgr.clearThreadGoal.bind(mgr);
      mgr.clearThreadGoal = function (conversationId, ...rest) {
        onGoalCleared(conversationId);
        return origClearGoal(conversationId, ...rest);
      };
    }

    if (typeof mgr.interruptConversation === "function") {
      const origInterrupt = mgr.interruptConversation.bind(mgr);
      mgr.interruptConversation = function (conversationId, reason, ...rest) {
        if (reason === "user-stop") {
          onUserStop(conversationId);
        }
        return origInterrupt(conversationId, reason, ...rest);
      };
    }
  }

  function syncComposerSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    const rootEl = snapshot.rootEl;
    if (!rootEl) return;

    const prev = bridgesByRoot.get(rootEl);
    const prevConvId = prev ? (prev.conversationId || null) : undefined;
    const nextConvId = snapshot.conversationId || null;
    const stored = { ...snapshot, conversationId: nextConvId };
    bridgesByRoot.set(rootEl, stored);

    if (prevConvId === null && nextConvId && entries.has(NEW_KEY)) {
      migrateNewEntryTo(nextConvId);
    }

    const key = nextConvId || NEW_KEY;
    const entry = entries.get(key);
    if (entry) {
      const draft = readBridgeText(snapshot).trim();
      entry.lastDraftText = draft;
      // If user returned to a conversation that still has paused queued messages pending drain
      // after a quota-resumed turn finished, resume them once idle & quota is available.
      if (
        entry.resumeQueueAfterTurn &&
        entry.state === "watching" &&
        !stored.isResponseInProgress &&
        !isHostQuotaExhausted(snapshot.hostId || "local") &&
        getPausedQueuedMessages(stored).length > 0 &&
        entry.queueResumeTimer == null
      ) {
        scheduleQueueResume(entry);
      }
    }

    const hostKey = snapshot.hostId || "local";
    const q = getQuotaState(hostKey);
    const prevBlocked = prev ? isQuotaReasonString(prev.disabledReasons) : false;
    const blocked = isQuotaReasonString(snapshot.disabledReasons);
    const sameConversation = prev !== undefined && prevConvId === nextConvId;

    let anyComposerBlocked = false;
    for (const [el, b] of bridgesByRoot) {
      if (el && el.isConnected === false) continue;
      if ((b.hostId || "local") === hostKey && isQuotaReasonString(b.disabledReasons)) {
        anyComposerBlocked = true;
        break;
      }
    }
    q.composerQuotaBlocked = anyComposerBlocked;
    if (blocked) {
      q.exhausted = true;
      q.updatedAtMs = clockNow();
    } else if (sameConversation && prevBlocked && !blocked && !anyComposerBlocked) {
      // Only treat composer unblock as host quota recovery when the SAME conversation
      // transitioned from quota-blocked to unblocked (avoiding cross-contamination
      // when switching from an OpenAI thread to a custom-provider thread).
      q.exhausted = false;
      q.updatedAtMs = clockNow();
      evaluateWaitingEntries(hostKey);
    }
    notifyListeners();
  }

  function getStatus(conversationId) {
    const key = conversationId || NEW_KEY;
    const entry = entries.get(key);
    if (!entry) return { armed: false, state: "idle", mode: "normal", nextResetAtMs: null, remainingSec: null };
    const q = getQuotaState(entry.hostId);
    const remainingSec =
      entry.state === "waiting_quota" && q.nextResetAtMs
        ? Math.max(0, Math.ceil((q.nextResetAtMs - clockNow()) / 1000))
        : null;
    return {
      armed: true,
      state: entry.state,
      mode: entry.mode,
      nextResetAtMs: q.nextResetAtMs,
      remainingSec,
    };
  }

  return {
    NEW_KEY,
    arm,
    disarm,
    toggle,
    getStatus,
    registerManager,
    registerRpcClient,
    observeUsage,
    observeRateLimits,
    syncComposerSnapshot,
    readBridgeText,
    onNotification,
    onUserStop,
    onUserPauseGoal,
    onGoalCleared,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    _entries: entries,
    _quotaByHost: quotaByHost,
    _bridgesByRoot: bridgesByRoot,
  };
}

function attachAutoContinueDom(controller) {
  if (typeof document === "undefined" || typeof window === "undefined") return;

  const STYLE_ID = "codex-auto-continue-style";
  const BTN_ATTR = "data-codex-auto-continue-toggle";
  const mountedButtons = new Map(); // rootEl -> { btn, labelEl, observer }
  const rootsByScope = new WeakMap(); // scopeKey object -> rootEl
  const renderInfoByScope = new WeakMap(); // scopeKey object -> latest renderInfo
  let pendingSync = false;

  function getLocaleKind() {
    const lang = (document.documentElement?.lang || navigator.language || "").toLowerCase();
    if (!lang.startsWith("zh")) return "en";
    if (lang.includes("hant") || lang.includes("tw") || lang.includes("hk") || lang.includes("mo")) {
      return "zh-hant";
    }
    return "zh-hans";
  }

  function formatRemaining(sec) {
    if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return "";
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n) => (n < 10 ? "0" + n : String(n));
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function formatClockTime(ms) {
    try {
      return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch {
      return "";
    }
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = [
      `[${BTN_ATTR}]{display:inline-flex;align-items:center;gap:4px;height:28px;min-width:28px;padding:0 7px;margin-right:4px;border-radius:9999px;border:1px solid transparent;background:transparent;color:var(--text-secondary,currentColor);opacity:.78;font-size:12px;line-height:1;font-weight:500;cursor:pointer;white-space:nowrap;user-select:none;transition:background-color .15s ease,color .15s ease,border-color .15s ease,opacity .15s ease;flex-shrink:0;}`,
      `[${BTN_ATTR}]:hover{opacity:1;background:color-mix(in srgb,currentColor 10%,transparent);}`,
      `[${BTN_ATTR}][data-state="watching"]{opacity:1;color:var(--accent-color,#10a37f);background:color-mix(in srgb,var(--accent-color,#10a37f) 14%,transparent);border-color:color-mix(in srgb,var(--accent-color,#10a37f) 32%,transparent);}`,
      `[${BTN_ATTR}][data-state="waiting_quota"]{opacity:1;color:var(--warning-color,#d97706);background:color-mix(in srgb,var(--warning-color,#d97706) 15%,transparent);border-color:color-mix(in srgb,var(--warning-color,#d97706) 38%,transparent);}`,
      `[${BTN_ATTR}][data-state="dispatching"]{opacity:1;color:var(--accent-color,#10a37f);background:color-mix(in srgb,var(--accent-color,#10a37f) 18%,transparent);border-color:color-mix(in srgb,var(--accent-color,#10a37f) 40%,transparent);}`,
      `[${BTN_ATTR}] svg{width:14px;height:14px;flex-shrink:0;}`,
      `[${BTN_ATTR}] .codex-ac-label:empty{display:none;}`,
    ].join("");
    (document.head || document.documentElement).appendChild(style);
  }

  function createButton(rootEl) {
    ensureStyle();
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute(BTN_ATTR, "1");
    btn.setAttribute("data-state", "idle");
    btn.innerHTML =
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6"/><path d="M13.5 2.5v2.75h-2.75"/><path d="M6.8 5.8v2.6l1.8 1.1"/>' +
      "</svg><span class=\"codex-ac-label\"></span>";
    const labelEl = btn.querySelector(".codex-ac-label");

    btn.addEventListener("mousedown", (e) => {
      // Keep ProseMirror focus intact when toggling
      e.preventDefault();
    });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const bridge = controller._bridgesByRoot.get(rootEl);
      if (!bridge) return;
      controller.toggle(bridge.conversationId || null, bridge.hostId || "local");
      renderButton(rootEl);
    });

    return { btn, labelEl };
  }

  function findMountSpot(rootEl) {
    const actionsList = rootEl.querySelectorAll('[class*="FooterActions-"]');
    if (actionsList.length > 0) {
      const actions = actionsList[actionsList.length - 1];
      const primaryWrapper = actions.lastElementChild;
      if (primaryWrapper && primaryWrapper.getAttribute(BTN_ATTR) !== "1") {
        return { parent: actions, before: primaryWrapper };
      }
      return { parent: actions, before: null };
    }
    const controlsList = rootEl.querySelectorAll('[class*="FooterControls-"]');
    if (controlsList.length > 0) {
      return { parent: controlsList[controlsList.length - 1], before: null };
    }
    const buttons = [...rootEl.querySelectorAll("button")].filter(
      (b) => b.getAttribute(BTN_ATTR) !== "1",
    );
    if (buttons.length > 0) {
      const lastBtn = buttons[buttons.length - 1];
      if (lastBtn.parentElement) {
        return { parent: lastBtn.parentElement, before: lastBtn };
      }
    }
    return null;
  }

  function ensureButtonMounted(rootEl) {
    if (!rootEl || !rootEl.isConnected) return null;
    let rec = mountedButtons.get(rootEl);
    if (!rec) {
      const created = createButton(rootEl);
      const observer = new MutationObserver((mutations) => {
        // Never react to mutations inside our own button (avoids 60fps feedback loop).
        if (mutations.every((m) => created.btn.contains(m.target))) return;
        const spotNow = findMountSpot(rootEl);
        if (
          !created.btn.isConnected ||
          (spotNow &&
            (created.btn.parentNode !== spotNow.parent ||
              (spotNow.before && created.btn.nextSibling !== spotNow.before)))
        ) {
          scheduleUiSync();
        }
      });
      observer.observe(rootEl, { childList: true, subtree: true });
      rootEl.addEventListener(
        "input",
        () => {
          const b = controller._bridgesByRoot.get(rootEl);
          if (!b) return;
          const key = b.conversationId || controller.NEW_KEY;
          const entry = controller._entries.get(key);
          if (entry) {
            try {
              entry.lastDraftText = controller.readBridgeText(b).trim();
            } catch {}
          }
        },
        { passive: true },
      );
      rec = { ...created, observer };
      mountedButtons.set(rootEl, rec);
    }

    const spot = findMountSpot(rootEl);
    if (spot) {
      const { parent, before } = spot;
      if (rec.btn.parentNode !== parent || (before && rec.btn.nextSibling !== before)) {
        if (before && before.parentNode === parent) {
          parent.insertBefore(rec.btn, before);
        } else {
          parent.appendChild(rec.btn);
        }
      }
    }
    return rec;
  }

  function setButtonView(rec, state, armed, label, tip) {
    if (rec.btn.getAttribute("data-state") !== state) {
      rec.btn.setAttribute("data-state", state);
    }
    const pressed = armed ? "true" : "false";
    if (rec.btn.getAttribute("aria-pressed") !== pressed) {
      rec.btn.setAttribute("aria-pressed", pressed);
    }
    if (rec.labelEl.textContent !== label) {
      rec.labelEl.textContent = label;
    }
    if (rec.btn.title !== tip) {
      rec.btn.title = tip;
      rec.btn.setAttribute("aria-label", tip);
    }
  }

  function renderButton(rootEl) {
    const rec = ensureButtonMounted(rootEl);
    if (!rec) return;
    const bridge = controller._bridgesByRoot.get(rootEl);
    if (!bridge) return;

    const status = controller.getStatus(bridge.conversationId || null);
    const loc = getLocaleKind();
    const copy =
      loc === "zh-hans"
        ? {
            idleTip: "额度恢复后继续",
            autoLabel: "自动继续",
            waitingLabel: "等待额度",
            waitingTip: (at) => (at ? `${at} 恢复` : "等待额度恢复"),
            resuming: "继续中…",
          }
        : loc === "zh-hant"
          ? {
              idleTip: "額度恢復後繼續",
              autoLabel: "自動繼續",
              waitingLabel: "等待額度",
              waitingTip: (at) => (at ? `${at} 恢復` : "等待額度恢復"),
              resuming: "繼續中…",
            }
          : {
              idleTip: "Continue on reset",
              autoLabel: "Auto",
              waitingLabel: "Waiting",
              waitingTip: (at) => (at ? `Resets at ${at}` : "Waiting for reset"),
              resuming: "Resuming…",
            };

    if (!status.armed) {
      setButtonView(rec, status.state, false, "", copy.idleTip);
      return;
    }

    if (status.state === "waiting_quota") {
      const rem = formatRemaining(status.remainingSec);
      const atStr = status.nextResetAtMs ? formatClockTime(status.nextResetAtMs) : "";
      setButtonView(rec, status.state, true, rem || copy.waitingLabel, copy.waitingTip(atStr));
      return;
    }

    if (status.state === "dispatching") {
      setButtonView(rec, status.state, true, copy.resuming, copy.resuming);
      return;
    }

    setButtonView(rec, status.state, true, copy.autoLabel, copy.idleTip);
  }

  function renderAll() {
    pendingSync = false;
    for (const [rootEl, rec] of [...mountedButtons]) {
      if (!rootEl.isConnected) {
        try { rec.observer.disconnect(); } catch {}
        mountedButtons.delete(rootEl);
        controller._bridgesByRoot.delete(rootEl);
      }
    }
    for (const rootEl of controller._bridgesByRoot.keys()) {
      if (rootEl && rootEl.isConnected) {
        renderButton(rootEl);
      }
    }
  }

  function scheduleUiSync() {
    if (pendingSync) return;
    pendingSync = true;
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    raf(renderAll);
  }

  controller.subscribe(scheduleUiSync);

  if (document.documentElement && typeof MutationObserver === "function") {
    try {
      new MutationObserver(() => scheduleUiSync()).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["lang"],
      });
    } catch {}
  }

  function syncWithRoot(rootEl, renderInfo) {
    if (!rootEl || !renderInfo) return;
    controller.syncComposerSnapshot({
      rootEl,
      conversationId: renderInfo.conversationId || null,
      hostId: renderInfo.hostId || "local",
      disabledReasons: renderInfo.disabledReasons || "",
      isResponseInProgress: Boolean(renderInfo.isResponseInProgress),
      composerController: renderInfo.composerController || null,
      lastTurnStatus: renderInfo.lastTurnStatus || null,
      lastTurnError: renderInfo.lastTurnError || null,
      queuedMessageList: renderInfo.queuedMessageList || null,
      queuedFollowUpSubmission: renderInfo.queuedFollowUpSubmission || null,
    });
    scheduleUiSync();
  }

  controller.wrapComposerRef = function (origRef, scopeKey) {
    if (!scopeKey || (typeof scopeKey !== "object" && typeof scopeKey !== "function")) {
      return origRef;
    }
    return function (el) {
      if (el) {
        rootsByScope.set(scopeKey, el);
        const pending = renderInfoByScope.get(scopeKey);
        if (pending) syncWithRoot(el, pending);
        else scheduleUiSync();
      } else {
        rootsByScope.delete(scopeKey);
      }
      if (typeof origRef === "function") {
        const cleanup = origRef(el);
        if (typeof cleanup === "function") {
          return function () {
            if (rootsByScope.get(scopeKey) === el) rootsByScope.delete(scopeKey);
            return cleanup();
          };
        }
        return cleanup;
      }
      if (origRef && typeof origRef === "object") {
        origRef.current = el;
      }
    };
  };

  controller.syncComposerRender = function (renderInfo) {
    if (!renderInfo) return;
    const scopeKey = renderInfo.scopeKey;
    if (scopeKey && (typeof scopeKey === "object" || typeof scopeKey === "function")) {
      renderInfoByScope.set(scopeKey, renderInfo);
    }
    let attempts = 0;
    const resolveAndSync = () => {
      let rootEl =
        scopeKey && (typeof scopeKey === "object" || typeof scopeKey === "function")
          ? rootsByScope.get(scopeKey)
          : null;
      if (!rootEl || rootEl.isConnected === false) {
        const dom = renderInfo.composerController?.view?.dom;
        rootEl =
          dom && typeof dom.closest === "function"
            ? dom.closest("[data-codex-composer-root]")
            : null;
      }
      if (!rootEl) {
        attempts += 1;
        if (attempts === 1) {
          const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
          raf(resolveAndSync);
        } else if (attempts === 2) {
          setTimeout(resolveAndSync, 150);
        }
        return;
      }
      syncWithRoot(rootEl, renderInfo);
    };
    if (typeof queueMicrotask === "function") queueMicrotask(resolveAndSync);
    else Promise.resolve().then(resolveAndSync);
  };
}

function buildRuntimeBootstrapSnippet() {
  return (
    `${CORE_MARKER}\n` +
    `(function(){` +
    `if(globalThis.__codexAutoContinue)return;` +
    `const createAutoContinueController=${createAutoContinueController.toString()};` +
    `const attachAutoContinueDom=${attachAutoContinueDom.toString()};` +
    `const ctrl=createAutoContinueController();` +
    `attachAutoContinueDom(ctrl);` +
    `globalThis.__codexAutoContinue=ctrl;` +
    `})();\n`
  );
}

// ─── AST Utilities & Patchers ───────────────────────────────────────────────

function walkAst(node, visit, root = node, ownScope = false) {
  if (!node || typeof node !== "object" || !node.type) return;
  if (ownScope && node !== root && /Function/.test(node.type)) return;
  visit(node);
  for (const val of Object.values(node)) {
    if (Array.isArray(val)) {
      for (const child of val) walkAst(child, visit, root, ownScope);
    } else if (val?.type) {
      walkAst(val, visit, root, ownScope);
    }
  }
}

function findNodes(root, predicate, ownScope = false) {
  const out = [];
  walkAst(root, (node) => { if (predicate(node)) out.push(node); }, root, ownScope);
  return out;
}

function propKey(node) {
  if (!node) return null;
  const target = node.type === "ChainExpression" ? node.expression : node;
  if (target.type !== "MemberExpression" && target.type !== "Property") return null;
  const k = target.property ?? target.key;
  if (!k) return null;
  if (!target.computed && k.type === "Identifier") return k.name;
  if (k.type === "Literal") return k.value;
  return null;
}

function isStringContaining(node, needle) {
  if (!node) return false;
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value.includes(needle);
  }
  if (node.type === "TemplateLiteral") {
    return node.quasis.some((q) => (q.value?.cooked || q.value?.raw || "").includes(needle));
  }
  return false;
}

function parseModule(source) {
  return parse(source, { ecmaVersion: "latest", sourceType: "module" });
}

function applyEdits(source, edits) {
  let out = source;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

function collectModuleIdentifiers(modAst) {
  const names = new Set();
  function walk(node, parent) {
    if (!node || typeof node !== "object") return;
    if (node.type === "Identifier") {
      const isProp =
        (parent?.type === "MemberExpression" && !parent.computed && parent.property === node) ||
        (parent?.type === "Property" && !parent.computed && parent.key === node);
      if (!isProp) names.add(node.name);
    }
    for (const val of Object.values(node)) {
      if (Array.isArray(val)) {
        for (const c of val) if (c?.type) walk(c, node);
      } else if (val?.type) {
        walk(val, node);
      }
    }
  }
  walk(modAst, null);
  return names;
}

function verifyRspackScopes(beforeSource, afterSource, allowedNewIdentifiers = new Set()) {
  const afterAst = parseModule(afterSource);
  if (!afterSource.includes("__webpack_modules__")) return;
  const beforeAst = parseModule(beforeSource);

  const getTable = (ast) =>
    ast.body
      .flatMap((n) => (n.type === "ExportNamedDeclaration" ? n.declaration?.declarations ?? [] : []))
      .find((n) => n.id?.name === "__webpack_modules__")?.init;

  const beforeTable = getTable(beforeAst);
  const afterTable = getTable(afterAst);
  if (beforeTable?.type !== "ObjectExpression" || afterTable?.type !== "ObjectExpression") return;

  const beforeById = new Map(beforeTable.properties.map((p) => [p.key.name ?? p.key.value, p]));
  for (const afterProp of afterTable.properties) {
    const modId = afterProp.key.name ?? afterProp.key.value;
    const beforeProp = beforeById.get(modId);
    if (!beforeProp) continue;
    if (beforeSource.slice(beforeProp.start, beforeProp.end) === afterSource.slice(afterProp.start, afterProp.end)) {
      continue;
    }
    const beforeNames = collectModuleIdentifiers(beforeProp.value);
    const afterNames = collectModuleIdentifiers(afterProp.value);
    for (const name of afterNames) {
      if (beforeNames.has(name)) continue;
      if (allowedNewIdentifiers.has(name) || name === "globalThis" || name.startsWith("__codex")) continue;
      throw new Error(`Unexpected identifier "${name}" introduced in Rspack module "${modId}"`);
    }
  }
}

function isFunctionNode(node) {
  return (
    node &&
    (node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression")
  );
}

function findFunctions(root, predicate) {
  const out = [];
  function walk(node, ancestors) {
    if (!node || typeof node !== "object" || !node.type) return;
    if (isFunctionNode(node) && predicate(node, ancestors)) {
      out.push({ node, ancestors: [...ancestors] });
    }
    ancestors.push(node);
    for (const val of Object.values(node)) {
      if (Array.isArray(val)) {
        for (const child of val) walk(child, ancestors);
      } else if (val?.type) {
        walk(val, ancestors);
      }
    }
    ancestors.pop();
  }
  walk(root, []);
  return out;
}

function isPureRefExpr(node) {
  if (!node) return false;
  if (node.type === "Identifier") return true;
  if (node.type === "MemberExpression" && !node.computed && node.property?.type === "Identifier") {
    return isPureRefExpr(node.object);
  }
  return false;
}

function patchCoreSource(source) {
  if (source.includes(CORE_MARKER)) {
    return { status: "already", code: source, changes: [] };
  }
  const hasDesktopRpc = source.includes("Desktop host did not provide its AppServerManager service");
  const hasInProcessMgr = source.includes("AppServerRequestClient hostId");
  if ((!hasDesktopRpc && !hasInProcessMgr) || !source.includes("/wham/usage")) {
    return { status: "none", code: source, changes: [] };
  }

  const ast = parseModule(source);
  const edits = [];
  const changes = [];

  // 1. Hook Renderer Cap'n Web AppServerManager RPC bridge (`function z(e)`)
  if (hasDesktopRpc) {
    const hostFns = findFunctions(
      ast,
      (fn) =>
        fn.body?.type === "BlockStatement" &&
        findNodes(
          fn.body,
          (n) => isStringContaining(n, "Desktop host did not provide its AppServerManager service"),
          true,
        ).length > 0,
    );
    if (hostFns.length !== 1) {
      return {
        status: "error",
        code: source,
        reason: `Desktop AppServerManager RPC host function ambiguous/missing (${hostFns.length})`,
      };
    }
    const rpcHostFn = hostFns[0].node;
    const rpcScopeParam =
      rpcHostFn.params?.[0]?.type === "Identifier" ? rpcHostFn.params[0].name : null;
    if (!rpcScopeParam) {
      return {
        status: "error",
        code: source,
        reason: "Desktop AppServerManager RPC host function missing scope parameter",
      };
    }

    const connBinderFns = findFunctions(rpcHostFn.body, (fn) => {
      if (fn.body?.type !== "BlockStatement") return false;
      const decls = findNodes(
        fn.body,
        (n) =>
          n.type === "VariableDeclaration" &&
          n.declarations.some(
            (d) =>
              d.init?.type === "ObjectExpression" &&
              d.init.properties.some((p) => propKey(p) === "hostId") &&
              d.init.properties.some((p) => propKey(p) === "rpc") &&
              d.init.properties.some((p) => propKey(p) === "directPortGeneration"),
          ),
        true,
      );
      return decls.length === 1;
    });
    if (connBinderFns.length !== 1) {
      return {
        status: "error",
        code: source,
        reason: `Desktop RPC connection binder ambiguous/missing (${connBinderFns.length})`,
      };
    }
    const binderFn = connBinderFns[0].node;
    const wVarDecl = findNodes(
      binderFn.body,
      (n) =>
        n.type === "VariableDeclaration" &&
        n.declarations.some(
          (d) =>
            d.init?.type === "ObjectExpression" &&
            d.init.properties.some((p) => propKey(p) === "hostId") &&
            d.init.properties.some((p) => propKey(p) === "rpc") &&
            d.init.properties.some((p) => propKey(p) === "directPortGeneration"),
        ),
      true,
    )[0];
    const wObj = wVarDecl.declarations.find(
      (d) =>
        d.init?.type === "ObjectExpression" &&
        d.init.properties.some((p) => propKey(p) === "directPortGeneration"),
    ).init;
    const hostProp = wObj.properties.find((p) => propKey(p) === "hostId");
    const rpcProp = wObj.properties.find((p) => propKey(p) === "rpc");
    const hostExpr = source.slice(hostProp.value.start, hostProp.value.end);
    const rpcExpr = source.slice(rpcProp.value.start, rpcProp.value.end);

    const connObjDecls = findNodes(
      binderFn.body,
      (n) =>
        n.type === "VariableDeclarator" &&
        n.id?.type === "Identifier" &&
        n.init?.type === "ObjectExpression" &&
        n.init.properties.some(
          (p) => propKey(p) === "stop" && p.value?.body?.type === "BlockStatement",
        ),
      true,
    );
    if (connObjDecls.length !== 1) {
      return {
        status: "error",
        code: source,
        reason: `Desktop RPC connection handle with stop() ambiguous/missing (${connObjDecls.length})`,
      };
    }
    const connVarName = connObjDecls[0].id.name;
    const stopBody = connObjDecls[0].init.properties.find((p) => propKey(p) === "stop").value.body;

    edits.push({
      start: stopBody.start + 1,
      end: stopBody.start + 1,
      text: `try{${connVarName}.__codexAcStop?.();}catch{}`,
    });
    const sep = source[wVarDecl.end - 1] === ";" ? "" : ";";
    edits.push({
      start: wVarDecl.end,
      end: wVarDecl.end,
      text: `${sep}${connVarName}.__codexAcStop=globalThis.__codexAutoContinue?.registerRpcClient?.(${hostExpr},${rpcExpr},${rpcScopeParam});`,
    });
    changes.push("register renderer Cap'n Web AppServerManager RPC clients for live notifications and actions");
  }

  // 2. Fallback: hook in-process AppServerManager constructor when bundled
  if (hasInProcessMgr) {
    const ctors = findNodes(
      ast,
      (node) =>
        node.type === "MethodDefinition" &&
        node.kind === "constructor" &&
        node.value?.body?.type === "BlockStatement" &&
        source.slice(node.start, node.end).includes("AppServerRequestClient hostId"),
    );
    if (ctors.length > 1 || (!hasDesktopRpc && ctors.length !== 1)) {
      return {
        status: "error",
        code: source,
        reason: `AppServerManager constructor ambiguous/missing (${ctors.length})`,
      };
    }
    if (ctors.length === 1) {
      const ctorBody = ctors[0].value.body;
      const registerCall = "globalThis.__codexAutoContinue?.registerManager?.(this)";
      const ownReturns = findNodes(ctorBody, (n) => n.type === "ReturnStatement", true);
      for (const ret of ownReturns) {
        if (!ret.argument) {
          edits.push({ start: ret.start, end: ret.end, text: `{${registerCall};return;}` });
        }
      }
      edits.push({
        start: ctorBody.end - 1,
        end: ctorBody.end - 1,
        text: `;${registerCall};`,
      });
      changes.push("register in-process AppServerManager instances (fallback)");
    }
  }

  // 3. Hook `/wham/usage` fetch function return value (passively observe official usage payloads)
  const usageFuncs = findFunctions(
    ast,
    (fn) =>
      fn.body?.type === "BlockStatement" &&
      findNodes(
        fn.body,
        (n) =>
          n.type === "CallExpression" &&
          propKey(n.callee) === "safeGet" &&
          n.arguments.length >= 1 &&
          isStringContaining(n.arguments[0], "/wham/usage"),
        true,
      ).length > 0,
  ).map((x) => x.node);

  if (usageFuncs.length !== 1) {
    return {
      status: "error",
      code: source,
      reason: `/wham/usage fetch function ambiguous/missing (${usageFuncs.length})`,
    };
  }
  const usageFn = usageFuncs[0];
  const scopeParam = usageFn.params?.[0]?.type === "Identifier" ? usageFn.params[0].name : null;
  const usageReturns = findNodes(
    usageFn.body,
    (n) =>
      n.type === "ReturnStatement" &&
      n.argument &&
      !(n.argument.type === "Literal" && n.argument.value === null),
    true,
  );
  if (usageReturns.length !== 1) {
    return {
      status: "error",
      code: source,
      reason: `/wham/usage non-null return statement ambiguous/missing (${usageReturns.length})`,
    };
  }
  const usageRet = usageReturns[0];
  const retExpr = source.slice(usageRet.argument.start, usageRet.argument.end);
  const scopeArg = scopeParam ? `,${scopeParam}` : "";
  edits.push({
    start: usageRet.start,
    end: usageRet.end,
    text: `{const __codexAcU=(${retExpr});globalThis.__codexAutoContinue?.observeUsage?.("local",__codexAcU${scopeArg});return __codexAcU;}`,
  });
  changes.push("passively observe /wham/usage responses and capture official rate-limit query scope");

  // 4. Hook Celcius push `usage.snapshot` cache write when present (`codex-work-usage-push-v1`)
  if (source.includes("codex-work-usage-push-v1")) {
    const pushWatchFns = findFunctions(
      ast,
      (fn) =>
        fn.body?.type === "BlockStatement" &&
        findNodes(
          fn.body,
          (n) => isStringContaining(n, "codex-work-usage-push-v1"),
          true,
        ).length > 0,
    );
    if (pushWatchFns.length !== 1) {
      return {
        status: "error",
        code: source,
        reason: `Celcius usage push handler scope ambiguous/missing (${pushWatchFns.length})`,
      };
    }
    const { node: pushWatchFn, ancestors: pushAncestors } = pushWatchFns[0];
    const outerPushFn = [...pushAncestors].reverse().find(isFunctionNode);
    const pushScopeParam =
      outerPushFn?.params?.[0]?.type === "Identifier" ? outerPushFn.params[0].name : null;

    const snapshotFns = findFunctions(
      pushWatchFn.body,
      (fn) =>
        fn.body?.type === "BlockStatement" &&
        findNodes(fn.body, (n) => isStringContaining(n, "duplicate_snapshot"), true).length > 0,
    );
    if (snapshotFns.length !== 1) {
      return {
        status: "error",
        code: source,
        reason: `Celcius usage.snapshot handler ambiguous/missing (${snapshotFns.length})`,
      };
    }
    const setQueryCalls = findNodes(
      snapshotFns[0].node.body,
      (n) =>
        n.type === "CallExpression" &&
        propKey(n.callee) === "setQueryData" &&
        n.arguments.length >= 2 &&
        n.arguments[1]?.type === "Identifier",
      true,
    );
    if (setQueryCalls.length !== 1) {
      return {
        status: "error",
        code: source,
        reason: `Celcius usage.snapshot setQueryData call ambiguous/missing (${setQueryCalls.length})`,
      };
    }
    const sqCall = setQueryCalls[0];
    const origSqCall = source.slice(sqCall.start, sqCall.end);
    const payloadIdent = sqCall.arguments[1].name;
    const pushScopeArg = pushScopeParam ? `,${pushScopeParam}` : "";
    edits.push({
      start: sqCall.start,
      end: sqCall.end,
      text: `(${origSqCall},globalThis.__codexAutoContinue?.observeUsage?.("local",${payloadIdent}${pushScopeArg}))`,
    });
    changes.push("passively observe Celcius push usage.snapshot updates");
  }

  // 5. Hook renderer user-initiated Goal Pause / Goal Clear / Stop actions without mutating RPC Proxies
  if (hasDesktopRpc) {
    // 5a. User Goal Pause (`<client>.setThreadGoalStatus(convId, { status, ... })`)
    const goalStatusCalls = findNodes(
      ast,
      (n) =>
        n.type === "CallExpression" &&
        propKey(n.callee) === "setThreadGoalStatus" &&
        n.arguments.length >= 2 &&
        isPureRefExpr(n.arguments[0]) &&
        n.arguments[1]?.type === "ObjectExpression" &&
        n.arguments[1].properties.some(
          (p) => propKey(p) === "status" && isPureRefExpr(p.value),
        ),
    );
    if (goalStatusCalls.length !== 1) {
      return {
        status: "error",
        code: source,
        reason: `Renderer setThreadGoalStatus call site ambiguous/missing (${goalStatusCalls.length})`,
      };
    }
    const gsCall = goalStatusCalls[0];
    const gsConvExpr = source.slice(gsCall.arguments[0].start, gsCall.arguments[0].end);
    const gsStatusProp = gsCall.arguments[1].properties.find((p) => propKey(p) === "status");
    const gsStatusExpr = source.slice(gsStatusProp.value.start, gsStatusProp.value.end);
    const origGsCall = source.slice(gsCall.start, gsCall.end);
    edits.push({
      start: gsCall.start,
      end: gsCall.end,
      text: `(("paused"===${gsStatusExpr}&&globalThis.__codexAutoContinue?.onUserPauseGoal?.(${gsConvExpr})),${origGsCall})`,
    });

    // 5b. User Goal Clear (`<client>.clearThreadGoal(convId, ...)`)
    const goalClearCalls = findNodes(
      ast,
      (n) =>
        n.type === "CallExpression" &&
        propKey(n.callee) === "clearThreadGoal" &&
        n.arguments.length >= 1 &&
        isPureRefExpr(n.arguments[0]),
    );
    if (goalClearCalls.length !== 1) {
      return {
        status: "error",
        code: source,
        reason: `Renderer clearThreadGoal call site ambiguous/missing (${goalClearCalls.length})`,
      };
    }
    const gcCall = goalClearCalls[0];
    const gcConvExpr = source.slice(gcCall.arguments[0].start, gcCall.arguments[0].end);
    const origGcCall = source.slice(gcCall.start, gcCall.end);
    edits.push({
      start: gcCall.start,
      end: gcCall.end,
      text: `(globalThis.__codexAutoContinue?.onGoalCleared?.(${gcConvExpr}),${origGcCall})`,
    });

    // 5c. User Stop (`interruptConversationWithOutcome`)
    const stopCalls = findNodes(
      ast,
      (n) =>
        n.type === "CallExpression" &&
        propKey(n.callee) === "interruptConversationWithOutcome" &&
        n.arguments.length >= 1 &&
        isPureRefExpr(n.arguments[0]),
    );
    if (stopCalls.length !== 1) {
      return {
        status: "error",
        code: source,
        reason: `Renderer interruptConversationWithOutcome call site ambiguous/missing (${stopCalls.length})`,
      };
    }
    const stopCall = stopCalls[0];
    const stopConvExpr = source.slice(stopCall.arguments[0].start, stopCall.arguments[0].end);
    const origStopCall = source.slice(stopCall.start, stopCall.end);
    edits.push({
      start: stopCall.start,
      end: stopCall.end,
      text: `(globalThis.__codexAutoContinue?.onUserStop?.(${stopConvExpr}),${origStopCall})`,
    });
    changes.push("hook renderer user-stop, user-pause-goal, and clear-goal actions");
  }

  const patched = `${buildRuntimeBootstrapSnippet()}${applyEdits(source, edits)}`;
  verifyRspackScopes(source, patched, new Set(["__codexAcU"]));
  return { status: "patched", code: patched, changes };
}

function findComposerFunctionInRoot(ast, source) {
  const fns = findNodes(
    ast,
    (node) => {
      if (node.type !== "FunctionDeclaration" || node.body?.type !== "BlockStatement") return false;
      const slice = source.slice(node.start, node.end);
      if (
        !slice.includes("data-codex-composer-root") ||
        !slice.includes("submitDisabledReasons") ||
        !slice.includes("resolvedConfig") ||
        !slice.includes("onSubmitLocal")
      ) {
        return false;
      }
      // Distinguish the outer CodexComposerAdapter (which passes submitDisabledReasons
      // and isResponseInProgress as JSX ObjectExpression props) from the inner
      // composer view (which only destructures them via ObjectPattern).
      const ownObjExprs = findNodes(node, (n) => n.type === "ObjectExpression", true);
      return ownObjExprs.some(
        (obj) =>
          obj.properties.some((p) => propKey(p) === "submitDisabledReasons") &&
          obj.properties.some((p) => propKey(p) === "isResponseInProgress"),
      );
    },
  );
  return fns;
}

function extractComposerBridgeIdentifiers(fnNode, source) {
  const ownNodes = findNodes(fnNode, () => true, true);
  const declarations = ownNodes.filter((n) => n.type === "VariableDeclarator");

  // 1. conversationId & hostId from config target object `{ conversationId, hostId }`
  let convIdName = null;
  let hostIdName = null;
  const objExprs = ownNodes.filter((n) => n.type === "ObjectExpression");
  for (const obj of objExprs) {
    const convProp = obj.properties.find((p) => propKey(p) === "conversationId");
    const hostProp = obj.properties.find((p) => propKey(p) === "hostId");
    if (convProp?.value?.type === "Identifier" && hostProp?.value?.type === "Identifier") {
      convIdName = convProp.value.name;
      hostIdName = hostProp.value.name;
      break;
    }
  }

  // 2. submitDisabledReasons, isResponseInProgress, composerController, queuedMessageList & queuedFollowUpSubmission from JSX props object
  let reasonsName = null;
  let inProgressName = null;
  let controllerName = null;
  let queuedListName = null;
  let queuedSubmissionName = null;
  for (const obj of objExprs) {
    const reasonsProp = obj.properties.find((p) => propKey(p) === "submitDisabledReasons");
    const inProgProp = obj.properties.find((p) => propKey(p) === "isResponseInProgress");
    if (reasonsProp?.value?.type === "Identifier" && inProgProp?.value?.type === "Identifier") {
      reasonsName = reasonsProp.value.name;
      inProgressName = inProgProp.value.name;
      const qlProp = obj.properties.find((p) => propKey(p) === "queuedMessageList");
      const qsProp = obj.properties.find((p) => propKey(p) === "queuedFollowUpSubmission");
      if (qlProp?.value?.type === "Identifier") queuedListName = qlProp.value.name;
      if (qsProp?.value?.type === "Identifier") queuedSubmissionName = qsProp.value.name;
    }
    const ctrlProp = obj.properties.find((p) => propKey(p) === "composerController");
    if (ctrlProp?.value?.type === "Identifier") {
      controllerName = ctrlProp.value.name;
    }
  }

  // Fallback for composerController in destructuring pattern `{ ..., composerController: M } = e`
  if (!controllerName) {
    for (const node of ownNodes) {
      if (node.type === "ObjectPattern") {
        const ctrlProp = node.properties.find((p) => propKey(p) === "composerController");
        if (ctrlProp?.value?.type === "Identifier") {
          controllerName = ctrlProp.value.name;
          break;
        }
      }
    }
  }

  // 2b. Locate `<div ref={refVar} data-codex-composer-root ...>` and its ref assignment
  //     so we reliably capture rootEl even when parent omits the optional `composerController` prop.
  let rootRefName = null;
  for (const obj of objExprs) {
    if (obj.properties.some((p) => propKey(p) === "data-codex-composer-root")) {
      const refProp = obj.properties.find((p) => propKey(p) === "ref");
      if (refProp?.value?.type === "Identifier") {
        rootRefName = refProp.value.name;
        break;
      }
    }
  }

  let refAssignNode = null;
  let scopeKeyName = null;
  if (rootRefName) {
    const assigns = ownNodes.filter(
      (n) =>
        n.type === "AssignmentExpression" &&
        n.left?.type === "Identifier" &&
        n.left.name === rootRefName &&
        n.right?.type === "CallExpression",
    );
    if (assigns.length === 1) {
      refAssignNode = assigns[0];
      const firstArg = refAssignNode.right.arguments?.[0];
      if (firstArg?.type === "Identifier") {
        scopeKeyName = firstArg.name;
      }
    }
  }
  // Fallback for scopeKeyName: locate `<scope>.value.kind`
  if (!scopeKeyName) {
    const kindReads = ownNodes.filter(
      (n) =>
        n.type === "MemberExpression" &&
        propKey(n) === "kind" &&
        n.object?.type === "MemberExpression" &&
        propKey(n.object) === "value" &&
        n.object.object?.type === "Identifier",
    );
    if (kindReads.length > 0) {
      scopeKeyName = kindReads[0].object.object.name;
    }
  }

  // 2c. Optional enrichment: extract lastTurnStatus & lastTurnError from
  //     `"failed" === <statusId> && <errId>?.codexErrorInfo === "misalignmentPolicyViolation"`
  let lastTurnStatusName = null;
  let lastTurnErrorName = null;
  const extractEqIdent = (bin, litValue) => {
    if (!bin || bin.type !== "BinaryExpression" || bin.operator !== "===") return null;
    if (bin.left?.type === "Literal" && bin.left.value === litValue && bin.right?.type === "Identifier") {
      return bin.right.name;
    }
    if (bin.right?.type === "Literal" && bin.right.value === litValue && bin.left?.type === "Identifier") {
      return bin.left.name;
    }
    return null;
  };
  const extractCodexErrorObj = (bin, litValue) => {
    if (!bin || bin.type !== "BinaryExpression" || bin.operator !== "===") return null;
    const checkSide = (memberSide, litSide) => {
      if (litSide?.type !== "Literal" || litSide.value !== litValue) return null;
      const target = memberSide?.type === "ChainExpression" ? memberSide.expression : memberSide;
      if (
        target?.type === "MemberExpression" &&
        propKey(target) === "codexErrorInfo" &&
        target.object?.type === "Identifier"
      ) {
        return target.object.name;
      }
      return null;
    };
    return checkSide(bin.left, bin.right) || checkSide(bin.right, bin.left);
  };
  for (const node of ownNodes) {
    if (node.type === "LogicalExpression" && node.operator === "&&") {
      const s1 = extractEqIdent(node.left, "failed");
      const e1 = extractCodexErrorObj(node.right, "misalignmentPolicyViolation");
      if (s1 && e1) {
        lastTurnStatusName = s1;
        lastTurnErrorName = e1;
        break;
      }
      const s2 = extractEqIdent(node.right, "failed");
      const e2 = extractCodexErrorObj(node.left, "misalignmentPolicyViolation");
      if (s2 && e2) {
        lastTurnStatusName = s2;
        lastTurnErrorName = e2;
        break;
      }
    }
  }

  // 3. Final top-level ReturnStatement of the composer function
  const bodyStmts = fnNode.body.body;
  const lastStmt = bodyStmts[bodyStmts.length - 1];
  const finalReturn = lastStmt?.type === "ReturnStatement" ? lastStmt : null;

  // Verify identifiers are declared/bound in fnNode (not accidentally from an inner scope)
  const declared = new Set();
  for (const d of declarations) {
    if (d.id?.type === "Identifier") declared.add(d.id.name);
  }
  for (const p of fnNode.params || []) {
    if (p.type === "Identifier") declared.add(p.name);
  }
  for (const node of ownNodes) {
    if (node.type === "ObjectPattern") {
      for (const prop of node.properties) {
        if (prop.value?.type === "Identifier") declared.add(prop.value.name);
      }
    }
  }

  if (
    !convIdName ||
    !hostIdName ||
    !reasonsName ||
    !inProgressName ||
    !controllerName ||
    !scopeKeyName ||
    !refAssignNode ||
    !finalReturn
  ) {
    throw new Error(
      `Missing composer bridge bindings (conv=${convIdName}, host=${hostIdName}, reasons=${reasonsName}, inProgress=${inProgressName}, controller=${controllerName}, scope=${scopeKeyName}, refAssign=${Boolean(refAssignNode)}, return=${Boolean(finalReturn)})`,
    );
  }

  for (const [label, ident] of [
    ["conversationId", convIdName],
    ["hostId", hostIdName],
    ["submitDisabledReasons", reasonsName],
    ["isResponseInProgress", inProgressName],
    ["composerController", controllerName],
    ["scopeKey", scopeKeyName],
  ]) {
    if (!declared.has(ident)) {
      throw new Error(`Composer bridge binding ${label}="${ident}" is not in composer own scope`);
    }
  }

  if (lastTurnStatusName && !declared.has(lastTurnStatusName)) lastTurnStatusName = null;
  if (lastTurnErrorName && !declared.has(lastTurnErrorName)) lastTurnErrorName = null;
  if (queuedListName && !declared.has(queuedListName)) queuedListName = null;
  if (queuedSubmissionName && !declared.has(queuedSubmissionName)) queuedSubmissionName = null;

  return {
    convIdName,
    hostIdName,
    reasonsName,
    inProgressName,
    controllerName,
    scopeKeyName,
    lastTurnStatusName,
    lastTurnErrorName,
    queuedListName,
    queuedSubmissionName,
    refAssignNode,
    finalReturn,
  };
}

function patchComposerSource(source) {
  if (source.includes(COMPOSER_MARKER)) {
    return { status: "already", code: source, changes: [] };
  }
  if (
    !source.includes("data-codex-composer-root") ||
    !source.includes("submitDisabledReasons") ||
    !source.includes("composerController") ||
    !source.includes("resolvedConfig") ||
    !source.includes("onSubmitLocal")
  ) {
    return { status: "none", code: source, changes: [] };
  }

  const ast = parseModule(source);
  const composerFns = findComposerFunctionInRoot(ast, source);
  if (composerFns.length === 0) {
    return { status: "none", code: source, changes: [] };
  }

  const edits = [];
  for (const fnNode of composerFns) {
    const info = extractComposerBridgeIdentifiers(fnNode, source);
    const origRefExpr = source.slice(info.refAssignNode.right.start, info.refAssignNode.right.end);
    edits.push({
      start: info.refAssignNode.right.start,
      end: info.refAssignNode.right.end,
      text: `((__codexAcRef)=>globalThis.__codexAutoContinue?.wrapComposerRef?.(__codexAcRef,${info.scopeKeyName})??__codexAcRef)(${origRefExpr})`,
    });
    const lastTurnFields =
      info.lastTurnStatusName && info.lastTurnErrorName
        ? `,lastTurnStatus:${info.lastTurnStatusName},lastTurnError:${info.lastTurnErrorName}`
        : "";
    const queueFields =
      info.queuedListName && info.queuedSubmissionName
        ? `,queuedMessageList:${info.queuedListName},queuedFollowUpSubmission:${info.queuedSubmissionName}`
        : "";
    const bridgeCall =
      `globalThis.__codexAutoContinue?.syncComposerRender?.({` +
      `scopeKey:${info.scopeKeyName},` +
      `conversationId:${info.convIdName},` +
      `hostId:${info.hostIdName},` +
      `disabledReasons:${info.reasonsName},` +
      `isResponseInProgress:${info.inProgressName},` +
      `composerController:${info.controllerName}` +
      `${lastTurnFields}` +
      `${queueFields}` +
      `});`;
    edits.push({
      start: info.finalReturn.start,
      end: info.finalReturn.start,
      text: bridgeCall,
    });
  }

  const patched = `${COMPOSER_MARKER}\n${applyEdits(source, edits)}`;
  verifyRspackScopes(source, patched, new Set(["__codexAcRef"]));
  return {
    status: "patched",
    code: patched,
    changes: [
      `bridge ${composerFns.length} composer adapter(s) to the per-conversation auto-continue toggle`,
    ],
  };
}

// ─── CLI Entrypoint ─────────────────────────────────────────────────────────

function resolvePlatforms(platform) {
  if (platform === "unix") return ["mac-arm64", "mac-x64"];
  if (platform) return [platform];
  return ["mac-arm64", "mac-x64", "win"];
}

function writeAtomic(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((arg) => PLATFORMS.includes(arg));
  const directories = resolvePlatforms(platform)
    .map((plat) => ({ platform: plat, path: path.join(SRC_DIR, plat, "_asar", "webview", "assets") }))
    .filter((d) => fs.existsSync(d.path));

  if (directories.length === 0) {
    if (platform) {
      console.error(`  [x] No webview/assets JS files found for ${platform}`);
      process.exit(1);
    }
    console.log("  [skip] No extracted frontend bundles found");
    return;
  }

  let totalPatched = 0;
  let failed = 0;

  for (const dir of directories) {
    const jsFiles = listJavaScriptFiles(dir.path);
    let coreMatched = 0;
    let composerMatched = 0;
    const pendingWrites = [];

    for (const filePath of jsFiles) {
      const source = fs.readFileSync(filePath, "utf8");
      const isCoreCandidate =
        source.includes(CORE_MARKER) ||
        ((source.includes("Desktop host did not provide its AppServerManager service") ||
          source.includes("AppServerRequestClient hostId")) &&
          source.includes("/wham/usage"));
      const isComposerCandidate =
        source.includes(COMPOSER_MARKER) ||
        (source.includes("data-codex-composer-root") &&
          source.includes("submitDisabledReasons") &&
          source.includes("composerController") &&
          source.includes("resolvedConfig") &&
          source.includes("onSubmitLocal"));

      if (!isCoreCandidate && !isComposerCandidate) continue;

      let working = source;
      let fileChanged = false;
      let fileMatched = false;
      const fileChanges = [];

      if (isCoreCandidate) {
        try {
          const res = patchCoreSource(working);
          if (res.status === "error") {
            console.error(`  [x] [${dir.platform}] ${relPath(filePath)}: ${res.reason}`);
            failed++;
            continue;
          }
          if (res.status === "patched" || res.status === "already") {
            coreMatched++;
            fileMatched = true;
            if (res.status === "patched") {
              working = res.code;
              fileChanged = true;
              fileChanges.push(...res.changes);
            }
          }
        } catch (err) {
          console.error(`  [x] [${dir.platform}] ${relPath(filePath)} (core): ${err.message}`);
          failed++;
          continue;
        }
      }

      if (isComposerCandidate) {
        try {
          const res = patchComposerSource(working);
          if (res.status === "error") {
            console.error(`  [x] [${dir.platform}] ${relPath(filePath)}: ${res.reason}`);
            failed++;
            continue;
          }
          if (res.status === "patched" || res.status === "already") {
            composerMatched++;
            fileMatched = true;
            if (res.status === "patched") {
              working = res.code;
              fileChanged = true;
              fileChanges.push(...res.changes);
            }
          }
        } catch (err) {
          console.error(`  [x] [${dir.platform}] ${relPath(filePath)} (composer): ${err.message}`);
          failed++;
          continue;
        }
      }

      if (!fileMatched) continue;

      console.log(`  [${dir.platform}] ${relPath(filePath)}`);
      if (!fileChanged) {
        console.log("    [ok] Auto-continue patch already applied");
      } else {
        for (const c of fileChanges) console.log(`    * ${c}`);
        if (isCheck) {
          console.log("    [?] dry-run; AST & scope verified, no file written");
        } else {
          pendingWrites.push({ path: filePath, code: working });
        }
      }
    }

    if (coreMatched === 0 || composerMatched === 0) {
      console.error(
        `  [x] [${dir.platform}] Incomplete auto-continue targets (core=${coreMatched}, composer=${composerMatched})`,
      );
      failed++;
      continue;
    }

    if (!isCheck && failed === 0) {
      for (const w of pendingWrites) {
        writeAtomic(w.path, w.code);
        totalPatched++;
      }
    }
  }

  if (failed > 0) {
    process.exit(1);
  }
  console.log(`  [ok] ${totalPatched} bundle(s) patched`);
}

if (require.main === module) main();

module.exports = {
  CORE_MARKER,
  COMPOSER_MARKER,
  createAutoContinueController,
  attachAutoContinueDom,
  buildRuntimeBootstrapSnippet,
  patchCoreSource,
  patchComposerSource,
  verifyRspackScopes,
};
