// 每天存一份加密货币数据（src/data/crypto.json），网页实时取不到时显示这份，并记下每天的 DVOL、期权成交和未平仓画走势小图。
// 计算逻辑和 Cloudflare Worker 的 /crypto 是同一份代码：直接从 cloudflare/trigger-worker.js 里截出来用，不写两遍。
// 用法：node src/fetch_crypto.mjs
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const w = fs.readFileSync(path.join(here, '..', 'cloudflare', 'trigger-worker.js'), 'utf8');
const a = w.indexOf('// ---- 加密货币'), b = w.indexOf('// 同一个请求几分钟内只真正去取一次');
if (a < 0 || b < a) throw new Error('trigger-worker.js 里找不到加密货币那段代码');
const ua = /const UA = .*;/.exec(w)[0];
const mod = 'data:text/javascript;base64,' + Buffer.from(ua + '\n' + w.slice(a, b) + '\nexport { cryptoAll };').toString('base64');
const { cryptoAll } = await import(mod);

const out = path.join(here, 'data', 'crypto.json');
let old = {};
try { old = JSON.parse(fs.readFileSync(out, 'utf8')); } catch (e) { /* 第一次没有 */ }

const j = await cryptoAll();
if (j.err.length) console.log('部分没取到：', j.err.join('；'));
// 走势记录：每天一笔 [日期, DVOL, 24h 成交（张）, 未平仓（张）, 看跌/看涨成交比]，最多 90 天
const day = j.t.slice(0, 10), H = old.h || {};
for (const k of ['BTC', 'ETH']) {
  const o = j.opt[k];
  if (!o) continue;
  const L = (H[k] || []).filter((x) => x[0] !== day);
  L.push([day, o.dvol, Math.round(o.vc + o.vp), o.oc + o.op, o.vc ? +(o.vp / o.vc).toFixed(2) : null]);
  H[k] = L.slice(-90);
}
// 某一块这次没取到，就沿用上一次的
if (!j.coins.length && old.coins) j.coins = old.coins;
for (const k of ['BTC', 'ETH']) if (!j.opt[k] && old.opt && old.opt[k]) j.opt[k] = old.opt[k];
j.h = H;
fs.writeFileSync(out, JSON.stringify(j));
console.log(`加密货币：${j.coins.length} 个币，BTC 期权 ${(j.opt.BTC || {}).n || 0} 个合约，ETH 期权 ${(j.opt.ETH || {}).n || 0} 个合约，存到 ${out}`);
