"""Generate marked synthetic JPEGs. Test the paid renderer, PDF and saved reader rasters offline."""
import base64
import io
import json
from pathlib import Path
import runpy
import subprocess
import sys
import uuid

import pdfplumber
import pypdfium2 as pdfium
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'app'))
app = runpy.run_path(str(root/'app/start-site.py'))
verify = runpy.run_path(str(root/'ops/verify-photo-layout.py'))
folder = root/'.local-data/responsive-audit'/('print-'+(sys.argv[1] if len(sys.argv)>1 else 'after'))
folder.mkdir(exist_ok=True,parents=True)
sizes = [(1000,1500),(900,1600),(1500,1000),(1600,900),(1100,1100),(3000,350),
         (340,3000),(132,96),(3200,2100),(810,1440)]
keys = ['name','traits','memory','achievement','ritual','wish']


def photo(pair, index):
    w,h = pair
    image = Image.new("RGB",pair,'#3b6973')
    draw = ImageDraw.Draw(image)
    draw.rectangle((0,0,w*.16,h*.16),fill='#ff00ff')
    draw.rectangle((w*.84,h*.84,w,h),fill='#00ffff')
    r = min(pair)*.28
    draw.ellipse((w/2-r,h/2-r,w/2+r,h/2+r),fill='#deb860')
    exif=Image.Exif()
    if pair==sizes[-1]:
        image=image.transpose(Image.Transpose.ROTATE_90)
        exif[274]=6
    f=io.BytesIO()
    image.save(f,'JPEG',quality=95,exif=exif)
    return dict(question=keys[index], jpeg=base64.b64encode(f.getvalue()).decode())


def run(theme,label,dims,long):
    stem=theme+'-'+label
    answers=dict(name='Саша Соколова',occasion='День встречи',sender='Семья',
                 traits='Любит читать книги и редко отвечает на телефон.',wish='Пусть будет время для путешествий!')
    if long or len(dims)>1:
        for i,k in enumerate(keys[1:]):
            answers[k]=(answers.get(k,'')+' Вспоминаем нашу историю '+str(i+1)+'. '+
                        'Утром мы вышли за хлебом и вернулись с картой старого города. '*(18 if long else 1)).strip()
    data=dict(edition=theme,subject='person',occasionType='custom',answers=answers)
    edited=app['local_edition'](data)
    job=dict(html=app['site_templates']()[2].decode(),id=str(uuid.uuid4()),edited=edited,input=data,
             photos=[photo(d,i) for i,d in enumerate(dims)])
    process=subprocess.run(['node',str(root/'app/paid-render.cjs')],input=json.dumps(job).encode(),
                           stdout=subprocess.PIPE,timeout=100,check=True)
    order=json.loads(process.stdout)
    app['validate_snapshot'](order)
    path=folder/(stem+'.pdf')
    path.write_bytes(base64.b64decode(order['pdf']))
    hits=[0]*len(dims)
    sheet=Image.new('RGB',(3*276,398*((len(order['pages'])+2)//3)),'#ddd')
    with pdfplumber.open(path) as pdf, pdfium.PdfDocument(path) as raster:
        assert len(pdf.pages)==len(order['pages']) and not len(pdf.pages)%2
        bodies=[]
        for i,pg in enumerate(pdf.pages):
            reader=Image.open(io.BytesIO(base64.b64decode(order['pages'][i]['jpeg']))).convert('RGB')
            printed=raster[i].render(scale=2).to_pil().convert('RGB')
            bodies.append(verify['compact'](verify['page_body'](pg,(stem,i+1))))
            for im in pg.images:
                if im['stream'].get_filters()[0][0].name!='DCTDecode':
                    continue
                a,b=im['srcsize']
                match=[j for j,(w,h) in enumerate(dims) if abs(a/b*h/w-1)<.01]
                if not match:
                    continue
                j=match[0]
                w,h=dims[j]
                assert abs(im['width']/im['height']*h/w-1)<.005,(stem,i,j,'aspect')
                assert w*72/im['width']>=199.8,(stem,i,j,'low resolution')
                for target in [reader,printed]:
                    for pos,colour in [(.075,(255,0,255)),(.925,(0,255,255))]:
                        rgb=verify['sample'](target,pg,im,pos,pos)
                        assert max(abs(x-y) for x,y in zip(rgb,colour))<70,(stem,i,j,rgb)
                hits[j]+=1
            printed.thumbnail((274,396))
            sheet.paste(printed,(i%3*276,i//3*398))
        sheet.save(folder/(stem+'.jpg'))
        assert hits==[1]*len(dims),(stem,hits)
        verify['verify_content']({**edited,'reader':[p['text'] for p in order['pages']]},bodies,stem)
        print(stem,len(bodies),hits,flush=True)


if __name__=='__main__':
    suites={'mixed':([sizes[i] for i in [9,0,2,4,5,6]],True),
            'square':([sizes[i] for i in [4,7,3,8,1,6]],False),
            'ultra':([sizes[6]],True),'wide':([sizes[5]],False),'small':([sizes[7]],False),
            'no-photo':([],False),'large':([sizes[8]],True)}
    problems=[]
    for theme in ['christmas','soviet-new-year','hogwarts']:
        for name,(dims,long) in suites.items():
            try:
                run(theme,name,dims,long)
            except Exception as exc:
                problems.append((theme,name,str(exc)[:155]))
                print('FAILED',problems[-1],flush=True)
    assert not problems, problems
