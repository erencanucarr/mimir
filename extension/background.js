const ROOTS = { "bookmarks-bar": "1", other: "2", mobile: "3" };
const HISTORY_DAYS = 7;
const GUARD_MIN = 10;
const GUARD_RATIO = 0.3;
const VERSION = chrome.runtime.getManifest().version;

let pushTimer = null;
let running = null;

// ----

const get = (keys) => chrome.storage.local.get(keys);
const set = (obj) => chrome.storage.local.set(obj);

async function config() {
  const c = await get(["server", "device", "token"]);
  return { server: (c.server || "").trim().replace(/\/+$/, ""), device: (c.device || "").trim(), token: (c.token || "").trim() };
}

async function api(path, opts = {}) {
  const c = await config();
  if (!c.server) throw new Error("No server address set");
  const headers = {
    "Content-Type": "application/json",
    "X-Mimir-Device": encodeURIComponent(c.device),
    "X-Mimir-Version": VERSION,
  };
  if (c.token) headers.Authorization = "Bearer " + c.token;
  const res = await fetch(c.server + path, { ...opts, headers });
  if (res.status === 409) throw Object.assign(new Error("stale"), { stale: true });
  if (!res.ok) throw new Error(`${path.split("?")[0]}: HTTP ${res.status}`);
  return res.json();
}

