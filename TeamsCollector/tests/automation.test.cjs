"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const directory = path.join(__dirname, "..", "extension");
const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
const account = "11111111-1111-1111-1111-111111111111.22222222-2222-2222-2222-222222222222";
function batch(text = "Synthetic only") {
  return { schema: 1, account, conversationId: "19:synthetic@thread.v2", title: "Synthetic", scannedAt: "2026-12-03T00:00:00.000Z", warnings: [],
    messages: [{ id: "1", author: "Test", authorId: "test", timestamp: "2026-12-03T00:00:00.000Z", text, version: text, type: "dom", edited: false, deleted: false, attachments: [], warnings: [] }] };
}
function storage() {
  const values = {};
  return { values, setAccessLevel: async () => {},
    get: async keys => Object.fromEntries((typeof keys === "string" ? [keys] : keys).filter(key => key in values).map(key => [key, structuredClone(values[key])])),
    set: async input => Object.assign(values, structuredClone(input)),
    remove: async keys => { for (const key of typeof keys === "string" ? [keys] : keys) delete values[key]; } };
}
function harness() {
  const local = storage(), session = storage(), downloads = [];
  const events = {};
  const event = name => ({ addListener: fn => { events[name] = fn; } });
  let listener;
  const chrome = {
    storage: { local, session },
    runtime: { id: "test", getURL: name => `chrome-extension://test/${name}`, getManifest: () => ({ version: manifest.version, host_permissions: [] }), onMessage: { addListener: fn => { listener = fn; } }, onStartup: event("startup"), onInstalled: event("installed") },
    alarms: { create: async (name, options) => { events.alarm = { name, options }; }, clear: async () => true, onAlarm: event("onAlarm") },
    permissions: { contains: async () => false, getAll: async () => ({ origins: [] }), remove: async () => true },
    tabs: { create: async options => { events.tabOptions = options; throw new Error("No real browser in unit test"); } },
    downloads: { download: async options => { downloads.push(options); return downloads.length; }, search: async () => [{ state: "complete", filename: "D:\\synthetic\\WorkAssistant\\Inbox\\test.json" }], cancel: async () => {} }
  };
  const ctx = vm.createContext({ URL, TextEncoder, TextDecoder, Uint8Array, AbortController, setTimeout, clearTimeout, crypto: webcrypto, btoa, atob, chrome });
  const load = name => vm.runInContext(fs.readFileSync(path.join(directory, name), "utf8"), ctx, { filename: name });
  ctx.importScripts = (...names) => names.forEach(load);
  load("background.js");
  return { ctx, chrome, local, session, downloads, events,
    invoke: command => new Promise(resolve => listener(command, { id: "test", url: chrome.runtime.getURL("popup.html") }, resolve)),
    listener };
}
async function until(predicate) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(resolve => setImmediate(resolve)); }
  assert.fail("Asynchronous state did not settle");
}
test("archive persists allowlisted data and outbox atomically, deduplicates and isolates accounts", async () => {
  const h = harness(), archive = h.ctx.CollectorArchive;
  assert.equal((await archive.save({ ...batch(), secret: "never-export" })).changed, 1);
  assert.equal((await archive.save(batch())).changed, 0);
  await archive.save(batch("Changed"));
  await archive.save({ ...batch(), account: account.replace(/^1/, "3") });
  assert.equal(h.local.values.archiveStats.messages, 2);
  assert.equal(h.local.values.archiveStats.changes, 3);
  assert.equal(h.local.values.outboxIndex.length, 3);
  assert.doesNotMatch(JSON.stringify(h.local.values), /never-export/);
  await archive.complete(h.local.values.outboxIndex[0]);
  assert.equal(h.local.values.outboxIndex.length, 2);
});
test("simultaneous archive writes cannot lose outbox entries", async () => {
  const h = harness();
  await Promise.all([h.ctx.CollectorArchive.save(batch("A")), h.ctx.CollectorArchive.save(batch("B"))]);
  assert.equal(h.local.values.outboxIndex.length, 2);
  assert.equal(h.local.values.archiveStats.messages, 1);
});
test("archive storage failure does not acknowledge success or suppress later retry", async () => {
  const h = harness(), original = h.chrome.storage.local.set;
  h.chrome.storage.local.set = async () => { throw new Error("Synthetic disk failure"); };
  await assert.rejects(h.ctx.CollectorArchive.save(batch()));
  assert.equal(h.local.values.outboxIndex, undefined);
  h.chrome.storage.local.set = original;
  assert.equal((await h.ctx.CollectorArchive.save(batch())).changed, 1);
});
test("validation rejects malformed identities, third-party assets and UTF8 overflow", () => {
  const a = harness().ctx.CollectorArchive;
  assert.throws(() => a.validate({ ...batch(), account: "-".repeat(36) + "." + "-".repeat(36) }));
  const value = batch(); value.messages[0].attachments.push({ url: "https://evil.invalid/a", label: "a" });
  assert.throws(() => a.validate(value));
  const large = batch("字".repeat(200000)); large.messages[0].version = "v";
  assert.equal(a.validate(large).messages.length, 1);
  large.messages.push({ ...large.messages[0], id: "2" });
  assert.throws(() => a.validate(large), error => error.code === "SCAN_BATCH_TOO_LARGE");
});
test("only own popup may start automation; explicit consent is mandatory", async () => {
  const h = harness();
  assert.equal(h.listener({ type: "AUTO_START" }, { id: "test", url: "https://teams.cloud.microsoft/" }, () => assert.fail()), false);
  assert.equal((await h.invoke({ type: "AUTO_START" })).code, "SCAN_CONSENT_REQUIRED");
  assert.equal(h.local.values.automation, undefined);
});
test("read-only status polling stays available while a mutating command is busy", async () => {
  const h = harness();
  let finish;
  h.chrome.alarms.create = () => new Promise(resolve => { finish = resolve; });
  const starting = h.invoke({ type: "AUTO_START", consent: true });
  await until(() => finish);
  assert.equal((await h.invoke({ type: "AUTO_STATE" })).ok, true);
  assert.equal((await h.invoke({ type: "AUTO_PAUSE" })).code, "BUSY");
  finish();
  assert.equal((await starting).ok, true);
});
test("automatic export confirms completion before removing persistent outbox", async () => {
  const h = harness();
  await h.ctx.CollectorArchive.save(batch());
  assert.equal((await h.invoke({ type: "AUTO_START", consent: true, downloads: false })).ok, true);
  await until(() => h.local.values.outboxIndex.length === 0);
  assert.equal(h.downloads.length, 1);
  assert.equal(h.downloads[0].saveAs, false);
  assert.match(h.downloads[0].filename, /^WorkAssistant\/Inbox\/[a-f0-9]{64}\/[a-f0-9]{64}\.json$/);
  const exported = JSON.parse(Buffer.from(h.downloads[0].url.split(",")[1], "base64").toString("utf8"));
  assert.equal(exported.messages[0].text, "Synthetic only");
  assert.equal(h.events.tabOptions.active, false);
  assert.equal(h.events.alarm.options.periodInMinutes, 1);
});
test("interrupted download remains retryable even after source message is deduplicated", async () => {
  const h = harness();
  await h.ctx.CollectorArchive.save(batch());
  h.chrome.downloads.search = async () => [{ state: "interrupted" }];
  await h.invoke({ type: "AUTO_START", consent: true });
  const key = `outbox:${h.local.values.outboxIndex[0]}`;
  await until(() => h.local.values[key]?.attempts === 1 && h.local.values.automationStatus.downloadError);
  assert.equal(h.local.values[key].error, "DOWNLOAD_INTERRUPTED");
  assert.equal((await h.ctx.CollectorArchive.save(batch())).changed, 0);
  h.chrome.downloads.search = async () => [{ state: "complete", filename: "D:\\synthetic.json" }];
  await h.invoke({ type: "AUTO_RETRY" });
  await until(() => h.local.values.outboxIndex.length === 0);
  assert.equal(h.downloads.length, 2);
});
function connectedScanner(h) {
  let receive, disconnected;
  let started;
  const start = new Promise(resolve => { started = resolve; });
  const replies = [];
  const port = { onMessage: { addListener: fn => { receive = fn; } }, onDisconnect: { addListener: fn => { disconnected = fn; } },
    disconnect: () => disconnected?.(), postMessage: message => {
      replies.push(message);
      if (message.type === "START") started();
      if (message.type === "ACK" && !message.ok) queueMicrotask(() => receive({ type: "FAILED", code: message.code }));
    } };
  h.chrome.tabs.create = async () => ({ id: 5 });
  h.chrome.tabs.get = async () => ({ id: 5, url: "https://teams.cloud.microsoft/v2/", status: "complete" });
  h.chrome.tabs.sendMessage = async () => ({ ok: true, data: { version: manifest.version } });
  h.chrome.tabs.connect = () => port;
  return { replies, start, send: message => receive(message) };
}
test("old content version reloads the owned tab once before scanning", { timeout: 3000 }, async () => {
  const h = harness(), scanner = connectedScanner(h);
  let pings = 0, reloads = 0;
  h.chrome.tabs.sendMessage = async () => ({ ok: true, data: { version: ++pings === 1 ? "0.2.0" : manifest.version } });
  h.chrome.tabs.reload = async id => { assert.equal(id, 5); reloads++; };
  await h.invoke({ type: "AUTO_START", consent: true });
  await scanner.start;
  assert.equal(reloads, 1);
  assert.equal(pings, 2);
  assert.ok(scanner.replies.some(message => message.type === "START"));
  await h.invoke({ type: "AUTO_PAUSE" });
});
test("unsupported layout diagnostics persist only bounded counters, not page data", async () => {
  const h = harness(), scanner = connectedScanner(h);
  await h.invoke({ type: "AUTO_START", consent: true });
  await until(() => scanner.replies.some(message => message.type === "START"));
  scanner.send({ type: "FAILED", code: "CHAT_LIST_NOT_SUPPORTED", diagnostics: { matchingRows: 0, semanticRows: 2, identifiedRows: 0, trees: 1, navigation: 1, text: "private-page-content", token: "private-token" } });
  await until(() => h.local.values.automationStatus?.error === "CHAT_LIST_NOT_SUPPORTED");
  assert.deepEqual(h.local.values.automationStatus.diagnostics, { matchingRows: 0, semanticRows: 2, identifiedRows: 0, trees: 1, navigation: 1 });
  assert.doesNotMatch(JSON.stringify(h.local.values), /private-page-content|private-token/);
  await h.invoke({ type: "AUTO_PAUSE" });
});
test("malformed layout diagnostics are discarded without masking the failure", async () => {
  const h = harness(), scanner = connectedScanner(h);
  await h.invoke({ type: "AUTO_START", consent: true });
  await until(() => scanner.replies.some(message => message.type === "START"));
  scanner.send({ type: "FAILED", code: "CHAT_LIST_NOT_SUPPORTED", diagnostics: { matchingRows: "not-a-counter", semanticRows: 0, identifiedRows: 0, trees: 0, navigation: 0 } });
  await until(() => h.local.values.automationStatus?.error === "CHAT_LIST_NOT_SUPPORTED");
  assert.equal(h.local.values.automationStatus.diagnostics, null);
  await h.invoke({ type: "AUTO_PAUSE" });
});
test("pause racing first account lock cannot restore enabled state or stale scanning status", async () => {
  const h = harness(), scanner = connectedScanner(h);
  await h.invoke({ type: "AUTO_START", consent: true });
  await until(() => scanner.replies.some(message => message.type === "START"));
  scanner.send({ type: "BATCH", id: "first", data: batch() });
  assert.equal((await h.invoke({ type: "AUTO_PAUSE" })).ok, true);
  assert.equal(h.local.values.automation.enabled, false);
  assert.equal(h.local.values.automationStatus.phase, "paused");
  assert.equal(h.local.values.archiveStats.messages, 1);
});
test("a changed account receives no success ACK and automatically stops the scan", async () => {
  const h = harness(), scanner = connectedScanner(h);
  await h.invoke({ type: "AUTO_START", consent: true });
  await until(() => scanner.replies.some(message => message.type === "START"));
  scanner.send({ type: "BATCH", id: "first", data: batch() });
  await until(() => scanner.replies.some(message => message.id === "first"));
  scanner.send({ type: "BATCH", id: "changed", data: { ...batch(), account: account.replace(/^1/, "3") } });
  await until(() => h.local.values.automation.enabled === false && h.local.values.automationStatus.error === "ACCOUNT_CHANGED");
  const ack = scanner.replies.find(message => message.id === "changed");
  assert.equal(ack.ok, false);
  assert.equal(ack.code, "ACCOUNT_CHANGED");
  assert.equal(h.local.values.archiveStats.messages, 1);
});
test("reset revokes optional hosts but preserves local messages and pending exports", async () => {
  const h = harness();
  await h.ctx.CollectorArchive.save(batch());
  h.chrome.permissions.getAll = async () => ({ origins: ["https://*.sharepoint.com/*"] });
  let removed;
  h.chrome.permissions.remove = async options => { removed = options.origins; return true; };
  assert.equal((await h.invoke({ type: "AUTO_RESET" })).ok, true);
  assert.equal(removed[0], "https://*.sharepoint.com/*");
  assert.equal(h.local.values.automation, undefined);
  assert.equal(h.local.values.archiveStats.messages, 1);
  assert.equal(h.local.values.outboxIndex.length, 1);
});
test("missing outbox records surface an error instead of pretending exports succeeded", async () => {
  const h = harness(); h.local.values.outboxIndex = ["missing"];
  await h.invoke({ type: "AUTO_START", consent: true });
  await until(() => h.local.values.automationStatus.downloadError === "OUTBOX_JOB_MISSING");
  assert.equal(h.local.values.outboxIndex.length, 1);
});
test("all pending text exports precede attachment failures", async () => {
  const h = harness(), first = batch();
  first.messages[0].attachments = [{ url: "https://synthetic.sharepoint.com/file.pdf", label: "file.pdf" }];
  await h.ctx.CollectorArchive.save(first);
  await h.ctx.CollectorArchive.save({ ...batch(), conversationId: "19:second@thread.v2" });
  await h.invoke({ type: "AUTO_START", consent: true, downloads: true });
  await until(() => h.local.values.outboxIndex.length === 1 && h.local.values.automationStatus.downloadError);
  assert.equal(h.downloads.length, 2);
  for (const item of h.downloads) assert.match(item.filename, /^WorkAssistant\/Inbox\//);
});

function snapshot(h) {
  const D = h.ctx.CollectorDiagnostics;
  const zeros = keys => Object.fromEntries(Array.from(keys, key => [key, 0]));
  return { counts: zeros(D.countKeys), layout: zeros(D.layoutKeys), roles: zeros(D.roles),
    session: null, conversation: "OPEN_A_CHAT_FIRST", rowError: null, truncated: false,
    samples: [{ tag: "DIV", role: "tree", parentRole: "other", visible: true, chatLabel: true,
      hasId: true, hasTid: false, hasChatId: false, hasItemId: false, hasLabel: true, expanded: "absent", scrollable: true, children: zeros(D.roles) }] };
}
test("diagnosis reads only the existing scanner tab and independently allowlists page response", async () => {
  const h = harness(); h.session.values.scannerTab = 5;
  const value = snapshot(h);
  value.text = "private-chat"; value.token = "private-token"; value.account = account;
  value.samples[0].id = "private-id"; value.samples[0].label = "private-name"; value.samples[0].url = "https://private.invalid/";
  h.chrome.tabs.get = async id => { assert.equal(id, 5); return { url: "https://teams.cloud.microsoft/v2/" }; };
  h.chrome.tabs.sendMessage = async (id, command, options) => {
    assert.equal(id, 5); assert.equal(command.type, "DIAGNOSE"); assert.equal(options.frameId, 0);
    return { ok: true, data: { version: manifest.version, snapshot: value, token: "private-token" } };
  };
  const result = await h.invoke({ type: "AUTO_DIAGNOSE" });
  assert.equal(result.ok, true); assert.equal(result.data.error, null);
  assert.equal(result.data.snapshot.samples[0].role, "tree");
  assert.doesNotMatch(JSON.stringify(result), /private-|11111111/);
  assert.equal(h.events.tabOptions, undefined); assert.equal(h.downloads.length, 0);
  assert.equal(h.local.values.automation, undefined);
});
test("diagnosis explicitly records missing tab, mismatched receiver and malformed response without reload", async () => {
  const h = harness();
  assert.equal((await h.invoke({ type: "AUTO_DIAGNOSE" })).data.error, "SCANNER_TAB_NOT_OPEN");
  h.session.values.scannerTab = 5;
  h.chrome.tabs.get = async () => ({ url: "https://teams.cloud.microsoft/v2/" });
  h.chrome.tabs.sendMessage = async () => ({ ok: true, data: { version: "0.2.0" } });
  assert.equal((await h.invoke({ type: "AUTO_DIAGNOSE" })).data.error, "SCANNER_VERSION_MISMATCH");
  h.chrome.tabs.sendMessage = async () => ({ ok: true, data: { version: manifest.version, snapshot: snapshot(h) } });
  const value = snapshot(h); value.counts.trees = -1;
  h.chrome.tabs.sendMessage = async () => ({ ok: true, data: { version: manifest.version, snapshot: value } });
  const result = await h.invoke({ type: "AUTO_DIAGNOSE" });
  assert.equal(result.data.error, "INVALID_DIAGNOSTIC_REPORT"); assert.equal(result.data.snapshot, null);
  assert.equal(h.events.tabOptions, undefined); assert.equal(h.downloads.length, 0);
});
test("diagnostic schema rejects unbounded data and never preserves arbitrary error strings or enum values", () => {
  const h = harness(), D = h.ctx.CollectorDiagnostics;
  for (const invalid of [-1, 0.5, "1", Infinity, 10000001]) {
    const value = snapshot(h); value.layout.frames = invalid;
    assert.throws(() => D.snapshot(value), error => error.code === "INVALID_DIAGNOSTIC_REPORT");
  }
  const tooMany = snapshot(h); tooMany.samples = Array(13).fill(tooMany.samples[0]);
  assert.throws(() => D.snapshot(tooMany), error => error.code === "INVALID_DIAGNOSTIC_REPORT");
  const badRole = snapshot(h); badRole.samples[0].role = "private-name";
  assert.throws(() => D.snapshot(badRole), error => error.code === "INVALID_DIAGNOSTIC_REPORT");
  const value = snapshot(h); value.session = "PRIVATE_TOKEN";
  assert.equal(D.snapshot(value).session, "OTHER_ERROR");
});
test("acceptance report is a separate confirmed download and excludes all identifiers, content and local paths", async () => {
  const h = harness();
  h.local.values.automation = { enabled: false, account };
  h.local.values.archiveStats = { messages: 8, changes: 9 };
  h.local.values.automationStatus = { error: "PRIVATE_TOKEN", currentTitle: "private-name", exportPath: "D:\\private-path", errors: [{ code: "MESSAGE_LAYOUT_NOT_SUPPORTED", conversationId: "19:private-id" }],
    run: { startedAt: "2026-12-03T00:00:00.000Z", finishedAt: null, stage: "MESSAGES", ...Object.fromEntries(Array.from(h.ctx.CollectorDiagnostics.runKeys, key => [key, 0])), account, token: "private-token" },
    inspection: { capturedAt: "2026-12-03T00:00:00.000Z", error: null, snapshot: snapshot(h) } };
  assert.equal((await h.invoke({ type: "AUTO_REPORT" })).data.exported, true);
  const exported = h.downloads[0];
  assert.equal(exported.filename, "WorkAssistant/Diagnostics/teams-acceptance.json");
  const json = Buffer.from(exported.url.split(",")[1], "base64").toString("utf8"), output = JSON.parse(json);
  assert.equal(output.archive.messages, 8); assert.equal(output.archive.changes, 9); assert.equal(output.archive.confirmedTextExports, 0);
  assert.equal(output.error, "OTHER_ERROR"); assert.deepEqual(output.failureCodes, ["MESSAGE_LAYOUT_NOT_SUPPORTED"]);
  assert.equal(output.desktopImport, "NOT_OBSERVED_BY_EXTENSION"); assert.equal(output.historyCompleteness, "NOT_PROVEN");
  assert.equal(output.contentAccuracy, "REQUIRES_LOCAL_HUMAN_CHECK"); assert.equal(output.run.stage, "MESSAGES");
  assert.doesNotMatch(json, /private-|11111111|PRIVATE_TOKEN/);
  assert.equal(h.events.tabOptions, undefined); assert.equal(h.local.values.automation.enabled, false);
});
test("report download failure is explicit and commands remain restricted to the exact popup", async () => {
  const h = harness();
  for (const type of ["AUTO_REPORT", "AUTO_DIAGNOSE"]) {
    assert.equal(h.listener({ type }, { id: "test", url: "https://teams.cloud.microsoft/" }, () => assert.fail()), false);
    assert.equal(h.listener({ type }, { id: "other", url: h.chrome.runtime.getURL("popup.html") }, () => assert.fail()), false);
  }
  h.chrome.downloads.search = async () => [{ state: "interrupted" }];
  const result = await h.invoke({ type: "AUTO_REPORT" });
  assert.equal(result.ok, false); assert.equal(result.code, "DOWNLOAD_INTERRUPTED"); assert.equal(result.data, undefined);
});
test("progress ACK locks the account before navigation, records this run only, and rejects another account", async () => {
  const h = harness(), scanner = connectedScanner(h);
  h.local.values.automationStatus = { run: { messages: 999 }, currentTitle: "old-title", errors: [{ code: "old-error" }] };
  await h.invoke({ type: "AUTO_START", consent: true }); await scanner.start;
  assert.equal(h.local.values.automationStatus.run.messages, 0); assert.equal(h.local.values.automationStatus.currentTitle, null);
  for (const [id, stage] of ["SESSION", "LIST", "NAVIGATION", "HISTORY", "CHAT_COMPLETE"].entries()) {
    scanner.send({ type: "PROGRESS", id, data: { account, stage } });
    await until(() => scanner.replies.some(reply => reply.type === "ACK" && reply.id === id));
    assert.equal(scanner.replies.find(reply => reply.type === "ACK" && reply.id === id).ok, true);
    assert.equal(h.local.values.automation.account, account);
  }
  const evidence = h.local.values.automationStatus.run;
  assert.equal(evidence.navigated, 1); assert.equal(evidence.historySteps, 1); assert.equal(evidence.completed, 1);
  scanner.send({ type: "PROGRESS", id: "changed", data: { stage: "SESSION", account: account.replace(/^1/, "3") } });
  await until(() => h.local.values.automation.enabled === false && h.local.values.automationStatus.error === "ACCOUNT_CHANGED");
  assert.equal(scanner.replies.find(reply => reply.id === "changed").ok, false);
  assert.equal(h.local.values.automationStatus.run.failures, 1); assert.equal(h.local.values.archiveStats, undefined);
});
test("failed sweep automatically captures sanitized diagnosis without masking the failing stage or main error", async () => {
  const h = harness(), scanner = connectedScanner(h); let probes = 0;
  h.chrome.tabs.sendMessage = async (id, command) => {
    if (command.type === "PING") return { ok: true, data: { version: manifest.version } };
    assert.equal(command.type, "DIAGNOSE"); probes++;
    const value = snapshot(h); value.session = "SIGN_IN_REQUIRED"; value.conversation = "NOT_CHECKED";
    return { ok: true, data: { version: manifest.version, snapshot: value } };
  };
  await h.invoke({ type: "AUTO_START", consent: true }); await scanner.start;
  scanner.send({ type: "PROGRESS", id: "session", data: { account, stage: "SESSION" } });
  await until(() => scanner.replies.some(reply => reply.id === "session"));
  scanner.send({ type: "FAILED", code: "CHAT_LIST_NOT_SUPPORTED" });
  await until(() => h.local.values.automationStatus.inspection?.snapshot);
  const status = h.local.values.automationStatus;
  assert.equal(status.error, "CHAT_LIST_NOT_SUPPORTED"); assert.equal(status.phase, "attention");
  assert.equal(status.run.stage, "SESSION"); assert.equal(status.run.failures, 1); assert.ok(status.run.finishedAt);
  assert.equal(status.inspection.snapshot.session, "SIGN_IN_REQUIRED"); assert.equal(probes, 1);
  assert.equal(h.downloads.length, 0);
  await h.invoke({ type: "AUTO_PAUSE" });
});
