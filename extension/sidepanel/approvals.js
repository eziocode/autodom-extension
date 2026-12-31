/**
 * AutoDOM side panel: actions waiting for the user's approval, above the chat.
 * The service worker keeps the list (background/approvals.js) and takes answers
 * from this page only.
 *
 *   AutoDOMApprovalCards.render(container, approvals, onAnswer)
 *
 * Every string comes from an MCP client, so it is only ever set as text.
 * onAnswer(approval, approved, card) sends the answer.
 */
(function () {
  function el(doc, tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function card(doc, approval, onAnswer) {
    const box = el(doc, "section", "approval-card");
    const title = el(doc, "h2", "approval-title");
    title.append(
      `${approval.client || "An AI tool"} wants to run `,
      el(doc, "strong", "", approval.via || approval.tool),
      approval.domain ? ` on ${approval.domain}` : "",
    );
    box.append(title);
    if (approval.noPage) box.append(el(doc, "p", "approval-reason", "It names no site, and its session has no page open."));
    if (approval.reason) box.append(el(doc, "p", "approval-reason", approval.reason));
    if (approval.params && approval.params !== "{}") box.append(el(doc, "pre", "approval-params", approval.params));
    // Not in the title: these are the agent's own words, and say nothing about the action.
    if (approval.label) box.append(el(doc, "p", "approval-label", `The agent calls its task: “${approval.label}”`));
    const row = el(doc, "div", "approval-actions");
    for (const [label, approved, className] of [
      ["Reject", false, "approval-reject"],
      ["Approve", true, "approval-approve"],
    ]) {
      const button = el(doc, "button", className, label);
      button.type = "button";
      button.addEventListener("click", () => {
        for (const b of row.querySelectorAll("button")) b.disabled = true;
        onAnswer(approval, approved, box);
      });
      row.append(button);
    }
    box.append(row);
    return box;
  }

  function render(container, approvals, onAnswer) {
    const list = Array.isArray(approvals) ? approvals : [];
    container.replaceChildren(...list.map((a) => card(container.ownerDocument, a, onAnswer)));
    container.hidden = list.length === 0;
  }

  function start(doc, chrome) {
    const area = doc.getElementById("approvalArea");
    const refresh = async () => {
      const got = await chrome.runtime.sendMessage({ type: "APPROVALS_LIST" }).catch(() => null);
      if (got?.ok) render(area, got.approvals, answer);
    };
    async function answer(approval, approved, box) {
      const { clientId, confirmId, shown = null } = approval;
      const r = await chrome.runtime
        .sendMessage({ type: "APPROVAL_DECIDE", clientId, confirmId, shown, approved })
        .catch((err) => ({ error: String(err?.message || err) }));
      if (r?.ok) return refresh();
      box.append(el(doc, "p", "approval-error", r?.error || "Your answer could not be sent."));
      for (const b of box.querySelectorAll("button")) b.disabled = false;
    }
    chrome.storage.onChanged.addListener((changes, where) => {
      if (where === "session" && changes["autodom.approvals"]) void refresh();
    });
    void refresh();
  }

  globalThis.AutoDOMApprovalCards = { render, start };
  if (globalThis.document?.getElementById("approvalArea")) start(document, globalThis.chrome);
})();
