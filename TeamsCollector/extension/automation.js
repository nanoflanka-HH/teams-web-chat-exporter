"use strict";

(() => {
  const P = CollectorPolicy;
  const alarmName = "teams-dom-scan";
  let scanTask;
  let draining = false;
  let activePort;
  let statusQueue = Promise.resolve();
  let configQueue = Promise.resolve();
  const handlers = new Set();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function config() { return (await chrome.storage.local.get("automation")).automation || { enabled: false, downloads: true }; }
  function updateConfig(change) {
    const result = configQueue.then(async () => {
      const next = change(await config());
      await chrome.storage.local.set({ automation: next });
      return next;
    });
    configQueue = result.catch(() => {});
    return result;
  }
  function status(update) {
    const result = statusQueue.then(async () => {
      const { automationStatus = {} } = await chrome.storage.local.get("automationStatus");
      await chrome.storage.local.set({ automationStatus: { ...automationStatus, ...(typeof update === "function" ? update(automationStatus) : update), updatedAt: new Date().toISOString() } });
    });
    statusQueue = result.catch(() => {});
    return result;
  }
  function errorCode(error) { return error instanceof P.Fault ? error.code : "BROWSER_OPERATION_FAILED"; }
  async function ownedTab() {
    const stored = await chrome.storage.session.get("scannerTab");
    if (Number.isInteger(stored.scannerTab)) {
      let tab;
      try { tab = await chrome.tabs.get(stored.scannerTab); }
      catch { await chrome.storage.session.remove("scannerTab"); }
      if (tab && P.isTeamsPage(tab.url || tab.pendingUrl)) return tab.id;
    }
    const tab = await chrome.tabs.create({ url: "https://teams.cloud.microsoft/v2/", active: false, pinned: true });
    await chrome.storage.session.set({ scannerTab: tab.id });
    return tab.id;
  }
  async function receiver(tabId) {
    let repaired = false;
    for (let i = 0; i < 60; i++) {
      P.requireValue((await config()).enabled, "SCAN_PAUSED");
      const tab = await chrome.tabs.get(tabId);
      if (!P.isTeamsPage(tab.url || tab.pendingUrl)) throw new P.Fault("SIGN_IN_IN_SCANNER_TAB");
      if (tab.status === "complete") {
        try {
          const result = await chrome.tabs.sendMessage(tabId, { type: "PING" }, { frameId: 0 });
          if (result?.ok && result.data?.version === chrome.runtime.getManifest().version) return;
          if (!repaired) { repaired = true; await chrome.tabs.reload(tabId); }
        } catch (error) {
          if (!repaired) { repaired = true; await chrome.tabs.reload(tabId); }
          else if (i >= 55) throw new P.Fault("SCANNER_NOT_LOADED_CHECK_SITE_ACCESS");
        }
      }
      await delay(500);
    }
    throw new P.Fault("SCANNER_LOAD_TIMEOUT");
  }
  async function checkpoint(data) {
    P.requireValue(data && typeof data.account === "string" && typeof data.conversationId === "string", "INVALID_SCAN_BATCH");
    const cfg = await config();
    P.requireValue(!cfg.account || cfg.account === data.account, "ACCOUNT_CHANGED");
    const key = `checkpoint:${await CollectorArchive.hash(`${data.account}\n${data.conversationId}`)}`;
    if (data.depth === undefined) return (await chrome.storage.local.get(key))[key] || {};
    P.requireValue(Number.isInteger(data.depth) && data.depth >= 0 && data.depth <= 600, "INVALID_SCAN_BATCH");
    await chrome.storage.local.set({ [key]: { depth: data.depth, exhausted: data.exhausted === true, warning: data.warning } });
    return null;
  }
  function sweep() {
    if (!scanTask) scanTask = runSweep().finally(() => { scanTask = null; });
    return scanTask;
  }
  async function diagnose() {
    const capturedAt = new Date().toISOString();
    let result;
    try {
      const { scannerTab } = await chrome.storage.session.get("scannerTab");
      P.requireValue(Number.isInteger(scannerTab), "SCANNER_TAB_NOT_OPEN");
      let tab;
      try { tab = await chrome.tabs.get(scannerTab); }
      catch { throw new P.Fault("SCANNER_TAB_NOT_OPEN"); }
      P.requireValue(P.isTeamsPage(tab.url || tab.pendingUrl), "SIGN_IN_IN_SCANNER_TAB");
      let reply, timer;
      try {
        reply = await Promise.race([chrome.tabs.sendMessage(scannerTab, { type: "DIAGNOSE" }, { frameId: 0 }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new P.Fault("SCANNER_NOT_LOADED_CHECK_SITE_ACCESS")), 5000); })]);
      } catch (error) {
        if (error instanceof P.Fault) throw error;
        throw new P.Fault("SCANNER_NOT_LOADED_CHECK_SITE_ACCESS");
      } finally { clearTimeout(timer); }
      P.requireValue(reply?.ok, reply?.code || "BROWSER_OPERATION_FAILED");
      P.requireValue(reply.data?.version === chrome.runtime.getManifest().version, "SCANNER_VERSION_MISMATCH");
      result = { capturedAt, error: null, snapshot: CollectorDiagnostics.snapshot(reply.data.snapshot) };
    } catch (error) {
      result = { capturedAt, error: CollectorDiagnostics.code(errorCode(error)), snapshot: null };
    }
    await status({ inspection: result });
    return result;
  }
  async function report() {
    const data = await state();
    const D = CollectorDiagnostics;
    const inspection = data.status.inspection;
    const output = { schema: 1, type: "workassistant-acceptance", version: chrome.runtime.getManifest().version, generatedAt: new Date().toISOString(),
      enabled: data.config.enabled === true, run: D.run(data.status.run), error: D.code(data.status.error), downloadError: D.code(data.status.downloadError),
      failureCodes: [...new Set((data.status.errors || []).map(error => D.code(error.code)))],
      archive: { messages: D.count(data.stats.messages), changes: D.count(data.stats.changes), pendingJobs: D.count(data.pending),
        confirmedTextExports: D.count(data.status.confirmedTextExports || 0), lastExportAt: D.time(data.status.lastExportAt) },
      inspection: inspection ? { capturedAt: D.time(inspection.capturedAt), error: D.code(inspection.error), snapshot: inspection.snapshot ? D.snapshot(inspection.snapshot) : null } : null,
      desktopImport: "NOT_OBSERVED_BY_EXTENSION", contentAccuracy: "REQUIRES_LOCAL_HUMAN_CHECK", historyCompleteness: "NOT_PROVEN" };
    const path = await download(jsonUrl(output), "WorkAssistant/Diagnostics/teams-acceptance.json");
    return { exported: true, path };
  }
  async function runSweep() {
    const cfg = await config();
    if (!cfg.enabled) return;
    let diagnostics = null;
    let run = { startedAt: new Date().toISOString(), finishedAt: null, stage: "PAGE", ...Object.fromEntries(CollectorDiagnostics.runKeys.map(key => [key, 0])) };
    async function evidence(change) { run = { ...run, ...change }; await status({ run }); }
    try {
      await status({ phase: "connecting", error: null, diagnostics: null, inspection: null, currentTitle: null, errors: [], run });
      const tabId = await ownedTab();
      await receiver(tabId);
      await status({ phase: "scanning", error: null, diagnostics: null });
      await new Promise((resolve, reject) => {
        const port = chrome.tabs.connect(tabId, { name: "dom-sweep", frameId: 0 });
        activePort = port;
        let settled = false;
        let timer;
        const finish = error => {
          if (settled) return;
          settled = true; clearTimeout(timer); activePort = null; port.disconnect();
          if (error) reject(error); else resolve();
        };
        const renew = () => { clearTimeout(timer); timer = setTimeout(() => finish(new P.Fault("SCANNER_HEARTBEAT_LOST")), 45000); };
        renew();
        port.onDisconnect.addListener(() => finish(new P.Fault("SCANNER_DISCONNECTED")));
        port.onMessage.addListener(message => {
          renew();
          if (message.type === "DONE") {
            run = { ...run, stage: "COMPLETE", finishedAt: new Date().toISOString(), failures: (message.data?.errors || []).length };
            status({ phase: "waiting", run, lastSweep: run.finishedAt, conversations: message.data?.conversations, errors: message.data?.errors || [], warning: message.data?.warning }).then(() => finish(), finish); return;
          }
          if (message.type === "FAILED") {
            const keys = ["matchingRows", "semanticRows", "identifiedRows", "trees", "navigation"];
            if (message.code === "CHAT_LIST_NOT_SUPPORTED" && keys.every(key => Number.isInteger(message.diagnostics?.[key]) && message.diagnostics[key] >= 0 && message.diagnostics[key] <= 100000)) {
              diagnostics = Object.fromEntries(keys.map(key => [key, message.diagnostics[key]]));
            }
            finish(new P.Fault(/^[A-Z0-9_]+$/.test(message.code) ? message.code : "DOM_SCAN_FAILED")); return;
          }
          if (!["BATCH", "CHECKPOINT", "PROGRESS"].includes(message.type)) return;
          const task = (async () => {
            if (message.type === "PROGRESS") {
              const { account, stage } = message.data || {};
              P.requireValue(["SESSION", "LIST", "NAVIGATION", "HISTORY", "CHAT_COMPLETE"].includes(stage), "INVALID_SCAN_BATCH");
              await updateConfig(current => {
                P.requireValue(current.enabled, "SCAN_PAUSED");
                P.requireValue(typeof account === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(account), "INVALID_SCAN_ACCOUNT");
                P.requireValue(!current.account || current.account === account, "ACCOUNT_CHANGED");
                return { ...current, account };
              });
              const counter = { NAVIGATION: "navigated", HISTORY: "historySteps", CHAT_COMPLETE: "completed" }[stage];
              await evidence({ stage, ...(counter ? { [counter]: run[counter] + 1 } : {}) });
              return null;
            }
            if (message.type === "CHECKPOINT") return checkpoint(message.data);
            const batch = CollectorArchive.validate(message.data);
            await updateConfig(current => {
              P.requireValue(current.enabled, "SCAN_PAUSED");
              P.requireValue(!current.account || current.account === batch.account, "ACCOUNT_CHANGED");
              return { ...current, account: batch.account };
            });
            const saved = await CollectorArchive.save(batch);
            await evidence({ stage: "MESSAGES", batches: run.batches + 1, messages: run.messages + batch.messages.length, changed: run.changed + saved.changed,
              timestampWarnings: run.timestampWarnings + batch.messages.filter(item => item.warnings.includes("TIMESTAMP_NOT_ISO")).length,
              authorWarnings: run.authorWarnings + batch.messages.filter(item => item.warnings.includes("AUTHOR_NOT_IN_DOM")).length });
            if ((await config()).enabled) await status({ currentTitle: batch.title, phase: "scanning", lastScan: batch.scannedAt });
            void drain().catch(error => status({ downloadError: errorCode(error) }));
            return saved;
          })().then(data => { if (!settled) port.postMessage({ type: "ACK", id: message.id, ok: true, data }); }, error => {
            if (!settled) port.postMessage({ type: "ACK", id: message.id, ok: false, code: errorCode(error) });
          });
          handlers.add(task);
          void task.finally(() => handlers.delete(task));
        });
        port.postMessage({ type: "START" });
      });
      if (run.failures) await diagnose();
    } catch (error) {
      const code = errorCode(error);
      const changed = ["ACCOUNT_CHANGED", "ACCOUNT_OR_CHAT_CHANGED"].includes(code);
      if (changed) {
        await updateConfig(current => ({ ...current, enabled: false }));
        await chrome.alarms.clear(alarmName);
      }
      if (changed || (await config()).enabled) {
        await evidence({ finishedAt: new Date().toISOString(), failures: run.failures + 1 });
        await status({ phase: "attention", error: code, diagnostics });
        await diagnose();
      }
    }
  }
  async function download(url, filename) {
    const id = await chrome.downloads.download({ url, filename, saveAs: false, conflictAction: "overwrite" });
    for (let i = 0; i < 120; i++) {
      const [item] = await chrome.downloads.search({ id });
      if (item?.state === "complete") return item.filename;
      if (!item || item.state === "interrupted") throw new P.Fault("DOWNLOAD_INTERRUPTED");
      await delay(250);
    }
    await chrome.downloads.cancel(id);
    throw new P.Fault("DOWNLOAD_NOT_CONFIRMED");
  }
  function jsonUrl(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    let binary = "";
    for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return `data:application/json;base64,${btoa(binary)}`;
  }
  async function drain() {
    if (draining) return;
    draining = true;
    try {
      if (!(await config()).enabled) return;
      const { outboxIndex = [] } = await chrome.storage.local.get("outboxIndex");
      for (const textOnly of [true, false]) {
      for (const id of outboxIndex) {
        if (!(await config()).enabled) break;
        const key = `outbox:${id}`;
        const job = (await chrome.storage.local.get(key))[key];
        P.requireValue(job, "OUTBOX_JOB_MISSING");
        if (job.blocked || job.nextAttempt > Date.now()) continue;
        try {
          if (!job.exported) {
            job.exported = await download(jsonUrl(job.batch), `WorkAssistant/Inbox/${job.conversation}/${job.job}.json`);
            await chrome.storage.local.set({ [key]: job });
            await status(previous => ({ exportPath: job.exported, lastExportAt: new Date().toISOString(), confirmedTextExports: (previous.confirmedTextExports || 0) + 1 }));
          }
          if (textOnly) continue;
          const cfg = await config();
          if (cfg.downloads) for (const message of job.batch.messages) for (const asset of message.attachments) {
            if (!(await config()).enabled) throw new P.Fault("SCAN_PAUSED");
            const assetKey = await CollectorArchive.hash(`${job.batch.account}\n${job.batch.conversationId}\n${asset.url}`);
            const savedKey = `asset:${assetKey}`;
            if ((await chrome.storage.local.get(savedKey))[savedKey]) continue;
            const url = P.secureUrl(asset.url);
            P.assetKind(url.href);
            P.requireValue(await chrome.permissions.contains({ origins: [`${url.origin}/*`] }), "HOST_PERMISSION_REQUIRED");
            const { scannerTab } = await chrome.storage.session.get("scannerTab");
            P.requireValue(Number.isInteger(scannerTab), "SCANNER_DISCONNECTED");
            const reply = await chrome.tabs.sendMessage(scannerTab, { type: "DOWNLOAD", context: { account: job.batch.account, assetOrigins: [url.origin] }, url: url.href }, { frameId: 0 });
            P.requireValue(reply?.ok, reply?.code || "ASSET_DOWNLOAD_FAILED");
            const file = reply.data;
            P.requireValue(typeof file.base64 === "string" && file.base64.length <= 14 * 1024 * 1024 && /^[a-z0-9+/]*={0,2}$/i.test(file.base64)
              && typeof file.mime === "string" && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(file.mime) && !/html|javascript|ecmascript|svg|xml/i.test(file.mime), "INVALID_FILE_RESPONSE");
            const path = await download(`data:${file.mime};base64,${file.base64}`, `WorkAssistant/Attachments/${job.conversation}/${assetKey}-${P.safeFilename(asset.label)}`);
            await chrome.storage.local.set({ [savedKey]: { path, savedAt: new Date().toISOString() } });
          }
          await CollectorArchive.complete(job.job);
        } catch (error) {
          if (errorCode(error) === "SCAN_PAUSED") break;
          job.attempts++;
          job.nextAttempt = Date.now() + Math.min(3600000, 60000 * 2 ** job.attempts);
          job.blocked = job.attempts >= 3;
          job.error = errorCode(error);
          await chrome.storage.local.set({ [key]: job });
          await status({ downloadError: job.error });
        }
      }
      }
      const remaining = (await chrome.storage.local.get("outboxIndex")).outboxIndex || [];
      const jobs = await chrome.storage.local.get(remaining.map(id => `outbox:${id}`));
      await status({ downloadError: Object.values(jobs).find(job => job.error)?.error || null });
    } finally { draining = false; }
  }
  async function start(options) {
    P.requireValue(options?.consent === true, "SCAN_CONSENT_REQUIRED");
    await updateConfig(current => ({ ...current, enabled: true, downloads: options.downloads === true }));
    await chrome.alarms.create(alarmName, { periodInMinutes: 1 });
    await status({ error: null });
    void sweep();
    void drain().catch(error => status({ downloadError: errorCode(error) }));
    return null;
  }
  async function retry() {
    P.requireValue(!draining, "DOWNLOADS_BUSY");
    draining = true;
    try {
    P.requireValue((await config()).enabled, "SCAN_PAUSED");
    const { outboxIndex = [] } = await chrome.storage.local.get("outboxIndex");
    const jobs = await chrome.storage.local.get(outboxIndex.map(id => `outbox:${id}`));
    for (const [key, job] of Object.entries(jobs)) await chrome.storage.local.set({ [key]: { ...job, blocked: false, attempts: 0, nextAttempt: 0, error: null } });
    await status({ downloadError: null });
    } finally { draining = false; }
    void drain().catch(error => status({ downloadError: errorCode(error) }));
  }
  async function reset() {
    await pause();
    P.requireValue(!draining, "DOWNLOADS_BUSY");
    const granted = await chrome.permissions.getAll();
    const required = new Set(chrome.runtime.getManifest().host_permissions);
    const origins = (granted.origins || []).filter(origin => !required.has(origin));
    if (origins.length) P.requireValue(await chrome.permissions.remove({ origins }), "PERMISSION_REVOCATION_FAILED");
    await chrome.storage.local.remove(["automation", "automationStatus", "pins"]);
  }
  async function pause() {
    await updateConfig(current => ({ ...current, enabled: false }));
    await chrome.alarms.clear(alarmName);
    if (activePort) activePort.disconnect();
    if (scanTask) await scanTask;
    await Promise.all([...handlers]);
    await status({ phase: "paused" });
    return null;
  }
  async function state() {
    const data = await chrome.storage.local.get(["automationStatus", "archiveStats", "outboxIndex"]);
    const { scannerTab } = await chrome.storage.session.get("scannerTab");
    return { config: await config(), status: data.automationStatus || { phase: "idle" }, stats: data.archiveStats || { messages: 0, changes: 0 }, pending: data.outboxIndex?.length || 0, scannerTab };
  }
  async function resume() {
    if (!(await config()).enabled) return;
    await chrome.alarms.create(alarmName, { periodInMinutes: 1 });
    void sweep(); void drain().catch(error => status({ downloadError: errorCode(error) }));
  }
  chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === alarmName) void resume().catch(error => status({ phase: "attention", error: errorCode(error) })); });
  chrome.runtime.onStartup.addListener(() => { void resume().catch(error => status({ phase: "attention", error: errorCode(error) })); });
  chrome.runtime.onInstalled.addListener(() => { void resume().catch(error => status({ phase: "attention", error: errorCode(error) })); });
   Object.defineProperty(globalThis, "CollectorAutomation", { value: Object.freeze({ start, pause, state, resume, ownedTab, retry, reset, diagnose, report }) });
})();