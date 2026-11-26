import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../core/config.js";
import { memHome } from "../core/paths.js";

export interface Chunk { id: string; text: string; source: string; score: number }

/** The only contract a vector DB / document search backend must implement. */
export interface KnowledgeProvider {
  readonly name: string;
  search(query: string, k: number): Promise<Chunk[]>;
}
export type ProviderFactory = (cfg: Record<string, any>) => KnowledgeProvider;

/** Built from `vector_db:` in the config. `provider: elasticsearch` is built in; `module: ./my.js` loads your own. */
export async function loadProviders(): Promise<KnowledgeProvider[]> {
  const out: KnowledgeProvider[] = [];
  for (const entry of loadConfig().vector_db ?? []) {
    const spec = entry.module
      ? pathToFileURL(path.resolve(memHome(), String(entry.module))).href
      : new URL(`./${String(entry.provider)}.js`, import.meta.url).href;
    let mod: { create: ProviderFactory };
    try { mod = await import(spec); }
    catch { throw new Error(`vector_db: unknown provider "${entry.provider ?? entry.module}"`); }
    out.push(mod.create(entry));
  }
  return out;
}
