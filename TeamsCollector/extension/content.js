"use strict";

(() => {
  const P = CollectorPolicy;
  let busy = false;

  async function execute(command) {
    P.requireValue(P.isTeamsPage(location.href), "OPEN_TEAMS_FIRST");
    if (command.type === "PING") return { version: chrome.runtime.getManifest().version };
    if (command.type === "DIAGNOSE") return { version: chrome.runtime.getManifest().version, snapshot: CollectorDom.probe() };
    const context = command.context;
    P.requireValue(context && CollectorSession.account() === context.account, "ACCOUNT_CHANGED");
    if (command.type === "DOWNLOAD") {
      P.assertRequest("asset", command.url, context);
      const host = P.secureUrl(command.url).hostname;
      if (host.endsWith(".asm.skype.com")) throw new P.Fault("IMAGE_REGION_NOT_SUPPORTED");
      if (host.endsWith(".asyncgw.teams.microsoft.com")) {
        P.requireValue(P.secureUrl(command.url).pathname.startsWith(`/v1/${context.account.split(".")[0]}/objects/`), "IMAGE_ACCOUNT_NOT_SUPPORTED");
      }
      const audience = P.assetKind(command.url) === "sharepoint" ? host : "ic3.teams.office.com";
      const token = await CollectorSession.token(audience, context.account);
      const { bytes, mime } = await P.request("asset", command.url, context, token);
      P.requireValue(CollectorSession.account() === context.account, "ACCOUNT_CHANGED");
      let binary = "";
      for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
      return { base64: btoa(binary), mime };
    }
    throw new P.Fault("UNKNOWN_COMMAND");
  }

  chrome.runtime.onMessage.addListener((command, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return false;
    const readOnly = ["PING", "DIAGNOSE"].includes(command.type);
    if (busy && !readOnly) { respond({ ok: false, code: "BUSY" }); return false; }
    if (!readOnly) busy = true;
    execute(command).then(data => respond({ ok: true, data }), error => {
      respond({ ok: false, code: error instanceof P.Fault ? error.code : "INTERNAL_ERROR" });
    }).finally(() => { if (!readOnly) busy = false; });
    return true;
  });
})();