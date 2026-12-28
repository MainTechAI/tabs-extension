import { getSettings, isSleeping } from "./settings.js";

const search = document.querySelector("#search");
const list = document.querySelector("#tabs");
const count = document.querySelector("#count");

const { id: windowId } = await chrome.windows.getCurrent();
const rows = new Map();
let shown = [];
let selectedId = null;
let lastActiveId = null;

const NO_ICON =
  "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><circle cx='8' cy='8' r='6' fill='%23888'/></svg>";

function faviconUrl(tab) {
  // Firefox puts the icon itself on the tab. Chromium serves it from its cache.
  if (!chrome.sidePanel) return tab.favIconUrl || NO_ICON;

  const url = new URL(chrome.runtime.getURL("/_favicon/"));
  url.searchParams.set("pageUrl", tab.url || "");
  url.searchParams.set("size", "32");
  return url.href;
}

const open = (tabId) => chrome.tabs.update(tabId, { active: true });

function createRow(tabId) {
  const row = document.createElement("li");
  row.innerHTML = `
    <button class="open" type="button"><img alt=""><span class="title"></span><span class="state"></span></button>
    <button class="close" type="button">×</button>`;
  row.querySelector(".open").addEventListener("click", () => open(tabId));
  row.querySelector(".close").addEventListener("click", () => chrome.tabs.remove(tabId));
  return row;
}

function describe(tab) {
  if (tab.audible) return tab.mutedInfo?.muted ? "Muted" : "Playing";
  if (isSleeping(tab)) return "Sleeping";
  return tab.pinned ? "Pinned" : "";
}

function updateRow(row, tab) {
  const title = tab.title || tab.url || "Untitled";
  const icon = faviconUrl(tab);
  const image = row.querySelector("img");
  if (image.getAttribute("src") !== icon) image.setAttribute("src", icon);
  row.querySelector(".title").textContent = title;
  row.querySelector(".state").textContent = describe(tab);
  row.querySelector(".open").title = `${title}\n${tab.url ?? ""}`;
  row.querySelector(".close").setAttribute("aria-label", `Close ${title}`);
  row.classList.toggle("active", tab.active);
  row.classList.toggle("sleeping", isSleeping(tab));
}

function showSelection() {
  for (const [id, row] of rows) row.classList.toggle("selected", id === selectedId);
  rows.get(selectedId)?.scrollIntoView({ block: "nearest" });
}

async function render() {
  const tabs = await chrome.tabs.query({ windowId });
  const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
  shown = tabs.filter((tab) => {
    const text = `${tab.title} ${tab.url}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });

  const ids = new Set(tabs.map((tab) => tab.id));
  for (const id of rows.keys()) if (!ids.has(id)) rows.delete(id);
  for (const tab of shown) {
    if (!rows.has(tab.id)) rows.set(tab.id, createRow(tab.id));
    updateRow(rows.get(tab.id), tab);
  }

  // Touch the list only when its order changed, so clicks and focus survive updates.
  const wanted = shown.map((tab) => rows.get(tab.id));
  if (wanted.length !== list.children.length || wanted.some((row, i) => row !== list.children[i])) {
    list.replaceChildren(...wanted);
  }

  count.textContent = words.length
    ? `${shown.length} of ${tabs.length} tabs match`
    : `${tabs.length} tabs, ${tabs.filter(isSleeping).length} sleeping`;

  if (!words.length) selectedId = null;
  else if (!shown.some((tab) => tab.id === selectedId)) selectedId = shown[0]?.id ?? null;
  showSelection();

  const active = tabs.find((tab) => tab.active);
  if (active && active.id !== lastActiveId) {
    lastActiveId = active.id;
    rows.get(active.id)?.scrollIntoView({ block: "nearest" });
  }
}

let scheduled = false;
function scheduleRender() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    render().catch(console.error);
  }, 30);
}

for (const event of [
  "onCreated", "onRemoved", "onUpdated", "onActivated",
  "onMoved", "onAttached", "onDetached", "onReplaced",
]) {
  chrome.tabs[event].addListener(scheduleRender);
}

search.addEventListener("input", scheduleRender);
search.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && selectedId !== null) {
    open(selectedId);
  } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && shown.length) {
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    const index = shown.findIndex((tab) => tab.id === selectedId);
    const next = index === -1 ? (step === 1 ? 0 : shown.length - 1) : index + step;
    selectedId = shown[(next + shown.length) % shown.length].id;
    showSelection();
  }
});

const settings = await getSettings();
for (const box of document.querySelectorAll("footer input")) {
  box.checked = settings[box.name];
  box.addEventListener("change", () => chrome.storage.sync.set({ [box.name]: box.checked }));
}

const shortcuts = document.querySelector("#shortcuts");
if (chrome.commands.openShortcutSettings) {
  shortcuts.addEventListener("click", () => chrome.commands.openShortcutSettings());
} else if (chrome.sidePanel) {
  shortcuts.addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }));
} else {
  shortcuts.hidden = true;
}

await render();
