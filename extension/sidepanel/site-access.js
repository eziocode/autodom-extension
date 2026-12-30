/**
 * AutoDOM side panel: in Firefox the user can take the add-on's access to websites away.
 * Then this says so, with the button that asks for it again. The worker knows whether it
 * is missing (SITE_ACCESS); in Chromium it never is, as that browser has its own way to ask.
 */
(function () {
  function start(doc, chrome) {
    const area = doc.getElementById("siteAccessArea");
    const text = doc.createElement("p");
    text.className = "site-access-text";
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "site-access-button";
    button.textContent = "Allow access to websites";
    area.append(text, button);

    async function refresh(note = "AutoDOM has no access to websites, so it cannot read or use any page.") {
      const state = await chrome.runtime.sendMessage({ type: "SITE_ACCESS" }).catch(() => null);
      if (!state) return;
      text.textContent = note;
      area.hidden = !state.missing;
    }
    button.addEventListener("click", () => {
      // Firefox asks the user only in the click itself: nothing may be awaited before.
      chrome.permissions.request({ origins: ["<all_urls>"] }).then(
        (given) => refresh(given ? undefined : "Access was not given. AutoDOM cannot read or use any page without it."),
        (err) => refresh(`Firefox did not ask: ${err?.message || err}`),
      );
    });
    chrome.permissions.onAdded.addListener(() => void refresh());
    chrome.permissions.onRemoved.addListener(() => void refresh());
    void refresh();
  }
  if (globalThis.document?.getElementById("siteAccessArea")) start(document, globalThis.chrome);
})();
