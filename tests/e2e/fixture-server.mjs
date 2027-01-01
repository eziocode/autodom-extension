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
  // What people drag, and how pages listen for it. In a frame the top page gets the state.
  "/drag": () =>
    html(
      "Drag",
      `<style>div { position: absolute; border: 1px solid; background: #ddd } .top { top: 20px; height: 30px; width: 120px }</style>
      <div id="titled" class="top" style="left:20px">pointer events</div><div id="late" class="top" style="left:260px">mouse events</div>
      <div id="deaf" class="top" style="left:20px; top:170px">not listening</div>
      <div style="left:20px; top:230px; width:300px; height:12px"><div id="thumb" style="left:0; top:-3px; width:16px; height:16px"></div></div>
      <div id="card" class="top" style="left:20px; top:270px" draggable="true">card</div><div id="slot" class="top" style="left:260px; top:270px">slot</div>
      <div id="shut" class="top" style="left:260px; top:320px">no slot</div>
      <div class="sortable" style="left:20px; top:370px; width:120px; height:30px"><div id="item" style="left:0; top:0; width:110px; height:25px">item</div></div>
      <div id="split" style="left:20px; top:420px; width:16px; height:16px"></div><div id="host" style="left:260px; top:420px; width:300px; height:16px"></div>
      <a id="grip" href="#grip" style="position:absolute; left:420px; top:20px; width:60px; height:30px; background:#ddd">grip</a>
      <div id="keeps" class="top" style="left:420px; top:320px; height:60px">takes the card in</div>
      <div id="adds" class="top" style="left:420px; top:170px"><i>0 items</i></div>
      <div id="part" class="top" style="left:560px; top:170px"></div>
      <div id="clock" class="top" style="left:420px; top:220px">12:00:00</div>
      <div id="hovers" class="top" style="left:420px; top:400px">quiet</div>
      <div id="sends" class="top" style="left:420px; top:120px">only sends</div>
      <div id="guarded" class="top" style="left:420px; top:270px">refuses files</div>
      <input id="range" type="range" min="0" max="100" value="0" aria-label="Level" style="position:absolute; left:260px; top:370px; width:200px; margin:0">`,
      `const place = (el) => [el.offsetLeft, el.offsetTop];
      window.state = () => ({ titled: place(titled), late: place(late), deaf: place(deaf), thumb: thumb.offsetLeft, split: split.offsetLeft, grip: place(grip), deep: deep.offsetLeft, log, item: place(item), slot: slot.textContent, range: Number(range.value) });
      const tell = () => parent !== window && parent.postMessage(state(), "*");
      const follow = (el, down, move, up, attach) => el.addEventListener(down, (e) => {
        const [x, y] = [e.clientX - el.offsetLeft, e.clientY - el.offsetTop];
        const onMove = (m) => { el.style.left = m.clientX - x + "px"; el.style.top = m.clientY - y + "px"; tell(); };
        attach(() => { addEventListener(move, onMove); addEventListener(up, () => removeEventListener(move, onMove), { once: true }); });
      });
      follow(titled, "pointerdown", "pointermove", "pointerup", (listen) => listen());
      // As a framework does: the press changes the state, and only then the page listens for the moves.
      follow(late, "mousedown", "mousemove", "mouseup", (listen) => queueMicrotask(listen));
      follow(item, "mousedown", "mousemove", "mouseup", (listen) => listen());
      // A slider of the page's own: it captures the pointer and listens on the thumb alone.
      thumb.onpointerdown = (e) => { thumb.setPointerCapture(e.pointerId); thumb.held = e.clientX - thumb.offsetLeft; };
      thumb.onpointermove = (e) => { if (thumb.held !== undefined) { thumb.style.left = Math.max(0, Math.min(284, e.clientX - thumb.held)) + "px"; tell(); } };
      thumb.onpointerup = () => { thumb.held = undefined; };
      // As component libraries do it: the capture itself says whether it is being dragged.
      const slide = (el, note, limit = Infinity) => {
        el.onpointerdown = (e) => { el.setPointerCapture(e.pointerId); el.from = e.clientX - el.offsetLeft; note(e.type + " " + e.pointerType + " " + e.isPrimary); };
        el.onpointermove = (e) => {
          if (!el.hasPointerCapture(e.pointerId)) return;
          el.style.left = e.clientX - el.from + "px";
          if (el.offsetLeft >= limit) el.releasePointerCapture(e.pointerId);
        };
        for (const type of ["gotpointercapture", "lostpointercapture", "pointerup"]) el.addEventListener(type, () => note(type));
      };
      const log = [];
      slide(split, (what) => log.push(what), 80); // lets go by itself
      const shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML = '<div id="deep" style="position:absolute; left:0; top:0; width:16px; height:16px; background:#888"></div>';
      const deep = shadow.getElementById("deep");
      slide(deep, (what) => log.push(what));
      const names = ["setPointerCapture", "releasePointerCapture", "hasPointerCapture"];
      const own = names.map((name) => Element.prototype[name]);
      let during = false;
      thumb.addEventListener("pointermove", () => { during ||= own[0] !== Element.prototype.setPointerCapture; });
      window.functions = () => ({ same: names.map((name, i) => Element.prototype[name] === own[i]), mine: Element.prototype.hasPointerCapture === window.mine, during });
      window.leaveOnMove = () => thumb.addEventListener("pointermove", () => { location.search += "&left"; }, { once: true });
      window.replaceOne = () => thumb.addEventListener("pointermove", () => { window.mine ??= Element.prototype.hasPointerCapture = function () { return false; }; });
      // An id that no pointer has, neither the browser's nor AutoDOM's.
      window.realId = () => { try { thumb.setPointerCapture(12345); return "taken"; } catch (e) { return e.name; } };
      guarded.ondragover = guarded.ondrop = (e) => e.preventDefault(); // as pages do to keep files out
      adds.ondragover = clock.ondragover = keeps.ondragover = sends.ondragover = (e) => e.preventDefault();
      keeps.ondrop = (e) => { e.preventDefault(); card.style.cssText = "left:4px; top:22px"; keeps.append(card); };
      adds.ondrop = (e) => { e.preventDefault(); queueMicrotask(() => adds.append(document.createElement("b"))); }; // as a framework draws it
      // A component of its own: what is dropped goes into its normal children or its shadow root.
      part.attachShadow({ mode: "open" }).innerHTML = "<p>part</p><slot></slot>";
      part.ondragover = (e) => e.preventDefault();
      window.dropInto = "normal";
      part.ondrop = (e) => { e.preventDefault(); (dropInto === "normal" ? part : part.shadowRoot).append(document.createElement("b")); };
      let ticks = 0;
      window.tick = (words) => setInterval(() => { clock.textContent = words ? ["one", "two", "three"][++ticks % 3] : "12:00:" + String(++ticks).padStart(2, "0"); }, 20);
      // Says something while a card is over it, and takes none.
      hovers.ondragenter = () => { hovers.textContent = "not here"; };
      sends.ondrop = (e) => { e.preventDefault(); fetch("/api/save?drop", { method: "POST", body: "card" }); };
      grip.ondragstart = (e) => e.preventDefault();
      follow(grip, "mousedown", "mousemove", "mouseup", (listen) => listen());
      card.ondragstart = (e) => e.dataTransfer.setData("text/plain", "card");
      slot.ondragover = (e) => e.preventDefault();
      slot.ondrop = (e) => { e.preventDefault(); slot.textContent = "dropped " + e.dataTransfer.getData("text/plain"); };`,
    ),
  "/drag-csp": () => PAGES["/drag"]().replaceAll("<script>", '<script nonce="fixture">'),
  "/drag-frame": ({ port }) =>
    html("Drag frame", `<iframe id="cross" src="http://localhost:${port}/drag?framed" width="600" height="450"></iframe>`, `addEventListener("message", (e) => (window.framed = e.data));`),
  "/second": () => html("Second", `<h1 id="heading">Second page</h1><a id="back" href="/basic">Back</a>`),
  "/slow-load": () => html("Slow load", `<button id="go">Go</button><script src="/slow.js"></script>`),
  "/busy": () =>
    html("Busy", `<button id="go">Go</button>`, `window.spin = (ms) => { const c = new MessageChannel(); c.port1.onmessage = () => { const end = Date.now() + ms; while (Date.now() < end); }; c.port2.postMessage(0); return true; };`),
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
      `// The frame may have loaded before this script runs.
      design.onload = () => (design.contentDocument.designMode = "on");
      if (design.contentDocument.URL === "about:srcdoc" && design.contentDocument.readyState === "complete") design.onload();
      // A framework-style input: only an input event that follows a native value change counts.
      framework.addEventListener("input", () => (window.frameworkValue = framework.value));`,
    ),
  // Every kind of field, alone, in frames of both kinds with one inside another, or in a shadow root.
  // The top page collects what happens in all of them.
  "/fields": ({ port }) =>
    html(
      "Fields",
      `<div id="host"></div><div id="here"></div>
      <iframe id="same" src="/fields-inner?same" width="400" height="200"></iframe><iframe id="cross" src="http://localhost:${port}/fields-inner?cross&nest" width="400" height="200"></iframe>`,
      `window.told = []; window.states = {};
      addEventListener("message", (e) => (Array.isArray(e.data) ? (states[e.data[1]] = e.data[2]) : !/^(state|slow .*)$/.test(e.data) && told.push(e.data)));
      window.slow = (name) => { for (const w of [window, same.contentWindow, cross.contentWindow, cross.contentWindow[0]]) w?.postMessage("slow " + name, "*"); };
      window.state = async (name) => {
        states = {};
        for (const w of [window, same.contentWindow, cross.contentWindow, cross.contentWindow[0]]) w?.postMessage("state", "*");
        for (let i = 0; i < 100 && !states[name]; i++) await new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0); }).then(() => fetch("/api/item"));
        return states[name] || null;
      };
      const add = (root, name) => { const s = document.createElement("script"); s.src = "/fields.js"; s.onload = () => fields(root, name); document.head.append(s); };
      add(here, "page"); add(host.attachShadow({ mode: "open" }), "shadow");`,
    ),
  "/fields-inner": ({ port }) =>
    html(
      "Fields inside",
      `<div id="here"></div>`,
      `const [name, nest] = location.search.slice(1).split("&");
      if (nest) here.insertAdjacentHTML("afterend", '<iframe id="nested" src="http://127.0.0.1:${port}/fields-inner?nested" width="300" height="150"></iframe>');
      const s = document.createElement("script"); s.src = "/fields.js"; s.onload = () => fields(here, name); document.head.append(s);`,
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
  // Dialogs that open while a call still works on something.
  "/dialogs-late": () =>
    html(
      "Dialogs, late",
      `<button id="alert">Alert</button><button id="slow">Slow</button><button id="after">After</button><input id="asks" value="before">`,
      `window.answers = [];
      document.getElementById("alert").onclick = () => { alert("hello alert"); answers.push("alert done"); };
      document.getElementById("after").onclick = () => setTimeout(() => answers.push("after " + confirm("after?")), 400);
      document.getElementById("slow").onclick = () => fetch("/api/item?wait=1500").then(() => answers.push("slow " + confirm("slow?")));
      document.getElementById("asks").onchange = (e) => { if (e.target.value === "new") answers.push("asks " + confirm("keep it?")); };`,
    ),
  "/dialogs": () =>
    html(
      "Dialogs",
      `<button id="alert">Alert</button><button id="confirm">Confirm</button><button id="prompt">Prompt</button><button id="after">After</button>
      <button id="chain">Chain</button><button id="soon">Soon</button><button id="forge">Forge</button>`,
      `window.answers = [];
      document.getElementById("chain").onclick = () => { for (const n of [1, 2, 3]) answers.push(n + " " + confirm("question " + n)); };
      // Not from a click, and not from a timer, which a hidden tab holds back.
      document.getElementById("soon").onclick = () => fetch("/api/item?wait=300").then(() => answers.push("soon " + confirm("soon?")));
      // Starts a dialog and returns.
      window.later = (id) => { const c = new MessageChannel(); c.port1.onmessage = () => document.getElementById(id).click(); c.port2.postMessage(0); return true; };
      // What a page can send by itself.
      document.getElementById("forge").onclick = async () => {
        const url = "/__autodom_dialog__?" + "0".repeat(32);
        const sync = new XMLHttpRequest();
        sync.open("GET", url, false);
        const tries = [fetch(url), new Promise((ok, no) => { const i = new Image(); i.onload = ok; i.onerror = no; i.src = url; })];
        try { sync.send(); tries.push(1); } catch (e) { tries.push(Promise.reject(e)); }
        answers.push("forged " + (await Promise.allSettled(tries)).map((t) => t.status));
      };
      document.getElementById("alert").onclick = () => { alert("hello alert"); answers.push("alert done"); };
      document.getElementById("confirm").onclick = () => answers.push("confirm " + confirm("sure?"));
      document.getElementById("prompt").onclick = () => answers.push("prompt " + prompt("your name?", "nobody"));`,
    ),
  "/dialogs-none": () => html("Dialogs, no requests", `<button id="confirm">Confirm</button>`, `window.answers = []; document.getElementById("confirm").onclick = () => answers.push("confirm " + confirm("strict?"));`),
  "/dialog-frames": ({ port }) =>
    html(
      "Dialog frames",
      `<iframe id="same" src="/dialog-child?same"></iframe><iframe id="cross" src="http://localhost:${port}/dialog-child?cross"></iframe>`,
      `window.answers = []; addEventListener("message", (e) => answers.push(e.data));`,
    ),
  "/dialog-child": () => html("Dialog child", `<button id="ask">Ask</button>`, `const which = location.search.slice(1); ask.onclick = () => parent.postMessage(which + " " + confirm("in the frame " + which), "*"); onmessage = () => ask.click();`),
  "/dialog-frame-none": ({ port }) =>
    html("Dialog frame, no requests", `<iframe id="cross" src="http://localhost:${port}/dialogs-none"></iframe>`),
  "/dialog-opener": () =>
    html(
      "Dialog opener",
      `<button id="popup">Open</button>`,
      `window.answers = []; popup.onclick = () => window.open("/dialogs?popup&" + location.search.slice(1));
      window.later = () => { const c = new MessageChannel(); c.port1.onmessage = () => answers.push("opener " + confirm("in the opener?")); c.port2.postMessage(0); return true; };`,
    ),
  // Its first script keeps one of the three functions, as some libraries do.
  "/dialog-early": () => `<!doctype html><html lang="en"><head><script>window.saved = prompt;</script><meta charset="utf-8"><title>Dialog early</title></head><body><button id="go">Go</button><script>
      window.results = [];
      window.start = (name) => { const c = new MessageChannel(); c.port1.onmessage = () => { let r; try { r = String(window[name]("from " + name, "text")); } catch (e) { r = "threw " + e; } results.push(name + ": " + r); }; c.port2.postMessage(0); return true; };
      window.go.onclick = () => start("confirm");
    </script></body></html>`,
  // Under a service worker that answers every fetch, also AutoDOM's if it saw it.
  "/dialog-worker": () =>
    html(
      "Dialog worker",
      `<button id="confirm">Confirm</button>`,
      `window.answers = []; document.getElementById("confirm").onclick = () => answers.push("confirm " + confirm("sure?"));
      navigator.serviceWorker.register("/worker.js").then(() => navigator.serviceWorker.ready);
      navigator.serviceWorker.oncontrollerchange = () => (window.controlled = true);`,
    ),
  // Asks for more than the 250 files a browser lists, then twice for one that only calls
  // without cookies may read. ?frame: the same in a frame of another site.
  "/many": ({ port }) =>
    html(
      "Many files",
      `<div id="inner"></div>`,
      `const here = location.hostname, other = "http://" + (here === "localhost" ? "127.0.0.1" : "localhost") + ":${port}";
      window.many = async () => {
        for (let i = 0; i < 26; i++) await Promise.all(Array.from({ length: 10 }, (_, k) => fetch("/api/item?file" + i + k).then((r) => r.text())));
        for (const credentials of ["omit", "include", "omit"]) await fetch(other + "/api/open?many-" + here + "-" + credentials, { credentials }).then((r) => r.text(), () => {});
        return performance.getEntriesByType("resource").length;
      };
      if (location.search.includes("frame")) inner.innerHTML = '<iframe src="' + other + '/many?run"></iframe>';
      if (/frame|run/.test(location.search)) many().then((n) => (parent === window ? (window.done = n) : parent.postMessage("done", "*")));
      onmessage = () => (window.frameDone = true);`,
    ),
  // Its first script tells the console who it is. Then 40 numbered lines.
  "/lines": () => `<!doctype html><html lang="en"><head><script>console.log("first " + navigator.userAgent);</script><title>Lines</title></head><body>${Array.from({ length: 40 }, (_, i) => `<p>${i}:${"x".repeat(500)}</p>`).join("")}</body></html>`,
  // Its service worker answers with a page of its own, without asking the server.
  "/worker-page": () =>
    html(
      "Worker page",
      "<p>From the server</p>",
      `navigator.serviceWorker.register("/page-worker.js", { scope: "/worker-page" }).then(() => navigator.serviceWorker.ready).then(() => (window.isReady = true));`,
    ),
  // What a page sees of the three functions; "own" are the same calls on a page without AutoDOM.
  "/dialog-values": () =>
    html(
      "Dialog values",
      `<button id="start">Start</button><iframe id="blank"></iframe><iframe id="srcdoc" srcdoc="<p>x"></iframe><iframe id="quiet" sandbox="allow-scripts allow-same-origin" srcdoc="<p>x"></iframe>`,
      `const shape = (name) => { const d = Object.getOwnPropertyDescriptor(window, name); const f = d.value;
        return [d.writable, d.enumerable, d.configurable, f.name, f.length, f instanceof Function, Reflect.ownKeys(f).sort().join(), Object.getPrototypeOf(f) === Function.prototype].join("|"); };
      const attempt = (work) => { try { const r = work(); return typeof r + " " + r; } catch (e) { return e.name + (e instanceof TypeError ? " (TypeError)" : "") + ": " + e.message; } };
      const strict = () => { "use strict"; const f = confirm; return f("strict"); };
      window.look = () => ({
        shapes: ["alert", "confirm", "prompt"].map(shape),
        printed: ["alert", "confirm", "prompt"].map((name) => String(window[name])),
        errors: [() => new confirm("x"), () => confirm.call({}, "x"), () => confirm(Symbol("x")), () => prompt("x", Symbol("x")), () => confirm(Object.create(null)), () => confirm({ toString() { throw new RangeError("mine"); } })].map(attempt),
        quiet: attempt(() => quiet.contentWindow.confirm("no modals here")),
      });
      window.calls = [
        () => alert(), () => alert(undefined), () => confirm(undefined), () => confirm({ toString: () => "object" }), () => confirm([1, [2]]), () => confirm(12n), () => strict(), () => confirm.call(undefined, "none"),
        () => prompt(null, null), () => prompt("p", undefined), () => prompt("p", "default"),
        () => blank.contentWindow.confirm("blank"), () => srcdoc.contentWindow.confirm("srcdoc"), () => confirm.call(srcdoc.contentWindow, "for another"),
        () => { const f = document.createElement("iframe"); document.body.append(f); return f.contentWindow.confirm("new frame"); },
      ];
      window.results = [];
      window.ask = (n) => { const c = new MessageChannel(); c.port1.onmessage = () => results.push(attempt(calls[n])); c.port2.postMessage(0); return calls.length; };`,
    ),
  "/ask-to-leave": () => html("Ask to leave", `<button id="touch">Touch</button>`, `addEventListener("beforeunload", (e) => e.preventDefault());`),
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
      violate.onclick = () => Promise.reject(new Error("fixture rejection"));
      // One that begins with the page.
      if (location.search.includes("auto")) slow.click();`,
    ),
  // Everything its first script does to the console, and a picture the policy forbids.
  "/console": () => `<!doctype html><html lang="en"><head><script>
      console.log("first line", 1, null, undefined, [1, 2], { a: 1 }, new TypeError("told")); console.table([1]);
      Promise.reject(new Error("first rejection"));
      addEventListener("error", (e) => { if (e.message?.includes("handled")) e.preventDefault(); });
      setTimeout(() => { throw new Error("handled here"); });
      throw new RangeError("first exception");
    </script><title>Console</title></head><body><img src="/picture.png" alt=""><button id="go">Go</button>
    <script>window.printed = [String(console.log), console.log.name, console.log.length]; console.warn("last line");</script></body></html>`,
  // Its frame, of another site, writes to the console without pause, also while it is left.
  "/leaving": ({ port }) => html("Leaving", `<button id="say">Say</button><iframe src="http://localhost:${port}/chatty"></iframe>`, `say.onclick = () => console.log("said here");`),
  "/chatty": () => html("Chatty", "", `const c = new MessageChannel(); let n = 0;
      c.port1.onmessage = () => { console.log("secret " + ++n); const end = performance.now() + 4; while (performance.now() < end); c.port2.postMessage(0); };
      c.port2.postMessage(0);`),
  "/csp-network": () => `<!doctype html><html lang="en"><head><title>Strict network</title><script src="/calls.js"></script></head><body>
    <button id="fetch">Fetch</button><button id="xhr">XHR</button><button id="sync">Synchronous</button><button id="image">Image</button><button id="stream">Stream</button><button id="login">Login</button><button id="xhrlogin">Login with XHR</button><button id="oddlogin">Login with another spelling</button></body></html>`,
  "/device": () =>
    html(
      "Device",
      `<style>#probe { width: 10px } @media print { #probe { width: 20px } } @media (prefers-color-scheme: dark) { #probe { height: 30px } }</style><div id="probe"></div>`,
      `window.firstAgent = navigator.userAgent; window.where = () => new Promise((done) => navigator.geolocation.getCurrentPosition((p) => done([p.coords.latitude, p.coords.longitude]), (e) => done("error " + e.message), { timeout: 4000, maximumAge: 0 }));
      if (location.search.includes("slow")) window.firstPlace = where();`,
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

// fields(root, name): one of each kind; ids begin with the name. It tells the top page each event as
// "name id event", and its state when asked. `back` is put back by the page, `sw` changes a moment after
// the click, and `framework` notices only a value that was set past the property it lays over the field.
const FIELDS_SCRIPT = `function fields(root, name) {
  const box = document.createElement("div");
  const id = (x) => 'id="' + name + "-" + x + '"';
  box.innerHTML = '<input type="checkbox" ' + id("tick") + '><input type="checkbox" checked ' + id("on") + '><input type="checkbox" checked ' + id("right") + '>' +
    '<input type="radio" name="' + name + '" value="pen" checked ' + id("pen") + '><input type="radio" name="' + name + '" value="ink" ' + id("ink") + '>' +
    '<input type="checkbox" disabled ' + id("off") + '><input type="checkbox" style="opacity:0" ' + id("clear") + '><input type="checkbox" ' + id("back") + '>' +
    '<label><input type="checkbox" style="opacity:0;position:absolute" ' + id("styled") + '> Styled</label><span role="switch" aria-checked="false" tabindex="0" ' + id("sw") + '>switch</span>' +
    '<input ' + id("text") + '><input ' + id("framework") + '><input type="date" ' + id("date") + '><input type="number" ' + id("number") + '>' +
    '<input type="range" min="0" max="10" ' + id("range") + '><input type="color" ' + id("colour") + '><input type="file" ' + id("file") + '>' +
    '<select ' + id("list") + '><option value="r">Red</option><option value="b">Blue</option></select>';
  root.append(box);
  const get = (x) => root.querySelector("#" + name + "-" + x);
  const tell = (what) => top.postMessage(what, "*");
  for (const type of ["click", "input", "change"]) box.addEventListener(type, (e) => tell(e.target.id.replace("-", " ") + " " + type));
  get("back").onclick = () => void Promise.resolve().then(() => (get("back").checked = false));
  // Made ready, or confirmed, by a request, as a list that depends on another field is.
  const later = (x, ms) => fetch("/api/item?wait=" + ms).then(() => (get(x).disabled = get(x).readOnly = false));
  addEventListener("message", (e) => {
    if (e.data === "slow " + name) {
      get("text").disabled = true; later("text", 400); later("off", 400);
      get("number").readOnly = true; later("number", 700);
      get("tick").onclick = (ev) => { if (get("tick").agreed) return; ev.preventDefault(); fetch("/api/item?wait=300").then(() => { get("tick").agreed = get("tick").checked = true; }); };
    }
  });
  // Once the first field was filled, another page with the same fields takes this one's place.
  addEventListener("message", (e) => {
    if (e.data === "slow " + name + " leave") get("text").oninput = () => fetch("/api/item?wait=150").then(() => (location.search += "&"));
  });
  get("sw").onclick = () => setTimeout(() => get("sw").setAttribute("aria-checked", String(get("sw").getAttribute("aria-checked") !== "true")));
  const own = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  let known = "", noticed = "";
  Object.defineProperty(get("framework"), "value", { configurable: true, get() { return own.get.call(this); }, set(v) { known = String(v); own.set.call(this, v); } });
  get("framework").addEventListener("input", (e) => { const now = own.get.call(e.target); if (now !== known) noticed = known = now; });
  const state = () => ({
    boxes: ["tick", "on", "right", "pen", "ink", "off", "back", "styled", "clear"].filter((x) => get(x).checked), sw: get("sw").getAttribute("aria-checked"), noticed,
    values: Object.fromEntries(["text", "date", "number", "range", "colour", "list"].map((x) => [x, get(x).value])),
  });
  addEventListener("message", (e) => e.data === "state" && tell(["state", name, state()]));
}`;
const STRICT_SCRIPT = `${RECORDER}
window.firstAgent = navigator.userAgent;
addEventListener("DOMContentLoaded", () => { document.getElementById("ask").onclick = () => (window.answer = confirm("strict?")); });`;

// How a page sees its requests: `calls` is what came of each button.
const CALLS_SCRIPT = `${RECORDER}
window.calls = [];
const call = (id, work) => (document.getElementById(id).onclick = async () => {
  const at = performance.now();
  let r;
  try { r = await work(); } catch (e) { r = { error: String(e) }; }
  calls.push({ id, ms: performance.now() - at, ...r });
});
const item = "/api/item?" + location.search.slice(1);
addEventListener("DOMContentLoaded", () => {
  call("fetch", async () => {
    const r = await fetch(new URL(item, location.href), { headers: { "x-mine": "1" } });
    return { status: r.status, statusText: r.statusText, header: r.headers.get("x-fixture"), type: r.headers.get("content-type"), body: await r.json(), sameUrl: r.url === new URL(item, location.href).href };
  });
  call("xhr", () => new Promise((done) => {
    const x = new XMLHttpRequest(), seen = [];
    for (const type of ["readystatechange", "loadstart", "progress", "load", "loadend", "error"]) x.addEventListener(type, () => seen.push(type + x.readyState));
    x.open("GET", item);
    x.responseType = "json";
    x.onloadend = () => done({ status: x.status, statusText: x.statusText, header: x.getResponseHeader("X-Fixture"), body: x.response, seen: seen.join(), headers: x.getAllResponseHeaders().includes("x-fixture: ") });
    x.send();
  }));
  call("sync", async () => { const x = new XMLHttpRequest(); x.open("GET", item, false); x.send(); return { status: x.status }; });
  call("image", () => new Promise((done) => { const i = new Image(); i.onload = () => done({ loaded: true }); i.onerror = () => done({ loaded: false }); i.src = "/picture.png?" + location.search.slice(1); }));
  call("stream", async () => {
    const reader = (await fetch("/api/stream")).body.getReader(), times = [], start = performance.now();
    for (;;) { const { done } = await reader.read(); if (done) return { times }; times.push(Math.round(performance.now() - start)); }
  });
  call("oddlogin", async () => {
    for (const [name, type, body] of [["Content-type", "application/x-www-form-urlencoded", "user=ada&password=hunter2"], ["CONTENT-TYPE", "application/json", '{"password":"hunter2"}']])
      await new Promise((done) => { const x = new XMLHttpRequest(); x.open("POST", "/api/save"); x.setRequestHeader(name, type); x.onloadend = done; x.send(body); });
    return { done: true };
  });
  call("xhrlogin", () => new Promise((done) => {
    const x = new XMLHttpRequest();
    x.open("POST", "/api/save");
    x.onloadend = () => done({ status: x.status });
    x.send(new URLSearchParams({ user: "ada", password: "hunter2" }));
  }));
  call("login", async () => ({ status: (await fetch("/api/save", { method: "POST", body: new URLSearchParams({ user: "ada", password: "hunter2" }) })).status }));
});`;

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
        const policy = { "/csp": "default-src 'self'", "/drag-csp": "default-src 'none'; script-src 'nonce-fixture'; style-src 'unsafe-inline'", "/dialogs-none": "default-src 'self' 'unsafe-inline'; connect-src 'none'", "/csp-network": "default-src 'self'", "/console": "default-src 'self' 'unsafe-inline'; img-src 'none'" }[url.pathname];
        const csp = policy ? { "content-security-policy": policy } : {};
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
        case "/api/bytes":
          return send(200, "application/octet-stream", Buffer.alloc(Number(url.searchParams.get("n"))));
        case "/api/slow":
          return void setTimeout(() => send(200, TYPES.json, '{"slow":true}', api), 600);
        // Four pieces, 250 ms apart.
        case "/api/stream": {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
          let n = 0;
          const timer = setInterval(() => {
            res.write(`data: ${++n}\n\n`);
            if (n < 4) return;
            clearInterval(timer);
            res.end();
          }, 250);
          return;
        }
        case "/api/redirect":
          return send(302, "text/plain", "", { location: "/api/item?redirected" });
        case "/api/cached":
          return send(200, TYPES.json, '{"cached":true}', { "cache-control": "max-age=600" });
        // Allowed for every site, but not with cookies.
        case "/api/open":
          await new Promise((r) => setTimeout(r, Number(url.searchParams.get("wait"))));
          if (url.searchParams.has("css")) return send(200, "text/css", "body { text-indent: 7px }", { "access-control-allow-origin": "*" });
          if (url.searchParams.has("mirror")) return send(200, TYPES.json, "{}", { "access-control-allow-origin": req.headers.origin ?? "none", "access-control-allow-credentials": "true" });
          if (url.searchParams.has("empty")) return void res.writeHead(204, { "access-control-allow-origin": "*" }).end();
          return send(200, TYPES.json, '{"open":true}', { "access-control-allow-origin": "*", "access-control-allow-headers": "x-mine" });
        // The button is there at once, the rest after 2 s.
        case "/parsing":
        case "/parsed": // the same, but all at once
          res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
          res.write(`<!doctype html><title>Parsing</title><button id="go" onclick="window.clicks = (window.clicks || 0) + 1">Go</button>${" ".repeat(2000)}`);
          if (url.pathname === "/parsing") await new Promise((r) => setTimeout(r, 2000));
          return void res.end("<p>END");
        // 10 pieces in 2 s. As a page it is text/html.
        case "/pieces": {
          res.writeHead(200, { "content-type": url.searchParams.has("html") ? "text/html" : "text/plain", "cache-control": "no-store" });
          for (let i = 0; i < 10; i++) {
            res.write(`<p>${"x".repeat(1000)}`);
            await new Promise((r) => setTimeout(r, 200));
          }
          return void res.end("<p id=end>END");
        }
        case "/pages-worker.js":
          return send(200, TYPES.js, "oninstall = () => skipWaiting(); onactivate = (e) => e.waitUntil(clients.claim()); onfetch = (e) => { if (e.request.url.includes('from=worker')) e.respondWith(new Response('<!doctype html><title>From the worker</title><body><script>fetch(\"/api/item?after\")</script>', { headers: { 'content-type': 'text/html' } })); };");
        // Sets a cookie for this host.
        case "/api/cookie":
          return send(200, TYPES.json, '{"cookie":true}', { "set-cookie": "seen=1; Path=/" });
        // Asks by the ways a worker has: [address, "fetch" or "xhr", with cookies].
        case "/calls-worker.js":
          return send(200, TYPES.js, `onmessage = async ({ data: [url, how, cookies] }) => {
            if (how === "fetch") return postMessage(await fetch(url, { credentials: cookies ? "include" : "omit" }).then((r) => r.text().then(() => r.status), () => 0));
            const x = new XMLHttpRequest();
            x.open("GET", url);
            x.withCredentials = cookies;
            x.onloadend = () => postMessage(x.status);
            x.send();
          };`);
        case "/pass-worker.js":
          return send(200, TYPES.js, "oninstall = () => skipWaiting(); onactivate = (e) => e.waitUntil(clients.claim()); onmessage = (e) => e.waitUntil(clients.claim()); onfetch = (e) => e.respondWith(fetch(e.request));");
        case "/api/big":
          return send(200, "text/plain", "x".repeat(1536 * 1024), api);
        case "/calls.js":
          return send(200, TYPES.js, CALLS_SCRIPT);
        // An event stream: open until the page goes away.
        case "/api/events":
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
          return void res.write("data: hello\n\n");
        case "/slow.js":
          return void setTimeout(() => send(200, TYPES.js, ""), 5000);
        case "/fields.js":
          return send(200, TYPES.js, FIELDS_SCRIPT);
        case "/strict.js":
          return send(200, TYPES.js, STRICT_SCRIPT);
        case "/worker.js":
          return send(200, TYPES.js, "onactivate = (e) => e.waitUntil(clients.claim()); onfetch = (e) => e.respondWith(new Response('{\"accept\":true}'));");
        case "/page-worker.js":
          return send(200, TYPES.js, `onactivate = (e) => e.waitUntil(clients.claim());
            onfetch = (e) => e.respondWith(new Response("<!doctype html><title>From the worker</title><script>window.first = navigator.userAgent; window.where = () => new Promise((done) => navigator.geolocation.getCurrentPosition((p) => done([p.coords.latitude, p.coords.longitude]), (e) => done('error ' + e.message), { timeout: 4000 }));</script>", { headers: { "content-type": "text/html" } }));`);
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
