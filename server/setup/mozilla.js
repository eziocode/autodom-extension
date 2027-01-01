// What Mozilla's page of the add-on has. This is setup's only request to another server, and it is
// made only when Firefox was chosen.
import { compareExtensionVersions } from "../update-utils.js";
import { FIREFOX_ADDON_MIN } from "./platform.js";

/**
 * Whether the add-on that Mozilla's API describes at `url` is new enough to link: { published,
 * version }. published: true, false, or null when that cannot be told; version: the one on the page,
 * null when there is none or it is not known.
 */
export async function addonPublished(url, timeoutMs = 5000) {
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    const addon = await res.json().catch(() => null);
    // For one that is not public Mozilla answers 401 or 403, and who turned it off.
    if (res.status === 404 || typeof addon?.is_disabled_by_mozilla === "boolean") return { published: false, version: null };
    const version = res.ok ? addon?.current_version?.version : null;
    if (!/^\d+(\.\d+){0,3}$/.test(version)) return { published: null, version: null };
    return { published: compareExtensionVersions(version, FIREFOX_ADDON_MIN) >= 0, version };
  } catch {
    return { published: null, version: null };
  }
}
