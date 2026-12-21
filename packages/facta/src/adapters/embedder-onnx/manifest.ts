import { join } from "node:path";

export interface ModelFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ModelManifest {
  /** Hub repository, `owner/name`. */
  readonly repo: string;
  /** Full 40-char commit id; never a branch name, so vectors cannot change under a fingerprint. */
  readonly revision: string;
  readonly dtype: "q8";
  readonly pooling: "cls";
  readonly dimensions: 768;
  readonly files: readonly ModelFile[];
}

/**
 * bge-base-en-v1.5, ONNX export with int8 weights. Sizes and SHA-256 are those of the files at
 * this revision. Changing the revision or the dtype changes the fingerprint, so every device
 * re-embeds; that is intended. The CI `embedder` job's cache key hashes this file.
 */
export const BGE_BASE_Q8: ModelManifest = {
  repo: "Xenova/bge-base-en-v1.5",
  revision: "4d6cd88e18e51a5e020c2c305726d76ada9c03cf",
  dtype: "q8",
  pooling: "cls",
  dimensions: 768,
  files: [
    {
      path: "config.json",
      bytes: 717,
      sha256: "d83c21fa7366994560727112ef0a31d8a2ec1c280c2a3e66326fdb877f64c91e",
    },
    {
      path: "tokenizer.json",
      bytes: 711396,
      sha256: "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
    },
    {
      path: "tokenizer_config.json",
      bytes: 366,
      sha256: "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
    },
    {
      path: "special_tokens_map.json",
      bytes: 125,
      sha256: "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3",
    },
    {
      path: "onnx/model_quantized.onnx",
      bytes: 110083337,
      sha256: "c9729cc84cbd0e9fecc759505d2be65916c9fe05222d7ea26c65fcb3382af38d",
    },
  ],
};

const FINGERPRINT_PREFIX = "bge-base-en-v1.5|cls|q8|768|";

export function fingerprintOf(m: ModelManifest): string {
  return FINGERPRINT_PREFIX + m.revision;
}

export function modelDir(modelsDir: string, m: ModelManifest): string {
  return join(modelsDir, m.repo.replace("/", "--"), m.revision);
}

export function modelFileUrl(baseUrl: string, m: ModelManifest, f: ModelFile): string {
  return `${baseUrl}/${m.repo}/resolve/${m.revision}/${f.path}`;
}
