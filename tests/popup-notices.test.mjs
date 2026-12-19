import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(
  resolve(here, "../extension/popup/notices.js"),
  "utf8",
);

function load() {
  const ctx = { Array, Object, String, Number, parseInt, isNaN };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  return ctx.AutoDOMNotices;
}

const plain = (x) => JSON.parse(JSON.stringify(x));
const NOW = 1_800_000_000_000;
const INSTALL = "npm install -g @aswincodes/autodom && autodom setup";
const INSTALL_WIN = "npm install -g @aswincodes/autodom\nautodom setup";

function status(over = {}) {
  const { install, ...rest } = over;
  return {
    linked: true,
    install: {
      bridge: "owned",
      extension: "owned",
      launcherUpdate: false,
      ...(install || {}),
    },
    serverVersion: "8.5.0",
    extensionVersion: "8.5.0",
    setupCommand: "./setup.sh",
    ...rest,
  };
}

const ids = (list) => plain(list.map((n) => n.id));

test("a clone bridge shows the migration banner", () => {
  const { notices } = load();
  const list = plain(
    notices({
      status: status({ install: { bridge: "clone", extension: "unknown" } }),
      dismissed: {},
      now: NOW,
    }),
  );
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "migrate");
  assert.equal(list[0].tone, "info");
  assert.equal(
    list[0].title,
    "AutoDOM now installs with npm and updates itself.",
  );
  assert.equal(
    list[0].detail,
    "Your browser is using AutoDOM from a downloaded folder. Moving takes a minute and keeps your settings.",
  );
  assert.equal(list[0].command, INSTALL);
  assert.deepEqual(list[0].actions, ["show-how", "remind-later", "never"]);
});

test("on Windows the migrate banner shows two lines, no &&", () => {
  const { notices } = load();
  const list = plain(
    notices({
      status: status({ install: { bridge: "clone", extension: "unknown" } }),
      dismissed: {},
      now: NOW,
      platform: "win",
    }),
  );
  assert.equal(list[0].id, "migrate");
  assert.equal(list[0].command, INSTALL_WIN);
  assert.doesNotMatch(list[0].command, /&&/);
});

test("installLine: two lines on win, the one line elsewhere", () => {
  const N = load();
  assert.equal(N.INSTALL_LINE, INSTALL);
  assert.equal(N.INSTALL_LINES_WINDOWS, INSTALL_WIN);
  assert.equal(N.installLine("win"), INSTALL_WIN);
  for (const p of ["mac", "linux", undefined, null, "Windows"]) {
    assert.equal(N.installLine(p), INSTALL, String(p));
  }
});

test("an older bridge counts as old", () => {
  const { notices } = load();
  const list = notices({
    status: status({ install: { bridge: "unknown", extension: "unknown" } }),
    dismissed: {},
    now: NOW,
  });
  assert.ok(ids(list).includes("migrate"));
});

test("no bridge kind yet (no SERVER_INFO on this link, none stored): no banner", () => {
  const { notices } = load();
  const s = status();
  delete s.install.bridge;
  s.install.extension = "unknown";
  assert.deepEqual(ids(notices({ status: s, dismissed: {}, now: NOW })), []);
});

test("not linked: no banner", () => {
  const { notices } = load();
  const list = notices({
    status: status({ linked: false, install: { bridge: "clone" } }),
    dismissed: {},
    now: NOW,
  });
  assert.deepEqual(plain(list), []);
});

test("remind me later lasts seven days", () => {
  const { notices, REMIND_LATER_MS } = load();
  assert.equal(REMIND_LATER_MS, 604800000);
  const s = status({ install: { bridge: "clone" } });
  const dismissed = { migrate: { until: NOW + REMIND_LATER_MS } };
  assert.ok(!ids(notices({ status: s, dismissed, now: NOW })).includes("migrate"));
  assert.ok(
    !ids(
      notices({ status: s, dismissed, now: NOW + REMIND_LATER_MS - 1 }),
    ).includes("migrate"),
  );
  assert.ok(
    ids(
      notices({ status: s, dismissed, now: NOW + REMIND_LATER_MS + 1 }),
    ).includes("migrate"),
  );
});

test("don't show again is forever", () => {
  const { notices } = load();
  const s = status({ install: { bridge: "clone" } });
  const tenYears = 10 * 365 * 24 * 60 * 60 * 1000;
  const list = notices({
    status: s,
    dismissed: { migrate: { forever: true } },
    now: NOW + tenYears,
  });
  assert.ok(!ids(list).includes("migrate"));
});

test("the owned folder shows no banner", () => {
  const { notices } = load();
  const list = notices({ status: status(), dismissed: {}, now: NOW });
  assert.deepEqual(plain(list), []);
});

