import io

p = 'cli.cjs'
BS = chr(92)
LF = chr(10)

with io.open(p, 'r', encoding='utf-8', newline='') as f:
    raw = f.read()

# 修复 Python 写入时变成真实换行的字符串：'<LF>' → '\n'
broken = "console.log('" + LF + "'"
fixed = "console.log('" + BS + "n'"
count = raw.count(broken)
raw = raw.replace(broken, fixed)

broken2 = "console.log('" + LF
fixed2 = "console.log('" + BS + "n"
count2 = raw.count(broken2)
raw = raw.replace(broken2, fixed2)

with io.open(p, 'w', encoding='utf-8', newline='') as f:
    f.write(raw)

print('fixed1:', count, 'fixed2:', count2)
