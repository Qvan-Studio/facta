# Regenerates bge-base-golden.json; see generatedBy.command in that file. Not run in CI.
import json, sys, torch, transformers
from transformers import AutoTokenizer, AutoModel
REV = "a5beb1e3e68b9ab74eb54cfd186867f64f240e1a"
sentences = [
    "Use pnpm in this repo for installs and builds.",
    "Dates in the UI use the ISO 8601 format.",
    "The staging database is reset every Monday morning.",
]
tok = AutoTokenizer.from_pretrained("BAAI/bge-base-en-v1.5", revision=REV)
model = AutoModel.from_pretrained("BAAI/bge-base-en-v1.5", revision=REV, use_safetensors=True)
model.eval()
enc = tok(sentences, padding=True, truncation=True, return_tensors="pt")
with torch.no_grad():
    out = model(**enc)
    emb = out[0][:, 0]
emb = torch.nn.functional.normalize(emb, p=2, dim=1)
doc = {
    "generatedBy": {
        "model": "BAAI/bge-base-en-v1.5",
        "revision": REV,
        "method": "model card reference snippet: AutoModel fp32, padding=True, truncation=True, model_output[0][:, 0], torch.nn.functional.normalize(p=2, dim=1)",
        "command": "uv run --no-project --python-preference only-managed --python 3.12 --with torch==%s --with transformers==%s python -I packages/facta/test/fixtures/embedder/gen-golden.py packages/facta/test/fixtures/embedder/bge-base-golden.json" % (torch.__version__.split("+")[0], transformers.__version__),
        "python": sys.version.split()[0],
        "torch": torch.__version__,
        "transformers": transformers.__version__,
    },
    "dimensions": 768,
    "items": [{"text": s, "vector": [float(x) for x in v]} for s, v in zip(sentences, emb.tolist())],
}
json.dump(doc, open(sys.argv[1], "w"), indent=None)
print("ok", emb.shape)
