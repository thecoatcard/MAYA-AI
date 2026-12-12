export interface CatalogEntry {
  slug: string;
  name: string;
  logo?: string;
  isNoAuth: boolean;
}

export interface ToolkitItem extends CatalogEntry {
  connected: boolean | null;
}

export const CATALOG_KEY = "maya.composio.catalog.v1";

/** Stable key for in-memory per-account connection state. */
export function accountKey(email?: string | null, baseUrl?: string | null): string {
  const b = (baseUrl ?? "").trim().replace(/\/+$/, "").toLowerCase();
  const e = (email ?? "").trim().toLowerCase();
  return e ? `${b}|${e}` : "";
}

/** Read cached catalog entries from localStorage. Connection state is never persisted or restored from storage. */
export function readCachedCatalog(): ToolkitItem[] {
  try {
    const value = JSON.parse(localStorage.getItem(CATALOG_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const out: ToolkitItem[] = [];
    for (const v of value) {
      if (typeof v?.slug !== "string" || typeof v?.name !== "string" || seen.has(v.slug)) continue;
      seen.add(v.slug);
      out.push({
        slug: v.slug,
        name: v.name,
        logo: typeof v.logo === "string" && v.logo ? v.logo : undefined,
        isNoAuth: v.isNoAuth === true,
        connected: null,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Update the catalog cache in localStorage only when the catalog entries changed. Never writes connection state. */
export function writeCachedCatalogIfChanged(items: readonly CatalogEntry[]): boolean {
  const seen = new Set<string>();
  const normalized: CatalogEntry[] = [];
  for (const { slug, name, logo, isNoAuth } of items) {
    if (typeof slug !== "string" || typeof name !== "string" || seen.has(slug)) continue;
    seen.add(slug);
    normalized.push({
      slug,
      name,
      ...(logo ? { logo } : {}),
      isNoAuth: isNoAuth === true,
    });
  }
  const nextJson = JSON.stringify(normalized);
  try {
    if (localStorage.getItem(CATALOG_KEY) === nextJson) return false;
    localStorage.setItem(CATALOG_KEY, nextJson);
    return true;
  } catch {
    return false;
  }
}

/** Merge a newly fetched page into existing items, preserving order and updating any duplicate slugs in place. */
export function mergeToolkitPages(existing: readonly ToolkitItem[], incoming: readonly ToolkitItem[]): ToolkitItem[] {
  const indexBySlug = new Map<string, number>();
  const merged = existing.map((item, idx) => {
    indexBySlug.set(item.slug, idx);
    return { ...item };
  });
  for (const item of incoming) {
    const existingIdx = indexBySlug.get(item.slug);
    if (existingIdx !== undefined) {
      merged[existingIdx] = { ...item };
    } else {
      indexBySlug.set(item.slug, merged.length);
      merged.push({ ...item });
    }
  }
  return merged;
}

let activeAccountKey = "";
let activeUserItems: ToolkitItem[] | null = null;

/** Return in-memory toolkits for `key` only if `key` is non-empty and matches the current signed-in user. */
export function getUserCatalog(key: string): ToolkitItem[] | null {
  if (!key || key !== activeAccountKey || !activeUserItems) return null;
  return activeUserItems.map((item) => ({ ...item }));
}

/** Store in-memory connection state for a single signed-in account, discarding any prior user's state. */
export function setUserCatalog(key: string, items: readonly ToolkitItem[]): void {
  if (!key) {
    clearUserCatalogCache();
    return;
  }
  activeAccountKey = key;
  activeUserItems = mergeToolkitPages([], items);
}

/** Patch matching entries in the current account's in-memory catalog without discarding other cached items. */
export function updateUserCatalogItems(key: string, updates: readonly ToolkitItem[]): void {
  if (!key || key !== activeAccountKey || !activeUserItems || !updates.length) return;
  const bySlug = new Map(updates.map((item) => [item.slug, item]));
  activeUserItems = activeUserItems.map((item) => {
    const next = bySlug.get(item.slug);
    return next ? { ...next } : item;
  });
}

/** Update connection status for a single toolkit in the current account's in-memory cache. */
export function setUserCatalogToolkitConnected(key: string, slug: string, connected: boolean): void {
  if (!key || key !== activeAccountKey || !activeUserItems) return;
  activeUserItems = activeUserItems.map((item) => (item.slug === slug ? { ...item, connected } : item));
}

export function clearUserCatalogCache(): void {
  activeAccountKey = "";
  activeUserItems = null;
}
