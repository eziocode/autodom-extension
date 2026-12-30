// The site the cases run on. Pages record what happens to them on `window`, so
// a check can read what the page saw and not only what a tool said.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { deflateSync } from "node:zlib";

const CLIP = readFileSync(new URL("./clip.webm", import.meta.url));

// A 40×30 image: left half red, right half blue.
const PNG = (() => {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    let c = ~0;
    for (const byte of body) {
      c ^= byte;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    crc.writeUInt32BE(~c >>> 0);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    return Buffer.concat([size, body, crc]);
  };
  const header = Buffer.from([0, 0, 0, 40, 0, 0, 0, 30, 8, 2, 0, 0, 0]);
  const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: 40 }, (_, x) => Buffer.from(x < 20 ? [255, 0, 0] : [0, 0, 255]))]);
  const pixels = deflateSync(Buffer.concat(Array(30).fill(row)));
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
})();

// Every page: window.events is what happened, as "type:id" or "type:id:detail".
const RECORDER = `
  window.events = [];
  window.trusted = {};
  const record = (type, e, detail) => {
    const id = (e.composedPath()[0].id || e.target.id || "page");
    events.push(type + ":" + id + (detail === undefined ? "" : ":" + detail));
    trusted[type] = e.isTrusted;
  };
  for (const type of ["click", "dblclick", "contextmenu", "auxclick", "mouseover", "change", "submit"])
    addEventListener(type, (e) => record(type, e), true);
  for (const type of ["keydown", "keyup"]) addEventListener(type, (e) => record(type, e, e.key), true);
  addEventListener("input", (e) => record("input", e), true);
`;

