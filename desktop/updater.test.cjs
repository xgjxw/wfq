'use strict';

/**
 * 前端热更新的纯 Node 测试（不启动 Electron、不联网）
 *
 *   node desktop/updater.test.cjs
 *
 * 覆盖四件真会出事故的事：
 *  1. 版本戳：有/没有 build.json 都要能读出「哪一版更新」
 *  2. 完整性：zip 的 sha256 对不上必须拒绝，且不能把旧版搞坏
 *  3. 原子替换：跑成功的路径要留下 dist.prev
 *  4. 目录穿越：zip 里带 ../ 的条目必须被丢弃
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

// ── 必须在校验 updater 之前设定：paths.cjs 在 require 时读环境变量 ──
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-updater-test-'));
process.env.WFQ_USER_DATA = path.join(SANDBOX, 'userData');
process.env.WFQ_DATA_DIR = path.join(SANDBOX, 'userData', 'data');

const updater = require('./updater.cjs');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}`);
    console.error(`       ${err.message}`);
    process.exitCode = 1;
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}`);
    console.error(`       ${err.message}`);
    process.exitCode = 1;
  }
}

// ───────────────── 极简 zip 写入（stored，不压缩）─────────────────
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i += 1) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, end]);
}

function writeDist(dir, { version, builtAt, bundle = 'index-AAAA.js' }) {
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    `<!doctype html><html><body><script type="module" src="./assets/${bundle}"></script></body></html>`
  );
  fs.writeFileSync(path.join(dir, 'assets', bundle), `console.log('${version}');`);
  if (version) {
    fs.writeFileSync(
      path.join(dir, 'build.json'),
      JSON.stringify({ version, builtAt, bundle, commit: 'test' }, null, 2)
    );
  }
  return dir;
}

function zipOf(distDir, extra = {}) {
  const entries = {};
  const walk = (rel) => {
    const abs = path.join(distDir, rel);
    for (const item of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${item.name}` : item.name;
      if (item.isDirectory()) walk(childRel);
      else entries[childRel] = fs.readFileSync(path.join(distDir, childRel), 'utf8');
    }
  };
  walk('');
  return Buffer.concat([makeZip({ ...entries, ...extra })]);
}

function sha256(buf) {
  return require('crypto').createHash('sha256').update(buf).digest('hex');
}

// ───────────────────────── 用例 ─────────────────────────
console.log('\n前端热更新 · 单元测试');
console.log(`沙箱 ${SANDBOX}`);

test('readBuildInfo 读 build.json', () => {
  const dir = writeDist(path.join(SANDBOX, 'a'), { version: '0.1.8', builtAt: '2026-10-28T06:00:00.000Z' });
  const info = updater.readBuildInfo(dir);
  assert.equal(info.version, '0.1.8');
  assert.equal(info.bundle, 'index-AAAA.js');
  assert.equal(info.builtAtMs, Date.parse('2026-10-28T06:00:00.000Z'));
});

test('没有 build.json 时退回 index.html 的 mtime', () => {
  const dir = writeDist(path.join(SANDBOX, 'b'), { version: null, builtAt: null });
  const info = updater.readBuildInfo(dir);
  assert.equal(info.version, null);
  assert.ok(info.builtAtMs > 0);
});

test('pickNewest 选 builtAt 更新的那份', () => {
  const older = writeDist(path.join(SANDBOX, 'old'), { version: '0.1.7', builtAt: '2026-10-27T06:00:00.000Z' });
  const newer = writeDist(path.join(SANDBOX, 'new'), { version: '0.1.9', builtAt: '2026-10-28T07:00:00.000Z' });
  assert.equal(updater.pickNewest([older, newer]).version, '0.1.9');
  assert.equal(updater.pickNewest([newer, older]).version, '0.1.9');
  assert.equal(updater.pickNewest([null, older]).version, '0.1.7');
});

test('没有 index.html 的目录不算有效产物', () => {
  const empty = path.join(SANDBOX, 'empty');
  fs.mkdirSync(empty, { recursive: true });
  assert.equal(updater.readBuildInfo(empty), null);
  assert.equal(updater.pickNewest([empty]), null);
});

(async () => {
  // 准备「已安装」环境：随包一份 0.1.0
  const bundled = writeDist(path.join(SANDBOX, 'installed', 'frontend', 'dist'), {
    version: '0.1.0',
    builtAt: '2026-10-20T00:00:00.000Z',
    bundle: 'index-OLD0.js',
  });
  const releaseDir = path.join(SANDBOX, 'releases');
  fs.mkdirSync(releaseDir, { recursive: true });
  const remoteDist = writeDist(path.join(SANDBOX, 'remote-src'), {
    version: '0.1.1',
    builtAt: '2026-10-28T05:00:00.000Z',
    bundle: 'index-NEW1.js',
  });
  const zipBuf = zipOf(remoteDist);
  const zipName = 'frontend-0.1.1.zip';
  fs.writeFileSync(path.join(releaseDir, zipName), zipBuf);
  const manifest = {
    version: '0.1.1',
    builtAt: '2026-10-28T05:00:00.000Z',
    bundle: 'index-NEW1.js',
    zip: { name: zipName, sha256: sha256(zipBuf), size: zipBuf.length },
    notes: '测试用',
  };
  fs.writeFileSync(path.join(releaseDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  updater.writeConfig({ source: releaseDir, autoCheck: true });

  await testAsync('check 能发现远端更新', async () => {
    const r = await updater.check({ bundledDistDir: bundled });
    assert.equal(r.configured, true);
    assert.equal(r.available, true);
    assert.equal(r.local.version, '0.1.0');
    assert.equal(r.remote.version, '0.1.1');
  });

  await testAsync('未配置更新源时明确说明，不报错崩', async () => {
    updater.writeConfig({ source: '' });
    const r = await updater.check({ bundledDistDir: bundled });
    assert.equal(r.configured, false);
    assert.equal(r.available, false);
    assert.match(r.message, /未配置更新源/);
    updater.writeConfig({ source: releaseDir });
  });

  await testAsync('sha256 对不上必须拒绝，且旧版不变', async () => {
    const bad = JSON.parse(JSON.stringify(manifest));
    bad.zip.sha256 = 'deadbeef'.repeat(8);
    fs.writeFileSync(path.join(releaseDir, 'manifest.json'), JSON.stringify(bad, null, 2));
    const r = await updater.apply({ bundledDistDir: bundled });
    assert.equal(r.ok, false);
    assert.match(r.message, /sha256 不一致/);
    assert.equal(updater.hasActiveDist(), false, '失败的更新不应留下 active dist');
    fs.writeFileSync(path.join(releaseDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  });

  await testAsync('正常安装：装到 userData，随包版本不动', async () => {
    const stages = [];
    const r = await updater.apply({ bundledDistDir: bundled, onStage: (s) => stages.push(s) });
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(stages, ['download', 'extract', 'activate']);
    assert.equal(updater.readBuildInfo(updater.ACTIVE_DIST).version, '0.1.1');
    assert.equal(updater.readBuildInfo(bundled).version, '0.1.0');
    assert.ok(fs.existsSync(path.join(updater.ACTIVE_DIST, 'assets', 'index-NEW1.js')));
  });

  await testAsync('pickNewest 之后热更新版本胜出（重启也能用新版）', async () => {
    assert.equal(updater.pickNewest([bundled, updater.ACTIVE_DIST]).version, '0.1.1');
  });

  await testAsync('再装一次 0.1.2 后能回滚到 0.1.1', async () => {
    const d2 = writeDist(path.join(SANDBOX, 'remote-src2'), {
      version: '0.1.2',
      builtAt: '2026-10-28T06:00:00.000Z',
      bundle: 'index-NEW2.js',
    });
    const z2 = zipOf(d2);
    fs.writeFileSync(path.join(releaseDir, 'frontend-0.1.2.zip'), z2);
    fs.writeFileSync(
      path.join(releaseDir, 'manifest.json'),
      JSON.stringify(
        {
          version: '0.1.2',
          builtAt: '2026-10-28T06:00:00.000Z',
          bundle: 'index-NEW2.js',
          zip: { name: 'frontend-0.1.2.zip', sha256: sha256(z2), size: z2.length },
        },
        null,
        2
      )
    );
    const r = await updater.apply({ bundledDistDir: bundled });
    assert.equal(r.ok, true, r.message);
    assert.equal(updater.readBuildInfo(updater.ACTIVE_DIST).version, '0.1.2');

    const back = updater.rollback();
    assert.equal(back.ok, true);
    assert.equal(updater.readBuildInfo(updater.ACTIVE_DIST).version, '0.1.1');
  });

  await testAsync('清单里 bundle 与实际内容不符要拒绝', async () => {
    const d3 = writeDist(path.join(SANDBOX, 'remote-src3'), {
      version: '0.1.3',
      builtAt: '2026-10-28T07:00:00.000Z',
      bundle: 'index-NEW3.js',
    });
    const z3 = zipOf(d3);
    fs.writeFileSync(path.join(releaseDir, 'frontend-0.1.3.zip'), z3);
    fs.writeFileSync(
      path.join(releaseDir, 'manifest.json'),
      JSON.stringify({
        version: '0.1.3',
        builtAt: '2026-10-28T07:00:00.000Z',
        bundle: 'index-LIAR.js',
        zip: { name: 'frontend-0.1.3.zip', sha256: sha256(z3), size: z3.length },
      })
    );
    const r = await updater.apply({ bundledDistDir: bundled });
    assert.equal(r.ok, false);
    assert.match(r.message, /与清单不一致/);
    assert.equal(updater.readBuildInfo(updater.ACTIVE_DIST).version, '0.1.1', '失败后仍应停在 0.1.1');
  });

  await testAsync('zip 里的 ../ 条目直接拒绝解压（防目录穿越）', async () => {
    // yauzl 在 openReadStream 前就会校验 entry 名，非法路径会中止整个解压。
    // 这里锁定这个行为：宁可整包失败，也不能只丢一半文件把 dist 搞成半残。
    const target = path.join(SANDBOX, 'escape-probe.txt');
    const entries = {
      'index.html': '<html>ok</html>',
      'build.json': JSON.stringify({ version: '9.9.9', builtAt: '2026-10-29T00:00:00.000Z' }),
      '../../escape-probe.txt': 'pwned',
    };
    const z = makeZip(entries);
    const dir = path.join(SANDBOX, 'extract-probe');
    const zipPath = path.join(SANDBOX, 'probe.zip');
    fs.writeFileSync(zipPath, z);
    let failed = false;
    try {
      await updater.extractZip(zipPath, dir);
    } catch (err) {
      failed = true;
      assert.match(err.message, /解压失败/);
    }
    assert.equal(failed, true, '带 ../ 的包必须报错');
    assert.equal(fs.existsSync(target), false, '../ 条目不该落地');
  });

  await testAsync('manifest 比本地旧时提示已是最新', async () => {
    fs.writeFileSync(
      path.join(releaseDir, 'manifest.json'),
      JSON.stringify({
        version: '0.0.1',
        builtAt: '2026-10-01T00:00:00.000Z',
        bundle: 'index-OLD0.js',
        zip: { name: 'x.zip', sha256: 'x' },
      })
    );
    const r = await updater.check({ bundledDistDir: updater.ACTIVE_DIST });
    assert.equal(r.available, false);
    assert.match(r.message, /已是最新/);
  });

  console.log(`\n${process.exitCode ? '有失败' : '全部通过'}：${passed} 项`);
  fs.rmSync(SANDBOX, { recursive: true, force: true });
})();
