/**
 * Local sentence embeddings with transformers.js (ONNX on the CPU). Loaded lazily, and only by the topics
 * container: the scraper API never imports this file, so the library can never affect it.
 */
export interface Embedder {
  readonly model: string;
  /** Unit-length vectors, one per text, in order. */
  embed(texts: string[]): Promise<number[][]>;
}

export function transformersEmbedder(model: string, cacheDir: string, batch = 64): Embedder {
  let extractor: ((texts: string[], o: { pooling: 'mean'; normalize: boolean }) => Promise<{ tolist(): number[][] }>) | null = null;
  return {
    model,
    async embed(texts) {
      if (!texts.length) return [];
      if (!extractor) {
        const t = await import('@huggingface/transformers');
        t.env.cacheDir = cacheDir;
        t.env.allowLocalModels = false;
        extractor = (await t.pipeline('feature-extraction', model, { dtype: 'q8' })) as unknown as typeof extractor;
      }
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batch) {
        const res = await extractor!(texts.slice(i, i + batch), { pooling: 'mean', normalize: true });
        out.push(...res.tolist());
      }
      return out;
    },
  };
}
