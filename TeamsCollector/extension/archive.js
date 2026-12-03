"use strict";

(() => {
  const P = CollectorPolicy;
  let queue = Promise.resolve();
  function serialized(action) {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  }
  async function hash(value) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  }
  function bounded(value, length, code) {
    P.requireValue(typeof value === "string" && value.length <= length && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value), code);
    return value;
  }
  function validate(input) {
    const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
    P.requireValue(input?.schema === 1 && typeof input.account === "string" && new RegExp(`^${uuid}\\.${uuid}$`, "i").test(input.account), "INVALID_SCAN_ACCOUNT");
    P.requireValue(typeof input.conversationId === "string" && /^(?:19:[a-z0-9_.@:-]+|48:notes)$/i.test(input.conversationId), "INVALID_SCAN_CONVERSATION");
    P.requireValue(Array.isArray(input.messages) && input.messages.length <= 100, "INVALID_SCAN_BATCH");
    const messages = input.messages.map(message => {
      P.requireValue(message && typeof message.id === "string" && message.id.length > 0 && !/\s/.test(message.id), "MESSAGE_ID_MISSING");
      P.requireValue(typeof message.version === "string" && message.version.trim().length > 0, "INVALID_MESSAGE");
      const messageWarnings = warnings(message.warnings);
      P.requireValue(messageWarnings.includes("TIMESTAMP_NOT_ISO") || isoTimestamp(message.timestamp), "INVALID_MESSAGE");
      const attachments = message.attachments;
      P.requireValue(Array.isArray(attachments) && attachments.length <= 100, "INVALID_ATTACHMENT_METADATA");
      return {
        id: bounded(message.id, 512, "INVALID_MESSAGE"), author: bounded(message.author, 1024, "INVALID_MESSAGE"),
        authorId: bounded(message.authorId, 1024, "INVALID_MESSAGE"), timestamp: bounded(message.timestamp, 256, "INVALID_MESSAGE"),
        text: bounded(message.text, 200000, "MESSAGE_TOO_LARGE"), type: "dom",
        version: bounded(message.version, 128, "INVALID_MESSAGE"), edited: message.edited === true, deleted: message.deleted === true,
        attachments: attachments.map(asset => ({ url: P.secureUrl(bounded(asset.url, 8192, "INVALID_ATTACHMENT_METADATA")).href,
          label: bounded(asset.label, 256, "INVALID_ATTACHMENT_METADATA"), kind: P.assetKind(asset.url) })),
        warnings: messageWarnings
      };
    });
    const batch = { schema: 1, account: input.account.toLowerCase(),
      conversationId: bounded(input.conversationId, 512, "INVALID_SCAN_CONVERSATION"),
      title: bounded(input.title, 1024, "INVALID_SCAN_CONVERSATION"),
      scannedAt: bounded(input.scannedAt, 64, "INVALID_SCAN_BATCH"), warnings: warnings(input.warnings), messages };
    P.requireValue(isoTimestamp(batch.scannedAt), "INVALID_SCAN_BATCH");
    P.requireValue(new TextEncoder().encode(JSON.stringify(batch)).byteLength <= 1024 * 1024, "SCAN_BATCH_TOO_LARGE");
    return batch;
  }
  function isoTimestamp(value) {
    return typeof value === "string" && value.length <= 40 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
  }
  function warnings(value) {
    P.requireValue(Array.isArray(value) && value.length <= 100 && value.every(item => typeof item === "string" && /^[A-Z0-9_:-]{1,128}$/.test(item)), "INVALID_SCAN_BATCH");
    return [...new Set(value)];
  }
  async function saveBatch(input) {
    const batch = validate(input);
    const conversation = await hash(`${batch.account}\n${batch.conversationId}`);
    const keyed = await Promise.all(batch.messages.map(async message => ({ key: `message:${conversation}:${await hash(message.id)}`, message })));
    const previous = await chrome.storage.local.get(keyed.map(item => item.key));
    const changed = keyed.filter(item => JSON.stringify(previous[item.key]?.message) !== JSON.stringify(item.message));
    if (!changed.length) return { changed: 0, conversation };
    const update = {};
    for (const item of changed) update[item.key] = { account: batch.account, conversationId: batch.conversationId, title: batch.title, message: item.message };
    const outgoing = { ...batch, messages: changed.map(item => item.message) };
    const job = await hash(JSON.stringify(outgoing));
    update[`outbox:${job}`] = { batch: outgoing, conversation, job, attempts: 0, nextAttempt: 0, assets: {} };
    const { outboxIndex = [], archiveStats = { messages: 0, changes: 0 } } = await chrome.storage.local.get(["outboxIndex", "archiveStats"]);
    update.outboxIndex = [...new Set([...outboxIndex, job])];
    update.archiveStats = { messages: archiveStats.messages + changed.filter(item => !previous[item.key]).length, changes: archiveStats.changes + changed.length };
    const metaKey = `conversation:${conversation}`;
    update[metaKey] = { account: batch.account, conversationId: batch.conversationId, title: batch.title, scannedAt: batch.scannedAt, warnings: batch.warnings };
    await chrome.storage.local.set(update);
    return { changed: changed.length, conversation };
  }
  async function complete(job) {
    return serialized(async () => {
      const { outboxIndex = [] } = await chrome.storage.local.get("outboxIndex");
      await chrome.storage.local.set({ outboxIndex: outboxIndex.filter(id => id !== job) });
      await chrome.storage.local.remove(`outbox:${job}`);
    });
  }
  Object.defineProperty(globalThis, "CollectorArchive", { value: Object.freeze({ hash, validate, save: input => serialized(() => saveBatch(input)), complete }) });
})();