"""Compare actual A4 PDFs with saved newspaper previews from check-photo-layout.cjs."""
import sys
from pathlib import Path

import pdfplumber
import pypdfium2 as pdfium
from PIL import Image, ImageDraw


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
    sizes = dict(portrait=(950,1500), group=(2200,680), panorama=(2400,330), small=(130,96), text=None)
    themes = [arg for arg in sys.argv[2:] if arg!='edges'] or ['christmas','soviet-new-year','hogwarts']
    if 'edges' in sys.argv[2:]:
        sizes = dict(short=None,long=None)
    expect_story = {'portrait','panorama','long'}
    for theme in themes:
        sheet = Image.new('RGB',(5*210,2*320),'white')
        labels = ImageDraw.Draw(sheet)
        story_sheet = Image.new('RGB',(4*300,450),'white')
        story_labels = ImageDraw.Draw(story_sheet)
        for col,(case,size) in enumerate(sizes.items()):
            stem = theme+'-'+case
            path = folder/(stem+'.pdf')
            with pdfplumber.open(path) as doc, pdfium.PdfDocument(path) as raster:
                cover_count = story_count = 0
                pages = []
                continued = False
                for idx,page in enumerate(doc.pages):
                    assert abs(page.width-595.28)<.1 and abs(page.height-841.89)<.1
                    for obj in page.chars+page.images:
                        assert obj['x0']>=-.1 and obj['x1']<=page.width+.1 and obj['top']>=-.1 and obj['bottom']<=page.height+.1,(stem,idx,obj)
                    preview = Image.open(folder/(stem+'-'+str(idx+1)+'.jpg')).convert('RGB')
                    printed = raster[idx].render(scale=1.6).to_pil().convert('RGB')
                    pages.append((printed.copy(),preview.copy()))
                    if idx == len(doc.pages)-1:
                        closing = verify_closing(page,stem)
                        if stem=='hogwarts-panorama':
                            assert closing and len(doc.pages)==4 and 'рассказываем истории.' in ' '.join(page.extract_text().split()), stem
                    continued |= 'ПРОДОЛЖЕНИЕ' in page.extract_text()
                    if idx == 0:
                        if theme=='hogwarts':
                            headlines = page.extract_text()
                            assert 'ЕЖЕДНЕВНЫЙ ПРОРОК' in headlines and 'ГЛАВНАЯ ГАЗЕТА ВОЛШЕБНОГО МИРА' in headlines, stem
                            assert any(char['fontname'].endswith('Prophet') for char in page.chars), stem
                        if case in ('short','long'):
                            assert 'рождественская-соколова-воронцова' in page.extract_text().lower(),stem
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
                                cell = (0 if case=='portrait' else 2) + offset
                                story_sheet.paste(image,(cell*300,20))
                                story_labels.text((cell*300+2,3),case+(' PDF',' preview')[offset],fill='black')
                        story_count += count
                assert cover_count==int(size is not None) and story_count==int(case in expect_story),stem
                if theme!='christmas' and case in ('short','small','text'):
                    assert len(doc.pages)==2, stem
                if case=='long':
                    assert continued and len(doc.pages)>=4, stem
                contact_sheet(folder,stem,pages)
        sheet.save(folder/(theme+'-comparison.jpg'),quality=92)
        story_sheet.save(folder/(theme+'-stories.jpg'),quality=92)
        print(theme,'verified',flush=True)


if __name__ == '__main__':
    check(Path(sys.argv[1]))
