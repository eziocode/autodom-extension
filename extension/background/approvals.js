/**
 * AutoDOM: actions an MCP client wants to run and the user has to approve.
 *
 * The server holds the call and sends APPROVAL_REQUEST; the side panel lists it
 * and its answer goes back as APPROVAL_DECISION. Only the browser's own side
 * panel may answer: a page, a content script, or the
 * panel's page opened in a tab all have a sender.tab, and an agent can click there.
 *
 * Exposed as globalThis.AutoDOMApprovals via importScripts() in the SW. No
 * chrome.* here: the service worker passes in what it needs.
 */
(function () {
  const KEY = "autodom.approvals";
  const MAX = 100;
  const LABEL_MAX = 40;

  /** True for the browser's side panel itself. */
  function isPanel(sender, { extensionId, panelUrl }) {
    return !!sender && sender.id === extensionId && !sender.tab && String(sender.url || "").split(/[?#]/)[0] === panelUrl;
  }

  // What the agent calls its task, for a prompt it must not be able to imitate: one short
  // line, without control and direction characters, letters that look like nothing, or quotes.
  function agentLabel(task) {
    if (typeof task !== "string") return null;
    const text = task
      .replace(/[\s\p{Z}]+/gu, " ")
      .replace(/[\p{C}\u115F\u1160\u2800\u3164\uFFA0"\u201C-\u201F\u00AB\u00BB]/gu, "");
    const chars = [...text.replace(/ +/g, " ").trim()];
    return (chars.length > LABEL_MAX ? `${chars.slice(0, LABEL_MAX - 1).join("")}…` : chars.join("")) || null;
  }

  // Not of an incognito tab or session: see mayStore() in tab-isolation.js.
  // The question is asked all the same, and shows what it is about.
  function mayStore(r) {
    const params = typeof r.params === "string" ? r.params : JSON.stringify(r.params ?? {});
    if (r.incognito === true || /incognito\\*"?\s*:\s*true/.test(params)) return false;
    return globalThis.AutoDOMTabGroup?.mayStore?.({ clientId: r.session ?? r.clientId ?? null, tabId: r.shown?.tabId ?? r.tabId ?? null, data: r }) ?? true;
  }

  function make({ storage, send, changed = () => {}, now = Date.now, extensionId, panelUrl }) {
    const items = new Map(); // "client|id" -> request
    const local = new Map(); // the same key -> who asked, for questions of this worker's own
    let seq = 0;
    const keyOf = (r) => `${r.clientId}|${r.confirmId}`;
    // The worker sleeps between messages: what is waiting lives in session storage.
    const ready = Promise.resolve(storage?.get(KEY))
      .then((got) => {
        for (const r of got?.[KEY] || []) if (!items.has(keyOf(r))) items.set(keyOf(r), r);
        prune();
      })
      .catch(() => {});

    function prune() {
      for (const [key, r] of items) if (!(r.expiresAt > now())) items.delete(key);
      while (items.size > MAX) items.delete(items.keys().next().value);
    }
    async function store() {
      try {
        await storage?.set({ [KEY]: [...items.values()].filter(mayStore) });
      } catch (_) {}
    }
    async function save(added = null) {
      prune();
      const list = [...items.values()];
      await store();
      changed(list, added);
    }

    return {
      ready,
      async add(request) {
        await ready;
        if (typeof request?.clientId !== "string" || !Number.isSafeInteger(request.confirmId)) return;
        const known = items.has(keyOf(request));
        const { type: _type, task, ...rest } = request;
        rest.label = agentLabel(task);
        items.set(keyOf(request), rest);
        await save(known ? null : rest);
      },
      /** A question of the extension itself: onAnswer(true|false) instead of a frame. */
      async ask(request, ms, onAnswer) {
        const mine = { ...request, clientId: "chat", confirmId: now() * 100 + (seq++ % 100), expiresAt: now() + ms };
        const timer = setTimeout(() => {
          local.delete(keyOf(mine));
          void this.remove(mine);
        }, ms);
        local.set(keyOf(mine), (approved) => {
          clearTimeout(timer);
          onAnswer(approved);
        });
        await this.add(mine);
      },
      async remove(request) {
        await ready;
        if (items.delete(keyOf(request || {}))) await save();
      },
      /** More may be known to be normal than when it was stored last. */
      async keep() {
        await ready;
        if (items.size) await store();
      },
      /** A server process, or one session, is over. */
      async dropClient(clientId) {
        await ready;
        const mine = [...items].filter(([, r]) => r.clientId === clientId || r.session === clientId);
        for (const [key] of mine) items.delete(key);
        if (mine.length) await save();
      },
      async list(sender) {
        if (!isPanel(sender, { extensionId, panelUrl })) return { ok: false, error: "Only AutoDOM's side panel can read this." };
        await ready;
        const before = items.size;
        prune();
        if (items.size !== before) await save();
        return { ok: true, approvals: [...items.values()] };
      },
      async decide(message, sender) {
        if (!isPanel(sender, { extensionId, panelUrl })) {
          return { ok: false, error: "Answer in AutoDOM's side panel: click its icon in the toolbar." };
        }
        await ready;
        prune();
        const request = items.get(keyOf(message || {}));
        if (!request) return { ok: false, error: "This request is over: it expired or was cancelled." };
        // The answer is to what was on screen: the site may be another one since it was asked again.
        const page = (r) => `${r.shown?.site ?? ""}|${r.shown?.tabId ?? ""}`;
        if (message.shown !== undefined && page(message) !== page(request)) {
          return { ok: false, error: "This question has changed. Read it again, then answer." };
        }
        const onAnswer = local.get(keyOf(request));
        if (onAnswer || request.clientId === "chat") {
          local.delete(keyOf(request));
          items.delete(keyOf(request));
          await save();
          if (!onAnswer) return { ok: false, error: "This request is over: the run that asked has ended." };
          onAnswer(message.approved === true);
          return { ok: true };
        }
        const sent = send({
          type: "APPROVAL_DECISION",
          clientId: request.clientId,
          confirmId: request.confirmId,
          approved: message.approved === true,
          ...(request.shown && { shown: request.shown }),
        });
        if (!sent) return { ok: false, error: "AutoDOM is not connected, so your answer could not be sent. Try again in a moment." };
        items.delete(keyOf(request));
        await save();
        return { ok: true };
      },
      async count() {
        await ready;
        prune();
        return items.size;
      },
    };
  }

  globalThis.AutoDOMApprovals = { make, mayStore, isPanel, KEY };
})();