test("a copy from elsewhere is told once per version", () => {
  const { notices } = load();
  const s = status({ install: { extension: "elsewhere" } });
  const list = plain(notices({ status: s, dismissed: {}, now: NOW }));
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "elsewhere");
  assert.equal(list[0].tone, "info");
  assert.equal(list[0].title, "This copy of AutoDOM is updated by hand.");
  assert.equal(
    list[0].detail,
    "It was loaded from a folder other than ~/AutoDOM/extension, so updates do not reach it.",
  );
  assert.equal(list[0].command, null);
  assert.deepEqual(list[0].actions, ["how-to-switch", "dismiss"]);

  const same = notices({
    status: s,
    dismissed: { elsewhere: { version: "8.5.0" } },
    now: NOW,
  });
  assert.ok(!ids(same).includes("elsewhere"));

  const newer = status({
    install: { extension: "elsewhere" },
    serverVersion: "8.6.0",
    extensionVersion: "8.6.0",
  });
  const again = notices({
    status: newer,
    dismissed: { elsewhere: { version: "8.5.0" } },
    now: NOW,
  });
  assert.ok(ids(again).includes("elsewhere"));
});

test("an old launcher is named", () => {
  const { notices } = load();
  const list = plain(
    notices({
      status: status({ install: { launcherUpdate: true } }),
      dismissed: {},
      now: NOW,
    }),
  );
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "launcher");
  assert.equal(list[0].tone, "warn");
  assert.equal(list[0].title, "Update the AutoDOM command.");
  assert.equal(
    list[0].detail,
    "This AutoDOM needs a newer launcher than the one npm installed.",
  );
  assert.equal(list[0].command, "npm update -g @aswincodes/autodom");
  assert.deepEqual(list[0].actions, []);
});

test("version skew names the older side", () => {
  const { notices } = load();
  const appOlder = plain(
    notices({
      status: status({
        install: { bridge: "clone" },
        serverVersion: "8.4.0",
        extensionVersion: "8.10.0",
      }),
      dismissed: { migrate: { forever: true } },
      now: NOW,
    }),
  );
  assert.equal(appOlder.length, 1);
  assert.equal(appOlder[0].id, "skew");
  assert.equal(appOlder[0].tone, "warn");
  assert.equal(
    appOlder[0].title,
    "The AutoDOM app (v8.4.0) is older than this extension (v8.10.0).",
  );
  assert.equal(appOlder[0].detail, "Update both from the same release: ./setup.sh");
  assert.equal(appOlder[0].command, null);
  assert.deepEqual(appOlder[0].actions, []);

  const extOlder = plain(
    notices({
      status: status({
        install: { bridge: "clone" },
        serverVersion: "8.10.0",
        extensionVersion: "8.4.0",
      }),
      dismissed: { migrate: { forever: true } },
      now: NOW,
    }),
  );
  assert.equal(
    extOlder[0].title,
    "This extension (v8.4.0) is older than the AutoDOM app (v8.10.0).",
  );
});

test("skew on the owned folder fixes itself", () => {
  const { notices } = load();
  const list = plain(
    notices({
      status: status({ serverVersion: "8.4.0", extensionVersion: "8.5.0" }),
      dismissed: {},
      now: NOW,
    }),
  );
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "skew");
  assert.equal(list[0].detail, "It updates itself shortly.");
});

test("order is migrate, elsewhere, launcher, skew", () => {
  const { notices } = load();
  const all = notices({
    status: status({
      install: { bridge: "clone", launcherUpdate: true },
      serverVersion: "8.4.0",
      extensionVersion: "8.5.0",
    }),
    dismissed: {},
    now: NOW,
  });
  assert.deepEqual(ids(all), ["migrate", "launcher", "skew"]);

  const rest = notices({
    status: status({
      install: { extension: "elsewhere", launcherUpdate: true },
      serverVersion: "8.4.0",
      extensionVersion: "8.5.0",
    }),
    dismissed: {},
    now: NOW,
  });
  assert.deepEqual(ids(rest), ["elsewhere", "launcher", "skew"]);
});

test("nothing breaks on an empty status", () => {
  const { notices } = load();
  assert.deepEqual(plain(notices({})), []);
  assert.deepEqual(plain(notices({ status: {} })), []);
  assert.deepEqual(plain(notices()), []);
  assert.deepEqual(plain(notices({ status: null, dismissed: null })), []);
  assert.deepEqual(
    plain(
      notices({
        status: { linked: true, install: "x", serverVersion: 5, extensionVersion: null },
      }),
    ),
    [],
  );
});
