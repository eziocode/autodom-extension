// What a HAR recording masks with the default settings, and what it leaves as it was.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const bg = (f) => readFileSync(resolve(here, "../extension/background", f), "utf8");
const FORM = "application/x-www-form-urlencoded";
const JSON_TYPE = "application/json";

// One recording of one request; `extra` are more CDP events for it.
async function record({ url = "https://shop.test/api", headers = {}, postData, type, body, base64 = false, responseHeaders = {}, options = {}, extra = [], pageUrl = "https://shop.test/", stop = {}, before } = {}) {
  const listeners = [];
  const ev = { addListener() {} };
  const ctx = {
    chrome: { debugger: { onEvent: { addListener: (fn) => listeners.push(fn) }, onDetach: ev }, tabs: { onRemoved: ev, onUpdated: ev } },
    URL, URLSearchParams, TextEncoder, TextDecoder, atob, setTimeout, clearTimeout,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of ["browser-adapter.js", "debug-capture.js", "har-recorder.js"]) vm.runInContext(bg(f), ctx);
  const sendCommand = async (_tab, method) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "MAIN", url: pageUrl } } };
    if (method === "Network.getResponseBody") return { body, base64Encoded: base64 };
    return {};
  };
  ctx.AutoDOMDebugCapture.init({ ensureDebugger: async () => {}, sendCommand, detach: async () => {} });
  ctx.AutoDOMHar.init({ capture: ctx.AutoDOMDebugCapture, sendCommand });
  await ctx.AutoDOMDebugCapture.start(1, "https://shop.test/");
  await ctx.AutoDOMHar.start(1, options);
  before?.(ctx.AutoDOMHar, { vm: (js) => vm.runInContext(js, ctx) });
  const emit = (method, params) => listeners.forEach((fn) => fn({ tabId: 1 }, method, { requestId: "r", ...params }));
  emit("Network.requestWillBeSent", { type: "XHR", timestamp: 1000, wallTime: Date.now() / 1000, request: { url, method: postData == null ? "GET" : "POST", headers, postData } });
  for (const [method, params] of extra) emit(method, params);
  if (type !== undefined) {
    emit("Network.responseReceived", { response: { status: 200, mimeType: type, headers: responseHeaders } });
    emit("Network.loadingFinished", { timestamp: 1000.1, encodedDataLength: 10 });
  }
  const { har, summary } = JSON.parse(JSON.stringify(await ctx.AutoDOMHar.stop(1, stop)));
  return { har, summary, entry: har.log.entries[0], text: JSON.stringify(har) };
}
const sent = async (contentType, postData, options) => {
  const r = await record({ headers: contentType == null ? {} : { "Content-Type": contentType }, postData, options });
  return { ...r, post: r.entry.request.postData };
};
const received = async (type, body, options) => {
  const r = await record({ type, body, options });
  return { ...r, content: r.entry.response.content };
};
const both = async (type, text) => [(await sent(type, text)).post, (await received(type, text)).content];

test("a request body is masked by what it looks like when its type is missing or text/plain", async () => {
  for (const type of [undefined, "", "text/plain;charset=UTF-8", "application/octet-stream"]) {
    const json = await sent(type, '{ "user": "ada", "password": "hunter2" }');
    assert.equal(json.post.text, '{ "user": "ada", "password": "REDACTED" }', type);
    assert.equal(json.summary.redactions, 1);
    const form = await sent(type, "user=ada+l&password=hunter2&x=%7E");
    assert.equal(form.post.text, "user=ada+l&password=REDACTED&x=%7E", type);
    assert.equal(form.summary.redactions, 1);
    assert.equal(form.post.params, undefined);
  }
});

test("a form sent as text/plain lines is masked to the end of each value", async () => {
  assert.equal((await sent("text/plain", "user=ada\r\npassword=hun&ter2\r\ntoken=abc\r\nx=1\r\n")).post.text, "user=ada\r\npassword=REDACTED\r\ntoken=REDACTED\r\nx=1\r\n");
  assert.equal((await sent("text/plain", "user=ada&password=hun\nter2&x=1")).post.text, "user=ada&password=REDACTED&x=1");
});

