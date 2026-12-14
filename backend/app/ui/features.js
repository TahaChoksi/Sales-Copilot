// Hides controls for features this server has turned off. Saved training examples need a database the
// hosted server doesn't have, so their links and buttons are hidden there rather than failing when used.
fetch("/api/v2/examples/status", {cache: "no-store"})
  .then(response => response.ok ? response.json() : null)
  .then(status => { if (status && !status.enabled) document.documentElement.dataset.examples = "off"; })
  .catch(() => {});