const html = (title, body, script = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<meta name="description" content="AutoDOM fixture"><meta name="viewport" content="width=600">
<script>${RECORDER}</script></head><body>${body}<script>${script}</script></body></html>`;

const PAGES = {
  "/basic": () =>
    html(
      "Basic",
      `<style>#go { color: rgb(1, 2, 3) } #go:hover { color: rgb(9, 8, 7) } #tall { height: 3000px } .drag { width: 60px; height: 30px; border: 1px solid }</style>
      <h1 id="heading">Hello Fixture</h1>
      <button id="go" title="Go button">Go</button>
      <button id="hidden" style="display:none">Hidden</button>
      <input id="name" placeholder="Your name" aria-label="Name"><input id="mail" type="email" aria-label="Mail">
      <textarea id="notes" aria-label="Notes"></textarea>
      <input id="agree" type="checkbox" aria-label="Agree" checked>
      <select id="colour" aria-label="Colour"><option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select>
      <a id="next" href="/second">Second page</a> <a id="blank" href="/second?blank" target="_blank">New tab</a>
      <ul><li class="product"><b class="title">Pen</b> <i class="price">3</i></li><li class="product"><b class="title">Ink</b> <i class="price">7</i></li></ul>
      <p id="late" hidden>Late text</p>
      <div id="drag" class="drag" draggable="true">drag</div><div id="drop" class="drag">drop</div>
      <div id="handle" class="drag" style="position:absolute; left:400px; top:300px; background:#ddd">handle</div>
      <canvas id="canvas" width="100" height="50"></canvas>
      <div id="tall"></div><p id="bottom">Bottom</p>`,
      `next.href += location.search; blank.href += "&" + location.search.slice(1);
      drop.ondragover = (e) => e.preventDefault();
      drop.ondrop = (e) => { e.preventDefault(); drop.textContent = "dropped"; };
      drag.ondragstart = (e) => e.dataTransfer.setData("text/plain", "x");
      let grab = null;
      handle.onpointerdown = (e) => { grab = { x: e.clientX - handle.offsetLeft, y: e.clientY - handle.offsetTop }; };
      addEventListener("pointermove", (e) => { if (grab) { handle.style.left = e.clientX - grab.x + "px"; handle.style.top = e.clientY - grab.y + "px"; } });
      addEventListener("pointerup", () => (grab = null));
      const pen = canvas.getContext("2d"); pen.fillStyle = "#00ff00"; pen.fillRect(0, 0, 100, 50);
      canvas.onclick = (e) => (window.canvasClick = [Math.round(e.offsetX), Math.round(e.offsetY)]);`,
    ),
  "/second": () => html("Second", `<h1 id="heading">Second page</h1><a id="back" href="/basic">Back</a>`),
  "/form": () =>
    html(
      "Form",
      `<form id="form"><input id="user" name="user" aria-label="User"><input id="secret" name="secret" type="password" aria-label="Password">
      <select id="plan" name="plan" aria-label="Plan"><option value="free">Free</option><option value="pro">Pro</option></select>
      <input id="terms" name="terms" type="checkbox" aria-label="Terms"><button id="send">Send</button></form><output id="sent"></output>`,
      `form.onsubmit = (e) => { e.preventDefault(); sent.textContent = "sent " + user.value + " " + plan.value;
        // Also tells the server, for a tab that closes right after.
        fetch("/api/save?form", { method: "POST", body: sent.textContent, keepalive: true }); };`,
    ),
  // Children tell the top page what happened in them, so one page can be read for all.
  "/frames": ({ port }) =>
    html(
      "Frames",
      `<h1>Frames</h1><iframe id="same" src="/child?same" width="300" height="150"></iframe>
      <iframe id="cross" src="http://localhost:${port}/child?cross" width="300" height="150"></iframe>`,
      `window.frameEvents = []; addEventListener("message", (e) => frameEvents.push(e.data));`,
    ),
  "/child": () =>
    html(
      "Child",
      `<p id="where">Inside</p><button id="inner">Inner button</button><input id="field" aria-label="Inner field">
      <select id="pick" aria-label="Pick"><option value="1">One</option><option value="2">Two</option></select>`,
      `// One control that only the cross-origin frame has.
      if (location.search.startsWith("?cross")) document.body.insertAdjacentHTML("beforeend", '<button id="only">Only here</button>');
      document.getElementById("only")?.addEventListener("click", () => tell("only clicked"));
      const tell = (what) => parent.postMessage(location.search.slice(1) + " " + what, "*");
      where.textContent = "Inside " + location.search.slice(1);
      inner.onclick = () => tell("clicked"); field.oninput = () => tell("typed " + field.value); pick.onchange = () => tell("picked " + pick.value);`,
    ),
  "/shadow": () =>
    html(
      "Shadow",
      `<div id="host"></div>`,
      `const root = host.attachShadow({ mode: "open" });
      root.innerHTML = '<button id="deep">Shadow button</button><input id="deepfield" aria-label="Shadow field"><div id="inner-host"></div>';
      const nested = root.getElementById("inner-host").attachShadow({ mode: "open" });
      nested.innerHTML = '<button id="deeper">Nested button</button>';
      window.shadowState = () => ({ value: root.getElementById("deepfield").value });`,
    ),
  "/editable": () =>
    html(
      "Editable",
      `<div id="rich" contenteditable="true" role="textbox" aria-label="Rich"><p>old</p></div>
      <div id="plain" contenteditable="plaintext-only" role="textbox" aria-label="Plain">old</div>
      <iframe id="design" srcdoc="<body>old</body>"></iframe><textarea id="area" aria-label="Area">old</textarea>
      <input id="framework" aria-label="Framework" value="">`,
      `design.onload = () => (design.contentDocument.designMode = "on");
      // A framework-style input: only an input event that follows a native value change counts.
      framework.addEventListener("input", () => (window.frameworkValue = framework.value));`,
    ),
  "/files": () =>
    html(
      "Files",
      `<input id="one" type="file"><input id="many" type="file" multiple>
      <form id="form"><input id="cv" type="file"><button id="submit">Submit</button></form>
      <a id="save" href="/report.csv" download="report.csv">Download</a>`,
      `window.picked = {};
      form.onsubmit = (e) => { e.preventDefault(); window.submitted = [...cv.files].map((f) => [f.name, f.size]); };
      for (const input of [one, many]) input.onchange = async () => {
        picked[input.id] = await Promise.all([...input.files].map(async (f) => [f.name, f.type, await f.text()]));
      };`,
    ),
  "/dialogs": () =>
    html(
      "Dialogs",
      `<button id="alert">Alert</button><button id="confirm">Confirm</button><button id="prompt">Prompt</button><button id="after">After</button>`,
      `window.answers = [];
      document.getElementById("alert").onclick = () => { alert("hello alert"); answers.push("alert done"); };
      document.getElementById("confirm").onclick = () => answers.push("confirm " + confirm("sure?"));
      document.getElementById("prompt").onclick = () => answers.push("prompt " + prompt("your name?", "nobody"));`,
    ),
  "/dialog-on-load": () => html("Dialog on load", `<p id="text">Loaded</p>`, `window.answers = ["confirm " + confirm("early?")];`),
  "/csp": () =>
    `<!doctype html><html lang="en"><head><title>Strict</title><script src="/strict.js"></script></head><body><h1 id="heading">Strict page</h1>
    <button id="go">Go</button><input id="name" aria-label="Name"><button id="ask">Ask</button></body></html>`,
  "/network": () =>
    html(
      "Network",
      `<button id="get">Get</button><button id="post">Post</button><button id="missing">Missing</button><button id="xhr">XHR</button>
      <button id="slow">Slow</button><button id="log">Log</button><button id="throw">Throw</button><button id="violate">Violate</button><button id="series">Series</button>`,
      `window.replies = [];
      const run = async (name, work) => { const at = performance.now(); let r; try { r = await work(); } catch (e) { r = { error: String(e) }; } replies.push({ name, ms: performance.now() - at, ...r }); };
      const read = async (r) => ({ status: r.status, body: await r.text(), header: r.headers.get("x-fixture") });
      get.onclick = () => run("get", async () => read(await fetch("/api/item?id=1")));
      post.onclick = () => run("post", async () => read(await fetch("/api/save", { method: "POST", headers: { "content-type": "application/json" }, body: '{"pen":3}' })));
      missing.onclick = () => run("missing", async () => read(await fetch("/api/none")));
      slow.onclick = () => run("slow", async () => read(await fetch("/api/slow")));
      xhr.onclick = () => run("xhr", () => new Promise((done) => { const x = new XMLHttpRequest(); x.open("GET", "/api/item?id=2"); x.onloadend = () => done({ status: x.status, body: x.responseText, header: x.getResponseHeader("x-fixture") }); x.send(); }));
      series.onclick = async () => { for (window.done = 0; done < 5; done++) await (await fetch("/api/item?wait=200&n=" + done)).text(); };
      log.onclick = () => { console.log("fixture log", { a: 1 }); console.warn("fixture warning"); console.error("fixture error"); };
      document.getElementById("throw").onclick = () => setTimeout(() => { throw new Error("fixture exception"); });
      violate.onclick = () => Promise.reject(new Error("fixture rejection"));`,
    ),
  "/device": () =>
    html(
      "Device",
      `<style>#probe { width: 10px } @media print { #probe { width: 20px } } @media (prefers-color-scheme: dark) { #probe { height: 30px } }</style><div id="probe"></div>`,
      `window.where = () => new Promise((done) => navigator.geolocation.getCurrentPosition((p) => done([p.coords.latitude, p.coords.longitude]), (e) => done("error " + e.message), { timeout: 4000, maximumAge: 0 }));`,
    ),
  "/popups": () =>
    html(
      "Popups",
      `<button id="open">Open popup</button><button id="tab">Open tab</button>`,
      `document.getElementById("open").onclick = () => (window.opened = Boolean(window.open("/second?popup&" + location.search.slice(1), "popup", "width=320,height=240")));
      document.getElementById("tab").onclick = () => (window.opened = Boolean(window.open("/second?opened&" + location.search.slice(1))));`,
    ),
  "/media": () =>
    html(
      "Media",
      `<video id="video" src="/clip.webm" width="320" height="180" muted preload="auto"><track id="track" kind="captions" srclang="en" label="English" src="/captions.vtt" default></video>
      <img id="picture" src="/picture.png" alt="Red and blue">`,
      `window.mediaEvents = []; for (const type of ["play", "pause", "seeked", "ratechange", "volumechange"]) video.addEventListener(type, () => mediaEvents.push(type));`,
    ),
  "/webmcp": () =>
    html(
      "WebMCP",
      `<p id="total">0</p>`,
      `window.registered = false;
      // The page-side API as sites use it; a browser without one gets this minimal stand-in.
      const tools = [];
      if (!document.modelContext && !navigator.modelContext) {
        const context = { registerTool: (t) => tools.push(t), getTools: async () => tools, executeTool: async (t, input) => t.execute(typeof input === "string" ? JSON.parse(input) : input) };
        Object.defineProperty(document, "modelContext", { value: context });
        window.standIn = true;
      }
      try {
        (document.modelContext || navigator.modelContext).registerTool({
          name: "add_item", description: "Adds to the total", inputSchema: { type: "object", properties: { count: { type: "number" } }, required: ["count"] },
          execute: async ({ count }) => { total.textContent = String(Number(total.textContent) + count); return { content: [{ type: "text", text: "total " + total.textContent }] }; },
        });
        registered = true;
      } catch (e) { window.registerError = String(e); }`,
    ),
};