function newer(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

// ----

function rootKey(node) {
  if (node.folderType && ROOTS[node.folderType]) return node.folderType;
  return Object.keys(ROOTS).find((k) => ROOTS[k] === node.id);
}

function serialize(node) {
  if (node.url) return { title: node.title, url: node.url };
  return { title: node.title, children: (node.children || []).map(serialize) };
}

function countNodes(roots) {
  const walk = (n) => (n.url ? 1 : 0) + (n.children || []).reduce((a, k) => a + walk(k), 0);
  return Object.values(roots || {}).reduce((a, r) => a + walk(r), 0);
}

async function localRoots() {
  const [tree] = await chrome.bookmarks.getTree();
  const roots = {};
  for (const r of tree.children) {
    const k = rootKey(r);
    if (k) roots[k] = { title: r.title, children: (r.children || []).map(serialize) };
  }
  return { tree, roots };
}

function same(local, remote) {
  if (!!local.url !== !!remote.url) return false;
  return local.url ? local.url === remote.url && local.title === remote.title : local.title === remote.title;
}

async function reconcile(parentId, localChildren, remoteChildren, keep) {
  const pool = [...localChildren];
  for (let i = 0; i < remoteChildren.length; i++) {
    const want = remoteChildren[i];
    const j = pool.findIndex((n) => same(n, want));
    let node;
    if (j >= 0) {
      node = pool.splice(j, 1)[0];
      const [now] = await chrome.bookmarks.get(node.id);
      if (now.index !== i || now.parentId !== parentId) {
        node = await chrome.bookmarks.move(node.id, { parentId, index: i });
      }
    } else {
      node = await chrome.bookmarks.create({ parentId, index: i, title: want.title, url: want.url });
      node.children = [];
    }
    if (!want.url) {
      const kids = node.children ?? (await chrome.bookmarks.getChildren(node.id));
      await reconcile(node.id, kids, want.children || [], keep);
    }
  }
  if (!keep) for (const n of pool) await chrome.bookmarks.removeTree(n.id);
}

async function applyRemote(remoteRoots, keep = false) {
  const { tree } = await localRoots();
  for (const r of tree.children) {
    const k = rootKey(r);
    if (k && remoteRoots[k]) await reconcile(r.id, r.children || [], remoteRoots[k].children || [], keep);
  }
}

// ----

async function syncBookmarks() {
  for (let i = 0; ; i++) {
    try {
      return await syncBookmarksOnce();
    } catch (e) {
      if (!e.stale || i >= 4) throw e;
    }
  }
}

async function syncBookmarksOnce() {
  const { device } = await config();
  const st = await get(["rev", "snapshot", "guard", "confirmDelete"]);
  const lastRev = st.rev || 0;
  const { roots } = await localRoots();
  const dirty = JSON.stringify(roots) !== st.snapshot;
  const remote = await api("/api/bookmarks?rev=" + lastRev);
  if (remote.rev > 0 && (st.snapshot === undefined || (dirty && remote.rev > lastRev))) {
    await applyRemote(remote.roots || {}, true);
    const merged = await localRoots();
    const r = await api("/api/bookmarks", { method: "PUT", body: JSON.stringify({ device, base: remote.rev, roots: merged.roots }) });
    await set({ rev: r.rev, snapshot: JSON.stringify(merged.roots), guard: null });
    return "merged";
  }
  if (remote.rev > lastRev && !dirty) {
    await applyRemote(remote.roots || {});
    const after = await localRoots();
    await set({ rev: remote.rev, snapshot: JSON.stringify(after.roots), guard: null });
    return "pulled";
  }
  if (dirty || remote.rev === 0) {
    const before = countNodes(remote.roots), now = countNodes(roots), removed = before - now;
    if (!st.confirmDelete && removed >= GUARD_MIN && removed >= before * GUARD_RATIO) {
      await set({ guard: { removed, before, now, at: Date.now() } });
      return `held: ${removed} bookmarks would be deleted`;
    }
    const r = await api("/api/bookmarks", { method: "PUT", body: JSON.stringify({ device, base: remote.rev, roots }) });
    await set({ rev: r.rev, snapshot: JSON.stringify(roots), guard: null, confirmDelete: false });
    return "pushed";
  }
  return "up to date";
}

async function discardLocal() {
  const remote = await api("/api/bookmarks");
  await applyRemote(remote.roots || {});
  const after = await localRoots();
  await set({ rev: remote.rev, snapshot: JSON.stringify(after.roots), guard: null, confirmDelete: false });
}

async function syncHistory() {
  const { device } = await config();
  const st = await get(["historyFrom"]);
  const from = st.historyFrom || Date.now() - HISTORY_DAYS * 864e5;
  const now = Date.now();
  const items = await chrome.history.search({ text: "", startTime: from, endTime: now, maxResults: 100000 });
  const visits = [];
  for (const it of items) {
    if (!/^https?:/.test(it.url || "")) continue;
    const vs = await chrome.history.getVisits({ url: it.url });
    for (const v of vs) {
      if (v.visitTime >= from && v.visitTime < now) visits.push({ url: it.url, title: it.title || "", time: v.visitTime });
    }
  }
  let added = 0;
  for (let i = 0; i < visits.length; i += 2000) {
    const r = await api("/api/history", { method: "POST", body: JSON.stringify({ device, items: visits.slice(i, i + 2000) }) });
    added += r.added;
  }
  await set({ historyFrom: now });
  return added;
}

async function syncTabs() {
  const { device } = await config();
  const tabs = (await chrome.tabs.query({}))
    .filter((t) => /^https?:/.test(t.url || ""))
    .map((t) => ({ url: t.url, title: t.title || "" }));
  await api("/api/tabs", { method: "POST", body: JSON.stringify({ device, tabs }) });
}

async function receive() {
  const msgs = await api("/api/inbox");
  for (const m of msgs) await chrome.tabs.create({ url: m.url, active: false });
  return msgs.length;
}

async function checkUpdate() {
  const r = await api("/api/extension");
  await set({ latest: r.version && newer(r.version, VERSION) ? r.version : null });
}

async function refreshMenus() {
  const { device } = await config();
  const st = await api("/api/status");
  const others = Object.keys(st.devices || {}).filter((d) => d !== device).sort();
  await chrome.contextMenus.removeAll();
  if (!others.length) return;
  chrome.contextMenus.create({ id: "send", title: "Send with Mimir", contexts: ["page", "link"] });
  for (const d of others) chrome.contextMenus.create({ id: "send:" + d, parentId: "send", title: d, contexts: ["page", "link"] });
}

// ----

async function sync() {
  if (running) return running;
  running = (async () => {
    try {
      const c = await config();
      if (!c.server || !c.device) {
        await set({ status: { ok: false, msg: "Server address and device name are required", at: Date.now() } });
        return;
      }
      const b = await syncBookmarks();
      const h = await syncHistory();
      await syncTabs();
      const got = await receive();
      await checkUpdate().catch(() => {});
      await refreshMenus().catch(() => {});
      const extra = got ? `, ${got} tab${got === 1 ? "" : "s"} received` : "";
      await set({ status: { ok: true, msg: `Bookmarks ${b}, history +${h}${extra}`, at: Date.now() } });
    } catch (e) {
      await set({ status: { ok: false, msg: String(e.message || e), at: Date.now() } });
    } finally {
      running = null;
    }
  })();
  return running;
}

function changed() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(sync, 2000);
}