test("a text form is found whatever its field names look like", async () => {
  for (const [body, expected] of [
    ["full name=ada\r\npassword=hunter2\r\n", "full name=ada\r\npassword=REDACTED\r\n"],
    ["full name=ada\r\npassword=hunter2", "full name=ada\r\npassword=REDACTED"],
    ["user=ada\r\nnew password=hunter2\r\nx=1\r\n", "user=ada\r\nnew password=REDACTED\r\nx=1\r\n"],
    ["new password=hunter2\r\n", "new password=REDACTED\r\n"],
    ["it's {a} \"b\"=ada\r\npassword=hunter2\r\n", "it's {a} \"b\"=ada\r\npassword=REDACTED\r\n"],
    ["{a}=ada\r\npassword=hunter2\r\n", "{a}=ada\r\npassword=REDACTED\r\n"],
    ["user name=a&password=hunter2", "user name=a&password=REDACTED"],
    ["user's=a&password=hunter2", "user's=a&password=REDACTED"],
    ["user=ada\r\npassword=x&y=hunter2\r\nz=1\r\n", "user=ada\r\npassword=REDACTED\r\nz=1\r\n"],
  ]) for (const type of ["text/plain", undefined]) assert.equal((await sent(type, body)).post.text, expected, `${type} ${body}`);
});

test("a request body is masked when its type names the wrong format", async () => {
  const json = await sent(FORM, '{"user":"ada","password":"hunter2"}');
  assert.equal(json.post.text, '{"user":"ada","password":"REDACTED"}');
  const form = await sent(JSON_TYPE, "user=ada&password=hunter2");
  assert.equal(form.post.text, "user=ada&password=REDACTED");
  const multipart = await sent(FORM, '--b\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--b--\r\n');
  assert.doesNotMatch(multipart.text, /hunter2/);
});

test("JSON is masked under every type that says JSON, and in a body with a GraphQL type", async () => {
  const response = '{"data":{"login":{"token":"hunter2","id":1}}}';
  const request = '{"query":"mutation { login }","variables":{"password":"hunter2"}}';
  for (const type of ["application/graphql-response+json", "application/graphql+json; charset=utf-8", "application/vnd.api+json", "application/ld+json", "application/problem+json", "text/json", "application/graphql"]) {
    for (const part of await both(type, response)) assert.equal(part.text, response.replace("hunter2", "REDACTED"), type);
    assert.equal((await sent(type, request)).post.text, request.replace("hunter2", "REDACTED"), type);
  }
  assert.doesNotMatch((await sent("application/graphql+json", "user=ada&password=hunter2")).text, /hunter2/);
});

// The words of a name decide, not the letters in it.
const SECRET_NAMES = [
  "authToken", "csrf_token", "sessionToken", "clientSecret", "secretKey", "privateKey", "accessKey", "cvv", "cvc", "ssn", "cardNumber", "user[token]", "pinCode", "jwt", "X-Amz-Security-Token",
  "password", "userPassword", "user_password", "new-passwd", "userPwd", "passcode", "passphrase", "client_secret", "access_token", "refreshToken", "id_token", "OTPCode", "passwords", "otp", "totp", "pin",
  "x-api-key", "api_key", "sessionId", "security.code", "csc", "cvv2", "password1", "newpassword", "userpass", "csrfmiddlewaretoken", "a[b][password]",
];
// Every name 9.0.0 took for a secret, but for the harmless ones below.
const NAMES_OF_9_0_0 = [
  "accesstoken", "idtoken", "refreshtoken", "token", "TOKEN", "apikey", "apiKey", "secret", "passwd", "pwd", "sessionid", "x-amz-signature", "x-amz-credential", "x-goog-signature",
  "key", "code", "session", "sid", "sig", "signature", "auth", "authorization", "newpass", "dbpass", "pass", "pass1", "smsotp", "otpcode", "userpin", "mpin", "oldpasswd", "newpasscode", "mypassphrase", "passkey", "passhash", "passwort", "userotpcode",
];
const HARMLESS_NAMES = ["passengers", "bypass", "compass", "passport", "spin", "rootPath", "snapshotPath", "dotProduct", "notProcessed", "nextPageToken", "page_token", "next_token", "continuationToken", "syncToken", "nexttoken", "max_tokens", "token_type", "keyboard", "publicKey", "zipCode", "author", "discardNumber", "statusCode"];

test("a value is masked when a word of its name says it is a secret", async () => {
  for (const name of [...SECRET_NAMES, ...NAMES_OF_9_0_0]) {
    for (const part of await both(JSON_TYPE, JSON.stringify({ [name]: "hunter2", n: 1 }))) assert.equal(part.text, JSON.stringify({ [name]: "REDACTED", n: 1 }), name);
    const query = `${encodeURIComponent(name)}=hunter2&n=1`;
    const { text } = await record({ url: `https://shop.test/?${query}`, headers: { "Content-Type": FORM, Referer: `https://shop.test/#${query}` }, postData: query });
    assert.doesNotMatch(text, /hunter2/, name);
    assert.doesNotMatch((await received(JSON_TYPE, `{"a" 1, "${name}": "hunter2"}`)).text, /hunter2/, `broken ${name}`);
  }
});

