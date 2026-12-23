"""Generate an offline review copy. No environment changes, server, mail or payment calls."""
import argparse
from hashlib import sha256
from pathlib import Path
import re
import runpy
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))


def review():
    app = runpy.run_path(str(ROOT / "app/start-site.py"))
    pages = app["site_templates"](selling=True)[6]
    draft = app["site_templates"]()[6]
    if "Проект оферты" not in draft["/oferta"].decode():
        raise ValueError("Missing closed storefront notice")
    sections = []
    anchors = set()
    links = set()
    for path, html in pages.items():
        key = path[1:]
        text = html.decode()
        if any(fragment in text for fragment in ("Проект оферты", "Продажи пока не открыты",
                                                   "<!--if-sales", "<!--else-sales", "<!--end-sales")):
            raise ValueError(f"Unresolved sales copy on {path}")
        body = text.split('<main class="legal-paper legal-wrap">')[1].split('</main>')[0]
        body = re.sub(r' id="([^"]+)"', rf' id="{key}-\1"', body)

        def resolve(match):
            url = match[1]
            target, _, anchor = url.partition("#")
            if target == "" or target in pages:
                ref = (target or path)[1:] + ("-" + anchor if anchor else "")
                links.add(ref)
                return f'href="#{ref}"'
            if url.startswith("/"):
                return 'href="https://dopustim-story.ru'+url+'"'
            return match[0]

        body = re.sub(r'href="([^"]+)"', resolve, body)
        anchors.update(re.findall(r' id="([^"]+)"', body))
        anchors.add(key)
        sections.append(f'<article class="legal-paper legal-wrap" id="{key}">{body}'
                        '<a href="#start">К списку документов ↑</a></article>')
    if links - anchors:
        raise ValueError(f"Missing links {links - anchors}")
    head = pages['/oferta'].decode().split('</head>')[0]
    head = re.sub(r"<title>.*?</title>", "<title>Допустим, — документы для проверки</title>", head)
    nav = ''.join(f'<a href="#{key[1:]}">{title}</a>' for key, title in app['LEGAL_TITLES'].items())
    return (head+'<style>@media print{header{display:none}article{break-before:page}}'
            '.legal-header p{margin:0;line-height:1.55}.legal-nav a{text-decoration:underline}</style>'
            '</head><body><header class="legal-header legal-wrap" id="start">'
            '<h1 class="legal-home">Допустим, — документы к открытию продаж</h1>'
            '<p>Предпросмотр для владельца. Эта копия не опубликована. '
            'Разделы ниже показывают условия после открытия продаж. '
            'Для тестовых анкет по-прежнему разрешены только вымышленные материалы.</p>'
            f'<nav class="legal-nav">{nav}</nav></header>'+''.join(sections)+'</body></html>'), pages


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="New directory for an offline preview and exact server copies")
    dest = parser.parse_args().destination
    preview, pages = review()
    dest.mkdir(mode=0o700, parents=True, exist_ok=False)
    (dest / 'index.html').write_text(preview, encoding='utf-8')
    manifest = []
    for path, html in pages.items():
        name = path[1:]+'.html'
        (dest / name).write_bytes(html)
        manifest.append(sha256(html).hexdigest()+'  '+name)
    (dest / 'SHA256SUMS').write_text('\n'.join(manifest)+'\n')
    print("Семь документов для сверки. Конфигурация и продажи не изменены.")
