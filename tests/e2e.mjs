import puppeteer from "puppeteer-core";
import fs from "fs";

const S = process.argv[2], H = process.argv[3] + "/bin/helium";
const SERVER = process.argv[4] || "http://127.0.0.1:18585";
const LATEST = process.argv[5] || "";
const EXT = new URL("../extension", import.meta.url).pathname;
fs.mkdirSync(S, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + String(extra).slice(0, 300) : ""}`);
  if (!ok) fails++;
};

// ----

async function launch(name) {
  fs.rmSync(`${S}/p-${name}`, { recursive: true, force: true });
  const b = await puppeteer.launch({
    executablePath: H, headless: "new", userDataDir: `${S}/p-${name}`,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--no-first-run", "--no-default-browser-check"],
  });
  const t = await b.waitForTarget((t) => t.type() === "service_worker" && t.url().includes("background.js"), { timeout: 20000 });
  const w = await t.worker();
  for (let i = 0; i < 50 && !(await w.evaluate(() => typeof chrome !== "undefined" && !!chrome.bookmarks).catch(() => false)); i++) await sleep(200);
  return { b, w, id: new URL(w.url()).host };
}

const ev = (x, fn, ...a) => x.w.evaluate(fn, ...a);
const tree = (x) => ev(x, async () => {
  const [t] = await chrome.bookmarks.getTree();
  const s = (n) => (n.url ? n.title : { [n.title]: (n.children || []).map(s) });
  return JSON.stringify(t.children.slice(0, 2).map(s));
});
const syncNow = (x) => ev(x, async () => { await sync(); return (await chrome.storage.local.get("status")).status; });
const status = async () => (await fetch(SERVER + "/api/status")).json();
const store = (x, keys) => ev(x, (k) => chrome.storage.local.get(k), keys);

async function popup(x) {
  const p = await x.b.newPage();
  await p.setViewport({ width: 420, height: 600 });
  await p.goto(`chrome-extension://${x.id}/popup.html`);
  return p;
}

async function popupSetup(x, device) {
  const p = await popup(x);
  await p.type("#server", SERVER);
  await p.type("#device", device);
  await p.click("#save");
  await p.waitForFunction(() => !document.getElementById("save").disabled && document.getElementById("last").textContent, { timeout: 15000 });
  return { p, last: await p.$eval("#last", (e) => e.textContent) };
}

// ----

const A = await launch("a"), B = await launch("b");
await ev(B, () => chrome.bookmarks.create({ parentId: "2", title: "MacOnly", url: "https://apple.com/" }));

const sa = await popupSetup(A, "desktop");
check("setup through popup syncs", /Bookmarks/.test(sa.last), sa.last);
let st = await status();
check("device appears on dashboard", !!st.devices["desktop"], Object.keys(st.devices));
check("extension version reported", st.devices["desktop"]?.version === "2.1.0", st.devices["desktop"]?.version);

await ev(A, async () => {
  const f = await chrome.bookmarks.create({ parentId: "1", title: "Dev" });
  await chrome.bookmarks.create({ parentId: f.id, title: "GitHub", url: "https://github.com/" });
  await chrome.bookmarks.create({ parentId: f.id, title: "NixOS", url: "https://nixos.org/" });
  await chrome.bookmarks.create({ parentId: "1", title: "Kick", url: "https://kick.com/" });
  await chrome.bookmarks.create({ parentId: "2", title: "Wiki", url: "https://wikipedia.org/" });
});
await sleep(3500);
check("change auto-pushed within 2s", (await status()).bookmarks.count === 4);

const sb = await popupSetup(B, "laptop");
check("new device merges on first sync", /merged/.test(sb.last), sb.last);
const tb = await tree(B);
check("new device got bookmarks and kept its own", tb.includes("GitHub") && tb.includes("MacOnly"), tb);
await syncNow(A);
check("first device got the new device's bookmark", (await tree(A)).includes("MacOnly"));
const revBeforeEdit = (await status()).bookmarks.rev;