test("a value under a harmless name is kept", async () => {
  for (const name of HARMLESS_NAMES) {
    for (const value of ["Ada", ["Ada"]]) for (const part of await both(JSON_TYPE, JSON.stringify({ [name]: value }))) assert.equal(part.text, JSON.stringify({ [name]: value }), name);
    const { entry, summary } = await record({ url: `https://shop.test/?${name}=Ada`, headers: { "Content-Type": FORM, Referer: `https://shop.test/?${name}=Ada` }, postData: `${name}=Ada` });
    assert.equal(entry.request.url, `https://shop.test/?${name}=Ada`);
    assert.equal(entry.request.postData.text, `${name}=Ada`);
    assert.equal(summary.redactions, 0, name);
  }
});

test("a list or an object is masked whole under a secret's name, and walked under a name that may be one", async () => {
  const plainOnly = ["pinCode", "pin", "userpass"];
  for (const name of SECRET_NAMES.filter((n) => !plainOnly.includes(n))) {
    for (const part of await both(JSON_TYPE, JSON.stringify({ [name]: ["hunter2", { a: "hunter2" }], n: 1 }))) assert.equal(part.text, JSON.stringify({ [name]: "REDACTED", n: 1 }), name);
  }
  // "pin": {...} can be a marker on a map, "pass": [...] the tests that passed.
  for (const name of ["key", "code", "session", "sid", "sig", "signature", "auth", "authorization", "pass", "dbpass", "mpin", ...plainOnly]) {
    const walked = (secret) => JSON.stringify({ [name]: { name: "Ada", list: [1, "x"], token: secret }, a: { [name]: secret }, b: { [name]: ["x"] } });
    for (const type of [JSON_TYPE, "text/plain"]) for (const part of await both(type, walked("hunter2"))) assert.equal(part.text, walked("REDACTED"), `${type} ${name}`);
  }
});

test("a header is masked when a word of its name says it is a secret", async () => {
  const headers = { "X-Amz-Security-Token": "hunter2", "X-Session-Token": "hunter2", "Idempotency-Key": "7", "X-Continuation-Token": "8" };
  const { entry } = await record({ headers });
  assert.deepEqual(entry.request.headers.map((h) => h.value), ["REDACTED", "REDACTED", "7", "8"]);
});

test("an object or a list under a secret key is masked whole", async () => {
  const body = '{"token":{"value":"hunter2","n":[1]},"otp":["hunter2",["x"]],"ok":{"a":[1]}}';
  for (const part of await both(JSON_TYPE, body)) assert.equal(part.text, '{"token":"REDACTED","otp":"REDACTED","ok":{"a":[1]}}');
  assert.equal((await sent(JSON_TYPE, body)).summary.redactions, 2);
});

test("a multipart text field is masked, and a file part stays as it was", async () => {
  const body = [
    "--b", 'Content-Disposition: form-data; name="user"', "", "ada",
    "--b", 'Content-Disposition: form-data; name="password"', "", "hunter2\r\nsecond line",
    "--b", "content-disposition: form-data; name=token", "Content-Type: text/plain", "", "hunter2",
    "--b", 'Content-Type: text/plain; name=a', "Content-Disposition: form-data; name*=utf-8''pass%77ord", "", "hunter2",
    "--b", "Content-Type: application/json", "", '{"token":"hunter2"}',
    "--b", 'Content-Disposition: form-data; name="data"', "", '{"password":"hunter2","a":1}',
    "--b", 'Content-Disposition: form-data; name="file"; filename="token.txt"', "Content-Type: text/plain", "", "password=file text",
    "--b--", "",
  ].join("\r\n");
  for (const type of ["multipart/form-data; boundary=b", 'multipart/form-data; boundary="b"', "multipart/form-data", "text/plain", undefined]) {
    const { post, summary } = await sent(type, body);
    const expected = body.replace("hunter2\r\nsecond line", "REDACTED").replaceAll("hunter2", "REDACTED");
    assert.equal(post.text, expected, type);
    assert.equal(summary.redactions, 5);
  }
  const cut = body.slice(0, body.indexOf("ter2"));
  assert.doesNotMatch((await sent("multipart/form-data; boundary=b", cut)).text, /hun/);
});

test("a multipart body that cannot be read is not saved when it names a secret", async () => {
  const { post } = await sent("multipart/form-data; boundary=other", 'garbled name="password"\r\n\r\nhunter2');
  assert.equal(post.text, "");
  assert.match(post.comment, /not saved/);
});

