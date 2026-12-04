"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const directory = path.join(__dirname, "..", "extension");
const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
const service = "https://amer.ng.msg.teams.microsoft.com";
const imageOrigin = "https://us-api.asm.skype.com";
const account = "11111111-1111-1111-1111-111111111111.22222222-2222-2222-2222-222222222222";
const chat = "19:test@thread.v2";
const messageUrl = `${service}/v1/users/ME/conversations/${encodeURIComponent(chat)}/messages?pageSize=200`;
const imageUrl = `${imageOrigin}/v1/objects/test/views/imgo`;

function load(context, file) {
  vm.runInContext(fs.readFileSync(path.join(directory, file), "utf8"), context, { filename: file });
}

function core(extra = {}) {
  const context = vm.createContext({ URL, TextEncoder, TextDecoder, Uint8Array, AbortController,
    setTimeout, clearTimeout, Response, ReadableStream, atob, btoa, crypto: webcrypto,
    fetch: async () => { throw new Error("Unexpected network request in test"); }, ...extra });
  load(context, "policy.js");
  load(context, "model.js");
  return context;
}

function storage(initial = {}) {
  const values = { ...initial };
  return {
    values,
    setAccessLevel: async () => {},
    get: async keys => Object.fromEntries((typeof keys === "string" ? [keys] : keys).filter(key => key in values).map(key => [key, structuredClone(values[key])])),
    set: async input => { Object.assign(values, structuredClone(input)); },
    remove: async keys => { for (const key of typeof keys === "string" ? [keys] : keys) delete values[key]; },
    clear: async () => { for (const key of Object.keys(values)) delete values[key]; }
  };
}

function webStorage(values) {
  return { length: Object.keys(values).length, key: index => Object.keys(values)[index], getItem: key => values[key] ?? null };
}

function tokenEntry(host, owner = account, secret = "synthetic-test-token") {
  return [`msal.2|${owner}|login.windows.net|accesstoken|test-client|test-realm|https://${host}/.default|`,
    JSON.stringify({ homeAccountId: owner, target: `https://${host}/.default`, secret, expiresOn: String(Date.now() / 1000 + 3600) })];
}

function rejectsCode(action, code) {
  return assert.rejects(action, error => error.code === code);
}

