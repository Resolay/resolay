{
  const apply = (event) => {
    let choice = "system";
    let stored = event?.key === "resolay.appearance" ? event.newValue : null;
    if (stored === null) {
      try {
        stored = localStorage.getItem("resolay.appearance");
      } catch {}
    }
    if (stored === "light" || stored === "dark") choice = stored;
    document.documentElement.dataset.appearance = choice;
    for (const meta of document.querySelectorAll("meta[data-scheme]")) {
      const { scheme } = meta.dataset;
      if (choice === "system") meta.media = `(prefers-color-scheme: ${scheme})`;
      else meta.media = choice === scheme ? "all" : "not all";
    }
  };
  apply();
  addEventListener("storage", apply);
}
