"use strict";

(() => {
  const P = CollectorPolicy;
  const rowSelector = '[data-tid="chat-list-item"], [data-tid="chat-list-item-container"], [data-tid="chat-list-tree-item"]';
  const semanticRowSelector = '[role="treeitem"], [role="listitem"], [role="option"]';
  const chatNames = new Set(["chat", "chats", "chat and channels", "chats and channels", "聊天", "交談", "聊天與頻道", "聊天和頻道", "交談與頻道"]);
  const sectionNames = new Set([...chatNames, "favorites", "favourites", "recent", "pinned", "我的最愛", "最愛", "最近", "最近的聊天", "釘選", "已釘選"]);
  const itemSelector = '[data-tid="chat-pane-item"]';
  const messageSelector = '[data-tid="chat-pane-message"][data-mid], [id^="message-body-"][aria-labelledby]';
  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new P.Fault("SCAN_PAUSED")); return; }
    const abort = () => { clearTimeout(timer); reject(new P.Fault("SCAN_PAUSED")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
  function conversationId(row) {
    const candidates = [row, ...row.querySelectorAll('[data-conversation-id], [data-chat-id], [data-itemid], a[href]')];
    for (const node of candidates) {
      for (const name of ["data-conversation-id", "data-chat-id", "data-itemid", "id", "href"]) {
        const raw = node.getAttribute(name);
        if (!raw) continue;
        if (name === "href") {
          let url;
          try { url = new URL(raw, location.href); } catch { continue; }
          if (url.origin !== location.origin) continue;
        }
        let decoded;
        try { decoded = decodeURIComponent(raw); } catch { throw new P.Fault("CHAT_ID_NOT_SUPPORTED"); }
        const match = decoded.match(/(?:^|[\s/_=\-])(19:[a-z0-9._:@-]+|48:notes)(?=$|[\s/?&#])/i);
        if (match && match[1].length <= 512) return match[1];
      }
    }
    return null;
  }
  function visible(node) {
    return !node.closest('[hidden], [inert], [aria-hidden="true"]') && node.getBoundingClientRect().height > 0
      && getComputedStyle(node).visibility !== "hidden";
  }
  function nameOf(node) {
    const labelled = (node.getAttribute("aria-labelledby") || "").split(/\s+/).map(id => document.getElementById(id)?.textContent || "").join(" ").trim();
    return (node.getAttribute("aria-label") || labelled || node.getAttribute("title") || node.textContent || "")
      .trim().toLowerCase().replace(/\s+/g, " ").replace(/\s*[（(](?:ctrl|alt|⌘).*$/i, "");
  }
  function listRoots() {
    const known = [...document.querySelectorAll('[data-tid*="chat-list"]')].filter(node => !node.matches(rowSelector) && !node.closest('[data-tid="chat-pane"]'));
    const labelled = [...document.querySelectorAll('[role="tree"], [role="list"], [role="listbox"]')].filter(node => chatNames.has(nameOf(node)));
    return [...new Set([...known, ...labelled])].filter(visible);
  }
  function rows() {
    const seen = new Set();
    const candidates = [...new Set([...document.querySelectorAll(rowSelector), ...listRoots().flatMap(root => [...root.querySelectorAll(semanticRowSelector)])])];
    const result = [];
    for (const row of candidates) {
      if (!visible(row) || row.hasAttribute("aria-expanded") || row.closest('[data-tid="chat-pane"]')
        || result.some(parent => parent.contains(row))) continue;
      const id = conversationId(row);
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      result.push(row);
    }
    return result;
  }
  function navigationButtons() {
    return [...document.querySelectorAll('nav button, nav [role="button"], nav a[href], [role="navigation"] button, [role="navigation"] [role="button"], [role="navigation"] a[href], [data-tid="app-bar"] button, [data-tid="app-bar"] [role="button"], [data-tid="app-bar-chat"]')]
      .filter(node => visible(node) && !node.disabled && node.getAttribute("aria-disabled") !== "true"
        && !node.closest('[data-tid="chat-pane"]') && chatNames.has(nameOf(node)))
      .filter(node => !node.matches('a[href]') || new URL(node.getAttribute("href"), location.href).origin === location.origin);
  }
  async function prepare(account, signal) {
    let navigated = false;
    const expanded = new Set();
    for (let attempt = 0; attempt < 40; attempt++) {
      P.requireValue(!signal.aborted, "SCAN_PAUSED");
      P.requireValue(CollectorSession.account() === account, "ACCOUNT_CHANGED");
      const section = listRoots().flatMap(root => [...root.querySelectorAll('[aria-expanded="false"]')])
        .find(node => visible(node) && sectionNames.has(nameOf(node)) && !expanded.has(nameOf(node)));
      if (section && expanded.size < 10) {
        expanded.add(nameOf(section)); section.click();
      } else {
        const found = rows();
        if (found.length) return found;
        if (!navigated && attempt >= 2) {
          const buttons = navigationButtons();
          P.requireValue(buttons.length <= 1, "CHAT_NAVIGATION_AMBIGUOUS");
          if (buttons.length) { buttons[0].click(); navigated = true; }
        }
      }
      await sleep(500, signal);
    }
    throw new P.Fault("CHAT_LIST_NOT_SUPPORTED");
  }
  function diagnostics() {
    const found = rows();
    return { matchingRows: document.querySelectorAll(rowSelector).length, semanticRows: listRoots().reduce((count, root) => count + root.querySelectorAll(semanticRowSelector).length, 0),
      identifiedRows: found.filter(row => conversationId(row)).length, trees: document.querySelectorAll('[role="tree"]').length, navigation: navigationButtons().length };
  }
  function probe() {
    const D = CollectorDiagnostics;
    let session = null, conversation = "NOT_CHECKED", rowError = null;
    try {
      const account = CollectorSession.account();
      try { CollectorSession.activeConversation(account); conversation = null; }
      catch (error) { if (!(error instanceof P.Fault)) throw error; conversation = D.code(error.code); }
    } catch (error) { if (!(error instanceof P.Fault)) throw error; session = D.code(error.code); }
    let measured = { matchingRows: document.querySelectorAll(rowSelector).length, semanticRows: 0, identifiedRows: 0, trees: document.querySelectorAll('[role="tree"]').length, navigation: 0 };
    try { measured = diagnostics(); }
    catch (error) { if (!(error instanceof P.Fault)) throw error; rowError = D.code(error.code); }
    const roleOf = node => D.roles.includes(node?.getAttribute("role")) ? node.getAttribute("role") : "other";
    const histogram = nodes => {
      const result = Object.fromEntries(D.roles.map(role => [role, 0]));
      for (const node of nodes) result[roleOf(node)]++;
      return result;
    };
    const candidates = [...new Set(document.querySelectorAll('nav, [role="navigation"], [role="tree"], [role="list"], [role="listbox"], [role="grid"], [role="tablist"], [data-tid*="chat-list"]'))];
    const samples = candidates.slice(0, 12).map(node => ({ tag: D.tags.includes(node.tagName) ? node.tagName : "OTHER", role: roleOf(node), parentRole: roleOf(node.parentElement),
      visible: visible(node), chatLabel: chatNames.has(nameOf(node)), hasId: node.hasAttribute("id"), hasTid: node.hasAttribute("data-tid"),
      hasChatId: node.hasAttribute("data-conversation-id") || node.hasAttribute("data-chat-id"), hasItemId: node.hasAttribute("data-itemid"),
      hasLabel: node.hasAttribute("aria-label") || node.hasAttribute("aria-labelledby"), expanded: ["true", "false"].includes(node.getAttribute("aria-expanded")) ? node.getAttribute("aria-expanded") : "absent",
      scrollable: /auto|scroll/.test(getComputedStyle(node).overflowY) && node.clientHeight > 0, children: histogram(node.children) }));
    return D.snapshot({ counts: measured, layout: { messageItems: document.querySelectorAll(itemSelector).length, messageBodies: document.querySelectorAll(messageSelector).length,
      contents: document.querySelectorAll('[data-tid="message-body"], [id^="content-"]').length, authors: document.querySelectorAll('[data-tid="message-author-name"], [id^="author-"]').length,
      timestamps: document.querySelectorAll('time, [data-tid="timestamp"], [data-tid="message-timestamp"]').length, frames: document.querySelectorAll('iframe').length },
      roles: histogram(document.querySelectorAll('[role]')), session, conversation, rowError, samples, truncated: candidates.length > 12 });
  }
  function rowKey(row) {
    const id = conversationId(row);
    if (id) return `conversation:${id}`;
    const key = row.id || row.getAttribute("data-itemid") || row.getAttribute("aria-posinset");
    if (key) return `row:${key}`;
    const list = scroller(row);
    return `position:${Math.round(row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop)}:${nameOf(row)}`;
  }
  function scroller(node) {
    for (let parent = node?.parentElement; parent; parent = parent.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(parent).overflowY) && parent.clientHeight > 0) return parent;
    }
    throw new P.Fault("SCROLL_CONTAINER_NOT_SUPPORTED");
  }
  function items() {
    const primary = [...document.querySelectorAll(itemSelector)].filter(item => item.querySelector(messageSelector));
    return primary.length ? primary : [...document.querySelectorAll(messageSelector)].filter(item => !item.parentElement?.closest(messageSelector));
  }
  function referenced(root, prefix) {
    const id = (root.getAttribute("aria-labelledby") || "").split(/\s+/).find(value => value.startsWith(prefix));
    return id ? document.getElementById(id) : null;
  }
  async function messages() {
    const result = [];
    for (const item of items()) {
      const body = item.matches(messageSelector) ? item : item.querySelector(messageSelector);
      const id = body.getAttribute("data-mid") || body.id.replace(/^message-body-/, "");
      P.requireValue(id, "MESSAGE_ID_MISSING");
      const content = body.querySelector('[data-tid="message-body"], [id^="content-"]');
      P.requireValue(content, "MESSAGE_LAYOUT_NOT_SUPPORTED");
      const warnings = [];
      const author = item.querySelector('[data-tid="message-author-name"], [id^="author-"]') || referenced(body, "author-");
      const time = item.querySelector('time, [data-tid="timestamp"], [data-tid="message-timestamp"]') || referenced(body, "timestamp-");
      const rawTime = time?.getAttribute("datetime") || time?.getAttribute("data-timestamp") || time?.getAttribute("title") || time?.textContent?.trim() || "";
      const timestamp = Number.isFinite(Date.parse(rawTime)) ? new Date(rawTime).toISOString() : rawTime;
      if (!author) warnings.push("AUTHOR_NOT_IN_DOM");
      if (!timestamp || !Number.isFinite(Date.parse(timestamp))) warnings.push("TIMESTAMP_NOT_ISO");
      const attachments = [];
      for (const element of content.querySelectorAll('img[src], a[href]')) {
        const value = element.getAttribute(element.tagName === "IMG" ? "src" : "href");
        try {
          const url = new URL(value, location.href).href;
          const kind = P.assetKind(url);
          if (!attachments.some(asset => asset.url === url)) attachments.push({ url, kind, label: (element.getAttribute("download") || element.getAttribute("alt") || element.textContent?.trim() || "image").slice(0, 256) });
        } catch (error) {
          if (!(error instanceof P.Fault) && !(error instanceof TypeError)) throw error;
          if (element.tagName === "IMG") warnings.push("IMAGE_SOURCE_NOT_SUPPORTED");
        }
      }
      const message = { id, author: author?.textContent?.trim() || "（畫面未提供作者）", authorId: body.getAttribute("data-author-id") || "",
        timestamp, text: content.innerText.trim(), type: "dom", edited: Boolean(item.querySelector('[data-tid="message-edited"]')),
        deleted: Boolean(item.querySelector('[data-tid="message-deleted"]')), attachments, warnings: [...new Set(warnings)] };
      P.requireValue(message.text.length <= 200000, "MESSAGE_TOO_LARGE");
      message.version = await CollectorArchive.hash(JSON.stringify(message));
      result.push(message);
    }
    return result;
  }
  function signature() { return items().map(item => item.getAttribute("data-mid") || item.querySelector("[data-mid]")?.getAttribute("data-mid") || item.id).join("|"); }
  async function waitForChat(id, account, before, previous, wasCurrent, signal) {
    let matchedNavigation = false;
    for (let i = 0; i < 40; i++) {
      await sleep(300, signal);
      P.requireValue(CollectorSession.account() === account, "ACCOUNT_CHANGED");
      let active;
      try { active = CollectorSession.activeConversation(account); }
      catch (error) { if (!(error instanceof P.Fault) || !["OPEN_A_CHAT_FIRST", "CHAT_TYPE_NOT_SUPPORTED"].includes(error.code)) throw error; }
      const matched = active && (!id || active === id) && (id || wasCurrent || active !== previous)
        && !document.querySelector('[data-tid="chat-pane"] [aria-busy="true"]');
      matchedNavigation = Boolean(matched);
      if (matched
        && (wasCurrent || signature() !== before)) {
        await sleep(700, signal);
        if (CollectorSession.activeConversation(account) === active && items().length) return active;
      }
    }
    throw new P.Fault(matchedNavigation && !items().length ? "EMPTY_OR_UNSUPPORTED_MESSAGE_LAYOUT" : "CHAT_NAVIGATION_NOT_CONFIRMED");
  }
  async function sweep({ emit, checkpoint, progress = async () => {}, signal }) {
    const account = CollectorSession.account();
    await progress({ stage: "SESSION", account });
    const firstRows = await prepare(account, signal);
    await progress({ stage: "LIST", account });
    let list = scroller(firstRows[0]);
    list.scrollTop = 0;
    await sleep(500, signal);
    const visited = new Set();
    const attempted = new Set();
    const errors = [];
    let stagnant = 0;
    for (let page = 0; page < 500; page++) {
      P.requireValue(CollectorSession.account() === account, "ACCOUNT_CHANGED");
      let processed = 0;
      for (let row; (row = rows().find(candidate => !visited.has(conversationId(candidate)) && !attempted.has(rowKey(candidate)))); ) {
        let id = conversationId(row);
        attempted.add(rowKey(row));
        processed++;
        try {
        const title = (row.querySelector('[data-tid="chat-title"]')?.textContent || row.getAttribute("aria-label") || row.textContent || id).trim().slice(0, 1024);
        const before = signature();
        let current = null;
        try { current = CollectorSession.activeConversation(account); }
        catch (error) { if (!(error instanceof P.Fault) || !["OPEN_A_CHAT_FIRST", "CHAT_TYPE_NOT_SUPPORTED"].includes(error.code)) throw error; }
        const selected = row.matches('[aria-selected="true"], [aria-current="page"], [aria-current="true"]');
        P.requireValue(!signal.aborted, "SCAN_PAUSED");
        row.click();
        id = await waitForChat(id, account, before, current, id ? current === id : selected, signal);
        if (visited.has(id)) continue;
        visited.add(id);
        await progress({ stage: "NAVIGATION", account });
        P.requireValue(items().length, "EMPTY_OR_UNSUPPORTED_MESSAGE_LAYOUT");
        let pane = scroller(items()[0]);
        pane.scrollTop = pane.scrollHeight;
        await sleep(500, signal);
        const previous = await checkpoint({ account, conversationId: id });
        const depth = Math.min((previous.depth || 0) + 6, 600);
        const observed = new Map();
        let idle = 0;
        let exhausted = false;
        const cutoff = new Date(); cutoff.setFullYear(cutoff.getFullYear() - 1);
        for (let step = 0; step <= depth; step++) {
          P.requireValue(CollectorSession.account() === account && CollectorSession.activeConversation(account) === id, "ACCOUNT_OR_CHAT_CHANGED");
          const visible = await messages();
          const fresh = visible.filter(message => observed.get(message.id) !== message.version);
          for (const message of fresh) observed.set(message.id, message.version);
          for (const message of fresh) {
            await emit({ schema: 1, account, conversationId: id, title, scannedAt: new Date().toISOString(), warnings: [], messages: [message] });
          }
          const dated = visible.map(message => Date.parse(message.timestamp)).filter(Number.isFinite);
          if (dated.some(date => date < cutoff.getTime())) { exhausted = true; break; }
          idle = fresh.length ? 0 : idle + 1;
          if (idle >= 4 && pane.scrollTop <= 1) { exhausted = true; break; }
          if (step === depth) break;
          await progress({ stage: "HISTORY", account });
          pane.scrollTop = Math.max(0, pane.scrollTop - Math.max(250, pane.clientHeight * .75));
          pane.dispatchEvent(new Event("scroll", { bubbles: true }));
          await sleep(850, signal);
          pane = scroller(items()[0]);
        }
        await checkpoint({ account, conversationId: id, depth, exhausted, warning: !exhausted && depth === 600 ? "HISTORY_SCAN_LIMIT" : "HISTORY_NOT_PROVEN_COMPLETE" });
        await progress({ stage: "CHAT_COMPLETE", account });
        } catch (error) {
          if (!(error instanceof P.Fault) || !["CHAT_NAVIGATION_NOT_CONFIRMED", "EMPTY_OR_UNSUPPORTED_MESSAGE_LAYOUT", "MESSAGE_LAYOUT_NOT_SUPPORTED", "SCROLL_CONTAINER_NOT_SUPPORTED", "MESSAGE_TOO_LARGE", "SCAN_BATCH_TOO_LARGE"].includes(error.code)) throw error;
          errors.push({ conversationId: id, code: error.code });
        }
      }
      list = scroller((await prepare(account, signal))[0]);
      if (!processed && list.scrollTop + list.clientHeight >= list.scrollHeight - 2) stagnant++;
      else stagnant = 0;
      if (stagnant >= 3) return { conversations: visited.size, errors, warning: "DOM_LIST_END_NOT_ALL_ACCOUNT_HISTORY" };
      list.scrollTop += Math.max(200, list.clientHeight * .8);
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
      await sleep(650, signal);
    }
    throw new P.Fault("CHAT_LIST_SCAN_LIMIT");
  }
  Object.defineProperty(globalThis, "CollectorDom", { value: Object.freeze({ conversationId, rows, messages, prepare, diagnostics, probe, sweep }) });
})();