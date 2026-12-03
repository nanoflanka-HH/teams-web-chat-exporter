"use strict";

(() => {
  const P = CollectorPolicy;

  function decode(value) {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
    return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
      if (entity[0] !== "#") return named[entity.toLowerCase()] ?? match;
      const number = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return number > 0 && number <= 0x10ffff && !(number >= 0xd800 && number <= 0xdfff)
        ? String.fromCodePoint(number) : "\ufffd";
    });
  }

  function text(value) {
    P.requireValue(typeof value === "string" && value.length <= 200000, "MESSAGE_TOO_LARGE");
    return decode(value.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
      .replace(/<br\b[^>]*>|<\/(?:p|div|li|tr)>/gi, "\n").replace(/<[^>]*>/g, "")).trim();
  }

  function message(raw) {
    P.requireValue(raw && typeof raw === "object" && typeof raw.id === "string", "INVALID_MESSAGE");
    const attachments = [];
    const warnings = [];
    function add(url, label) {
      try {
        const kind = P.assetKind(url);
        if (!attachments.some(item => item.url === url)) attachments.push({ url, label: String(label || "attachment").slice(0, 256), kind });
      } catch (error) {
        if (!(error instanceof P.Fault)) throw error;
        warnings.push(error.code);
      }
    }
    const content = typeof raw.content === "string" ? raw.content : "";
    P.requireValue(content.length <= 200000, "MESSAGE_TOO_LARGE");
    const images = content.matchAll(/<img\b[^>]*\bsrc\s*=\s*(["'])(.*?)\1[^>]*>/gi);
    for (const image of images) add(decode(image[2]), "image");
    if (raw.properties?.files) {
      let files = raw.properties.files;
      if (typeof files === "string") {
        try { files = JSON.parse(files); } catch { throw new P.Fault("INVALID_ATTACHMENT_METADATA"); }
      }
      P.requireValue(Array.isArray(files), "INVALID_ATTACHMENT_METADATA");
      for (const file of files) {
        P.requireValue(file && typeof file === "object", "INVALID_ATTACHMENT_METADATA");
        add(file.objectUrl || file.baseUrl, file.fileName || file.title);
      }
    }
    P.requireValue(attachments.length <= 100, "TOO_MANY_ATTACHMENTS");
    return {
      id: raw.id, authorId: String(raw.from || ""), author: String(raw.imdisplayname || "Unknown sender"),
      timestamp: String(raw.composetime || raw.originalarrivaltime || ""),
      text: raw.messagetype === "Text" ? content : text(content),
      type: String(raw.messagetype || "unknown"), version: String(raw.version || ""),
      edited: Boolean(raw.properties?.edittime), deleted: Boolean(raw.properties?.deletetime),
      attachments, warnings: [...new Set(warnings)]
    };
  }

  Object.defineProperty(globalThis, "CollectorModel", { value: Object.freeze({ text, message }) });
})();