<p align="center">
  <img src="assets/icon.svg" width="112" height="112" alt="Tab Cycler logo">
</p>

<h1 align="center">Tab Cycler</h1>

<p align="center">Switch browser tabs without touching the mouse.<br>For Firefox, Brave, Chrome, Edge and other Chromium browsers.</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/panel-dark.png">
    <img src="assets/panel-light.png" width="320" alt="Tab Cycler side panel with a list of tabs">
  </picture>
</p>

| Press | Go to |
| --- | --- |
| <kbd>Alt</kbd> <kbd>S</kbd> | next tab |
| <kbd>Alt</kbd> <kbd>A</kbd> | previous tab |
| <kbd>Alt</kbd> <kbd>Q</kbd> | last used tab |
| <kbd>Alt</kbd> <kbd>W</kbd> | side panel with search |

You can also jump to the tab playing sound or move tabs left and right. Those have no
keys by default, so pick your own with "Change shortcuts" in the panel.

Lots of sleeping tabs? Tick "Skip sleeping tabs" in the panel.

## Install

[Download the ZIP](https://github.com/MainTechAI/tabs-extension/archive/refs/heads/master.zip) and unzip it somewhere you won't delete it.

**Brave, Chrome, Edge**

1. Go to `chrome://extensions` and turn on Developer mode.
2. Click "Load unpacked" and pick the folder.

**Firefox** (128 or newer)

1. Go to `about:debugging#/runtime/this-firefox`.
2. Click "Load Temporary Add-on" and pick `manifest.json`.

Firefox removes it when you restart. It only keeps add-ons signed by Mozilla, and this
one isn't yet.

## If it feels slow

Keep the side panel open. Brave slows down extensions it can't see, and on some
computers that means waiting a few seconds for a tab to switch. Other Chromium browsers
may do the same.

## Privacy

Your browser will say the extension can see your tabs or browsing history. It needs that
to show tab titles in the panel. It doesn't collect anything.

## License

[MIT](LICENSE). Bug reports and pull requests are welcome.
