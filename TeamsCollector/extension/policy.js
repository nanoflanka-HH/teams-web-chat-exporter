"use strict";

(() => {
  class Fault extends Error {
    constructor(code) { super(code); this.name = "CollectorFault"; this.code = code; }
  }

  function requireValue(condition, code) {
    if (!condition) throw new Fault(code);
  }

  function secureUrl(value) {
    requireValue(typeof value === "string" && value.length <= 8192, "INVALID_URL");
    let url;
    try { url = new URL(value); } catch { throw new Fault("INVALID_URL"); }
    requireValue(url.protocol === "https:" && !url.username && !url.password
      && !url.port && !url.hash && !url.hostname.endsWith("."), "INVALID_URL");
    return url;
  }

  function isTeamsPage(value) {
    try {
      return ["teams.microsoft.com", "teams.cloud.microsoft"].includes(secureUrl(value).hostname);
    } catch (error) {
      if (error instanceof Fault) return false;
      throw error;
    }
  }

  function validService(value) {
    const url = secureUrl(value);
    requireValue(/^[a-z0-9-]+\.(?:ng\.msg\.teams\.microsoft\.com|asm\.skype\.com)$/.test(url.hostname)
      && url.pathname === "/" && !url.search, "SERVICE_NOT_SUPPORTED");
    return url.origin;
  }

  function assetKind(value) {
    const url = secureUrl(value);
    requireValue(![...url.searchParams.keys()].some(key =>
      /^(?:url|sourceurl|source|target|returnurl|redirect.*)$/i.test(key)), "PROXY_NOT_ALLOWED");
    if (/^[a-z0-9-]+\.sharepoint\.com$/.test(url.hostname)) return "sharepoint";
    if (/^[a-z0-9-]+\.(?:asm\.skype\.com|asyncgw\.teams\.microsoft\.com)$/.test(url.hostname)
      && /^\/v1\/(?:[a-f0-9-]{36}\/)?objects\/[^/]+\/views\/[^/]+\/?$/i.test(url.pathname)) {
      return "image";
    }
    throw new Fault("ASSET_NOT_SUPPORTED");
  }

  function validAssetOrigin(value) {
    const url = secureUrl(value);
    requireValue(url.pathname === "/" && !url.search, "INVALID_ORIGIN");
    requireValue(/^[a-z0-9-]+\.(?:sharepoint\.com|asm\.skype\.com|asyncgw\.teams\.microsoft\.com)$/.test(url.hostname),
      "ASSET_NOT_SUPPORTED");
    return url.origin;
  }

  function imageRequestUrl(value, account, region) {
    requireValue(assetKind(value) === "image", "ASSET_NOT_SUPPORTED");
    const prefixes = { emea: "eu", amer: "na", apac: "as", uk: "uk", au: "au", in: "in", jp: "jp" };
    requireValue(Object.hasOwn(prefixes, region), "IMAGE_REGION_NOT_SUPPORTED");
    const user = String(account).split(".")[0];
    requireValue(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(user), "ACCOUNT_NOT_SUPPORTED");
    const source = secureUrl(value);
    const objectPath = source.pathname.replace(/^\/v1\/(?:[a-f0-9-]{36}\/)?/i, "");
    const target = new URL(`https://${prefixes[region]}-prod.asyncgw.teams.microsoft.com/v1/${user}/${objectPath}`);
    target.search = source.search;
    target.searchParams.set("v", "1");
    requireValue(assetKind(target.href) === "image", "ASSET_NOT_SUPPORTED");
    return target.href;
  }

  function assertRequest(kind, value, context = {}) {
    const url = secureUrl(value);
    if (kind === "discovery") {
      requireValue(url.href === "https://authsvc.teams.microsoft.com/v1.0/authz", "REQUEST_BLOCKED");
    } else if (kind === "messages") {
      requireValue(url.origin === validService(context.service), "REQUEST_BLOCKED");
      const prefix = `/v1/users/ME/conversations/${encodeURIComponent(context.conversationId)}/messages`;
      requireValue(url.pathname === prefix, "REQUEST_BLOCKED");
      const allowed = new Set(["pageSize", "startTime", "view", "syncState", "startTimeInclusive", "endTime"]);
      requireValue([...url.searchParams.keys()].every(key => allowed.has(key)), "CURSOR_NOT_SUPPORTED");
    } else if (kind === "asset") {
      assetKind(value);
      requireValue(Array.isArray(context.assetOrigins) && context.assetOrigins.includes(url.origin), "ORIGIN_NOT_APPROVED");
    } else {
      throw new Fault("REQUEST_BLOCKED");
    }
    return url;
  }

  async function readLimited(response, maximum) {
    requireValue(response.ok && !response.redirected && response.type !== "opaqueredirect", "HTTP_RESPONSE_REJECTED");
    requireValue(Number(response.headers.get("content-length") || 0) <= maximum, "RESPONSE_TOO_LARGE");
    requireValue(response.body, "EMPTY_RESPONSE");
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        requireValue(length <= maximum, "RESPONSE_TOO_LARGE");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  }

  async function request(kind, value, context, token) {
    const url = assertRequest(kind, value, context);
    requireValue(typeof token === "string" && token.length > 0, "TOKEN_MISSING");
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 20000);
    try {
      const response = await fetch(url.href, {
        method: kind === "discovery" ? "POST" : "GET",
        headers: { Authorization: `Bearer ${token}`, ...(kind === "discovery" ? { "Content-Type": "application/json" } : {}) },
        ...(kind === "discovery" ? { body: "{}" } : {}),
        credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        cache: "no-store", signal: timeout.signal
      });
      if (response.status === 401) throw new Fault("SIGN_IN_REQUIRED");
      if (response.status === 403) throw new Fault("ACCESS_DENIED");
      if (response.status === 429) throw new Fault("RATE_LIMITED");
      const bytes = await readLimited(response, kind === "asset" ? 10 * 1024 * 1024 : 4 * 1024 * 1024);
      if (kind === "asset") {
        const mime = (response.headers.get("content-type") || "application/octet-stream").split(";")[0].toLowerCase().trim();
        requireValue(!/(?:html|javascript|ecmascript|svg|xml)/.test(mime), "ACTIVE_CONTENT_BLOCKED");
        return { bytes, mime };
      }
      requireValue((response.headers.get("content-type") || "").toLowerCase().includes("json"), "INVALID_API_RESPONSE");
      let data;
      try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Fault("INVALID_API_RESPONSE"); }
      requireValue(data && typeof data === "object" && !Array.isArray(data), "INVALID_API_RESPONSE");
      return data;
    } catch (error) {
      if (error instanceof Fault) throw error;
      throw new Fault("NETWORK_OR_REDIRECT_BLOCKED");
    } finally { clearTimeout(timer); }
  }

  function safeFilename(value) {
    let name = String(value || "attachment").replace(/[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/g, "_")
      .replace(/^\.+|[. ]+$/g, "").slice(0, 110);
    if (!name) name = "attachment";
    if (/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) name = `_${name}`;
    if (/\.(?:html?|svg|xml|js|mjs|exe|com|msi|bat|cmd|ps1|vbs|lnk|url|scr|hta)$/i.test(name)) name += ".download";
    return name;
  }

  Object.defineProperty(globalThis, "CollectorPolicy", { value: Object.freeze({
    Fault, requireValue, secureUrl, isTeamsPage, validService, assetKind, validAssetOrigin,
    imageRequestUrl, assertRequest, request, readLimited, safeFilename
  }) });
})();