const STRICT_SCRIPT = `${RECORDER}
addEventListener("DOMContentLoaded", () => { document.getElementById("ask").onclick = () => (window.answer = confirm("strict?")); });`;

const TYPES = { json: "application/json", js: "text/javascript", csv: "text/csv", vtt: "text/vtt", webm: "video/webm", png: "image/png" };

export async function startFixtureServer() {
  const requests = [];
  const held = []; // pages asked for with ?hold, until release()
  let port;

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://fixture");
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      requests.push({ method: req.method, path: url.pathname, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      const send = (status, type, body, headers = {}) => {
        res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...headers });
        res.end(body);
      };
      const page = PAGES[url.pathname];
      if (page) {
        await new Promise((r) => setTimeout(r, Number(url.searchParams.get("wait"))));
        if (url.searchParams.has("hold")) await new Promise((r) => held.push(r));
        const csp = url.pathname === "/csp" ? { "content-security-policy": "default-src 'self'" } : {};
        return send(200, "text/html; charset=utf-8", page({ port }), csp);
      }
      const api = { "x-fixture": "real" };
      switch (url.pathname) {
        case "/api/item":
          return void setTimeout(
            () => send(200, TYPES.json, JSON.stringify({ item: "pen", id: url.searchParams.get("id") }), api),
            Number(url.searchParams.get("wait")),
          );
        case "/api/save":
          return send(201, TYPES.json, '{"saved":true}', api);
        case "/api/slow":
          return void setTimeout(() => send(200, TYPES.json, '{"slow":true}', api), 600);
        case "/strict.js":
          return send(200, TYPES.js, STRICT_SCRIPT);
        case "/report.csv":
          return send(200, TYPES.csv, "a,b\n1,2\n", { "content-disposition": 'attachment; filename="report.csv"' });
        case "/captions.vtt":
          return send(200, TYPES.vtt, "WEBVTT\n\n00:00.000 --> 00:02.000\nFirst caption\n\n00:02.000 --> 00:04.000\nSecond caption\n");
        case "/picture.png":
          return send(200, TYPES.png, PNG);
        case "/clip.webm": {
          const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
          const start = Number(range?.[1] || 0);
          const end = range?.[2] ? Math.min(Number(range[2]), CLIP.length - 1) : CLIP.length - 1;
          return send(range ? 206 : 200, TYPES.webm, CLIP.subarray(start, end + 1), {
            "accept-ranges": "bytes",
            "content-length": end - start + 1,
            ...(range && { "content-range": `bytes ${start}-${end}/${CLIP.length}` }),
          });
        }
        default:
          return send(404, "text/plain", "not found", api);
      }
    });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  port = server.address().port;

  return {
    port,
    requests,
    release: () => held.splice(0).forEach((go) => go()),
    url: (path, host = "127.0.0.1") => `http://${host}:${port}${path}`,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}