test("a response is masked when it is a form, JSON as text, or JSON after a guard prefix", async () => {
  const form = await received(FORM, "access_token=hunter2&scope=repo&token_type=bearer");
  assert.equal(form.content.text, "access_token=REDACTED&scope=repo&token_type=bearer");
  assert.equal(form.summary.redactions, 1);
  assert.equal((await received("text/plain", "access_token=hunter2&scope=repo")).content.text, "access_token=REDACTED&scope=repo");
  for (const type of ["text/plain", "text/html"]) assert.equal((await received(type, '{"access_token": "hunter2", "n": 1}')).content.text, '{"access_token": "REDACTED", "n": 1}');
  for (const guard of [")]}'\n", ")]}',\n", "for(;;);", "while(1);", "\ufeff"]) {
    assert.equal((await received(JSON_TYPE, `${guard}{"token":"hunter2","n": 1}`)).content.text, `${guard}{"token":"REDACTED","n": 1}`);
  }
});

test("a response the browser hands over as base64 is masked as text", async () => {
  const b64 = (s) => Buffer.from(s).toString("base64");
  const masked = await record({ type: FORM, body: b64("access_token=hunter2&name=é"), base64: true });
  assert.deepEqual([masked.entry.response.content.text, masked.entry.response.content.encoding], ["access_token=REDACTED&name=é", undefined]);
  const plain = await record({ type: FORM, body: b64("scope=repo"), base64: true });
  assert.deepEqual([plain.entry.response.content.text, plain.entry.response.content.encoding], [b64("scope=repo"), "base64"]);
});

test("base64 is read in the charset of the response", async () => {
  const latin = await record({ type: FORM, body: Buffer.from("access_token=hunter2&name=\u00e9", "latin1").toString("base64"), base64: true, responseHeaders: { "Content-Type": `${FORM}; charset="ISO-8859-1"` } });
  assert.equal(latin.entry.response.content.text, "access_token=REDACTED&name=\u00e9");
  const wide = await record({ type: JSON_TYPE, body: Buffer.from('{"token":"hunter2"}', "utf16le").toString("base64"), base64: true, responseHeaders: { "content-type": "application/json;charset=utf-16le" } });
  assert.equal(wide.entry.response.content.text, '{"token":"REDACTED"}');
  const unknown = await record({ type: FORM, body: Buffer.from("token=hunter2").toString("base64"), base64: true, responseHeaders: { "content-type": `${FORM};charset=nonsense` } });
  assert.equal(unknown.entry.response.content.text, "token=REDACTED");
});

test("a body far over the limit is cut before it is masked, and the cut leaks nothing", async () => {
  const b64 = (t) => Buffer.from(t).toString("base64");
  for (let limit = 8; limit < 48; limit++) {
    for (const [type, body] of [[JSON_TYPE, `{"a":"\u{1f600}\u00e9","token":"${"hunter2".repeat(40)}"}`], [FORM, `a=\u{1f600}&password=${"hunter2".repeat(40)}`], [JSON_TYPE, `{"a":{"token":["${"hunter2".repeat(40)}"]}}`]]) {
      for (const base64 of [false, true]) {
        const { entry } = await record({ type, body: base64 ? b64(body) : body, base64, options: { maxBodyBytes: limit } });
        const { text, encoding, comment } = entry.response.content;
        assert.doesNotMatch(encoding ? Buffer.from(text, "base64").toString("latin1") : text, /hun|\ufffd/, `${limit} ${base64} ${body}`);
        if (type === FORM) assert.match(comment, /truncated/); // JSON is masked whole and may fit then
        assert.ok(Buffer.byteLength(text) <= limit);
      }
    }
  }
  const { content } = await received(JSON_TYPE, `{"a":1,"password":"${"hunter2".repeat(700_000)}"}`);
  assert.equal(content.text, '{"a":1,"password":"REDACTED"');
  assert.match(content.comment, /truncated/);
});

test("JSON that is cut off keeps no secret", async () => {
  const whole = '{"user":"ada","password":"hun\\"ter2","tokens":1,"token":["hunter2",{"a":"hunter2"}],"end":true}';
  for (let n = 1; n < whole.length; n++) {
    for (const part of await both(n % 2 ? JSON_TYPE : "text/plain", whole.slice(0, n))) assert.doesNotMatch(part.text ?? "", /hun|ter2/, whole.slice(0, n));
  }
  assert.equal((await received(JSON_TYPE, '{"a":1,"password":"hunter')).content.text, '{"a":1,"password":"REDACTED"');
});