test("all extension JavaScript parses and manifest excludes remote execution and unnecessary powers", () => {
  for (const name of fs.readdirSync(directory).filter(name => name.endsWith(".js"))) {
    new vm.Script(fs.readFileSync(path.join(directory, name), "utf8"), { filename: name });
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.permissions, ["storage","unlimitedStorage","downloads","alarms"]);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.update_url, undefined);
  assert.ok(manifest.content_security_policy.extension_pages.includes("connect-src 'none'"));
  assert.ok(!JSON.stringify(manifest).includes("<all_urls>"));
  assert.deepEqual(manifest.content_scripts[0].js, ["policy.js","diagnostics.js","session.js","archive.js","dom.js","content.js","scanner.js"]);
  assert.equal(manifest.content_scripts[0].world, "ISOLATED");
  for (const name of fs.readdirSync(directory).filter(name => /\.(js|html|css)$/.test(name))) {
    const source = fs.readFileSync(path.join(directory, name), "utf8");
    assert.doesNotMatch(source, /\beval\s*\(|\bnew\s+Function\s*\(|\b(?:XMLHttpRequest|WebSocket|EventSource)\s*\(|sendBeacon\s*\(|innerHTML\s*=/);
    if (name !== "policy.js") assert.doesNotMatch(source, /\bfetch\s*\(/);
  }
});

test("trusted hosts reject lookalikes, userinfo, ports, trailing dots and plaintext", () => {
  const p = core().CollectorPolicy;
  assert.equal(p.validService(service), service);
  for (const value of [
    "https://attacker.example/a.asm.skype.com/v1/objects/test/views/imgo",
    "https://us-api.asm.skype.com.attacker.example/v1/objects/test/views/imgo",
    "https://us-api.asm.skype.com@attacker.example/v1/objects/test/views/imgo",
    "http://us-api.asm.skype.com/v1/objects/test/views/imgo",
    "https://us-api.asm.skype.com:444/v1/objects/test/views/imgo",
    "https://us-api.asm.skype.com./v1/objects/test/views/imgo",
    `${imageUrl}?url=https://attacker.example/track`,
    "https://eu-prod.asyncgw.teams.microsoft.com/urlp/v1/url/image/Thumbnail?url=https://attacker.example/"
  ]) assert.throws(() => p.assetKind(value), { name: "CollectorFault" }, value);
  assert.equal(p.assetKind(imageUrl), "image");
  assert.equal(p.assetKind("https://example-my.sharepoint.com/files/test.docx"), "sharepoint");
  assert.equal(p.isTeamsPage("https://teams.cloud.microsoft/v2/"), true);
  assert.equal(p.isTeamsPage("https://evil.teams.cloud.microsoft/"), false);
});

test("asset requires exact host approval, and message cursors stay in the selected conversation", async () => {
  let calls = 0;
  const p = core({ fetch: async () => { calls++; } }).CollectorPolicy;
  await rejectsCode(() => p.request("asset", imageUrl, { assetOrigins: [] }, "synthetic"), "ORIGIN_NOT_APPROVED");
  for (const value of [
    "https://attacker.example/messages", `${service}/v1/users/ME/conversations/other/messages`,
    messageUrl.replace("amer.", "emea."), `${messageUrl}&url=https://attacker.example/`
  ]) await assert.rejects(() => p.request("messages", value, { service, conversationId: chat }, "synthetic"));
  assert.equal(calls, 0);
});

test("commercial images map only Microsoft objects to the selected account's known regional endpoint", () => {
  const p = core().CollectorPolicy;
  const result = p.imageRequestUrl(imageUrl, account, "amer");
  assert.equal(result, `https://na-prod.asyncgw.teams.microsoft.com/v1/${account.split(".")[0]}/objects/test/views/imgo?v=1`);
  assert.throws(() => p.imageRequestUrl("https://attacker.example/test.png", account, "amer"), { name: "CollectorFault" });
  assert.throws(() => p.imageRequestUrl(imageUrl, account, "unknown"), error => error.code === "IMAGE_REGION_NOT_SUPPORTED");
  assert.throws(() => p.imageRequestUrl(`${imageUrl}?url=https://attacker.example`, account, "amer"), { name: "CollectorFault" });
});

test("requests omit cookies and referrer, reject redirects, and attach auth only after validation", async () => {
  let captured;
  const p = core({ fetch: async (url, init) => {
    captured = { url, init };
    return new Response('{"messages":[]}', { headers: { "content-type": "application/json" } });
  } }).CollectorPolicy;
  const result = await p.request("messages", messageUrl, { service, conversationId: chat }, "synthetic");
  assert.equal(result.messages.length, 0);
  assert.equal(captured.url, messageUrl);
  assert.equal(captured.init.headers.Authorization, "Bearer synthetic");
  assert.equal(captured.init.credentials, "omit");
  assert.equal(captured.init.redirect, "error");
  assert.equal(captured.init.referrerPolicy, "no-referrer");
  assert.equal(captured.init.cache, "no-store");
});

test("redirect response is rejected even if a transport returns one", async () => {
  const response = new Response("{}");
  Object.defineProperty(response, "redirected", { value: true });
  const p = core({ fetch: async () => response }).CollectorPolicy;
  await rejectsCode(() => p.request("messages", messageUrl, { service, conversationId: chat }, "synthetic"), "HTTP_RESPONSE_REJECTED");
});

test("size bound is enforced during streaming without trusting Content-Length", async () => {
  let cancelled = false;
  const p = core().CollectorPolicy;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(5)); controller.enqueue(new Uint8Array(6)); },
    cancel() { cancelled = true; }
  }));
  await rejectsCode(() => p.readLimited(response, 10), "RESPONSE_TOO_LARGE");
  assert.equal(cancelled, true);
});

test("HTTP authorization and throttling failures are explicit", async () => {
  for (const [status, code] of [[401, "SIGN_IN_REQUIRED"], [403, "ACCESS_DENIED"], [429, "RATE_LIMITED"]]) {
    const p = core({ fetch: async () => new Response("", { status }) }).CollectorPolicy;
    await rejectsCode(() => p.request("messages", messageUrl, { service, conversationId: chat }, "synthetic"), code);
  }
});

test("active file content is not downloaded; ordinary binary content is retained", async () => {
  for (const mime of ["text/html", "image/svg+xml", "application/javascript"]) {
    const p = core({ fetch: async () => new Response("payload", { headers: { "content-type": mime } }) }).CollectorPolicy;
    await rejectsCode(() => p.request("asset", imageUrl, { assetOrigins: [imageOrigin] }, "synthetic"), "ACTIVE_CONTENT_BLOCKED");
  }
  const p = core({ fetch: async () => new Response("binary", { headers: { "content-type": "image/png" } }) }).CollectorPolicy;
  const file = await p.request("asset", imageUrl, { assetOrigins: [imageOrigin] }, "synthetic");
  assert.equal(file.mime, "image/png");
  assert.equal(new TextDecoder().decode(file.bytes), "binary");
});

