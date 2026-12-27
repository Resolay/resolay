{
  const apply = (event) => {
    if (event && event.key !== null && event.key !== "resolay.appearance")
      return;
    let choice = "system";
    let stored = event ? event.newValue : null;
    if (!event) {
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
  function failed({ target }) {
    const status = document.getElementById("startup");
    if (!status || target.type !== "module") return;
    status.querySelector("a").onclick = () => {
      location.reload();
      return false;
    };
    status.hidden = false;
  }
  document.addEventListener("error", failed, true);
}
