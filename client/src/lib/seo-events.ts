export function trackSeo(
  event: "landing" | "demo" | "register_click" | "signup_complete",
) {
  if (typeof window === "undefined") return;
  try {
    let visitor = sessionStorage.getItem("chatvice_seo_visit");
    if (!visitor) {
      visitor = crypto.randomUUID();
      sessionStorage.setItem("chatvice_seo_visit", visitor);
    }
    let source = sessionStorage.getItem("chatvice_seo_source");
    if (!source) {
      let host = "";
      try {
        host = new URL(document.referrer).hostname;
      } catch {}
      source = /(^|\.)(google\.[a-z.]+|bing.com|duckduckgo.com)$/.test(host)
        ? "organic"
        : host && host !== location.hostname
          ? "referral"
          : "direct";
      sessionStorage.setItem("chatvice_seo_source", source);
    }
    void fetch("/api/seo/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event, path: location.pathname, visitor, source }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* Analytics never blocks navigation or registration. */
  }
}