test("filenames cannot traverse folders or masquerade as executable shortcuts", () => {
  const p = core().CollectorPolicy;
  assert.equal(p.safeFilename("..\\secret/CON.exe"), "_secret_CON.exe.download");
  assert.equal(p.safeFilename("CON.txt"), "_CON.txt");
  assert.equal(p.safeFilename("photo.svg"), "photo.svg.download");
  assert.equal(p.safeFilename("report.pdf"), "report.pdf");
  assert.ok(!p.safeFilename("a\u202eb.exe").includes("\u202e"));
});

test("message output is plain text and field-allowlisted; third-party pictures are not retained", () => {
  const model = core().CollectorModel;
  const result = model.message({ id: "m1", imdisplayname: "Alice", content:
    `<p>Hello &amp; goodbye</p><script>bad()</script><img src="https://attacker.example/track"><img src="${imageUrl}">`,
    secret: "must-not-copy", authorization: "must-not-copy", properties: { files: JSON.stringify([
      { objectUrl: "https://example.sharepoint.com/docs/a.pdf", fileName: "a.pdf" }
    ]) } });
  assert.equal(result.text, "Hello & goodbye");
  assert.equal(result.attachments.length, 2);
  assert.equal(result.attachments[0].url, imageUrl);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.secret, undefined);
  assert.equal(result.authorization, undefined);
  assert.equal(result.contentHtml, undefined);
});

test("malformed attachment metadata fails explicitly", () => {
  const model = core().CollectorModel;
  assert.throws(() => model.message({ id: "m1", content: "", properties: { files: "not-json" } }),
    error => error.code === "INVALID_ATTACHMENT_METADATA");
});

test("session selects the same account and exact token audience only", async () => {
  const ctx = core({ localStorage: webStorage(Object.fromEntries([
    tokenEntry("ic3.teams.office.com"), tokenEntry("api.spaces.skype.com"), tokenEntry("tenant.sharepoint.com.attacker.example")
  ])) });
  load(ctx, "session.js");
  assert.equal(ctx.CollectorSession.account(), account);
  assert.equal(await ctx.CollectorSession.token("ic3.teams.office.com", account), "synthetic-test-token");
  await rejectsCode(() => ctx.CollectorSession.token("tenant.sharepoint.com", account), "TOKEN_MISSING_OR_EXPIRED");
  await rejectsCode(() => ctx.CollectorSession.token("ic3.teams.office.com", account.replace(/^1/, "3")), "ACCOUNT_CHANGED");
});

test("multiple cached accounts do not silently choose one", () => {
  const ctx = core({ localStorage: webStorage(Object.fromEntries([
    tokenEntry("ic3.teams.office.com"), tokenEntry("ic3.teams.office.com", account.replace(/^1/, "3"))
  ])) });
  load(ctx, "session.js");
  assert.throws(() => ctx.CollectorSession.account(), error => error.code === "MULTIPLE_ACCOUNTS_NOT_SUPPORTED");
});

test("same home account in multiple tenant realms is refused instead of mixing tokens", () => {
  const [firstKey, firstValue] = tokenEntry("ic3.teams.office.com");
  const ctx = core({ localStorage: webStorage({
    [firstKey]: firstValue, [firstKey.replace("test-realm", "guest-realm")]: firstValue
  }) });
  load(ctx, "session.js");
  assert.throws(() => ctx.CollectorSession.account(), error => error.code === "MULTIPLE_ACCOUNTS_NOT_SUPPORTED");
});

test("encrypted MSAL entries are decrypted locally using a synthetic fixture", async () => {
  const baseBytes = webcrypto.getRandomValues(new Uint8Array(32));
  const nonce = webcrypto.getRandomValues(new Uint8Array(16));
  const base = await webcrypto.subtle.importKey("raw", baseBytes, "HKDF", false, ["deriveKey"]);
  const derived = await webcrypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: nonce,
    info: new TextEncoder().encode("test-client") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const payload = new TextEncoder().encode(JSON.stringify({ secret: "encrypted-synthetic-token", expiresOn: String(Date.now() / 1000 + 3600) }));
  const ciphertext = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, derived, payload);
  const [key] = tokenEntry("ic3.teams.office.com");
  const entry = { nonce: Buffer.from(nonce).toString("base64url"), data: Buffer.from(ciphertext).toString("base64url") };
  const ctx = core({ localStorage: webStorage({ [key]: JSON.stringify(entry) }), document: {
    cookie: `other=1; msal.cache.encryption=${encodeURIComponent(JSON.stringify({ key: Buffer.from(baseBytes).toString("base64url") }))}`
  } });
  load(ctx, "session.js");
  assert.equal(await ctx.CollectorSession.token("ic3.teams.office.com", account), "encrypted-synthetic-token");
});

