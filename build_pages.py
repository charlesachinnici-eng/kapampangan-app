"""
Build the static GitHub Pages bundle in docs/ so the app can be published
directly via GitHub Pages (Deploy from branch: main -> /docs).
"""

import json
import os
import re
import shutil

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(BASE_DIR, "web")
DATA_DIR = os.path.join(BASE_DIR, "data")
AUDIO_DIR = os.path.join(BASE_DIR, "audio")
DOCS_DIR = os.path.join(BASE_DIR, "docs")

ALLOWED_AUDIO_EXTS = {".mp3", ".wav", ".webm", ".ogg", ".m4a"}


def main():
    if os.path.exists(DOCS_DIR):
        shutil.rmtree(DOCS_DIR)
    os.makedirs(DOCS_DIR, exist_ok=True)

    # 1. Copy frontend files
    for fname in ("index.html", "styles.css", "app.js", "audio.js", "favicon.svg"):
        shutil.copy2(os.path.join(WEB_DIR, fname), os.path.join(DOCS_DIR, fname))

    # 2. Copy JSON datasets
    docs_data = os.path.join(DOCS_DIR, "data")
    os.makedirs(docs_data, exist_ok=True)
    for fname in ("vocabulary.json", "pronunciation_guide.json"):
        shutil.copy2(os.path.join(DATA_DIR, fname), os.path.join(docs_data, fname))

    # 3. Copy any native audio clips & generate manifest.json
    docs_audio = os.path.join(DOCS_DIR, "audio")
    os.makedirs(docs_audio, exist_ok=True)
    manifest = {}
    if os.path.isdir(AUDIO_DIR):
        for fname in sorted(os.listdir(AUDIO_DIR)):
            ext = os.path.splitext(fname)[1].lower()
            if ext not in ALLOWED_AUDIO_EXTS:
                continue
            shutil.copy2(os.path.join(AUDIO_DIR, fname), os.path.join(docs_audio, fname))
            stem = os.path.splitext(fname)[0]
            m_w = re.match(r"^(w\d{4})", stem)
            m_n = re.match(r"^(\d{4})_", stem)
            if m_w:
                manifest[m_w.group(1)] = f"./audio/{fname}"
            elif m_n:
                manifest[f"w{m_n.group(1)}"] = f"./audio/{fname}"

    with open(os.path.join(docs_audio, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    # 4. Prevent GitHub Pages Jekyll processing
    with open(os.path.join(DOCS_DIR, ".nojekyll"), "w", encoding="utf-8") as f:
        f.write("")

    print(f"Built GitHub Pages bundle in {DOCS_DIR} ({len(manifest)} native audio clips included).")


if __name__ == "__main__":
    main()
