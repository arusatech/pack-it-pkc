/**
 * Import an optional peer at runtime without letting Vite/Rollup/webpack try to
 * resolve it at build time (same trick as `pkc/vector/usearch-index.ts`).
 * Works in Node and with import maps; in a bundled WebView the bare specifier
 * usually won't resolve, so hosts should inject the module instead.
 * Rejects when the module is missing or `new Function` is blocked by CSP.
 */
export function loadOptionalModule<T>(specifier: string): Promise<T> {
  try {
    const load = new Function("id", "return import(id)") as (id: string) => Promise<T>;
    return load(specifier);
  } catch (err) {
    return Promise.reject(err);
  }
}
