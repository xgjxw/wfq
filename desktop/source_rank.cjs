/**
 * 找货源打分 · 服务层（带主图证据）
 *
 * 为什么单独一层：IPC（界面）和本机 RPC（命令行/自检）必须走**同一条**打分链路。
 * 第一版把「补主图指纹」只写在 IPC handler 里，结果 RPC 直通一次拿到的
 * `imageSim` 永远是 null —— 界面和自检各说各话，正是最容易藏 bug 的那种漂移。
 *
 * 主图证据两部分：
 *   1. imageId（阿里图床文件 id）精确相等 → 同一张图被搬运，强证据
 *   2. dHash 相似度 → 弱证据（实测区分度有限，只用来「差太多就别硬凑」）
 * 解码必须用 Electron 的 canvas（淘宝/京东大量 webp，nativeImage 解不了），
 * 所以这一层只能在主进程里跑；算不出来就退化成纯标题判定，不阻断打分。
 */
'use strict';

const sourcePlan = require('./source_plan.cjs');
const imageHash = require('./image_hash.cjs');
const logger = require('./logger.cjs');

/** 最多给前几条候选算指纹：下载+解码有成本，20 条全算没必要 */
const RANK_IMAGE_LIMIT = 8;

/**
 * 给锚点和候选都贴上主图指纹。
 *
 * ⚠️ 两边都要贴：`grouping.pairDecision` 只有在 **a 和 b 都有 imageHash** 时
 * 才算图相似度。第一版只贴了候选、漏了锚点，结果 imageSim 永远是 null、
 * 档位永远到不了「疑似同款」（2026-10-30 在装好的客户端里查出来的）。
 *
 * @returns {{anchor:object, items:Array, attached:number}}
 */
async function attachImageEvidence(anchor, items, opts = {}) {
  const candidates = items || [];
  const list = [anchor || {}, ...candidates.slice(0, RANK_IMAGE_LIMIT)];
  const withHash = (it) => {
    const rec = hashes.get(String(it.image || it.url || ''));
    return rec && rec.dhash ? { ...it, imageHash: rec.dhash } : it;
  };
  let hashes;
  try {
    const hasher = opts.hasher || imageHash.createCanvasHasher(require('electron').BrowserWindow);
    hashes = await imageHash.ensureHashes(list, { hasher, limit: list.length });
    const prepared = candidates.map(withHash);
    const attached = prepared.filter((x) => x.imageHash).length;
    logger.info('core', 'rank-image', `主图指纹：锚点 ${withHash(anchor || {}).imageHash ? '有' : '无'}，候选 ${attached}/${Math.min(candidates.length, RANK_IMAGE_LIMIT)} 条`, {
      detail: { attached, limit: RANK_IMAGE_LIMIT },
    });
    return { anchor: withHash(anchor || {}), items: prepared, attached };
  } catch (err) {
    logger.warn('core', 'rank-image-skip', `主图指纹没算出来，退回纯标题判定：${err.message}`);
    return { anchor: anchor || {}, items: candidates, attached: 0 };
  }
}

/**
 * 给一个锚点 + 一批候选打分。
 *
 * @param {{platform?:string,itemId?:string,title?:string,price?:number|null,image?:string}} anchor
 * @param {Array} items 候选（core 的 shaped 结构或 CLI 的扁平结构都能吃）
 * @param {{withImages?:boolean}} [opts] withImages=false 时不联网取图
 */
async function rank(anchor, items, opts = {}) {
  const useImages = opts.withImages !== false;
  if (!useImages) return sourcePlan.scoreCandidates(anchor || {}, items || []);
  const prepared = await attachImageEvidence(anchor, items, opts);
  const result = sourcePlan.scoreCandidates(prepared.anchor, prepared.items);
  // 把「有没有算到图证据」带给调用方，界面据此决定显示「缺图证据」还是图相似度
  return { ...result, imageEvidence: prepared.attached > 0 };
}

module.exports = { rank, attachImageEvidence, RANK_IMAGE_LIMIT };
