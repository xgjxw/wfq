import { defineConfig, type Plugin } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** 构建时间：界面上能看到自己加载的是哪一版，避免「改了没生效」的疑惑 */
const BUILD_TIME = (() => {
  const d = new Date();
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
})();

/**
 * 在 dist 里写 build.json —— 前端热更新的版本戳。
 *
 * 没有这个文件，「要不要更新」就只能比文件 mtime 或 bundle 哈希，
 * 既不可靠也没法展示「当前是哪一版」。字段与 desktop/updater.cjs 的读取口径对齐。
 */
function buildStamp(): Plugin {
  return {
    name: 'wfq-build-stamp',
    apply: 'build',
    closeBundle() {
      const root = import.meta.dirname; // Vite 8 的 native config loader 不支持 __dirname
      const outDir = resolve(root, 'dist');
      let version = '0.0.0';
      try {
        version = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version || version;
      } catch {
        /* 忽略 */
      }
      let commit = '';
      try {
        commit = execSync('git rev-parse --short HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] })
          .toString()
          .trim();
      } catch {
        commit = '';
      }
      let bundle = '';
      try {
        const html = readFileSync(resolve(outDir, 'index.html'), 'utf8');
        const m = html.match(/assets\/(index-[A-Za-z0-9_-]+\.js)/);
        bundle = m ? m[1] : '';
      } catch {
        /* 忽略 */
      }
      const stamp = {
        version,
        builtAt: new Date().toISOString(),
        buildTime: BUILD_TIME,
        commit,
        bundle,
      };
      writeFileSync(resolve(outDir, 'build.json'), `${JSON.stringify(stamp, null, 2)}\n`, 'utf8');
    },
  };
}

export default defineConfig({
  base: './',
  define: {
    __BUILD_TIME__: JSON.stringify(BUILD_TIME),
  },
  plugins: [react(), buildStamp()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:19826', changeOrigin: true },
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:19826', changeOrigin: true },
    },
  },
  test: { include: ['src/**/*.test.ts'] },
});
