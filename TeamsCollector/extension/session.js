"use strict";

(() => {
  const P = CollectorPolicy;
  const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
  const accountPattern = new RegExp(`^${uuid}\\.${uuid}$`, "i");

  function accountOf(key, entry) {
    const account = entry.homeAccountId || key.split("|")[1];
    P.requireValue(typeof account === "string" && accountPattern.test(account), "ACCOUNT_NOT_SUPPORTED");
    return account.toLowerCase();
  }

  function scopeMatches(key, entry, host) {
    const scopes = typeof entry.target === "string" ? entry.target : (key.split("|")[6] || "");
    return scopes.split(/\s+/).some(scope => {
      try { return new URL(scope).hostname === host; } catch { return false; }
    });
  }

  function entries(host) {
    const result = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.includes("accesstoken") || !key.includes(host)) continue;
      let entry;
      try { entry = JSON.parse(localStorage.getItem(key)); } catch { throw new P.Fault("SESSION_CACHE_INVALID"); }
      P.requireValue(entry && typeof entry === "object", "SESSION_CACHE_INVALID");
      if (scopeMatches(key, entry, host)) result.push({ key, entry, account: accountOf(key, entry) });
    }
    return result;
  }

  function bytes(value) {
    const text = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(text, character => character.charCodeAt(0));
  }

  async function decrypt(key, entry) {
    if (typeof entry.secret === "string") return entry;
    P.requireValue(typeof entry.nonce === "string" && typeof entry.data === "string", "SESSION_CACHE_NOT_SUPPORTED");
    const match = document.cookie.match(/(?:^|;\s*)msal\.cache\.encryption=([^;]+)/);
    P.requireValue(match, "SIGN_IN_REQUIRED");
    try {
      const encryption = JSON.parse(decodeURIComponent(match[1]));
      const base = await crypto.subtle.importKey("raw", bytes(encryption.key), "HKDF", false, ["deriveKey"]);
      const parts = key.split("|");
      const context = parts[3] === "accesstoken" ? parts[4] : "";
      const derived = await crypto.subtle.deriveKey({
        name: "HKDF", hash: "SHA-256", salt: bytes(entry.nonce), info: new TextEncoder().encode(context)
      }, base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, derived, bytes(entry.data));
      return JSON.parse(new TextDecoder().decode(plain));
    } catch { throw new P.Fault("SESSION_DECRYPT_FAILED"); }
  }

  function account() {
    const cached = entries("ic3.teams.office.com");
    const accounts = [...new Set(cached.map(item => item.account))];
    const realms = new Set(cached.map(item => String(item.entry.realm || item.key.split("|")[5]).toLowerCase()));
    P.requireValue(accounts.length > 0, "SIGN_IN_REQUIRED");
    P.requireValue(accounts.length === 1 && realms.size === 1, "MULTIPLE_ACCOUNTS_NOT_SUPPORTED");
    return accounts[0];
  }

  async function token(host, expectedAccount) {
    P.requireValue(account() === expectedAccount, "ACCOUNT_CHANGED");
    const primary = entries("ic3.teams.office.com")[0];
    const realm = String(primary.entry.realm || primary.key.split("|")[5]).toLowerCase();
    for (const item of entries(host).filter(item => item.account === expectedAccount
      && String(item.entry.realm || item.key.split("|")[5]).toLowerCase() === realm)) {
      const plain = await decrypt(item.key, item.entry);
      if (typeof plain.secret === "string" && Number(plain.expiresOn) > Date.now() / 1000 + 60) return plain.secret;
    }
    throw new P.Fault("TOKEN_MISSING_OR_EXPIRED");
  }

  function activeConversation(expectedAccount) {
    P.requireValue(account() === expectedAccount, "ACCOUNT_CHANGED");
    const user = expectedAccount.split(".")[0];
    const prefix = `tmp.session.${user}-mainWindowNavHistory`;
    const raw = sessionStorage.getItem(prefix);
    const rawIndex = sessionStorage.getItem(`${prefix}Index`);
    P.requireValue(raw && rawIndex, "OPEN_A_CHAT_FIRST");
    let history, index;
    try { history = JSON.parse(raw); index = JSON.parse(rawIndex).windowHistoryIndex; }
    catch { throw new P.Fault("SESSION_CACHE_INVALID"); }
    P.requireValue(Array.isArray(history) && Number.isInteger(index), "SESSION_CACHE_INVALID");
    const entity = history[index]?.activeEntities?.mainEntity;
    P.requireValue(entity && ["chats", "meetings"].includes(entity.type) && entity.action === "view"
      && typeof entity.id === "string" && /^(?:19:|48:notes$)/.test(entity.id) && entity.id.length <= 512,
    "CHAT_TYPE_NOT_SUPPORTED");
    return entity.id;
  }

  async function discover() {
    const currentAccount = account();
    const auth = await token("api.spaces.skype.com", currentAccount);
    const result = await P.request("discovery", "https://authsvc.teams.microsoft.com/v1.0/authz", {}, auth);
    const service = P.validService(result.regionGtms?.chatService);
    P.requireValue(account() === currentAccount, "ACCOUNT_CHANGED");
    return { account: currentAccount, service, region: String(result.userRegion || result.region || "").toLowerCase(),
      conversationId: activeConversation(currentAccount) };
  }

  Object.defineProperty(globalThis, "CollectorSession", {
    value: Object.freeze({ account, token, activeConversation, discover })
  });
})();