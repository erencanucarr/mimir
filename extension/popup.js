const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);

function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " h ago";
  return new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function link(url, title, meta) {
  const li = el("li");
  const a = el("a");
  a.href = url;
  a.target = "_blank";
  a.append(el("span", "t", title || url), el("span", "m", meta));
  li.append(a);
  return li;
}

function showStatus(st) {
  const s = $("status");
  if (!st || st.error) {
    s.textContent = st ? "error" : "";
    return;
  }
  s.className = "status " + (st.ok ? "ok" : "err");
  s.textContent = st.ok ? ago(st.at) : "error";
  s.title = st.msg;
  $("last").className = st.ok ? "dim" : "dim err";
  $("last").textContent = `${new Date(st.at).toLocaleString()} — ${st.msg}`;
}

async function showBanners() {
  const st = await chrome.storage.local.get(["guard", "latest", "server"]);
  $("guard").hidden = !st.guard;
  if (st.guard) {
    $("guardText").textContent = `${st.guard.removed} bookmarks were deleted on this device (${st.guard.before} → ${st.guard.now}). Confirm before this reaches your other devices.`;
  }
  $("update").hidden = !st.latest;
  if (st.latest) {
    $("updateText").textContent = `Mimir ${st.latest} is available (this device runs ${chrome.runtime.getManifest().version}).`;
  }
}

// ----

document.querySelectorAll("nav button").forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll("section").forEach((s) => (s.hidden = s.id !== b.dataset.tab));
    if (b.dataset.tab === "tabs") loadTabs();
  };
});

async function runSync() {
  $("sync").disabled = $("save").disabled = true;
  showStatus(await send({ type: "sync" }));
  await showBanners();
  $("sync").disabled = $("save").disabled = false;
}

$("save").onclick = async () => {
  await chrome.storage.local.set({ server: $("server").value.trim(), device: $("device").value.trim(), token: $("token").value.trim() });
  await runSync();
};

$("sync").onclick = runSync;

$("open").onclick = () => {
  const s = $("server").value.trim().replace(/\/+$/, "");
  if (s) chrome.tabs.create({ url: s + "/" });
};

$("confirmDelete").onclick = async () => {
  showStatus(await send({ type: "confirmDelete" }));
  await showBanners();
};

$("discardLocal").onclick = async () => {
  showStatus(await send({ type: "discardLocal" }));
  await showBanners();
};

$("download").onclick = async () => {
  const { server } = await chrome.storage.local.get("server");
  chrome.tabs.create({ url: server.replace(/\/+$/, "") + "/api/extension.zip" });
};

// ----

let timer;
async function search() {
  const r = await send({ type: "search", q: $("q").value });
  const ul = $("results");
  ul.replaceChildren();
  if (!r || r.error) {
    ul.append(el("li", "dim", r ? r.error : "No response"));
    return;
  }
  const seen = new Set();
  for (const v of r.items) {
    if (seen.has(v.url)) continue;
    seen.add(v.url);
    ul.append(link(v.url, v.title, `${v.device} · ${ago(v.time)}${v.count > 1 ? ` · ${v.count} visits` : ""} · ${v.url}`));
  }
}

$("q").oninput = () => {
  clearTimeout(timer);
  timer = setTimeout(search, 200);
};

async function loadTabs() {
  const box = $("devices");
  const [r, { device }, [current]] = await Promise.all([send({ type: "tabs" }), chrome.storage.local.get("device"), chrome.tabs.query({ active: true, currentWindow: true })]);
  box.replaceChildren();
  if (!r || r.error) {
    box.append(el("p", "dim", r ? r.error : "No response"));
    return;
  }
  const others = Object.entries(r).filter(([name]) => name !== device).sort((a, b) => b[1].updated - a[1].updated);
  if (!others.length) {
    box.append(el("p", "dim", "No other devices yet."));
    return;
  }
  for (const [name, d] of others) {
    const div = el("div", "device");
    const h = el("h3", null, name);
    h.append(el("span", null, `${d.tabs.length} tab${d.tabs.length === 1 ? "" : "s"} · ${ago(d.updated)}`));
    if (current && /^https?:/.test(current.url || "")) {
      const b = el("button", null, "Send this tab");
      b.onclick = async () => {
        b.disabled = true;
        const res = await send({ type: "send", payload: { to: name, url: current.url, title: current.title } });
        b.textContent = res && !res.error ? "Sent" : "Error";
      };
      h.append(b);
    }
    const ul = el("ul");
    for (const t of d.tabs) ul.append(link(t.url, t.title, t.url));
    div.append(h, ul);
    box.append(div);
  }
}

// ----

(async () => {
  const c = await chrome.storage.local.get(["server", "device", "token", "status"]);
  $("server").value = c.server || "";
  $("device").value = c.device || "";
  $("token").value = c.token || "";
  showStatus(c.status);
  await showBanners();
  if (!c.server || !c.device) document.querySelector('nav button[data-tab="settings"]').click();
  else search();
})();
