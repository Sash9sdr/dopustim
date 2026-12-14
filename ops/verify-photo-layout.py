"""Compare saved A4 PDFs with the local demo's text-edit response and reader."""
import json
import sys
from collections import Counter
from pathlib import Path

import pdfplumber
import pypdfium2 as pdfium
from PIL import Image, ImageDraw


def compact(value):
    return ''.join(value.casefold().split())


def page_body(page, label):
    # Inspect the actual jsPDF painting order, not PDFMiner's visual row
    # extraction (which interleaves adjacent columns). Use the baseline to
    # exclude the running title, page number and continuation labels.
    body = []
    glyphs = []
    for c in page.chars:
        y = round(page.height - c['matrix'][5], 2)
        if y >= 780:
            assert abs(y - 805) < .1, (label, 'text in footer', c['text'], y)
        elif y > 54:
            body.append((y, c['text']))
        if not c['text'].strip():
            continue
        # Restrict to the inner ink area; font ascender/descender boxes
        # intersect even for properly separated lines and drop capitals.
        inset = .12 * c['width']
        glyphs.append((c['x0'] + inset, c['x1'] - inset, y - .65*c['size'], y, c['text']))
    text = ''.join(v for _, v in body)
    if compact(text).startswith('продолжение/'):
        text = ''.join(v for y, v in body if y != body[0][0])
    assert compact(text) or any(im['top'] > 54 for im in page.images), (label, 'empty body')

    active = []
    rules = [l for l in page.lines if l['width'] < .05 and l['height'] > 12]
    for glyph in sorted(glyphs):
        x0, x1, top, y, char = glyph
        active = [g for g in active if g[1] > x0+.25]
        for g in active:
            assert min(y, g[3])-max(top, g[2]) < .5, (label, 'overlapping letters', g, glyph)
        active.append(glyph)
        for im in page.images:
            assert not (im['x0']+1 < (x0+x1)/2 < im['x1']-1 and
                        im['top']+1 < (top+y)/2 < im['bottom']-1), (label, 'text over image', char, x0, y)
        for rule in rules:
            assert not (x0 < rule['x0'] < x1 and rule['top'] < (top+y)/2 < rule['bottom']), (
                label, 'text crosses divider', char, x0, y)
    return compact(text)


def verify_content(manifest, bodies, stem):
    # A readingText string alone does not prove that the visible final line
    # was printed. Require full post-edit text independently in both channels.
    reader = [compact(v) for v in manifest['reader']]
    assert len(reader) == len(bodies) and all(reader), (stem, 'reader/PDF page mismatch')
    answers = manifest['answers']
    expected = Counter(compact(value) for value in answers.values() if value)
    for channel, pages in [('PDF', bodies), ('reader', reader)]:
        text = ''.join(pages)
        for field in ('name', 'occasion'):
            assert compact(answers[field]) in pages[0], (stem, channel, 'missing cover field', field)
        for value, n in expected.items():
            if text.count(value) < n:
                fields = [key for key, v in answers.items() if v and compact(v) == value]
                raise AssertionError((stem, channel, 'missing or truncated answer', fields, value[-36:]))
        forecast = manifest['horoscope']
        assert compact(forecast['title']) in pages[-1], (stem, channel, 'missing final horoscope')
        # Name and forecast must appear on the same page in roster order.
        start = text.index(compact(forecast['title']))
        for entry in forecast['entries']:
            name, prediction = compact(entry['name']), compact(entry['text'])
            pos = text.find(name, start)
            end = text.find(prediction, pos) if pos >= 0 else -1
            assert end >= 0 and any(name in p and prediction in p for p in pages), (
                stem, channel, 'missing or split forecast', entry['name'])
            start = end + len(prediction)


def rgb(value, grayscale):
    if not grayscale:
        return value
    y = round(sum(c * w for c, w in zip(value, (.2126, .7152, .0722))))
    return (y, y, y)


