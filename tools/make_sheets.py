#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
把找货实验的每个样本拼成一张对照图：左上是零售锚点，其余是 15 条 1688 候选（带编号）。

为什么要拼图：判「是不是同一件货」只能靠看，逐张打开 320 张图不现实，
拼成 1 样本 1 张图，看图的人（人或者 AI）能一眼比对造型、颜色、配件。

用法：
  python tools/make_sheets.py                # 全部 20 个样本
  python tools/make_sheets.py S01 S02        # 只做指定样本
产物：output/ui/sheets/<样本>.png
"""
import io
import json
import os
import sys
import urllib.request

from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ARM = os.path.join(os.environ.get('APPDATA', ''), 'wangfengqi-desktop', 'data', 'sourcing', 'arm-keyword.json')
OUT_DIR = os.path.join(ROOT, 'output', 'ui', 'sheets')
CACHE = os.path.join(ROOT, '.tmp_imgcache')

CELL = 190          # 单个格子边长
PAD = 10
COLS = 5            # 候选排 5 列
UA = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.1688.com/'}


def fetch(url):
    if not url:
        return None
    key = ''.join(c if c.isalnum() else '_' for c in url)[-100:]
    path = os.path.join(CACHE, key + '.png')
    if os.path.exists(path):
        try:
            return Image.open(path).convert('RGB')
        except Exception:
            pass
    try:
        req = urllib.request.Request(url, headers=UA)
        raw = urllib.request.urlopen(req, timeout=20).read()
        im = Image.open(io.BytesIO(raw)).convert('RGB')
        os.makedirs(CACHE, exist_ok=True)
        im.save(path)
        return im
    except Exception:
        return None


def fit(im, box):
    """等比缩放进 box，白底居中"""
    canvas = Image.new('RGB', (box, box), 'white')
    if im is None:
        d = ImageDraw.Draw(canvas)
        d.text((box // 2 - 12, box // 2 - 6), '无图', fill=(180, 180, 190))
        return canvas
    w, h = im.size
    scale = min(box / w, box / h)
    im2 = im.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
    canvas.paste(im2, ((box - im2.size[0]) // 2, (box - im2.size[1]) // 2))
    return canvas


def font(size=20):
    for p in [r'C:\Windows\Fonts\msyh.ttc', r'C:\Windows\Fonts\msyhbd.ttc', r'C:\Windows\Fonts\simhei.ttf']:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()


def sheet(sid, sample):
    items = sample.get('items') or []
    rows = (len(items) + COLS - 1) // COLS
    width = PAD + 2 * (CELL + PAD) + COLS * (CELL + PAD)
    height = PAD * 2 + 46 + rows * (CELL + PAD + 26) + 20
    img = Image.new('RGB', (width, height), (250, 250, 252))
    d = ImageDraw.Draw(img)
    f_title, f_idx, f_small = font(22), font(20), font(16)

    d.text((PAD, 8), f'{sid} · {sample.get("category","")} · 查询「{sample.get("keyword","")}」', font=f_title, fill=(30, 30, 40))

    # 锚点：左上
    ax = PAD
    ay = 46
    anchor = fit(fetch(sample.get('image')), CELL)
    img.paste(anchor, (ax, ay))
    d.rectangle([ax, ay, ax + CELL, ay + CELL], outline=(125, 107, 245), width=3)
    d.text((ax + 4, ay + 4), '锚点(零售)', font=f_small, fill=(90, 69, 201))
    d.text((ax, ay + CELL + 4), (sample.get('title') or '')[:16], font=f_small, fill=(60, 60, 70))

    # 候选：右侧网格
    gx0 = PAD + CELL + PAD
    for i, it in enumerate(items):
        r, c = divmod(i, COLS)
        x = gx0 + c * (CELL + PAD)
        y = 46 + r * (CELL + PAD + 26)
        img.paste(fit(fetch(it.get('image')), CELL), (x, y))
        d.rectangle([x, y, x + CELL, y + CELL], outline=(226, 226, 236), width=2)
        d.text((x + 5, y + 4), '#%d' % (i + 1), font=f_idx, fill=(200, 40, 60))
        price = it.get('price')
        d.text((x, y + CELL + 4), ('¥%s' % price) if price is not None else '价未知', font=f_small, fill=(160, 60, 40))

    os.makedirs(OUT_DIR, exist_ok=True)
    path = os.path.join(OUT_DIR, f'{sid}.png')
    img.save(path)
    return path


def main():
    data = json.load(open(ARM, encoding='utf-8'))
    want = [a for a in sys.argv[1:] if not a.startswith('-')]
    for sid, sample in sorted(data['samples'].items()):
        if want and sid not in want:
            continue
        p = sheet(sid, sample)
        print(p)


if __name__ == '__main__':
    main()