for (const ev of ["onCreated", "onRemoved", "onChanged", "onMoved", "onChildrenReordered"]) {
  chrome.bookmarks[ev].addListener(changed);
}

chrome.alarms.create("sync", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => a.name === "sync" && sync());
chrome.runtime.onStartup.addListener(sync);
chrome.runtime.onInstalled.addListener(sync);

chrome.storage.onChanged.addListener((ch, area) => {
  if (area === "local" && (ch.server || ch.device || ch.token)) {
    set({ rev: 0, guard: null }).then(() => chrome.storage.local.remove("snapshot")).then(sync);
  }
});

// ----

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!String(info.menuItemId).startsWith("send:")) return;
  const to = String(info.menuItemId).slice(5);
  const url = info.linkUrl || tab?.url;
  const title = info.linkUrl ? info.selectionText || info.linkUrl : tab?.title || "";
  if (url) api("/api/send", { method: "POST", body: JSON.stringify({ to, url, title }) }).catch(() => {});
});

const escapeXml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);

async function omniSuggest(text) {
  const q = new URLSearchParams({ q: text, limit: "40" });
  const r = await api("/api/history?" + q);
  const seen = new Set();
  const out = [];
  for (const v of r.items) {
    if (seen.has(v.url)) continue;
    seen.add(v.url);
    out.push({ content: v.url, description: `${escapeXml(v.title || v.url)} <dim>· ${escapeXml(v.device)}</dim> <url>${escapeXml(v.url)}</url>` });
    if (out.length >= 6) break;
  }
  return out;
}

chrome.omnibox.setDefaultSuggestion({ description: "Mimir: search the history of every device" });

chrome.omnibox.onInputChanged.addListener((text, suggest) => {
  if (!text.trim()) return suggest([]);
  omniSuggest(text).then(suggest, () => suggest([]));
});

chrome.omnibox.onInputEntered.addListener(async (text, disposition) => {
  let url = /^https?:\/\//.test(text) ? text : null;
  if (!url) url = (await omniSuggest(text).catch(() => []))[0]?.content;
  if (!url) return;
  if (disposition === "currentTab") chrome.tabs.update({ url });
  else chrome.tabs.create({ url, active: disposition === "newForegroundTab" });
});

// ----

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  const done = (p) => (p.then(reply, (e) => reply({ error: String(e.message || e) })), true);
  if (msg.type === "sync") return done(sync().then(() => get(["status"])).then((s) => s.status));
  if (msg.type === "search") return done(api("/api/history?" + new URLSearchParams({ q: msg.q || "", limit: "200" })));
  if (msg.type === "tabs") return done(api("/api/tabs"));
  if (msg.type === "confirmDelete") return done(set({ confirmDelete: true }).then(() => sync()).then(() => get(["status"])).then((s) => s.status));
  if (msg.type === "discardLocal") return done(discardLocal().then(() => sync()).then(() => get(["status"])).then((s) => s.status));
  if (msg.type === "send") return done(api("/api/send", { method: "POST", body: JSON.stringify(msg.payload) }));
});