test("a long JSON response that is cut off keeps no secret", async () => {
  const item = '{"name":"x","token":"hunter2"},';
  const body = `{"items":[${item.repeat(60_000)}`.slice(0, -12);
  assert.ok(body.length > 1024 * 1024);
  const { text, content } = await received(JSON_TYPE, body, { maxBodyBytes: 1024 * 1024 });
  assert.doesNotMatch(text, /hunter|"hun/);
  assert.match(content.comment, /truncated/);
});

test("JSON that does not parse is masked, or not saved with a comment", async () => {
  const masked = ["{password:'hunter2'}", '{"password":"hunter2",}', "{\"a\":undefined,'password':'hunter2'}", "[{'password':'hunter2'}]", '{"pass\\u0077ord":"hunter2",}', '{"a":NaN,"token":hunter2}', '"token":"hunter2"'];
  const dropped = [
    '{"a":"it"s","password":"hunter2"}', '{"password":"hun"ter2"}', '{"password":"x","hunter2"}', '{"a":1,"password:"hunter2"}',
    '{"a":1 /* c */,"password":"hunter2"}', '{"password"x:"hunter2"}', '{"a":1]"token":"hunter2"', '{"a" "pass\\u0077ord":"hunter2"}', '{"token":["a"b","hunter2"]}', "{password:'it's hunter2'}",
    '{\\ "password": "hunter2" }', '"token":"hunter2"}', `{"a" ${JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ token: "hunter2" })))))}}`,
    `{"a":1,' "b":"x","password":"hunter2"}`, `{"a":' "password":"hunter2","b":"it's"}`,
  ];
  for (const body of [...masked, ...dropped]) {
    for (const type of [JSON_TYPE, "text/plain"]) {
      const s = await sent(type, body);
      const r = await received(type, body);
      assert.doesNotMatch(s.text + r.text, /hunter2|ter2/, `${type} ${body}`);
      if (masked.includes(body)) assert.match(r.content.text, /REDACTED/, body);
      else {
        assert.match(s.post.comment, /not saved/, body);
        assert.equal(s.summary.bodiesSkipped, 1);
        assert.match(r.content.comment, /not saved/, body);
        assert.equal(r.summary.bodiesSkipped, 1);
      }
    }
  }
  assert.equal((await sent(JSON_TYPE, JSON.stringify({ n: 1, data: '{{"password":"hunter2"}' }))).post.text, '{"n":1,"data":"REDACTED"}');
  assert.doesNotMatch((await received(JSON_TYPE, 'cb({"token":"hunter2"})')).text, /hunter2/);
});

test("JSON lines, JSON in a JSON string and JSON in a form field are masked", async () => {
  for (const part of await both("text/plain", '{"token":"hunter2"}\n{"a":1}\n\n{"password":"hunter2"}\n')) assert.equal(part.text, '{"token":"REDACTED"}\n{"a":1}\n\n{"password":"REDACTED"}\n');
  const inner = JSON.stringify({ password: "hunter2", a: "é\n" });
  for (const part of await both(JSON_TYPE, JSON.stringify({ data: inner, n: 1 }))) {
    assert.deepEqual(JSON.parse(JSON.parse(part.text).data), { password: "REDACTED", a: "é\n" });
  }
  const two = JSON.stringify({ password: "hunter2", list: [{ token: "hunter2" }] });
  assert.equal((await sent(JSON_TYPE, JSON.stringify({ data: two }))).summary.redactions, 2);
  assert.equal((await sent(FORM, `data=${encodeURIComponent(two)}`)).summary.redactions, 2);
  let deep = inner;
  for (let i = 0; i < 9; i++) deep = JSON.stringify({ data: deep });
  assert.doesNotMatch((await sent(JSON_TYPE, deep)).text, /hunter2/);
  assert.doesNotMatch((await sent(JSON_TYPE, JSON.stringify(inner))).text, /hunter2/);

  const field = await sent(FORM, `id=1&data=${encodeURIComponent(inner)}&x=2`);
  assert.equal(JSON.parse(field.post.params[1].value).password, "REDACTED");
  assert.equal(new URLSearchParams(field.post.text).get("x"), "2");
  assert.doesNotMatch(field.text, /hunter2/);
  for (const type of [FORM, "text/plain"]) {
    assert.doesNotMatch((await sent(type, 'id=1&data={"a":"x&y","password":"hunter2"}')).text, /hunter2/);
    assert.doesNotMatch((await sent(type, 'id=1&data={"password":"x&hunter2"}&z=1')).text, /hunter2/);
    assert.doesNotMatch((await sent(type, 'id=1&data={"a":"x&y","password":"p&hunter2"}&z=1')).text, /hunter2/);
  }
});

test("the page's address in the HAR is the masked one", async () => {
  const pageUrl = "https://shop.test/in?token=hunter2&x=1";
  const doc = ["Network.requestWillBeSent", { requestId: "d", type: "Document", frameId: "MAIN", loaderId: "L", timestamp: 1001, wallTime: 1_700_000_000, request: { url: pageUrl, method: "GET", headers: {} } }];
  const { har, text } = await record({ pageUrl, extra: [doc] });
  assert.deepEqual(har.log.pages.map((p) => p.title), Array(2).fill("https://shop.test/in?token=REDACTED&x=1"));
  assert.doesNotMatch(text, /hunter2/);
});

test("a step's target and the user's actions carry masked addresses", async () => {
  const at = "https://shop.test/in?token=hunter2&x=1";
  const { har } = await record({
    before: (rec) => rec.noteAction(1, { callId: "c", tool: "navigate", target: at }),
    stop: { actions: [{ action: "navigate", url: at, t: Date.now() + 5 }] },
  });
  assert.doesNotMatch(JSON.stringify(har), /hunter2/);
  assert.equal(har.log._userActions[0].pageUrl, "https://shop.test/in?token=REDACTED&x=1");
  assert.equal(har.log._autodom.steps[0].target, "https://shop.test/in?token=REDACTED&x=1");
});

test("a header that holds an address keeps no secret in it", async () => {
  const at = "https://ada:hunter2@shop.test/cb?code=hunter2&x=a%20b#access_token=hunter2";
  const wire = { ":path": "/cb?x=1&api_key=hunter2", Referer: at, Link: `<${at}>; rel="next"`, Accept: "text/html;q=0.9, */*;q=0.8" };
  const { entry, text, summary } = await record({
    headers: { Referer: at },
    type: "text/plain",
    body: "",
    extra: [["Network.requestWillBeSentExtraInfo", { headers: wire }], ["Network.responseReceivedExtraInfo", { headers: { Location: "/cb?token=hunter2", Refresh: "0; url=/cb?sid=hunter2", ETag: 'W/"a?b"' } }]],
  });
  assert.doesNotMatch(text, /hunter2/);
  const value = (list, name) => list.find((h) => h.name === name).value;
  assert.equal(value(entry.request.headers, ":path"), "/cb?x=1&api_key=REDACTED");
  assert.equal(value(entry.request.headers, "Referer"), "https://REDACTED@shop.test/cb?code=REDACTED&x=a%20b#access_token=REDACTED");
  assert.equal(value(entry.request.headers, "Accept"), wire.Accept);
  assert.equal(value(entry.response.headers, "Location"), "/cb?token=REDACTED");
  assert.equal(value(entry.response.headers, "ETag"), 'W/"a?b"');
  assert.ok(summary.redactions >= 5);
});

test("a request with a very long address or header stays in the HAR", async () => {
  const MB = 1024 * 1024;
  for (const [name, url] of Object.entries({ long: `https://shop.test/?a=${"?a=".repeat(2700)}&token=hunter2`, longest: `https://shop.test/${"?a=".repeat(MB / 3)}`, data: `data:text/html,?a=${"x;".repeat(4 * MB)}` })) {
    const start = performance.now();
    const { har, text } = await record({ url, headers: { Referer: url, "Content-Type": "text/plain" }, postData: "password=hunter2", responseHeaders: { Location: url }, type: "text/plain", body: "" });
    if (process.env.HAR_TIMES) console.log(`address and two headers, ${name}: response ${(performance.now() - start).toFixed(0)} ms, request 0 ms`);
    assert.equal(har.log.entries.length, 1, name);
    assert.doesNotMatch(text, /hunter2/, name);
  }
  // An ordinary long header is stored whole.
  const csp = `default-src 'self'; img-src ${"https://img.test/ ".repeat(600)}; report-uri /r?x=1`;
  assert.equal((await record({ headers: { "Content-Security-Policy": csp } })).entry.request.headers[0].value, csp);
});

test("an entry stays when something in it cannot be masked", async () => {
  const broken = (what) => ({ before: (_har, ctx) => ctx.vm(`AutoDOMDebugCapture.${what} = () => { throw new RangeError("too much"); }`) });
  for (const what of ["redactUrl", "redactAddresses", "isSensitiveName", "decodeParam", "hasSecretWord", "isWholeSecret"]) {
    const { har, text, entry } = await record({ url: "https://shop.test/?token=hunter2", headers: { Referer: "https://shop.test/?token=hunter2", "Content-Type": JSON_TYPE }, postData: '{"password":["hunter2"],"a":"x%20y"}', type: FORM, body: "a%20b=1&token=hunter2", ...broken(what) });
    assert.equal(har.log.entries.length, 1, what);
    assert.doesNotMatch(text, /hunter2/, what);
    assert.equal(entry.response.status, 200);
  }
});

test("an address inside an address is masked too, and so is a hash route", async () => {
  const inner = "https://b.test/in?token=hunter2&x=1";
  const deep = `https://c.test/?u=${encodeURIComponent(`${inner}&n=${encodeURIComponent("/z?sid=hunter2")}`)}`;
  for (const [url, expected] of [
    [`https://shop.test/?next=${encodeURIComponent(inner)}&y=2`, `https://shop.test/?next=${encodeURIComponent(inner.replace("hunter2", "REDACTED"))}&y=2`],
    [`https://shop.test/?next=${inner}`, `https://shop.test/?next=${inner.replace("hunter2", "REDACTED")}`],
    ["https://shop.test/#/route?token=hunter2&x=1", "https://shop.test/#/route?token=REDACTED&x=1"],
    ["https://shop.test/#access_token=hunter2&next=%2Fa%3Fcode%3Dhunter2", "https://shop.test/#access_token=REDACTED&next=%2Fa%3Fcode%3DREDACTED"],
    [`https://shop.test/?next=${encodeURIComponent(deep)}`, null],
  ]) {
    const { entry, text } = await record({ url, headers: { Referer: url } });
    assert.doesNotMatch(text, /hunter2/, url);
    if (expected) assert.equal(entry.request.url, expected);
    if (expected) assert.equal(entry.request.headers[0].value, expected);
  }
  const plain = "https://shop.test/?next=https%3A%2F%2Fb.test%2F%3Fx%3D1#/route?y=2";
  assert.equal((await record({ url: plain })).entry.request.url, plain);
});

test("a quote does not end a secret in a header, and the header keeps its own punctuation", async () => {
  const headers = { Location: "/cb#access_token=hun'hunter2", "Content-Security-Policy": "report-uri /csp?token=hunter2; default-src 'self'", Refresh: "0; url='/a?sid=hunter2'", Link: "</a?key=hunter2>; rel=next, </b?key=hunter2>; rel=prev" };
  const { entry } = await record({ type: "text/plain", body: "", responseHeaders: headers });
  assert.deepEqual(entry.response.headers.map((h) => h.value), ["/cb#access_token=REDACTED", "report-uri /csp?token=REDACTED; default-src 'self'", "0; url='/a?sid=REDACTED'", "</a?key=REDACTED>; rel=next, </b?key=REDACTED>; rel=prev"]);
});

test("a large indented JSON response is stored whole and valid", async () => {
  const items = Array.from({ length: 9000 }, (_, i) => ({ id: i, name: "ada", nested: { list: [i, null] }, token: "hunter2" }));
  const body = JSON.stringify(items, null, 8);
  const { content } = await received(JSON_TYPE, body, { maxBodyBytes: 1024 * 1024 });
  assert.ok(body.length > 2 * 1024 * 1024 && body.length < 4 * 1024 * 1024, String(body.length));
  assert.equal(content.comment, undefined);
  assert.equal(content.text, JSON.stringify(items.map((x) => ({ ...x, token: "REDACTED" }))));
});

test("a text form that is cut off is still one", async () => {
  const body = `full name=ada\r\nnew password=hunter2\r\nnote=${"x".repeat(400)}\r\n`;
  const { content } = await received("text/plain", body, { maxBodyBytes: 100 });
  assert.match(content.text, /^full name=ada\r\nnew password=REDACTED\r\nnote=xxx/);
});

test("a body with nothing secret is stored as before", async () => {
  const same = [
    ["text/plain", '{ "a": 1.0, "b": [ ] }'], ["text/plain", "[INFO] password: changed for ada"], ["text/plain", "[12:30:01] token: abc"],
    ["text/plain", "The password = secret, token: abc"], ["text/plain", '"password": the field is required'], ["text/plain", '{ login(password: "x") { token } }'], ["text/plain", "Dear Ada,\npassword=abc"], ["text/plain", '{"a":"it"s"}'],
    ["text/html", '<form><input name="password" value="x"></form><a href="?token=abc">password: x</a>'],
    ["application/javascript", "token=function(){return password};x=1&token"], ["text/css", "a{color:red}"],
    ["application/xml", "<password>x</password>"], ["application/graphql", '{ login(password: "x") { token } }'],
    [JSON_TYPE, `)]}'\n{ "a": 1 }`], ["text/plain", '--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--b--'], ["text/plain", "aGVsbG8="], ["text/plain", "YWFhotpY="], ["text/plain", "YWFhpassY=="], ["text/plain", "a/bpin=\r\n"], ["text/plain", "password="], ["text/plain", "The password=secret is wrong"],
    ["text/plain", "The password = secret\r\nThe token = abc\r\n"], ["text/plain", ""],
    [JSON_TYPE, "Invalid token: abc"], ["text/plain", "\ud83d\ude00 a=1"],
  ];
  for (const [type, body] of same) {
    const { content, summary } = await received(type, body);
    assert.equal(content.text, body, `${type} ${body}`);
    assert.equal(summary.redactions, 0);
    if (body) assert.equal((await sent(type, body)).post.text, body, `${type} ${body}`);
  }
  // Types the recorder always wrote in its own spelling.
  assert.equal((await sent(JSON_TYPE, '{ "a": 1.0, "b": [ ] }')).post.text, '{"a":1,"b":[]}');
  assert.equal((await sent(JSON_TYPE, '{"query":"{ login(password: \\"x\\") { token: id } }"}')).post.text, '{"query":"{ login(password: \\"x\\") { token: id } }"}');
  const form = await sent(FORM, "a=x%20y&b=~&a=2&c");
  assert.equal(form.post.text, "a=x+y&b=%7E&a=2&c=");
  assert.deepEqual(form.post.params, [["a", "x y"], ["b", "~"], ["a", "2"], ["c", ""]].map(([name, value]) => ({ name, value })));
});

test("includeSensitive changes nothing", async () => {
  const at = "https://shop.test/in?token=hunter2";
  for (const [type, body] of [["text/plain", "password=hunter2"], [JSON_TYPE, '{ "token": {"a":"hunter2"} }'], ["text/plain", '{"a":"it"s","password":"hunter2"}']]) {
    const { entry, har } = await record({ headers: { "Content-Type": type, Referer: at }, postData: body, type, body, pageUrl: at, options: { includeSensitive: true } });
    assert.equal(entry.request.postData.text, body);
    assert.equal(entry.response.content.text, body);
    assert.equal(entry.request.headers[1].value, at);
    assert.equal(har.log.pages[0].title, at);
  }
});

test("names the caller adds count in every format", async () => {
  const redact = { bodyKeys: ["Badge"] };
  for (const [type, body] of [["text/plain", "badge=hunter2"], ["text/plain", '{"badge":["hunter2"]}'], ["multipart/form-data; boundary=b", '--b\r\nContent-Disposition: form-data; name="badge"\r\n\r\nhunter2\r\n--b--']]) {
    assert.doesNotMatch((await sent(type, body, { redact })).text, /hunter2/);
  }
});

test("a megabyte of anything is masked in bounded time", async () => {
  const MB = 1024 * 1024;
  const fill = (unit) => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
  const nested = () => { let s = '{"password":"x"}'; while (s.length < MB / 2) s = JSON.stringify({ d: s }); return s; };
  const bodies = {
    json: [JSON_TYPE, `[${fill('{"name":"ada","token":"hunter2"},')}`],
    form: [FORM, fill("name=ada&token=hunter2&x=%41&")],
    "form lines": ["text/plain", fill("name=ada\ntoken=hunter2\n")],
    "open lists": [JSON_TYPE, fill("[")], "open objects": [JSON_TYPE, fill('{"a":')], "open secrets": [JSON_TYPE, fill('{"token":')],
    quotes: [JSON_TYPE, `{${fill('"')}`], backslashes: [JSON_TYPE, `{"a":"${fill("\\")}`], "one word": [JSON_TYPE, `{"a" ${fill("a")}`], "broken words": [JSON_TYPE, `{"a" ${fill("a-.")}`],
    spaces: ["text/plain", fill(" ")], "spaces in JSON": [JSON_TYPE, `{${fill(" ")}`], ampersands: ["text/plain", `a=${fill("&")}`], equals: ["text/plain", `a${fill("=")}`], percents: [FORM, fill("%")],
    "JSON in JSON": [JSON_TYPE, nested()], "short strings": [JSON_TYPE, `[${fill('"{",')}`], "JSON fields": [FORM, fill("a=%7B%22token%22:1&")],
    parts: ["text/plain", `--b\r\nContent-Type: x\r\n\r\n${fill("\n--b")}`], "part names": ["text/plain", `--b\r\nContent-Disposition: x${fill(';name="')}`], "long boundary": ["text/plain", `--${"-".repeat(190)}\r\nContent-Type: x\r\n\r\n${fill("\n-----------")}`],
    "4 MB of JSON": [JSON_TYPE, `[${'{"name": "ada", "token": "hunter2"},\n'.repeat((4 * MB) / 37)}{}]`],
    "4 MB of open objects": [JSON_TYPE, '{"a":'.repeat((4 * MB) / 5)],
    "4 MB of closed lists": [JSON_TYPE, "[".repeat(2 * MB) + "]".repeat(2 * MB)],
    dashes: ["text/plain", `--${fill(" ")}`], letters: ["text/plain", fill("a")], newlines: ["text/plain", `a=1${fill("\n")}`],
  };
  for (const [name, [type, body]] of Object.entries(bodies)) {
    const start = performance.now();
    await record({ type, body, options: { maxBodyBytes: MB } });
    const asResponse = performance.now() - start;
    // Chrome hands over at most 64 KB of a request body; only responses come in any size.
    if (body.length < 2 * MB) await sent(type.startsWith("text/plain") && name.includes("part") ? "multipart/form-data; boundary=b" : type, body);
    const all = performance.now() - start;
    if (process.env.HAR_TIMES) console.log(`${name}: response ${asResponse.toFixed(0)} ms, request ${(all - asResponse).toFixed(0)} ms`);
    assert.ok(all < 5000, `${name} took ${all.toFixed(0)} ms`);
  }
});
