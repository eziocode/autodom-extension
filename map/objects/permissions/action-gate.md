---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "ActionGate (Ask before act)"
description: "Extension-side risk classes, per-site permissions, approval rules and side-panel prompts"
entity: ../../../extension/background/action-gate.js
---

# ActionGate (Ask before act)

"Ask before act" in the UI is `globalThis.AutoDOMActionGate`, loaded into the service worker by
`importScripts`. MCP tool `approval_rules` and chat `/rules` edit its bridge rules.

## Why this shape

Two different actors need two different gates. The in-extension chat agent can prompt the user in the side
panel, so it gets a per-origin decision with a prompt there (`_askChatUser`; with no panel open the question
waits in `approvals.js`). The IDE agent arrives over the bridge with no page UI, so it gets declarative
first-match rules whose "ask" is handed back to the server to hold. All state is local `chrome.storage`;
there is no server enforcement (`extension/background/action-gate.js`).

## Shape

- Risk table `TOOLS` and `toolRisk(tool, params)`: a copy of `server/tool-tiers.js`, kept word for word.
  `classify` names the levels `safe-read` | `debug-read` | `mutating` | `destructive`; unknown tools →
  `mutating`. `tierOf` gives the server's words (`debug-read` is `read`).
- Storage keys `autodomSitePermissions`, `autodomDomainTransitions`, `autodomAuditLog` (capped 500),
  `autodomActionGateSettings`: `extension/background/action-gate.js`; rules key `autodom.approvalRules`.
  Cached in memory, dropped on `storage.onChanged`.
- **Chat-agent path** `requestDecision`: admin policy → gate off → cross-host transition grant →
  approved-batch origin → per-origin category policy (`resolveDecision`, destructive always asks) → prompt
  in chat panel. Called from `executeAgentTool`, `extension/background/service-worker.js`.
- **Bridge path** approval rules `{match, tier, policy, tools?}`, first match wins: `normalizeRules` /
  `matchApprovalRule`. Applied by `_bridgePolicyCheck`, `extension/background/service-worker.js`: admin
  policy → user takeover → rule (`deny` → blocked, `ask` → `approvalRequired`).
- Calls that ask without a rule: `_standingAsk` in the service worker, from `siteDataNeed` here: cookie
  values, and cookies or logged-in fetches of another site than the page's (from an incognito tab a fetch has no login). A rule that names the tool with
  `allow` answers for the user; an approval is kept in `_siteGrants` per client and site until the session
  ends.
- Uploads: `_standingAsk` holds every `upload_file`; `uploadRefusal` refuses hidden and key files for every
  caller. The server checks folders and links first (`server/file-access.js`, `_checkUpload` in
  `server/index.js`).
- Addresses: `_addressBlock` (`extension/background/service-worker.js`), for every caller and for workflow
  steps: a tool that names a URL (`callUrl`) gets http, https or about:blank; `file:` only with Chrome's own
  switch, and never `privateFile`. Test: `tests/sw-addresses.test.mjs`.
- Who may send what: `extension/background/senders.js` (`TYPES`: message type → `panel`, `page`,
  `offscreen`), checked by `_admitMessage` in both `runtime.onMessage` listeners of the service worker.
  `panel` is the side panel and the settings page inside it, never the same page in a tab. A type that is
  not listed is refused. Firefox's `extension/firefox/dialogs.js` has a listener of its own; its types are
  `DIALOGS`, taken from a page only. Test: `tests/senders.test.mjs`.
- Bridge agents cannot change rules: `approval_rules_set` / `takeover_set` are refused at
  `extension/background/service-worker.js`.

## Connected to

- **owns:** per-site permissions, domain-transition grants, approval rules, extension audit log.
- **owned-by:** service worker ([sw-tool-handlers](../browser-runtime/sw-tool-handlers.md)).
- **joins:** [enterprise-policy](enterprise-policy.md) (checked first on both paths);
  [confirmation-hold](confirmation-hold.md) (turns `approvalRequired` into a held call);
  [chat-panel](../browser-runtime/chat-panel.md) (shows the prompt).
- **looks-like-but-is-not:** [server-tiers](server-tiers.md) (operator-side; same table, own copy);
  [audit-log](../storage/audit-log.md) (server JSONL; this file keeps its own capped log in
  `chrome.storage`).

## If you change this

- **Hits:** new `runtime` message type → add it to `TYPES` in `extension/background/senders.js`.
- **Hits:** new tool → add to `TOOLS` here and in `server/tool-tiers.js` (`tests/tool-tiers.test.mjs`
  compares them). Rule schema → `approval_rules` MCP tool, chat `/rules`, popup. `approvalRequired` result
  shape → `server/index.js`. Batch handling → `_batchStepPolicyCheck`,
  `extension/background/service-worker.js`. Tests: `tests/action-gate.test.mjs`,
  `tests/approvals-audit.test.mjs`, `tests/sw-permission-gating.test.mjs`.
- **Hits:** `domainLimits` in the same file is a copy of `server/domain-policy.js`: change both (see
  [server-tiers](server-tiers.md)).
- **Does not hit:** confirm mode; WebSocket auth.

## Surfaces

| Surface | Role |
|---|---|
| chat panel (side panel) | shows prompts, writes decisions |
| popup "Ask before act" | writes settings and permissions |
| IDE agent | reads rules via `approval_rules`; cannot write them |

## See

- Source: `extension/background/action-gate.js`
