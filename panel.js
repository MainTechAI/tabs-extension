import { getSettings, isSleeping } from "./settings.js";
import { buildNodes, planDrop, treeKey } from "./tree.js";

const search = document.querySelector("#search");
const list = document.querySelector("#tabs");
const count = document.querySelector("#count");

const { id: windowId } = await chrome.windows.getCurrent();
const rows = new Map(); // tab id -> { element, drawn }
let nodes = []; // every tab in this window, as last drawn
let shown = []; // the ones with a row
let selectedId = null; // the search result that Enter opens
let focusId = null; // the row the keyboard is on
let lastActiveId = null;
let draggedId = null;
let drop = null;
let windowClosing = false;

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
const isSearching = () => search.value.trim() !== "";

// The background script makes every change, so that changes never overlap.
const ask = (type, details) =>
  chrome.runtime.sendMessage({ type, windowId, ...details }).catch(console.error);

async function readTree() {
  const key = treeKey(windowId);
  const read = async () => (await chrome.storage.session.get(key))[key];
  let tree = await read();
  if (!tree) {
    await ask("load");
    tree = await read();
  } else if (tree.restoring) ask("load"); // More of its tabs may have arrived.
  return tree ?? { parents: {}, collapsed: [] };
}

// Drawing

const template = document.createElement("template");
template.innerHTML = `<li role="treeitem" draggable="true" tabindex="-1"><span class="twist"></span><img alt="" loading="lazy" draggable="false"><span class="title"></span><span class="state"></span><button class="close" type="button" tabindex="-1">×</button></li>`;

function createRow(tabId) {
  const element = template.content.firstElementChild.cloneNode(true);
  element.dataset.id = tabId;
  element.id = `tab-${tabId}`;
  return { element, drawn: "" };
}

function describe(tab) {
  if (tab.audible) return tab.mutedInfo?.muted ? "Muted" : "Playing";
  return tab.pinned ? "Pinned" : "";
}

function drawRow(row, node, level, collapsed) {
  const { tab } = node;
  const title = tab.title || tab.url || "Untitled";
  const hidden = collapsed ? node.size - 1 : 0;
  const isParent = level !== null && node.size > 1;
  const state = [describe(tab), hidden ? `+${hidden}` : ""].filter(Boolean).join(" ");
  const sleeping = isSleeping(tab);

  // Most updates change one tab, so leave the other rows alone.
  const drawn = JSON.stringify([title, tab.url, tab.favIconUrl, state, sleeping, tab.active, level, isParent, collapsed]);
  if (row.drawn === drawn) return;
  row.drawn = drawn;

  const { element } = row;
  const icon = faviconUrl(tab);
  const image = element.querySelector("img");
  if (image.getAttribute("src") !== icon) image.setAttribute("src", icon);
  element.querySelector(".title").textContent = title;
  element.querySelector(".state").textContent = state;
  element.querySelector(".close").setAttribute("aria-label", `Close ${title}`);
  element.title = `${title}\n${tab.url ?? ""}`;
  element.classList.toggle("sleeping", sleeping);
  element.style.setProperty("--level", level ?? 0);
  element.setAttribute("aria-label", [title, state, sleeping && "sleeping"].filter(Boolean).join(", "));
  element.setAttribute("aria-level", (level ?? 0) + 1);
  element.setAttribute("aria-selected", tab.active);
  if (isParent) element.setAttribute("aria-expanded", !collapsed);
  else element.removeAttribute("aria-expanded");
}

// Leaves out everything nested under a collapsed tab.
function visibleNodes(nodes, collapsed) {
  const visible = [];
  for (let i = 0; i < nodes.length; i += collapsed.has(nodes[i].tab.id) ? nodes[i].size : 1) {
    visible.push(nodes[i]);
  }
  return visible;
}

function placeRows() {
  const wanted = shown.map(({ tab }) => rows.get(tab.id).element);
  const keep = new Set(wanted);
  const hadFocus = list.contains(document.activeElement);
  for (const element of [...list.children]) if (!keep.has(element)) element.remove();
  let next = list.firstElementChild;
  for (const element of wanted) {
    if (element === next) next = next.nextElementSibling;
    else list.insertBefore(element, next);
  }
  if (hadFocus && !list.contains(document.activeElement)) rows.get(focusId)?.element.focus();
}

function showSelection() {
  for (const [id, { element }] of rows) element.classList.toggle("selected", id === selectedId);
  const element = rows.get(selectedId)?.element;
  element?.scrollIntoView({ block: "nearest" });
  // Lets screen readers say which result Enter will open.
  search.setAttribute("aria-activedescendant", element?.id ?? "");
}

// The row for a tab, or for the collapsed tab that contains it.
function shownNode(node) {
  while (node && !shown.includes(node)) node = isSearching() ? null : node.parent;
  return node;
}

