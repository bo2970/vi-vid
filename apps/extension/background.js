// The service worker (brief 022). It has one job: the toolbar icon opens and closes the side
// panel — app.html, beside the page being read. Nothing else runs here: no fetch, no storage,
// no message is listened for. Everything the extension does is done by the panel's own page.

/** Tell Chrome that a click on the toolbar icon opens the side panel. Chrome keeps the setting; saying it again is harmless. */
function openPanelOnActionClick() {
  try {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {
      // Chrome refused: there is nothing else to try from here.
    });
  } catch {
    // A Chrome without the side panel (before 114): there is nothing to open, and the worker must not die of it.
  }
}

// When the extension is installed or updated, when the browser starts, and whenever this worker starts.
chrome.runtime.onInstalled.addListener(openPanelOnActionClick);
chrome.runtime.onStartup.addListener(openPanelOnActionClick);
openPanelOnActionClick();