def sample(image, page, mark, u, v):
    x = (mark['x0'] + u * mark['width']) / page.width
    y = (mark['top'] + v * mark['height']) / page.height
    return image.getpixel((int(x * image.width), int(y * image.height)))


def verify_photo(page, preview, printed, dimensions, story, grayscale):
    ratio = dimensions[0] / dimensions[1]
    matches = [m for m in page.images if abs(m['width']/m['height']/ratio - 1) < .005]
    for m in matches:
        colors = [(0,255,0),(255,136,0)] if story else [(255,0,255),(0,255,255)]
        for pos, target in zip((.055,.945),colors):
            expected = rgb(target,grayscale)
            for image in (preview,printed):
                actual = sample(image,page,m,pos,pos)
                assert max(abs(a-b) for a,b in zip(expected,actual)) < 34, (dimensions,pos,expected,actual)
        assert dimensions[0]*72/m['width'] >= 199.9, m
    return len(matches)


def verify_closing(page, stem):
    if 'ОБ ЭТОМ ВЫПУСКЕ' not in page.extract_text():
        return False
    assert len(page.images)==1, stem
    art = page.images[0]
    assert art['width'] <= 196.1 and art['top'] > 170 and art['bottom'] < 766, stem
    assert not any(rect['width'] > art['width']*1.5 and rect['height'] >= art['height']*.85
                   and rect['top']>100 for rect in page.rects), stem
    credit = [word for word in page.extract_words() if word['text']=='подготовили']
    assert len(credit)==1 and (credit[0]['x0']>art['x1'] if stem.startswith('christmas-')
                               else credit[0]['x1']<art['x0']), stem
    return True


def contact_sheet(folder, stem, pages):
    for start in range(0,len(pages),4):
        batch = pages[start:start+4]
        sheet = Image.new('RGB',(len(batch)*350,1040),'white')
        labels = ImageDraw.Draw(sheet)
        for col,pair in enumerate(batch):
            for row,image in enumerate(pair):
                image.thumbnail((342,485))
                top = row*520
                labels.text((col*350+4,top+5),f'{stem} | {start+col+1} | '+('PDF','preview')[row],fill='black')
                sheet.paste(image,(col*350+4,top+24))
        sheet.save(folder/f'{stem}-contact-{start+1:02}.jpg',quality=92)


