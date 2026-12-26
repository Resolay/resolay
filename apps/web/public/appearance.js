{
  const apply = () => {
    let choice = "system";
    try {
      const stored = localStorage.getItem("resolay.appearance");
      if (stored === "light" || stored === "dark") choice = stored;
    } catch {}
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
