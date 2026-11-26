import type { Chunk, ProviderFactory } from "./provider.js";

/**
 * Elasticsearch 9 provider.
 * config: { provider: elasticsearch, url, index, text_field=content, source_field=source,
 *           vector_field=embedding, inference_id?, api_key_env? | user_env + pass_env, timeout_ms=3000 }
 * With inference_id: hybrid search (BM25 + kNN, ES makes the query embedding itself).
 * Without it: BM25 text search only.
 * Self-signed TLS (ECK): run with NODE_EXTRA_CA_CERTS=/path/ca.crt.
 */
export const create: ProviderFactory = (cfg) => {
  const url = String(cfg.url ?? "http://localhost:9200").replace(/\/$/, "");
  const index = String(cfg.index);
  const tf = String(cfg.text_field ?? "content"), sf = String(cfg.source_field ?? "source"), vf = String(cfg.vector_field ?? "embedding");
  const headers: Record<string, string> = { "content-type": "application/json" };
  const env = process.env;
  if (cfg.api_key_env && env[cfg.api_key_env]) headers.authorization = `ApiKey ${env[cfg.api_key_env]}`;
  else if (cfg.user_env && env[cfg.user_env])
    headers.authorization = "Basic " + Buffer.from(`${env[cfg.user_env]}:${env[cfg.pass_env] ?? ""}`).toString("base64");

  const body = (q: string, k: number) => {
    const bm25 = { match: { [tf]: { query: q } } };
    const base = { size: k, _source: [tf, sf] };
    if (!cfg.inference_id) return { ...base, query: bm25 };
    return {
      ...base,
      query: { bool: { should: [bm25], boost: 0.5 } },
      knn: { field: vf, k, num_candidates: Math.max(50, k * 10), boost: 0.5,
        query_vector_builder: { text_embedding: { model_id: cfg.inference_id, model_text: q } } },
    };
  };

  return {
    name: String(cfg.name ?? `es:${index}`),
    async search(q, k): Promise<Chunk[]> {
      const r = await fetch(`${url}/${index}/_search`, {
        method: "POST", headers, body: JSON.stringify(body(q, k)),
        signal: AbortSignal.timeout(Number(cfg.timeout_ms ?? 3000)),
      });
      const j = (await r.json()) as any;
      if (!r.ok) throw new Error(`ES ${r.status}: ${j?.error?.type ?? ""} ${j?.error?.reason ?? ""}`.trim());
      return (j.hits?.hits ?? []).map((h: any) => ({
        id: h._id, text: String(h._source?.[tf] ?? ""), source: `${index}/${h._source?.[sf] ?? h._id}`, score: h._score ?? 0,
      }));
    },
  };
};