test("active chat is read from the matching account, not from DOM text", () => {
  const user = account.split(".")[0];
  const prefix = `tmp.session.${user}-mainWindowNavHistory`;
  const ctx = core({ localStorage: webStorage(Object.fromEntries([tokenEntry("ic3.teams.office.com")])),
    sessionStorage: webStorage({ [prefix]: JSON.stringify([{ activeEntities: { mainEntity: { type: "chats", action: "view", id: chat } } }]),
      [`${prefix}Index`]: '{"windowHistoryIndex":0}' }) });
  load(ctx, "session.js");
  assert.equal(ctx.CollectorSession.activeConversation(account), chat);
});

function contentHarness(response) {
  let listener;
  let tokenCalls = 0;
  const ctx = core({ location: { href: "https://teams.cloud.microsoft/v2/" },
    chrome: { runtime: { id: "test-extension", getManifest: () => manifest, onMessage: { addListener: value => { listener = value; } } } },
    CollectorSession: { account: () => account, token: async () => { tokenCalls++; return "synthetic"; } },
    fetch: async () => new Response(JSON.stringify(response), { headers: { "content-type": "application/json" } }) });
  load(ctx, "content.js");
  return { ctx, invoke: command => new Promise(resolve => listener(command, { id: "test-extension" }, resolve)), tokenCalls: () => tokenCalls };
}

test("content answers version ping without reading credentials", async()=>{ const h=contentHarness({}); const r=await h.invoke({type:"PING"}); assert.equal(r.ok,true); assert.equal(r.data.version,manifest.version); assert.equal(h.tokenCalls(),0); });
test("content has no legacy message API command", async()=>{ const h=contentHarness({}); const r=await h.invoke({type:"READ",context:{account}}); assert.equal(r.ok,false); assert.equal(r.code,"UNKNOWN_COMMAND"); assert.equal(h.tokenCalls(),0); });
test("direct AMS image is refused before attaching IC3 bearer", async()=>{const h=contentHarness({});const r=await h.invoke({type:"DOWNLOAD",context:{account,assetOrigins:[imageOrigin]},url:imageUrl});assert.equal(r.ok,false);assert.equal(r.code,"IMAGE_REGION_NOT_SUPPORTED");assert.equal(h.tokenCalls(),0);});

test("read-only content diagnosis needs no download context, token, decryption or discovery", async () => {
  const h = contentHarness({}); let probes = 0;
  h.ctx.CollectorSession.account = () => assert.fail("Command must use the read-only probe, not download account guard");
  h.ctx.CollectorSession.discover = () => assert.fail("No service discovery");
  h.ctx.CollectorDom = { probe: () => { probes++; return { synthetic: true }; } };
  const result = await h.invoke({ type: "DIAGNOSE" });
  assert.equal(result.ok, true); assert.equal(result.data.version, manifest.version);
  assert.equal(result.data.snapshot.synthetic, true); assert.equal(probes, 1); assert.equal(h.tokenCalls(), 0);
});
test("diagnosis and ping stay read-only during an attachment download without releasing its busy lock", async () => {
  const h = contentHarness({}); let finishFetch;
  h.ctx.CollectorDom = { probe: () => ({ synthetic: true }) };
  h.ctx.fetch = () => new Promise(resolve => { finishFetch = resolve; });
  const command = { type: "DOWNLOAD", context: { account, assetOrigins: ["https://synthetic.sharepoint.com"] }, url: "https://synthetic.sharepoint.com/file.pdf" };
  const downloading = h.invoke(command);
  for (let i = 0; i < 20 && !finishFetch; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof finishFetch, "function");
  assert.equal((await h.invoke({ type: "DIAGNOSE" })).ok, true);
  assert.equal((await h.invoke({ type: "PING" })).ok, true);
  assert.equal((await h.invoke(command)).code, "BUSY");
  finishFetch(new Response(new Uint8Array([1, 2]), { headers: { "content-type": "application/pdf" } }));
  assert.equal((await downloading).ok, true); assert.equal(h.tokenCalls(), 1);
});
