"""Crossword invariants, no network or disk database."""
from pathlib import Path
import runpy
import sys
import re

app = Path(__file__).resolve().parents[1] / 'app'
sys.path.insert(0, str(app))
api = runpy.run_path(str(app/'start-site.py'))
make, check = api['make_crossword'], api['checked_crossword']


def rows(words):
    return [dict(clue=f'Вопрос {i}', answer=w) for i,w in enumerate(words)]


def reject(fn, data, expected):
    try:
        fn(data)
    except api['RequestError'] as exc:
        assert exc.code == expected, exc.code
    else:
        raise AssertionError('Accepted malformed grid')


words = ['ёлка','снег','ангел','лес','река','весна','море','замок','звезда','кино']
for n in range(3, 11):
    subset = rows(words[:n])
    grid = make(subset)
    assert grid == check(grid) == make(subset) and len(grid) == n
    board = {}
    for row in grid:
        for pos, letter in api['crossword_cells'](row['x'], row['y'], row['down'], row['answer']):
            assert board.setdefault(pos,letter) == letter
    runs = []
    for down in (True,False):
        for i in range(15):
            line = ''.join(board.get((i,j) if down else (j,i),' ') for j in range(15))
            runs.extend(re.findall('[А-Я]{2,}',line))
    assert sorted(runs) == sorted(w.upper().replace('Ё','Е') for w in words[:n])
assert api['crossword_rows'](rows(['Ёл-ка','С не г','море']))[0]['answer']=='ЕЛКА'
reject(make,rows(['ёжик','дом','сыр']),'crossword_layout')
reject(make,rows(['ёлка','ЕЛ-КА','снег']),'crossword_repeat')
reject(make,rows(['лес','мак']),'crossword_count')
reject(make,rows(words+['часы']),'crossword_count')
reject(make,rows(['лес','лук','aбв']),'crossword_answer')
reject(make,rows(['лес','лук','я'*16]),'crossword_answer')
reject(make,[*rows(words[:2]),dict(answer='ответ',clue='ВОПРОС 0?')],'crossword_repeat')
reject(make,[*rows(words[:2]),dict(answer='ответ',clue='<img>')],'crossword_clue')
reject(check,[grid[0],dict(grid[1],x=19),*grid[2:]],'crossword_input')
reject(check,[grid[0],dict(grid[0]),*grid[2:]],'crossword_layout')
print('OK: 3–10 words, normalization, exact runs, deterministic crossings and invalid input')