async function render() {
  const [tabs, tree] = await Promise.all([chrome.tabs.query({ windowId }), readTree()]);
  if (draggedId !== null || windowClosing) return;
  nodes = buildNodes(tabs, tree.parents);

  const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
  const collapsed = new Set(words.length ? [] : tree.collapsed);
  shown = words.length
    ? nodes.filter(({ tab }) => {
        const text = `${tab.title} ${tab.url}`.toLowerCase();
        return words.every((word) => text.includes(word));
      })
    : visibleNodes(nodes, collapsed);

  const ids = new Set(nodes.map(({ tab }) => tab.id));
  for (const id of rows.keys()) if (!ids.has(id)) rows.delete(id);
  for (const node of shown) {
    const { id } = node.tab;
    if (!rows.has(id)) rows.set(id, createRow(id));
    drawRow(rows.get(id), node, words.length ? null : node.level, collapsed.has(id) && node.size > 1);
  }

  const active = nodes.find(({ tab }) => tab.active);
  const lens = shownNode(active);
  list.classList.toggle("has-lens", Boolean(lens));
  if (lens) list.style.setProperty("--lens", shown.indexOf(lens));

  const focused = shownNode(nodes.find(({ tab }) => tab.id === focusId));
  setFocusRow((focused ?? lens ?? shown[0])?.tab.id ?? null);
  placeRows();

  count.textContent = words.length ? `${shown.length} found` : `${nodes.length} tabs`;

  if (!words.length) selectedId = null;
  else if (!shown.some(({ tab }) => tab.id === selectedId)) selectedId = shown[0]?.tab.id ?? null;
  showSelection();

  if (active && active.tab.id !== lastActiveId) {
    lastActiveId = active.tab.id;
    if (lens) rows.get(lens.tab.id).element.scrollIntoView({ block: "nearest" });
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

// Keeps the saved copy of the tree matching the tabs.
let saveTimer;
function scheduleSave() {
  clearTimeout(saveTimer);
  if (!windowClosing) saveTimer = setTimeout(ask, 1000, "save");
}

function onTabsChanged(changedWindowId) {
  if (changedWindowId !== windowId) return;
  scheduleRender();
  scheduleSave();
}

chrome.tabs.onCreated.addListener((tab) => onTabsChanged(tab.windowId));
chrome.tabs.onMoved.addListener((id, info) => onTabsChanged(info.windowId));
chrome.tabs.onAttached.addListener((id, info) => onTabsChanged(info.newWindowId));
chrome.tabs.onDetached.addListener((id, info) => onTabsChanged(info.oldWindowId));
chrome.tabs.onReplaced.addListener(() => onTabsChanged(windowId));
chrome.tabs.onRemoved.addListener((id, info) => {
  // Tabs close one by one with their window. That must not empty the saved tree.
  if (info.isWindowClosing && info.windowId === windowId) windowClosing = true;
  onTabsChanged(info.windowId);
});
chrome.tabs.onActivated.addListener((info) => {
  if (info.windowId === windowId) scheduleRender();
});

const SHOWN_PROPERTIES = [
  "title", "url", "status", "favIconUrl", "audible", "mutedInfo", "pinned", "discarded",
];
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (change.url) onTabsChanged(tab.windowId);
  else if (tab.windowId === windowId && SHOWN_PROPERTIES.some((name) => name in change)) {
    scheduleRender();
  }
});
chrome.storage.session.onChanged.addListener((changes) => {
  if (treeKey(windowId) in changes) scheduleRender();
});

const setCollapsed = (tabId, collapsed) => ask("collapse", { tabId, collapsed });

const rowOf = (event) => event.target.closest?.("li");
const idOf = (element) => Number(element.dataset.id);

list.addEventListener("click", (event) => {
  const element = rowOf(event);
  if (!element) return;
  const id = idOf(element);
  if (event.target.closest(".close")) chrome.tabs.remove(id);
  else if (event.target.closest(".twist") && element.ariaExpanded) {
    setCollapsed(id, element.ariaExpanded === "true");
  } else open(id);
});

list.addEventListener("auxclick", (event) => {
  if (event.button === 1 && rowOf(event)) chrome.tabs.remove(idOf(rowOf(event)));
});

// Dragging

function clearDrop() {
  drop?.element?.removeAttribute("data-drop");
  list.classList.remove("drop-end");
  drop = null;
}

function findDrop(event) {
  const node = nodes.find(({ tab }) => tab.id === draggedId);
  const element = rowOf(event);
  if (!element) return planDrop(nodes, node, null) && { element: null, where: "end" };

  const target = nodes.find(({ tab }) => tab.id === idOf(element));
  const { top, height } = element.getBoundingClientRect();
  const place = (event.clientY - top) / height;
  const noNesting = node.tab.pinned || target.tab.pinned;
  const edge = noNesting ? 0.5 : 0.28;
  let where = place < edge ? "before" : place > 1 - edge ? "after" : "inside";
  // Right below an open parent is already inside it.
  if (where === "after" && element.ariaExpanded === "true") where = "inside";
  return planDrop(nodes, node, target, where) && { element, where };
}

