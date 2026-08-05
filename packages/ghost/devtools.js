// Creates the Flopy Ghost DevTools panel.
chrome.devtools.panels.create(
  "Ghost",
  "",
  "panel.html",
  (panel) => {
    console.log("Flopy Ghost panel created.");
  }
);