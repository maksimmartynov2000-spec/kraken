#!/usr/bin/env python3
"""Ставит одну и ту же метку версии в index.html (<meta name="app-build" content="ДАТА·ХЭШ">) и в sw.js (const BUILD).

ДАТА — сегодняшняя дата по Бали (UTC+8), ХЭШ — первые 8 знаков SHA-1 всего сайта: index.html, sw.js
(сами метки не учитываются) и файлов из списка FILES в sw.js. Ничего не менялось — метка остаётся прежней,
поэтому повторный запуск ничего не трогает и приложения зря ничего не скачивают.
По совпадению меток sw.js узнаёт, что скачал страницу своей версии.

Запуск:  python3 tools/stamp.py            — поставить метки
         python3 tools/stamp.py --check    — только проверить, что метки свежие (код выхода 1, если нет)
         python3 tools/stamp.py папка      — сайт в другой папке
"""
import hashlib
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

META = re.compile(r'<meta name="app-build" content="([^"]*)">')
SW = re.compile(r"^const BUILD = '([^']*)';$", re.M)
FILES = re.compile(r'^const FILES = \[(.*?)\];$', re.M | re.S)
HEAD_LIMIT = 2048  # метка — в начале файла: приложения с прежним самообновлением скачивают только первые 4 КБ


def one(rx, text, what):
    found = list(rx.finditer(text))
    if len(found) != 1:
        sys.exit(f'Нужна ровно одна {what}, найдено {len(found)}')
    return found[0]


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    root = Path(args[0]) if args else Path(__file__).resolve().parent.parent
    page, sw = root / 'index.html', root / 'sw.js'
    html, js = page.read_text(encoding='utf-8'), sw.read_text(encoding='utf-8')
    m = one(META, html, 'метка <meta name="app-build" content="…"> в index.html')
    k = one(SW, js, "строка const BUILD = '…'; в sw.js")
    if m.start() > HEAD_LIMIT:
        sys.exit(f'index.html: метка должна стоять в начале файла (сразу после <meta charset>), сейчас она на {m.start()}-м символе')

    h = hashlib.sha1()
    h.update((html[:m.start(1)] + html[m.end(1):] + js[:k.start(1)] + js[k.end(1):]).encode('utf-8'))
    for _, name in re.findall(r'''(['"])(.+?)\1''', one(FILES, js, 'строка const FILES = […]; в sw.js').group(1)):
        if name == './':
            continue
        if not (root / name).is_file():
            sys.exit(f'sw.js: в списке FILES есть «{name}», а такого файла нет — новая версия не скачалась бы')
        h.update((root / name).read_bytes())
    digest, old = h.hexdigest()[:8], m.group(1)

    if old.endswith('·' + digest) and k.group(1) == old:
        print(f'метка свежая — {old}')
        return 0
    if '--check' in sys.argv:
        print(f'метка устарела (index.html — {old}, sw.js — {k.group(1)}), запустите python3 tools/stamp.py')
        return 1

    new = datetime.now(timezone(timedelta(hours=8))).strftime('%Y-%m-%d') + '·' + digest
    page.write_text(html[:m.start(1)] + new + html[m.end(1):], encoding='utf-8')
    sw.write_text(js[:k.start(1)] + new + js[k.end(1):], encoding='utf-8')
    print(f'index.html и sw.js: метка {old} → {new}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