def check(folder):
    suites = json.loads(Path(__file__).with_name('photo-layout-cases.json').read_text(encoding='utf-8'))
    all_sizes = {k: v for cases in suites.values() for k, v in cases.items()}
    slugs = ['christmas', 'soviet-new-year', 'hogwarts']
    args = [v for v in sys.argv[2:] if v not in ('--legacy', 'all')]
    themes = [v if v in slugs else slugs[int(v)] for v in args if v in slugs or v in ('0','1','2')] or slugs
    filters = [v for v in args if v not in slugs and v not in ('0','1','2')]
    if len(filters) > 1:
        raise ValueError('Select one suite (standard/edges/stress/full) or comma-separated cases')
    suite = filters[0] if filters else 'standard'
    sizes = all_sizes if suite == 'full' else suites.get(suite)
    if sizes is None:
        sizes = {k: all_sizes[k] for k in suite.split(',')}
    expect_story = {'portrait','panorama','long'}
    for theme in themes:
        sheet = Image.new('RGB',(len(sizes)*210,2*320),'white')
        labels = ImageDraw.Draw(sheet)
        stories = [case for case in sizes if case in expect_story]
        story_sheet = Image.new('RGB',(max(1,len(stories))*600,450),'white')
        story_labels = ImageDraw.Draw(story_sheet)
        for col,(case,size) in enumerate(sizes.items()):
            stem = theme+'-'+case
            path = folder/(stem+'.pdf')
            with pdfplumber.open(path) as doc, pdfium.PdfDocument(path) as raster:
                assert 2 <= len(doc.pages) <= 24 and not len(doc.pages)%2, (stem, 'page count', len(doc.pages))
                assert len(doc.pages) == len(raster) == len(list(folder.glob(stem+'-[0-9]*.jpg'))), (stem, 'page mismatch')
                bodies = []
                cover_count = story_count = 0
                pages = []
                for idx,page in enumerate(doc.pages):
                    assert abs(page.width-595.28)<.1 and abs(page.height-841.89)<.1
                    for obj in page.chars+page.images:
                        assert obj['x0']>=-.1 and obj['x1']<=page.width+.1 and obj['top']>=-.1 and obj['bottom']<=page.height+.1,(stem,idx+1,'outside A4',obj['x0'],obj['top'])
                    bodies.append(page_body(page, (stem, idx+1)))
                    preview = Image.open(folder/(stem+'-'+str(idx+1)+'.jpg')).convert('RGB')
                    printed = raster[idx].render(scale=1.6).to_pil().convert('RGB')
                    for image in (preview,printed):
                        assert abs(image.width/image.height-page.width/page.height)<.002, (stem,idx+1,'page proportion')
                        inner = image.crop((0,int(.08*image.height),image.width,int(.91*image.height)))
                        assert inner.convert('L').getextrema()[0] < 130, (stem,idx+1,'blank raster')
                    if verify_closing(page,stem):
                        assert idx < len(doc.pages)-1, (stem,'closing after horoscope')
                    if idx == 0:
                        if theme=='hogwarts':
                            headlines = page.extract_text()
                            assert 'ЕЖЕДНЕВНЫЙ ПРОРОК' in headlines and 'ГЛАВНАЯ ГАЗЕТА ВОЛШЕБНОГО МИРА' in headlines, stem
                            assert any(char['fontname'].endswith('Prophet') for char in page.chars), stem
                        if case in ('short','long'):
                            assert 'рождественская-соколова-воронцова' in bodies[0],stem
                        if size:
                            cover_count += verify_photo(page,preview,printed,size,False,theme=='soviet-new-year')
                        for row,image in enumerate((printed,preview)):
                            image = image.copy()
                            image.thumbnail((206,290))
                            sheet.paste(image,(col*210,row*320+20))
                            labels.text((col*210+2,row*320+3),case+(' PDF',' preview')[row],fill='black')
                    elif case in expect_story:
                        count = verify_photo(page,preview,printed,(1700,440),True,theme=='soviet-new-year')
                        if count:
                            assert 'истори' in page.extract_text().lower()
                        if count:
                            for offset,image in enumerate((printed,preview)):
                                image = image.copy()
                                image.thumbnail((294,420))
                                cell = 2*stories.index(case) + offset
                                story_sheet.paste(image,(cell*300,20))
                                story_labels.text((cell*300+2,3),case+(' PDF',' preview')[offset],fill='black')
                        story_count += count
                    for image in (printed,preview):
                        image.thumbnail((342,485))
                    pages.append((printed,preview))
                assert cover_count==int(size is not None) and story_count==int(case in expect_story),stem
                assert any('наближайшиеполгода' in text for text in bodies), (stem,'missing horoscope')
                if case=='long':
                    assert len(doc.pages)>=4, stem
                if '--legacy' not in sys.argv[2:]:
                    verify_content(json.loads(path.with_suffix('.json').read_text(encoding='utf-8')), bodies, stem)
                contact_sheet(folder,stem,pages)
                print(stem, len(doc.pages), 'pages OK', flush=True)
        sheet.save(folder/(theme+'-comparison.jpg'),quality=92)
        if stories:
            story_sheet.save(folder/(theme+'-stories.jpg'),quality=92)
        print(theme,'verified',flush=True)


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('Run without -O: verification needs assertions')
    if '--legacy' in sys.argv[2:]:
        print('Legacy mode: answer and horoscope completeness NOT checked.', flush=True)
    check(Path(sys.argv[1]))
