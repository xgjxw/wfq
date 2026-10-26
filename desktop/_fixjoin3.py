import io
import re
import sys

BS = chr(92)
LF = chr(10)

target = sys.argv[1]
with io.open(target, 'r', encoding='utf-8', newline='') as f:
    data = f.read().replace('\r\n', LF)

lines = data.split(LF)
out = []
i = 0
merged = 0
while i < len(lines):
    cur = lines[i]
    s = cur.rstrip()
    if re.search(r"\((')$", s) and i + 1 < len(lines):
        nxt = lines[i + 1].lstrip()
        if nxt.startswith("')"):
            out.append(s[:-2] + "('" + BS + "n" + nxt)
            i += 2
            merged += 1
            continue
    out.append(cur)
    i += 1

with io.open(target, 'w', encoding='utf-8', newline=LF) as f:
    f.write(LF.join(out))

print('merged:', merged)
