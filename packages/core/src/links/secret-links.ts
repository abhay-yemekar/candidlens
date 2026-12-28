/**
 * Hides the secret part of a link before a URL reaches a log, an error
 * report or product analytics.
 *
 * Share, candidate report and portal links open without an account: the
 * token in the path is the only credential, so a stored URL is a working
 * key. Password reset and email confirmation links carry theirs in the
 * path or in `?token=`.
 *
 * Free of dependencies: the web app loads it in the browser.
 */

/** Database ids sit in the same place in the recruiter routes and stay readable. */
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\\w-])";

const TOKEN_IN_PATH = new RegExp(
  `((?:/|%2F)(?:share|report|portal|reset-password)(?:/|%2F))(?!${UUID})[\\w-]{20,}`,
  "gi",
);
const TOKEN_IN_QUERY = /((?:[?&]|%3F|%26)token(?:=|%3D))[^&#%\s"']+/gi;

/** `/share/<token>` becomes `/share/[link]`; `?token=<token>` becomes `?token=[link]`. */
export function maskSecretLinks(text: string): string {
  return text.replace(TOKEN_IN_PATH, "$1[link]").replace(TOKEN_IN_QUERY, "$1[link]");
}

/**
 * The same for every string inside a plain object or array. Returns a copy;
 * class instances (dates, errors, live SDK objects) are passed through.
 */
export function maskSecretLinksIn<T>(value: T): T {
  return mask(value, new WeakMap()) as T;
}

function mask(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (typeof value === "string") return maskSecretLinks(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(mask(item, seen));
    return copy;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) copy[key] = mask(item, seen);
  return copy;
}