list.addEventListener("dragstart", (event) => {
  const element = rowOf(event);
  if (!element || isSearching()) return event.preventDefault();
  draggedId = idOf(element);
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("application/x-tab-cycler", String(draggedId));
  element.classList.add("dragged");
});

list.addEventListener("dragover", (event) => {
  if (draggedId === null) return;
  const next = findDrop(event);
  if (next?.element !== drop?.element || next?.where !== drop?.where) {
    clearDrop();
    drop = next || null;
    if (drop?.element) drop.element.dataset.drop = drop.where;
    else if (drop) list.classList.add("drop-end");
  }
  if (drop) event.preventDefault();
});

list.addEventListener("dragleave", (event) => {
  if (!list.contains(event.relatedTarget)) clearDrop();
});

list.addEventListener("drop", (event) => {
  if (draggedId === null || !drop) return;
  event.preventDefault();
  const targetId = drop.element && idOf(drop.element);
  ask("arrange", { tabId: draggedId, action: "drop", targetId, where: drop.where });
});

list.addEventListener("dragend", () => {
  rows.get(draggedId)?.element.classList.remove("dragged");
  draggedId = null;
  clearDrop();
  scheduleRender();
});

// Keyboard

function setFocusRow(id) {
  const previous = rows.get(focusId)?.element;
  if (previous) previous.tabIndex = -1;
  focusId = id;
  const element = rows.get(id)?.element;
  if (element) element.tabIndex = 0;
  return element;
}

list.addEventListener("focusin", (event) => {
  const element = rowOf(event);
  if (element) setFocusRow(idOf(element));
});

const ARRANGE = { ArrowUp: "up", ArrowDown: "down", ArrowRight: "indent", ArrowLeft: "outdent" };

list.addEventListener("keydown", (event) => {
  const element = rowOf(event);
  if (!element || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const id = idOf(element);
  const parent = nodes.find(({ tab }) => tab.id === id)?.parent;
  const focusOn = (row) => row && setFocusRow(idOf(row)).focus();

  if (event.altKey) {
    if (!ARRANGE[event.key]) return;
    if (!isSearching()) ask("arrange", { tabId: id, action: ARRANGE[event.key] });
  } else if (event.key === "Enter" || event.key === " ") open(id);
  else if (event.key === "Delete") {
    focusOn(element.nextElementSibling ?? element.previousElementSibling);
    chrome.tabs.remove(id);
  } else if (event.key === "ArrowDown") focusOn(element.nextElementSibling);
  else if (event.key === "ArrowUp") focusOn(element.previousElementSibling);
  else if (event.key === "Home") focusOn(list.firstElementChild);
  else if (event.key === "End") focusOn(list.lastElementChild);
  else if (event.key === "ArrowRight") {
    if (element.ariaExpanded === "false") setCollapsed(id, false);
    else if (element.ariaExpanded === "true") focusOn(element.nextElementSibling);
  } else if (event.key === "ArrowLeft") {
    if (element.ariaExpanded === "true") setCollapsed(id, true);
    else if (shown.includes(parent)) focusOn(rows.get(parent.tab.id).element);
  } else return;
  event.preventDefault();
});

search.addEventListener("input", scheduleRender);
search.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && selectedId !== null) {
    open(selectedId);
  } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && shown.length) {
    event.preventDefault();
    if (!isSearching()) return rows.get(focusId)?.element.focus();
    const step = event.key === "ArrowDown" ? 1 : -1;
    const index = shown.findIndex(({ tab }) => tab.id === selectedId);
    selectedId = shown[(index + step + shown.length) % shown.length].tab.id;
    showSelection();
  }
});

// Options and shortcuts

const settings = await getSettings();
for (const box of document.querySelectorAll("#options input")) {
  box.checked = settings[box.name];
  box.addEventListener("change", () => chrome.storage.sync.set({ [box.name]: box.checked }));
}

const HINTS = { "next-tab": "next", "previous-tab": "back", "last-used-tab": "last two" };
const shortcuts = document.querySelector("#shortcuts");

async function showHints() {
  const commands = await chrome.commands.getAll();
  const hints = Object.entries(HINTS).flatMap(([name, label]) => {
    const { shortcut } = commands.find((command) => command.name === name) ?? {};
    if (!shortcut) return [];
    const hint = document.createElement("span");
    const key = document.createElement("kbd");
    key.textContent = shortcut;
    hint.append(key, ` ${label}`);
    return [hint];
  });
  shortcuts.replaceChildren(...(hints.length ? hints : ["Set shortcuts"]));
}

if (chrome.commands.openShortcutSettings) {
  shortcuts.addEventListener("click", () => chrome.commands.openShortcutSettings());
} else if (chrome.sidePanel) {
  shortcuts.addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }));
} else {
  shortcuts.disabled = true;
}
window.addEventListener("focus", showHints);

await Promise.all([showHints(), render()]);
