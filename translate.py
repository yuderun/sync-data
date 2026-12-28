import json
import os
import sys
import types

os.environ.setdefault("ARGOS_CHUNK_TYPE", "MINISBD")
sys.modules.setdefault("stanza", types.ModuleType("stanza"))


def load_fn():
    import argostranslate.package as pkg
    import argostranslate.translate as tr

    def find():
        langs = tr.get_installed_languages()
        src = [l for l in langs if l.code == "en"]
        dst = [l for l in langs if l.code == "zh"]
        if src and dst:
            return src[0].get_translation(dst[0])
        return None

    fn = find()
    if fn is None:
        pkg.update_package_index()
        cand = [p for p in pkg.get_available_packages() if p.from_code == "en" and p.to_code == "zh"]
        if not cand:
            raise RuntimeError("model unavailable")
        pkg.install_from_path(cand[0].download())
        fn = find()
    if fn is None:
        raise RuntimeError("model unavailable")
    return fn


def hans(texts):
    from zhconv import convert
    return [convert((t or "").strip(), "zh-cn") for t in texts]


def argos(texts):
    fn = load_fn()
    out = []
    for text in texts:
        text = (text or "").strip()
        out.append(fn.translate(text) if text else "")
    return out


def main():
    data = json.load(sys.stdin)
    texts = data.get("texts") or []
    out = hans(texts) if data.get("mode") == "hans" else argos(texts)
    json.dump({"texts": out}, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
