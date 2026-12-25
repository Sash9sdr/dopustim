"""Exercise the same offline Node renderer as the sales worker, using fictional data."""
import base64
import json
from pathlib import Path
import runpy
import subprocess
import sys
import uuid

import pdfplumber
import pypdfium2 as pdfium

root = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'app'))
app = runpy.run_path(str(root/'app/start-site.py'))
verify = runpy.run_path(str(root/'ops/verify-photo-layout.py'))
folder = root/'.local-data/responsive-audit/forecast-print'
folder.mkdir(exist_ok=True,parents=True)
people = ['Анна','Борис','Вера','Саша','Саша','Никита','Дарья','Алексей','Лидия','Владимир']
phrases = [
    'Иногда откладывайте любимую книгу, когда звонит телефон. Возможно, именно в этот раз вас ждёт приятная весть, а закладка сбережёт нужную страницу.',
    'Оставьте на полке место для ещё одного трамвая. У этой маленькой линии может появиться остановка, названная в вашу честь.',
    'Возьмите акварель на прогулку. В ближайшие месяцы даже знакомый двор может подарить вам совершенно новый оттенок неба.',
    'Однажды на знакомой улице найдутся такие цвета, будто их приберегли специально для вас. Дома освободится место для новой картины.',
    'На привычной прогулке сверните за угол чуть раньше. Там может найтись дворик, в который захочется привести близких.',
    'Приберегите клубок любимого цвета. Скоро может найтись человек, которому особенно пригодится немного вашего тепла.',
    'Загляните в раздел, мимо которого обычно проходите. Там вас может ждать книга, из-за которой захочется проехать лишнюю остановку.',
    'Покажите кому-нибудь один любимый шаг. Возможно, на следующем празднике с него начнётся общий танец.',
    'Оставьте место у окна для одного неожиданного ростка. Возможно, именно за ним вся семья захочет наблюдать по утрам.',
    'Когда в следующий раз соберётесь варить кофе, приготовьте вторую чашку. Возможно, на пороге окажется отличный собеседник.',
]


def test(theme,count,long):
    label=theme+'-'+str(count)+('-long' if long else '')
    answers=dict(name='Друзья',occasion='Новый год',sender='Редакция',traits='Любит читать книги.',wish='Всего хорошего!')
    data=dict(edition=theme,subject='person',occasionType='custom',answers=answers)
    edited=app['local_edition'](data)
    entries=[]
    for i in range(count):
        name=people[i]
        text=phrases[i]
        if long:
            name+=' '+('Ш'*54)
            text=(text+' '+'Пусть этот момент захочется сохранить в семейном альбоме. '*4)[:229].strip()+'.'
        entries.append(dict(id='p'+str(i+1),name=name,text=text))
    edited['horoscope']['entries']=entries
    job=dict(html=app['site_templates']()[2].decode(),id=str(uuid.uuid4()),edited=edited,input=data,photos=[])
    response=subprocess.run(['node',str(root/'app/paid-render.cjs')],input=json.dumps(job).encode(),
                            stdout=subprocess.PIPE,timeout=100,check=True)
    order=json.loads(response.stdout)
    app['validate_snapshot'](order)
    path=folder/(label+'.pdf')
    path.write_bytes(base64.b64decode(order['pdf']))
    pages=order['pages']
    assert len(pages)%2==0 and pages[-1]['alt']=='Гороскоп'
    start=next(i for i,p in enumerate(pages) if p['alt']=='Гороскоп')
    with pdfplumber.open(path) as pdf, pdfium.PdfDocument(path) as raster:
        assert len(pdf.pages)==len(pages)
        printed,reader=[],[]
        for n in range(start,len(pages)):
            page=pdf.pages[n]
            assert pages[n]['alt']=='Гороскоп'
            assert not page.images and page.curves and len(page.lines)>12
            printed.append(verify['page_body'](page,(label,n)))
            reader.append(verify['compact'](pages[n]['text']))
            for mark in page.chars+page.curves+page.lines+page.rects:
                assert 0<=mark['x0']<=mark['x1']<=page.width+.1 and -.1<=mark['top']<=mark['bottom']<=page.height+.1
            raster[n].render(scale=1.25).to_pil().save(folder/f'{label}-{n-start+1}.png')
        for channel in (printed,reader):
            for body in channel:
                assert any(verify['compact'](entry['text']) in body for entry in entries),label
            joined=''.join(channel)
            pos=0
            for entry in entries:
                name,value=map(verify['compact'],(entry['name'],entry['text']))
                assert any(name in p and value in p for p in channel),(label,name)
                pos=joined.index(value,joined.index(name,pos))+len(value)
        print(label,len(printed),'forecast pages, complete',flush=True)


if __name__=='__main__':
    for count,long in [(1,False),(3,False),(4,False),(10,False),(10,True),(3,True)]:
        for theme in ['christmas','soviet-new-year','hogwarts']:
            test(theme,count,long)
