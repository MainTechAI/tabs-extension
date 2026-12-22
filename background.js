const STEPS = { "next-tab": 1, "previous-tab": -1 };

async function cycle(step) {
  const tabs = await chrome.tabs.query({ lastFocusedWindow: true });
  const current = tabs.findIndex((tab) => tab.active);
  if (current === -1 || tabs.length < 2) return;

  const target = tabs[(current + step + tabs.length) % tabs.length];
  await chrome.tabs.update(target.id, { active: true });
}

// Run one switch at a time so rapid key presses never skip or repeat a tab.
let queue = Promise.resolve();

chrome.commands.onCommand.addListener((command) => {
  const step = STEPS[command];
  if (step) queue = queue.then(() => cycle(step)).catch(console.error);
});