await ev(B, async () => {
  const kids = await chrome.bookmarks.getChildren("1");
  await chrome.bookmarks.move(kids.find((k) => k.title === "Kick").id, { parentId: "1", index: 0 });
  const dk = await chrome.bookmarks.getChildren(kids.find((k) => k.title === "Dev").id);
  await chrome.bookmarks.remove(dk.find((k) => k.title === "NixOS").id);
  await chrome.bookmarks.update(dk.find((k) => k.title === "GitHub").id, { title: "GitHub ★" });
});
await sleep(3500);
await syncNow(A);
check("move, delete and rename reach the other device", (await tree(A)) === (await tree(B)), await tree(A));

await ev(A, () => chrome.alarms.clearAll());
await ev(B, () => chrome.alarms.clearAll());
await ev(A, () => chrome.storage.local.set({ server: "http://127.0.0.1:1" }));
await ev(B, () => chrome.storage.local.set({ server: "http://127.0.0.1:1" }));
await sleep(500);
await ev(A, () => chrome.bookmarks.create({ parentId: "1", title: "A-offline", url: "https://a-offline.example/" }));
await ev(B, () => chrome.bookmarks.create({ parentId: "2", title: "B-offline", url: "https://b-offline.example/" }));
await sleep(2500);
await ev(A, (s) => chrome.storage.local.set({ server: s }), SERVER);
await ev(B, (s) => chrome.storage.local.set({ server: s }), SERVER);
await sleep(1500);
await Promise.all([syncNow(A), syncNow(B)]);
await syncNow(A);
await syncNow(B);
const fa = await tree(A), fb = await tree(B);
check("concurrent offline edits are both kept", fa === fb && fa.includes("A-offline") && fa.includes("B-offline"), fa);

// ----

const pg = await A.b.newPage();
await pg.goto(SERVER + "/api/ping?from=history-test");
await sleep(500);
await syncNow(A);
const ph = await popup(B);
await ph.type("#q", "history-test");
await sleep(800);
const res = await ph.$$eval("#results li", (l) => l.map((x) => x.innerText.replace(/\n/g, " | ")));
check("popup search finds the other device's history", res.length === 1 && res[0].includes("desktop"), res);
await ph.screenshot({ path: S + "/popup-history.png" });

const omni = await ev(B, () => omniSuggest("history-test"));
check("address bar suggestions (m + space)", omni.length === 1 && omni[0].content.includes("history-test") && omni[0].description.includes("<url>"), JSON.stringify(omni));

await syncNow(B);
const pt = await popup(B);
await pt.click('nav button[data-tab="tabs"]');
await pt.waitForSelector("#devices .device", { timeout: 5000 }).catch(() => {});
const tabsText = await pt.$eval("#devices", (e) => e.innerText);
check("open tabs of the other device listed", tabsText.includes("desktop") && tabsText.includes("history-test"), tabsText.replace(/\n/g, " | "));
await pt.screenshot({ path: S + "/popup-tabs.png" });

await ev(B, (to) => api("/api/send", { method: "POST", body: JSON.stringify({ to, url: "https://example.org/?sent=1", title: "Sent tab" }) }), "desktop");
const msg = await syncNow(A);
await sleep(1000);
const aTabs = await ev(A, async () => (await chrome.tabs.query({})).map((t) => t.pendingUrl || t.url));
check("sent tab opens on the other device", aTabs.some((u) => u.includes("sent=1")), `${msg?.msg} ${JSON.stringify(aTabs)}`);
const inboxAfter = await ev(A, () => api("/api/inbox"));
check("inbox is emptied after delivery", Array.isArray(inboxAfter) && inboxAfter.length === 0);

// ----

await ev(A, async () => {
  const f = await chrome.bookmarks.create({ parentId: "1", title: "Bulk" });
  for (let i = 0; i < 15; i++) await chrome.bookmarks.create({ parentId: f.id, title: "T" + i, url: `https://bulk.example/${i}` });
});
await sleep(3500);
await syncNow(B);
const countFull = (await status()).bookmarks.count;
check("bulk folder synced", (await tree(B)).includes("T14"), countFull);

