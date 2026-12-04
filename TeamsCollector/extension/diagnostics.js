"use strict";

(() => {
  const P = CollectorPolicy;
  const roles = ["tree", "list", "listbox", "treeitem", "listitem", "option", "navigation", "tablist", "tab", "button", "link", "grid", "row", "group", "other"];
  const tags = ["DIV", "SPAN", "BUTTON", "A", "NAV", "UL", "LI", "SECTION", "ASIDE", "MAIN", "OTHER"];
  const stages = ["PAGE", "SESSION", "LIST", "NAVIGATION", "MESSAGES", "HISTORY", "CHAT_COMPLETE", "COMPLETE"];
  const codes = [
    "SIGN_IN_REQUIRED", "MULTIPLE_ACCOUNTS_NOT_SUPPORTED", "ACCOUNT_NOT_SUPPORTED", "ACCOUNT_CHANGED", "ACCOUNT_OR_CHAT_CHANGED",
    "SESSION_CACHE_INVALID", "SESSION_CACHE_NOT_SUPPORTED", "SESSION_DECRYPT_FAILED", "OPEN_A_CHAT_FIRST", "CHAT_TYPE_NOT_SUPPORTED",
    "CHAT_LIST_NOT_SUPPORTED", "CHAT_NAVIGATION_AMBIGUOUS", "CHAT_ID_NOT_SUPPORTED", "SCROLL_CONTAINER_NOT_SUPPORTED", "CHAT_NAVIGATION_NOT_CONFIRMED",
    "EMPTY_OR_UNSUPPORTED_MESSAGE_LAYOUT", "MESSAGE_LAYOUT_NOT_SUPPORTED", "MESSAGE_ID_MISSING", "MESSAGE_TOO_LARGE", "SCAN_BATCH_TOO_LARGE",
    "SCAN_PAUSED", "SCANNER_TAB_NOT_OPEN", "SCANNER_NOT_LOADED_CHECK_SITE_ACCESS", "SCANNER_VERSION_MISMATCH", "SIGN_IN_IN_SCANNER_TAB",
    "DOWNLOAD_INTERRUPTED", "DOWNLOAD_NOT_CONFIRMED", "HOST_PERMISSION_REQUIRED", "OUTBOX_JOB_MISSING", "BROWSER_OPERATION_FAILED", "OTHER_ERROR",
    "INVALID_DIAGNOSTIC_REPORT", "INTERNAL_ERROR", "DOM_SCAN_FAILED", "SCANNER_HEARTBEAT_LOST", "SCANNER_DISCONNECTED", "SCANNER_LOAD_TIMEOUT", "NOT_CHECKED",
    "ARCHIVE_ACK_TIMEOUT", "CHAT_LIST_SCAN_LIMIT", "INVALID_SCAN_BATCH", "INVALID_SCAN_ACCOUNT", "INVALID_SCAN_CONVERSATION", "BUSY",
    "TOKEN_MISSING_OR_EXPIRED", "ACCESS_DENIED", "IMAGE_REGION_NOT_SUPPORTED", "IMAGE_ACCOUNT_NOT_SUPPORTED", "ORIGIN_NOT_APPROVED",
    "NETWORK_OR_REDIRECT_BLOCKED", "RATE_LIMITED", "RESPONSE_TOO_LARGE", "CONTENT_TYPE_NOT_SUPPORTED", "REQUEST_BLOCKED"
  ];
  const countKeys = ["matchingRows", "semanticRows", "identifiedRows", "trees", "navigation"];
  const layoutKeys = ["messageItems", "messageBodies", "contents", "authors", "timestamps", "frames"];
  const runKeys = ["navigated", "completed", "historySteps", "batches", "messages", "changed", "timestampWarnings", "authorWarnings", "failures"];
  function count(value) {
    P.requireValue(Number.isSafeInteger(value) && value >= 0 && value <= 10000000, "INVALID_DIAGNOSTIC_REPORT");
    return value;
  }
  function counts(value, keys) { return Object.fromEntries(keys.map(key => [key, count(value?.[key])])); }
  function choice(value, options) { P.requireValue(options.includes(value), "INVALID_DIAGNOSTIC_REPORT"); return value; }
  function flag(value) { P.requireValue(typeof value === "boolean", "INVALID_DIAGNOSTIC_REPORT"); return value; }
  function code(value) { return value == null ? null : codes.includes(value) ? value : "OTHER_ERROR"; }
  function time(value) {
    return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
  }
  function shape(value) {
    return { tag: choice(value?.tag, tags), role: choice(value?.role, roles), parentRole: choice(value?.parentRole, roles),
      visible: flag(value?.visible), chatLabel: flag(value?.chatLabel), hasId: flag(value?.hasId), hasTid: flag(value?.hasTid),
      hasChatId: flag(value?.hasChatId), hasItemId: flag(value?.hasItemId), hasLabel: flag(value?.hasLabel),
      expanded: choice(value?.expanded, ["true", "false", "absent"]), scrollable: flag(value?.scrollable), children: counts(value?.children, roles) };
  }
  function snapshot(value) {
    P.requireValue(value && Array.isArray(value.samples) && value.samples.length <= 12, "INVALID_DIAGNOSTIC_REPORT");
    return { counts: counts(value.counts, countKeys), layout: counts(value.layout, layoutKeys), roles: counts(value.roles, roles),
      session: code(value.session), conversation: code(value.conversation), rowError: code(value.rowError),
      samples: value.samples.map(shape), truncated: flag(value.truncated) };
  }
  function run(value) {
    if (!value) return null;
    return { startedAt: time(value.startedAt), finishedAt: time(value.finishedAt), stage: choice(value.stage, stages), ...counts(value, runKeys) };
  }
  Object.defineProperty(globalThis, "CollectorDiagnostics", { value: Object.freeze({ roles, tags, stages, countKeys, layoutKeys, runKeys, count, counts, code, time, snapshot, run }) });
})();