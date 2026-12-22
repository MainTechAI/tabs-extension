<img src="assets/icon.svg" width="64" height="64" alt="">

# Tab Cycler

A Brave extension for cycling, searching and organizing tabs from the keyboard.

| Default shortcut | Action |
| --- | --- |
| `Alt+S` | Next tab (wraps to the first) |
| `Alt+A` | Previous tab (wraps to the last) |
| `Alt+Q` | Last used tab; press again to go back |
| `Alt+W` | Open the side panel |
| Not set | Next tab playing sound |
| Not set | Move the current tab left or right |

Set or change any of them at `brave://extensions/shortcuts`.

## Side panel

- Lists the tabs in the window and shows which are sleeping, pinned or playing sound.
- Searches titles and addresses. Use the arrow keys to choose a result and `Enter` to open it.
- Sets what cycling skips: sleeping tabs, pinned tabs, or tabs outside the current group.

## Install

1. Open `brave://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder.

After updating the files, click the reload button on the Tab Cycler card.

## Hide the top tab bar

Brave does not let extensions hide its tab bar. To remove it, open
`brave://settings/?search=vertical` and turn on **Use vertical tabs**, which moves
the tabs to the side of the window.

## If switching lags

Brave runs hidden extensions at the lowest process priority, and on some computers
that delays a shortcut by several seconds. There are two ways around it:

- Keep the side panel open. Brave then runs the extension at normal priority.
- For instant switching without the panel, assign the keys to Brave's own
  **Next tab** and **Previous tab** commands at `brave://settings/system/shortcuts`,
  and clear them at `brave://extensions/shortcuts`.

## Permissions

`tabs` and `favicon` are used to list and search tabs, `storage` to save your options,
and `sidePanel` to show the panel. Nothing is sent anywhere by the extension; Brave may
sync your options between your own devices.
