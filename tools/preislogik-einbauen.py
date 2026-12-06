#!/usr/bin/env python3
"""Kopiert supabase/preislogik.js in index.html und die Edge Function
(zwischen /* <preislogik> */ und /* </preislogik> */)."""
import pathlib, re, sys

root = pathlib.Path(__file__).resolve().parent.parent
logik = (root / "supabase/preislogik.js").read_text(encoding="utf-8").strip()
ziele = [root / "index.html", root / "supabase/functions/stl-mail/index.ts"]
muster = re.compile(r"/\* <preislogik> \*/.*?/\* </preislogik> \*/", re.S)

for z in ziele:
    text = z.read_text(encoding="utf-8")
    if not muster.search(text):
        sys.exit(f"Markierung fehlt in {z}")
    neu = muster.sub(lambda m: "/* <preislogik> */\n" + logik + "\n/* </preislogik> */", text)
    z.write_text(neu, encoding="utf-8")
    print("eingebaut:", z.relative_to(root))
