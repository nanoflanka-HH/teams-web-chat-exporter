"use strict";

chrome.runtime.onConnect.addListener(port => {
  if (port.sender?.id !== chrome.runtime.id || port.name !== "dom-sweep") return;
  const controller = new AbortController();
  const pending = new Map();
  let sequence = 0;
  let started = false;
  const heartbeat = setInterval(() => { if (!controller.signal.aborted) port.postMessage({ type: "HEARTBEAT" }); }, 20000);
  function ask(type, data) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new CollectorPolicy.Fault("ARCHIVE_ACK_TIMEOUT")); }, 30000);
      pending.set(id, { resolve, reject, timer });
      port.postMessage({ type, id, data });
    });
  }
  port.onDisconnect.addListener(() => {
    controller.abort(); clearInterval(heartbeat);
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new CollectorPolicy.Fault("SCAN_PAUSED")); }
    pending.clear();
  });
  port.onMessage.addListener(command => {
    if (command.type === "ACK") {
      const request = pending.get(command.id);
      if (!request) return;
      clearTimeout(request.timer); pending.delete(command.id);
      if (command.ok) request.resolve(command.data);
      else request.reject(new CollectorPolicy.Fault(command.code));
    }
    if (command.type !== "START" || started) return;
    started = true;
    CollectorDom.sweep({ emit: batch => ask("BATCH", batch), checkpoint: data => ask("CHECKPOINT", data), signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) port.postMessage({ type: "DONE", data }); }, error => {
        if (!controller.signal.aborted) {
          const code = error instanceof CollectorPolicy.Fault ? error.code : "DOM_SCAN_FAILED";
          port.postMessage({ type: "FAILED", code, ...(code === "CHAT_LIST_NOT_SUPPORTED" ? { diagnostics: CollectorDom.diagnostics() } : {}) });
        }
      })
      .finally(() => clearInterval(heartbeat));
  });
});