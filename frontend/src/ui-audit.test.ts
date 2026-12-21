/**
 * 界面一致性自查（减法后仍保留的防回归闸门）
 *
 *   - 不许再手写一堆内联样式的 <button>（统一走 .btn / Btn / MenuButton）
 *   - 同一屏只能有一个主按钮（primary）
 *   - 图标按钮必须有可访问名称
 *   - 行内操作不超过 2 个
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname);
const files = readdirSync(SRC).filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx'));

const read = (f: string) => readFileSync(join(SRC, f), 'utf8');

describe('按钮一致性', () => {
  it('不再有「内联样式超过 6 行」的裸 <button>', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const src = read(f);
      const re = /<button[\s\S]*?style=\{\{([\s\S]*?)\}\}/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const lines = m[1].split('\n').filter((l) => l.trim()).length;
        if (lines > 6) offenders.push(`${f}: ${lines} 行内联样式`);
      }
    }
    expect(offenders, `这些按钮请改用 <Btn>/<IconBtn>/<MenuButton>：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('页头 action 里最多一个 primary（一屏一主按钮）', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const src = read(f);
      const start = src.indexOf('action={');
      if (start < 0) continue;
      const seg = src.slice(start, start + 2400);
      const primaries = (seg.match(/tone="primary"|className="button primary/g) || []).length;
      if (primaries > 1) offenders.push(`${f}: ${primaries} 个主按钮`);
    }
    expect(offenders).toEqual([]);
  });

  it('图标按钮都有可访问名称', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const src = read(f);
      const re = /className=\{?`?"?btn icon[\s\S]{0,400}?<\/button>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const seg = m[0];
        if (!/aria-label|title=/.test(seg)) offenders.push(`${f}: 图标按钮缺 title/aria-label`);
      }
    }
    expect([...new Set(offenders)]).toEqual([]);
  });
});

describe('行内操作收敛', () => {
  it('结果行操作不超过 2 个', () => {
    const offenders: string[] = [];
    for (const f of ['PlatformsPage.tsx']) {
      const src = read(f);
      const idx = src.indexOf('className="row-actions"');
      if (idx < 0) continue;
      const seg = src.slice(idx, idx + 900);
      const btns = (seg.match(/<button|<Btn|<MenuButton|<a /g) || []).length;
      if (btns > 2) offenders.push(`${f}: 行操作 ${btns} 个`);
    }
    expect(offenders).toEqual([]);
  });
});

describe('合规用词', () => {
  it('源码里不出现「零货源」「无货源」', () => {
    const bad = ['零货源', '无货源'];
    const offenders: string[] = [];
    for (const f of [...files, ...readdirSync(SRC).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts'))]) {
      const src = read(f);
      for (const w of bad) {
        if (src.includes(w)) offenders.push(`${f}: ${w}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('减法后页面面', () => {
  it('主导航只留查价和设置', () => {
    const src = read('App.tsx');
    expect(src).toContain("name: '查价'");
    expect(src).toContain("name: '设置'");
    expect(src).not.toContain("name: '今日'");
    expect(src).not.toContain("name: '关注'");
    expect(src).not.toContain("name: '测算'");
    expect(src).not.toContain("name: '大促'");
    expect(src).not.toContain('TodayPage');
    expect(src).not.toContain('WatchPage');
    expect(src).not.toContain('CostingPage');
    expect(src).not.toContain('PromoPage');
    expect(src).not.toContain('ComparePage');
  });
});
