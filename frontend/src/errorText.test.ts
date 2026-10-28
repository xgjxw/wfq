import { describe, expect, it } from 'vitest';
import { errorLine, humanizeError, stripErrorRaw, EMPTY_STATES } from './errorText';

describe('stripErrorRaw', () => {
  it('剥掉 Electron IPC 包装', () => {
    expect(stripErrorRaw(new Error("Error invoking remote method 'searchPlatforms': Error: 需要验证"))).toBe('需要验证');
  });
  it('剥掉多余 Error: 前缀', () => {
    expect(stripErrorRaw('Error: 429 too many requests')).toBe('429 too many requests');
  });
  it('空值不炸', () => {
    expect(stripErrorRaw(null)).toBe('');
    expect(stripErrorRaw(undefined)).toBe('');
  });
});

describe('humanizeError 归类', () => {
  it('验证拦截 → 去验证', () => {
    const f = humanizeError(new Error('Error invoking remote method \'x\': Error: 需要滑块验证'), { platform: '1688' });
    expect(f.kind).toBe('verify');
    expect(f.title).toContain('1688');
    expect(f.action).toBe('去验证');
    expect(f.reason).toBeTruthy();
  });

  it('登录失效 → 去登录', () => {
    const f = humanizeError('登录已失效', { platform: '淘宝' });
    expect(f.kind).toBe('login');
    expect(f.action).toBe('去登录');
  });

  it('配额用完 → 查看配额', () => {
    const f = humanizeError('429 too many requests', { platform: '京东' });
    expect(f.kind).toBe('quota');
    expect(f.action).toBe('查看配额');
  });

  it('已有任务在跑 → 没有动作（等它结束）', () => {
    const f = humanizeError('已有任务在执行中');
    expect(f.kind).toBe('busy');
    expect(f.action).toBe(null);
  });

  it('网络错误 → 重试', () => {
    const f = humanizeError('fetch failed: ECONNRESET', { platform: '1688' });
    expect(f.kind).toBe('network');
    expect(f.action).toBe('重试');
  });

  it('未知错误保留原文，且给得出详情', () => {
    const f = humanizeError(new Error('SomeWeirdThing happened'));
    expect(f.kind).toBe('unknown');
    expect(f.title).toBe('操作没成功');
    expect(f.detail).toContain('SomeWeirdThing');
    expect(f.retryable).toBe(true);
  });

  it('errorLine 输出一行，并带上原因', () => {
    const line = errorLine('429', { platform: '京东' });
    expect(line).toContain('京东');
    expect(line).toContain('（');
  });
});

describe('空状态文案都有原因和下一步', () => {
  it('每条都有 title 与 reason', () => {
    for (const [key, v] of Object.entries(EMPTY_STATES)) {
      expect(v.title, key).toBeTruthy();
      expect(v.reason, key).toBeTruthy();
    }
  });
});
