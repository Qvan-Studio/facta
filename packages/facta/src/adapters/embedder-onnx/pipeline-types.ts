export type FeatureExtractor = (
  texts: string[],
  o: { pooling: "cls"; normalize: true },
) => Promise<{ readonly dims: readonly number[]; readonly data: Float32Array }>;

export type LoadPipeline = (dir: string, o: { dtype: "q8"; threads: number }) => Promise<FeatureExtractor>;
