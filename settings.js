const DEFAULTS = { skipSleeping: false, skipPinned: false, stayInGroup: false };

export const getSettings = () => chrome.storage.sync.get(DEFAULTS);

export const isSleeping = (tab) => tab.discarded || tab.status === "unloaded";
