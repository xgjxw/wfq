import io
import sys

BS = chr(92)
LF = chr(10)

target = sys.argv[1] if len(sys.argv) > 1 else 'cli_render.cjs'

with io.open(target, 'r', encoding='utf-8', newline='') as f:
    data = f.read()

before = data.count("out.join('" + LF + "')")
data = data.replace("out.join('" + LF + "')", "out.join('" + BS + "n')")

# 还有 out.push('  或 console.log(' 里的裸换行
lines = data.split(LF)
out = []
i = 0
merged = 0
while i < len(lines):
    cur = lines[i]
    stripped = cur.rstrip('\r')
    if (stripped.rstrip().endswith("out.push('") or stripped.rstrip().endswith("console.log('")):
        nxt = lines[i + 1] if i + 1 < len(lines) else ''
        if nxt.strip('\r').lstrip().startswith("'"):
            out.append(stripped + BS + 'n' + nxt.strip('\r').lstrip())
            i += 2
            merged += 1
            continue
    out.append(cur)
    i += 1

data = LF.join(out)

with io.open(target, 'w', encoding='utf-8', newline=LF) as f:
    f.write(data)

print('join fixed:', before, '| push merged:', merged)
