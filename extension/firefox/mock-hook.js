/**
 * AutoDOM — mocked fetch and XMLHttpRequest calls of a page, in Firefox
 *
 * Firefox can neither answer a request itself nor keep one whose answer it replaces from
 * reaching the server. So mock-page.js wraps the two in the page. For an address that a
 * mock rule could match it asks here, before there is a request, and this file asks
 * fetch-domain.js. No answer: the call goes on as the page made it.
 */
(function () {
  "use strict";

  const hooks = (window.__autodomHooks ??= {}); // on the add-on's view of the window
  if (hooks.mock) return;

  const LINK = "__autodomMockLink";
  const page = window.wrappedJSObject;
  let patterns = [];
  let place = null; // of mock-page.js

  const couldMatch = (url) => patterns.some((pattern) => pattern.test(url));

  // body: a text, or null when there is none or (hasBody) it was not read. headers: JSON of
  // [name, value] pairs.
  function ask(kind, url, method, headers, body, hasBody, done) {
    const tell = (answer) => {
      if (answer === false) hooks.mock.stop(); // the background page has been restarted
      done(answer ? cloneInto(answer, page) : null);
    };
    const request = { kind, url, method, headers: JSON.parse(headers), body, hasBody };
    chrome.runtime.sendMessage({ type: "AUTODOM_MOCK_ASK", request }).then(tell, () => tell(null)).catch(() => {});
  }

  hooks.mock = {
    start(sources) {
      patterns = sources.map((source) => new RegExp(source));
      if (place) return place(true);
      const link = (pagePlace) => {
        place = pagePlace;
        return cloneInto({ couldMatch, ask }, page, { cloneFunctions: true });
      };
      exportFunction(link, page, { defineAs: LINK });
    },
    stop() {
      patterns = []; // for a function the page has saved
      place?.(false);
    },
  };
})();
