const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const assistantHost = new RegExp(`^csgclaw\\.${uuid}\\.${uuid}\\.localhost$`);

export function destination(raw: string, dashboard: string): "internal" | "external" | "blocked" {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return "blocked";
    if (url.protocol === "https:") return "external";
    if (!dashboard) return "blocked";
    if (url.protocol === "blob:" && url.origin === dashboard) return "internal";
    if (url.protocol === "http:" && (url.origin === dashboard ||
        (url.port === new URL(dashboard).port && assistantHost.test(url.hostname)))) return "internal";
  } catch { /* Invalid URLs cannot be opened. */ }
  return "blocked";
}
