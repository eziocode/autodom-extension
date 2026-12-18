// Native-helper registration module (server/native-host-install.js).
// Every test points AUTODOM_NATIVE_HOST_HOME and AUTODOM_BROWSER_DIRS at fresh
// temporary folders, so nothing here touches the real home folder, a real
// browser's NativeMessagingHosts folder or the Windows registry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import {
  HOST_NAME,
  installNativeHost,
  readNativeHostRegistration,
  repairNativeHostIfMissing,
} from "../server/native-host-install.js";

const opts = { skip: process.platform === "win32" };
const DEFAULT_ID = "kpjdffgogiajnkajnjneiboaincnaokf";

function sandbox(t, { browsers = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "autodom-nhi-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = browsers.map((b) => join(root, b));
  for (const d of dirs) mkdirSync(d, { recursive: true });
  const env = {
    ...process.env,
    AUTODOM_NATIVE_HOST_HOME: join(root, "host"),
    AUTODOM_BROWSER_DIRS: dirs.join(delimiter),
  };
  return { root, env };
}

function makeServerDir(root, ...parts) {
  const serverDir = join(root, ...parts);
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(join(serverDir, "native-host.js"), "");
  return serverDir;
}

test("registers into the given browser folders only", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome", "Ulaa"] });
  const serverDir = makeServerDir(root, "app dir", "server");
  const res = installNativeHost({ serverDir, env });
  const expected = ["Chrome", "Ulaa"].map((b) =>
    join(root, b, "NativeMessagingHosts", `${HOST_NAME}.json`),
  );
  assert.deepEqual(res.registered, expected);
  for (const p of expected) {
    const manifest = JSON.parse(readFileSync(p, "utf8"));
    assert.equal(manifest.path, res.wrapper);
    assert.ok(manifest.allowed_origins.includes(`chrome-extension://${DEFAULT_ID}/`));
  }
});

test("a browser folder that does not exist is skipped", opts, (t) => {
  const { root, env } = sandbox(t);
  env.AUTODOM_BROWSER_DIRS = join(root, "Missing");
  const serverDir = makeServerDir(root, "server");
  const res = installNativeHost({ serverDir, env });
  assert.equal(res.registered.length, 0);
});

test("the wrapper survives a path with a space and an apostrophe", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const serverDir = join(root, "it's here", "server");
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(join(serverDir, "native-host.js"), "process.stdout.write(process.argv[1]);");
  const { wrapper } = installNativeHost({ serverDir, env });
  const out = execFileSync("/bin/sh", [wrapper], { encoding: "utf8" });
  assert.equal(out, join(serverDir, "native-host.js"));
});

test("the registration can be read back", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const serverDir = makeServerDir(root, "it's here", "server");
  const { wrapper } = installNativeHost({ serverDir, env });
  assert.deepEqual(readNativeHostRegistration({ env }), {
    wrapper,
    hostJs: join(serverDir, "native-host.js"),
    serverDir,
    hostJsExists: true,
  });
});

test("no wrapper means no registration", opts, (t) => {
  const { env } = sandbox(t);
  assert.equal(readNativeHostRegistration({ env }), null);
});

test("repair leaves a live registration alone", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const a = makeServerDir(root, "A", "server");
  const b = makeServerDir(root, "B", "server");
  installNativeHost({ serverDir: a, env });
  assert.equal(repairNativeHostIfMissing({ serverDir: b, env }), "kept");
  assert.equal(readNativeHostRegistration({ env }).serverDir, a);
});

test("repair claims when the registered server is gone", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const a = makeServerDir(root, "A", "server");
  const b = makeServerDir(root, "B", "server");
  installNativeHost({ serverDir: a, env });
  rmSync(join(a, "native-host.js"));
  assert.equal(repairNativeHostIfMissing({ serverDir: b, env }), "registered");
  const reg = readNativeHostRegistration({ env });
  assert.equal(reg.serverDir, b);
  assert.equal(reg.hostJsExists, true);
});

test("repair never throws", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const empty = join(root, "empty", "server");
  mkdirSync(empty, { recursive: true });
  assert.equal(repairNativeHostIfMissing({ serverDir: empty, env }), "failed");
});

test("an invalid extension id is refused", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const serverDir = makeServerDir(root, "server");
  assert.throws(
    () => installNativeHost({ serverDir, extensionIds: ["nope"], env }),
    /Invalid extension ID/,
  );
});
