"""CAD-Coder on Modal: text -> CadQuery (a 7B model trained for it) -> Onshape FeatureScript.

CAD-Coder (https://huggingface.co/gudo7208/CAD-Coder, Apache-2.0, NeurIPS 2025) is
Qwen2.5-7B-Instruct fine-tuned to write CadQuery from a description. It runs here on an L4
GPU that starts on the first request and stops after one idle minute, so it only uses
credits while parts are generated (about 2 GPU-minutes, roughly 3 cents, per request).

Each request samples several answers. Every answer's CadQuery is checked by
scripts/cq_to_fs/guard.py, run with restricted builtins in its own process with a time
limit, and traced into FeatureScript by scripts/benchcad_fs/convert.py, the same converter
the BenchCAD and ai-cad standard parts went through.

    POST /generate {"prompt": "...", "n": 4, "title": "..."}
      -> {"candidates": [{"ok", "featurescript", "cq", "stage", "error", "code"}], "seconds"}
    GET  /health -> {"ok": true}

Password: the FeatureScript checker's FS_SIM_TOKEN (Modal secret "cad-ai-fs-sim"), which
the website already has. Deploy from the repository root:
    npm run cadcoder:deploy
"""
import pathlib

import modal

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
MODEL_ID = "gudo7208/CAD-Coder"
MODEL_DIR = "/models/cad-coder"


def download_weights():
    from huggingface_hub import snapshot_download

    snapshot_download(MODEL_ID, local_dir=MODEL_DIR, allow_patterns=["*.json", "*.safetensors", "*.txt"])


image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("libgl1", "libx11-6", "libxrender1", "libxext6", "libglib2.0-0")
    .pip_install("torch==2.7.1", "transformers==4.53.2", "accelerate==1.8.1", "huggingface_hub==0.33.4",
                 "cadquery==2.8.0", "fastapi[standard]")
    .run_function(download_weights)
    .add_local_file(str(ROOT / "scripts" / "cq_to_fs" / "guard.py"), remote_path="/root/cq/guard.py")
    .add_local_file(str(ROOT / "scripts" / "cq_to_fs" / "cq_to_fs.py"), remote_path="/root/cq/cq_to_fs.py")
    .add_local_file(str(ROOT / "scripts" / "benchcad_fs" / "convert.py"), remote_path="/root/cq/convert.py")
)

app = modal.App("cad-ai-cadcoder")

# The prompt the model was trained with (from the authors' inference example), shortened to
# the parts that ask for the format: reasoning in <think>, code in \boxed{```python```}, result r.
PROMPT = """Please create a CadQuery Python code to generate a model based on the following description. The reasoning process MUST BE enclosed within <think> </think> tags. The final CadQuery code MUST BE put in \\boxed{```python
code
```} with ONLY the executable code inside the box, nothing else.The final model is represented by r.

In the <think> section, simulate the thought process of an engineer converting text descriptions into a CAD model: break the description into parts, plan each part's coordinate system, sketches and extrusions, then plan the CadQuery operations. Sizes are in millimeters. Don't try to use a non-existent `.scale()` method on Workplane objects.
Think step by step, but only keep a minimum draft for each thinking step, with 50 words at most.
description:
"""


def extract_code(text):
    import re

    for pattern in (r"\\boxed\{```python\n(.*?)```\}", r"```python\n(.*?)```"):
        found = re.findall(pattern, text, re.DOTALL)
        if found:
            return found[-1].strip()
    return ""


def to_featurescript(code, title):
    """Runs cq_to_fs.py on the code in its own process (isolated, 60 s limit)."""
    import json
    import subprocess

    if not code:
        return {"ok": False, "stage": "format", "error": "no code block in the answer"}
    if "result" not in code:
        code += "\nresult = r\n"
    try:
        done = subprocess.run(["python", "-I", "/root/cq/cq_to_fs.py"], input=json.dumps({"code": code, "title": title}),
                              capture_output=True, text=True, timeout=60, cwd="/tmp")
    except subprocess.TimeoutExpired:
        return {"ok": False, "stage": "cadquery", "error": "took longer than 60 s"}
    lines = [line for line in done.stdout.splitlines() if line.startswith("{")]
    if not lines:
        return {"ok": False, "stage": "cadquery", "error": (done.stderr or "no output")[-400:]}
    return json.loads(lines[-1])


@app.cls(gpu="L4", image=image, timeout=600, scaledown_window=60, secrets=[modal.Secret.from_name("cad-ai-fs-sim")])
@modal.concurrent(max_inputs=1)
class CadCoder:
    @modal.enter()
    def load(self):
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer

        self.tokenizer = AutoTokenizer.from_pretrained(MODEL_DIR)
        self.model = AutoModelForCausalLM.from_pretrained(MODEL_DIR, torch_dtype=torch.bfloat16, device_map="cuda")

    def sample(self, prompt, n):
        import torch

        text = self.tokenizer.apply_chat_template([{"role": "user", "content": PROMPT + prompt}], tokenize=False,
                                                  add_generation_prompt=True)
        inputs = self.tokenizer([text], return_tensors="pt").to("cuda")
        with torch.no_grad():
            out = self.model.generate(**inputs, max_new_tokens=2048, do_sample=n > 1, temperature=0.7, top_p=0.95,
                                      num_return_sequences=n)
        start = inputs.input_ids.shape[1]
        return [self.tokenizer.decode(row[start:], skip_special_tokens=True) for row in out]

    @modal.asgi_app()
    def web(self):
        import os
        import time

        from fastapi import FastAPI, Header, HTTPException

        api = FastAPI()
        token = os.environ.get("FS_SIM_TOKEN")

        @api.get("/health")
        def health():
            return {"ok": True}

        @api.post("/generate")
        def generate(body: dict, authorization: str = Header(default="")):
            if token and authorization != f"Bearer {token}":
                raise HTTPException(status_code=401, detail="bad token")
            started = time.time()
            prompt = str(body.get("prompt", ""))[:4000]
            title = str(body.get("title") or prompt[:40] or "AI part")
            n = max(1, min(int(body.get("n") or 4), 6))
            candidates = []
            for answer in self.sample(prompt, n):
                code = extract_code(answer)
                result = to_featurescript(code, title)
                result["code"] = code
                result["answerChars"] = len(answer)
                candidates.append(result)
            return {"candidates": candidates, "seconds": round(time.time() - started, 1)}

        return api
