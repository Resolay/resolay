{
  const apply = () => {
    let choice = "system";
    try {
      choice = localStorage.getItem("resolay.appearance") ?? choice;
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
