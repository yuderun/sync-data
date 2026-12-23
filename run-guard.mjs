// 运行守卫：seq 单调性 + 同机并发锁。
//
// seq 回退的真实路径：state.json 损坏/丢失时 readJson 回落空对象，
// 旧逻辑 seq 从 1 重来，前端按 seq 判新旧会把新 feed 当旧包丢弃，
// delta 窗口也错乱。修复：下一 seq 取 state / 已发布 feed-meta /
// 已发布 feed 三者最大值 +1——任一存活即可恢复，不回退。
// 两轮并发（同机）靠 dataDir 锁文件互斥；跨 runner 并发锁文件
// 无效，须靠 workflow concurrency 组（见交付说明），seq 三源取
// 最大只能保证不回退、不能保证不重号。
import { open, readFile, unlink, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

// seq 合法域 [0, 1e7)：与前端/Worker 的 seq 封顶同口径（采集约
// 288/天，1e7 ≈ 95 年）。域外值一律按垃圾丢弃（回 0，让其余
// 来源胜出），绝不封顶成 9999999——那会把毒化/损坏值洗成
// 合法基线，锁死前端单调门。布尔/对象/空串等非数值同样丢弃。
export const SEQ_LIMIT = 1e7;
export function sanitizeSeq(v) {
  const n = typeof v === 'number' ? v
    : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  if (!Number.isFinite(n) || n < 0 || n >= SEQ_LIMIT) return 0;
  return Math.floor(n);
}
export function nextSeq({ stateSeq, metaSeq, feedSeq } = {}) {
  const max = Math.max(sanitizeSeq(stateSeq), sanitizeSeq(metaSeq), sanitizeSeq(feedSeq));
  return Math.min(max + 1, SEQ_LIMIT - 1); // 产出恒 <1e7，前端/Worker 不拒收
}

const LOCK_NAME = '.collect.lock';
const STALE_MS = 30 * 60 * 1000; // 单轮正常 <10 分钟；超 30 分钟视为崩溃残留

// 成功返回 release 函数；已有新鲜锁返回 null（调用方应退出本轮，
// 不与正在跑的一轮抢写同一 dataDir）。陈旧锁自动接管一次。
// 锁文件带随机 token：release 只删 token 与自己一致的锁——本轮
// 若跑过陈旧阈值被下一轮接管，收尾时不得把接管者的锁删掉，
// 否则第三轮会与接管者并发抢写。读不到/对不上 token 一律不删
// （宁可留陈旧锁等接管，不误删他人锁）。
export async function acquireRunLock(dataDir, { now = Date.now(), staleMs = STALE_MS } = {}) {
  const lockPath = join(dataDir, LOCK_NAME);
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = randomUUID();
    let fh = null;
    try {
      fh = await open(lockPath, 'wx');
      await fh.writeFile(JSON.stringify({
        pid: process.pid, started_at: new Date(now).toISOString(), token,
      }));
      await fh.close(); fh = null;
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          const cur = JSON.parse(await readFile(lockPath, 'utf8'));
          if (cur?.token !== token) return; // 已被接管/替换：不是自己的锁，不删
        } catch { return; } // 锁已不存在或内容不可读：不盲删
        await unlink(lockPath).catch(() => {});
      };
    } catch (e) {
      if (fh) { // 写锁内容失败：关句柄并清掉自己刚建的空锁，不留残留
        await fh.close().catch(() => {});
        await unlink(lockPath).catch(() => {});
      }
      if (e.code !== 'EEXIST') throw e;
      let mtime = 0;
      try { mtime = (await stat(lockPath)).mtimeMs; } catch { continue; }
      if (now - mtime <= staleMs) return null;
      await unlink(lockPath).catch(() => {}); // 陈旧残留，接管重试
    }
  }
  return null;
}
export async function readLockInfo(dataDir) {
  try { return JSON.parse(await readFile(join(dataDir, LOCK_NAME), 'utf8')); }
  catch { return null; }
}