await ev(B, async () => {
  const kids = await chrome.bookmarks.getChildren("1");
  await chrome.bookmarks.removeTree(kids.find((k) => k.title === "Bulk").id);
});
await sleep(3500);
const guardSt = await syncNow(B);
check("mass delete is held back", /held/.test(guardSt.msg) && (await status()).bookmarks.count === countFull, guardSt.msg);
const pgd = await popup(B);
const banner = await pgd.$eval("#guard", (e) => (e.hidden ? "" : e.innerText));
check("popup shows the confirmation banner", banner.includes("15 bookmarks were deleted"), banner);
await pgd.screenshot({ path: S + "/popup-guard.png" });
await pgd.click("#discardLocal");
await pgd.waitForFunction(() => document.getElementById("guard").hidden, { timeout: 15000 }).catch(() => {});
check("'Bring them back' restores the deleted bookmarks", (await tree(B)).includes("T14"));

await ev(B, async () => {
  const kids = await chrome.bookmarks.getChildren("1");
  await chrome.bookmarks.removeTree(kids.find((k) => k.title === "Bulk").id);
});
await sleep(3500);
await syncNow(B);
const pgc = await popup(B);
await pgc.click("#confirmDelete");
await pgc.waitForFunction(() => document.getElementById("guard").hidden, { timeout: 15000 }).catch(() => {});
check("'Delete everywhere' pushes the deletion", (await status()).bookmarks.count === countFull - 15, (await status()).bookmarks.count);
await syncNow(A);
check("confirmed deletion reaches the other device", !(await tree(A)).includes("T14"));

// ----

const vs = await (await fetch(SERVER + "/api/versions")).json();
check("versions are listed", vs.length >= 5 && vs[0].rev > vs[1].rev, vs.map((v) => v.rev));
const target = vs.find((v) => v.rev === revBeforeEdit);
const rr = await fetch(SERVER + "/api/restore", { method: "POST", body: JSON.stringify({ rev: revBeforeEdit }) });
check("restore creates a new version", rr.ok && (await status()).bookmarks.device === "restore");
await syncNow(A);
await syncNow(B);
const ra = await tree(A);
check("restored version reaches both devices", ra === (await tree(B)) && ra.includes("NixOS") && !ra.includes("Bulk") && (await status()).bookmarks.count === target.count, ra);

// ----

if (LATEST) {
  await syncNow(B);
  const pu = await popup(B);
  const up = await pu.$eval("#update", (e) => (e.hidden ? "" : e.innerText));
  check("update banner shows the newer version", up.includes(LATEST), up);
  await pu.screenshot({ path: S + "/popup-update.png" });
}
const zip = await fetch(SERVER + "/api/extension.zip");
check("extension zip downloads", zip.ok && (await zip.arrayBuffer()).byteLength > 1000);

const dp = await A.b.newPage();
await dp.setViewport({ width: 1100, height: 900 });
await dp.goto(SERVER + "/");
await sleep(1200);
const dash = await dp.evaluate(() => ({
  rows: document.querySelectorAll("#devices tr").length,
  versions: document.querySelectorAll("#versions tr").length,
  tree: document.querySelectorAll("#tree .bm").length,
  top: document.querySelectorAll("#top .row").length,
  bars: document.querySelectorAll("#daily .seg").length,
}));
check("dashboard renders devices, versions, tree and stats", dash.rows === 3 && dash.versions > 5 && dash.tree > 3 && dash.top >= 1 && dash.bars >= 1, JSON.stringify(dash));
await dp.type("#bq", "github");
const found = await dp.$$eval("#tree .bm", (l) => l.map((x) => x.innerText));
check("dashboard bookmark search", found.length === 1 && found[0].includes("GitHub"), found);
await dp.$eval("#bq", (e) => { e.value = ""; e.dispatchEvent(new Event("input")); });
await dp.screenshot({ path: S + "/dash.png", fullPage: true });

const uni = await fetch(SERVER + "/api/inbox", { headers: { "X-Mimir-Device": encodeURIComponent("café") } });
check("non-ASCII device names survive the header", uni.ok && !!(await status()).devices["café"]);

await A.b.close();
await B.b.close();
console.log(fails ? `${fails} FAILED` : "ALL PASSED");
process.exit(fails ? 1 : 0);
