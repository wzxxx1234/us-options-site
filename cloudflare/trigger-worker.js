// Cloudflare Worker：① 定时通知 GitHub 开始更新网站数据；② 给网页代取实时新闻（带几分钟缓存）。
//
// 两个 Cron 触发（星期几一定要写 MON-FRI，不要写 1-5：Cloudflare 的数字是 1-7 且 1 是周日，1-5 会变成周日到周四，漏掉周五）：
//   50 21 * * MON-FRI  收盘后的完整更新（北京时间周二到周六早上 5:50）  -> mode=auto
//   0 13 * * MON-FRI   盘前更新（美东 8:00 或 9:00，北京时间晚上 21:00）-> mode=pre
// GitHub 访问令牌放在保密变量 GH_TOKEN 里，不写在代码里。
// mode=auto：网站上的数据如果 10 小时内已经更新过，这次就自动跳过。
//
// 新闻入口（只给自己的网站用，别的网站的浏览器读不到）：
//   /news?s=AAPL  雅虎财经这只股票最新的英文新闻标题（缓存 5 分钟）
//   /mkt          新浪财经 7×24 国际快讯（缓存 1 分钟）
//   /crypto       加密货币：CoinGecko 前 20 个币的价格 + Deribit BTC/ETH 期权摘要（缓存 1 分钟）
// 返回格式和网站里每天抓的一样：[[标题, 链接, UTC 时间 "YYYY-MM-DDTHH:MMZ"], ...]
const REPO = 'wzxxx1234/us-options-site';
const WORKFLOW = 'update.yml';
const SITE = 'https://stock.wzxxx123456.top';
const ALLOW = /^(https:\/\/stock\.wzxxx123456\.top|https:\/\/wzxxx1234\.github\.io|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)$/;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';

async function trigger(env, mode) {
  if (!env.GH_TOKEN) throw new Error('没有设置保密变量 GH_TOKEN');
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'us-options-site-trigger',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ref: 'main', inputs: { mode } }),
    });
    if (r.status === 204) { console.log(`已通知 GitHub 开始更新（${mode}）`); return; }
    const t = await r.text();
    console.log(`第 ${i + 1} 次失败：${r.status} ${t.slice(0, 200)}`);
    if ([401, 403, 404, 422].includes(r.status)) break; // 令牌不对、过期或权限不够，重试没用
    await new Promise((res) => setTimeout(res, 5000 * (i + 1)));
  }
  throw new Error('通知 GitHub 失败：令牌可能过期，或权限不对');
}

const dec = (s) => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).trim();
const iso = (d) => { const t = new Date(d); return isNaN(t) ? '' : t.toISOString().slice(0, 16) + 'Z'; };

async function yahooNews(sym) {
  const r = await fetch(`https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(sym)}&region=US&lang=en-US`, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error('雅虎 ' + r.status);
  const x = await r.text(), out = [];
  for (const m of x.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const g = (tag) => { const k = m[1].match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)); return k ? dec(k[1]) : ''; };
    const ti = g('title'), l = g('link');
    if (ti && l.startsWith('https://')) out.push([ti.slice(0, 160), l, iso(g('pubDate'))]);
    if (out.length >= 6) break;
  }
  return out;
}

async function sinaFlash() {
  const r = await fetch('https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=20&zhibo_id=152&tag_id=102&dire=f&dpc=1&type=0',
    { headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn/' } });
  if (!r.ok) throw new Error('新浪 ' + r.status);
  const j = await r.json();
  return ((((j.result || {}).data || {}).feed || {}).list || []).map((x) => [
    String(x.rich_text || '').replace(/<[^>]+>/g, '').trim().slice(0, 160),
    /^https:\/\//.test(x.docurl || '') ? x.docurl : 'https://finance.sina.com.cn/7x24/',
    iso(String(x.create_time || '').replace(' ', 'T') + '+08:00'),   // 新浪给的是北京时间
  ]).filter((x) => x[0]);
}

// ---- 加密货币：CoinGecko 币价 + Deribit 期权（BTC、ETH）。在这里算好摘要，网页只拿几十 KB ----
const STABLE = /^(usdt|usdc|dai|fdusd|usde|usds|tusd|pyusd|usd1|usdd|usdtb|usdf|gho|frax|lusd|susd|eurc|eure|busd|bsc-usd|usdx|rlusd|usdg|usdy|buidl|ousg|usyc|syrupusdc|susde|susds|xaut|paxg)$/;
const WRAP = /wrapped|staked|bridged|liquid staking|restaked|binance-peg|tokenized|ondo us dollar|ether\.fi|lido|jito|coinbase wrapped/i;
const r2 = (x, n = 2) => (x == null || !isFinite(x) ? null : +(+x).toFixed(n));

// 币价备用：CoinPaprika（CoinGecko 对 Cloudflare 的共享 IP 常常限流 429）。没有 7 天走势小图，网页会沿用每日存档里的
async function paprikaCoins() {
  const r = await fetch('https://api.coinpaprika.com/v1/tickers?limit=80', { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!r.ok) throw new Error('CoinPaprika ' + r.status);
  const out = [];
  for (const c of (await r.json()).sort((a, b) => (a.rank || 1e9) - (b.rank || 1e9))) {
    const s = String(c.symbol || '').toLowerCase(), q = (c.quotes || {}).USD || {};
    if (!q.price || /[_.]/.test(s) || STABLE.test(s) || /^usd|usd$/.test(s) || WRAP.test(c.name || '') || /^(w|st|cb|we|ws|r|m)(btc|eth)$|^(steth|wsteth|weeth|reth|cbeth|meth|ezeth|rseth|wbeth|lbtc|solvbtc|jitosol|bnsol|msol)$/.test(s)) continue;
    out.push([s.toUpperCase(), c.name, r2(q.price, q.price >= 1 ? 2 : 6), r2(q.percent_change_24h), r2(q.percent_change_7d),
      Math.round((q.market_cap || 0) / 1e6), Math.round((q.volume_24h || 0) / 1e6), [], r2(q.percent_from_price_ath, 1)]);
    if (out.length >= 20) break;
  }
  return out;
}
// 再不行：币的列表、市值、7 天走势沿用网站上的每日存档，只用交易所行情（币安、OKX，各一次请求）更新现价和 24 小时涨跌
async function exchangeCoins() {
  const base = ((await (await fetch(SITE + '/crypto.json', { cf: { cacheTtl: 300 } })).json()).coins) || [];
  if (!base.length) throw new Error('没有每日存档');
  const px = {};
  try {
    const r = await fetch('https://data-api.binance.vision/api/v3/ticker/24hr?type=MINI', { headers: { 'User-Agent': UA } });
    if (r.ok) for (const x of await r.json()) if (x.symbol.endsWith('USDT') && +x.openPrice > 0) px[x.symbol.slice(0, -4)] = [+x.lastPrice, +x.openPrice];
  } catch (e) { /* 换 OKX */ }
  try {
    const r = await fetch('https://www.okx.com/api/v5/market/tickers?instType=SPOT', { headers: { 'User-Agent': UA } });
    if (r.ok) for (const x of (await r.json()).data || []) { const m = /^([A-Z0-9]+)-USDT$/.exec(x.instId); if (m && !px[m[1]] && +x.open24h > 0) px[m[1]] = [+x.last, +x.open24h]; }
  } catch (e) { /* 都没有就算了 */ }
  let n = 0;
  const out = base.map((c) => {
    const p = px[c[0]];
    if (!p || !c[2] || Math.abs(p[0] / c[2] - 1) > 0.3) return c;      // 和存档差太多多半是同名的冷门交易对，不用
    n++;
    const k = p[0] / c[2];
    return [c[0], c[1], r2(p[0], p[0] >= 1 ? 2 : 6), r2((p[0] / p[1] - 1) * 100), c[4], Math.round(c[5] * k), c[6], c[7], c[8] != null ? r2(((1 + c[8] / 100) * k - 1) * 100, 1) : null];
  });
  if (!n) throw new Error('交易所行情也取不到');
  return out;
}
const coinsAny = () => geckoCoins().catch((e) => paprikaCoins().catch((e2) => exchangeCoins().catch((e3) => { throw new Error([e, e2, e3].map((x) => x.message).join('；')); })));

async function geckoCoins() {
  const r = await fetch('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=60&page=1&sparkline=true&price_change_percentage=24h,7d',
    { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!r.ok) throw new Error('CoinGecko ' + r.status);
  const out = [];
  for (const c of await r.json()) {
    const s = String(c.symbol || '').toLowerCase();
    if (/[_.]/.test(s) || STABLE.test(s) || /^usd|usd$/.test(s) || WRAP.test(c.name || '') || /^(w|st|cb|we|ws|r|m)(btc|eth)$|^(steth|wsteth|weeth|reth|cbeth|meth|ezeth|rseth|wbeth|lbtc|solvbtc|jitosol|bnsol|msol)$/.test(s)) continue;
    const p = (c.sparkline_in_7d || {}).price || [];
    const sp = p.filter((_, i) => i % 3 === 0 || i === p.length - 1).map((x) => r2(x, x >= 100 ? 1 : x >= 1 ? 3 : 6));   // 7 天，3 小时一个点
    out.push([s.toUpperCase(), c.name, c.current_price, r2(c.price_change_percentage_24h_in_currency), r2(c.price_change_percentage_7d_in_currency),
      Math.round((c.market_cap || 0) / 1e6), Math.round((c.total_volume || 0) / 1e6), sp, r2(c.ath_change_percentage, 1)]);
    if (out.length >= 20) break;
  }
  return out;
}

const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
const dbt = async (path) => {
  const r = await fetch('https://www.deribit.com/api/v2/public/' + path, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error('Deribit ' + r.status);
  return (await r.json()).result;
};

async function deribit(cur) {
  const now = Date.now();
  const [book, dvd, idx] = await Promise.all([
    dbt(`get_book_summary_by_currency?currency=${cur}&kind=option`),
    dbt(`get_volatility_index_data?currency=${cur}&start_timestamp=${now - 90 * 864e5}&end_timestamp=${now}&resolution=1D`),
    dbt(`get_index_price?index_name=${cur.toLowerCase()}_usd`),
  ]);
  const S = idx.index_price, ex = {}, all = [];
  for (const b of book) {
    const m = /^[A-Z]+-(\d{1,2})([A-Z]{3})(\d{2})-([\dd.]+)-([CP])$/.exec(b.instrument_name || '');
    if (!m) continue;
    const t = Date.UTC(2000 + +m[3], MON[m[2]], +m[1], 8);      // Deribit 到期交割：UTC 8:00（北京时间 16:00）
    if (t <= now) continue;
    const k = +m[4].replace('d', '.'), cp = m[5];
    const o = { n: b.instrument_name, t, k, cp, oi: b.open_interest || 0, v: b.volume || 0, vu: b.volume_usd || 0, iv: b.mark_iv || 0, mk: (b.mark_price || 0) * S, F: b.underlying_price || S };
    all.push(o); (ex[t] = ex[t] || []).push(o);
  }
  if (!all.length) throw new Error('Deribit 没有返回期权');
  const sum = (L, f) => L.reduce((s, o) => s + f(o), 0);
  const ivAt = (L, K, cp) => { const c = L.filter((o) => o.cp === cp && o.iv > 0); if (!c.length) return null; return c.reduce((a, o) => (Math.abs(o.k - K) < Math.abs(a.k - K) ? o : a)).iv; };
  for (const t of Object.keys(ex)) if (!ex[t].some((o) => o.oi > 0)) delete ex[t];     // 刚挂牌、还没人持仓的到期日不算
  if (!Object.keys(ex).length) throw new Error('Deribit 没有持仓数据');
  const term = Object.keys(ex).map(Number).sort((a, b) => a - b).map((t) => {
    const L = ex[t], F = L[0].F, d = (t - now) / 864e5;
    const ks = [...new Set(L.map((o) => o.k))].sort((a, b) => a - b), atm = ks.reduce((a, k) => (Math.abs(k - F) < Math.abs(a - F) ? k : a), ks[0]);
    const atmIv = ((ivAt(L, atm, 'C') || 0) + (ivAt(L, atm, 'P') || 0)) / ((ivAt(L, atm, 'C') ? 1 : 0) + (ivAt(L, atm, 'P') ? 1 : 0) || 1);
    // 最大痛点：到期价落在哪个行权价，期权买方整体拿到的内在价值最少
    let mp = null, best = Infinity;
    for (const s of ks) { const pain = sum(L, (o) => o.oi * (o.cp === 'C' ? Math.max(s - o.k, 0) : Math.max(o.k - s, 0))); if (pain < best) { best = pain; mp = s; } }
    const cw = L.filter((o) => o.cp === 'C' && o.k >= F).sort((a, b) => b.oi - a.oi)[0], pw = L.filter((o) => o.cp === 'P' && o.k <= F).sort((a, b) => b.oi - a.oi)[0];
    const em = atmIv / 100 * Math.sqrt(d / 365);
    return [new Date(t).toISOString().slice(0, 10), r2(d, 1), r2(atmIv, 1), r2(em * 100, 1), Math.round(S * em), mp,
      cw ? [cw.k, Math.round(cw.oi)] : null, pw ? [pw.k, Math.round(pw.oi)] : null,
      Math.round(sum(L.filter((o) => o.cp === 'C'), (o) => o.oi)), Math.round(sum(L.filter((o) => o.cp === 'P'), (o) => o.oi)),
      Math.round(sum(L, (o) => o.oi) * S / 1e6), r2(F, 0)];
  });
  // 30 天左右那个到期日：价外 10% 的看跌 IV 减看涨 IV（正数 = 市场更怕跌）
  const t30 = Object.keys(ex).map(Number).reduce((a, t) => (Math.abs((t - now) / 864e5 - 30) < Math.abs((a - now) / 864e5 - 30) ? t : a));
  const L30 = ex[t30], F30 = L30[0].F, pi = ivAt(L30, F30 * 0.9, 'P'), ci = ivAt(L30, F30 * 1.1, 'C');
  const C = all.filter((o) => o.cp === 'C'), P = all.filter((o) => o.cp === 'P');
  const row = (o) => [o.n, o.cp, o.k, new Date(o.t).toISOString().slice(0, 10), r2(o.v, 1), Math.round(o.oi), r2(o.iv, 1), Math.round(o.mk), Math.round(o.vu)];
  const top = [...all].sort((a, b) => b.vu - a.vu).slice(0, 10).map(row);
  const unu = all.filter((o) => o.vu >= 3e5 && o.v >= 0.5 * Math.max(o.oi, 1)).sort((a, b) => b.vu - a.vu).slice(0, 8).map(row);   // 成交超过未平仓一半、且成交额 ≥ 30 万美元
  const dv = (dvd.data || []).map((x) => [new Date(x[0]).toISOString().slice(0, 10), x[4]]);
  return {
    S: r2(S, 2), dvol: dv.length ? dv[dv.length - 1][1] : null, dvp: dv.length > 1 ? dv[dv.length - 2][1] : null, dvh: dv.slice(-90),
    vc: r2(sum(C, (o) => o.v), 0), vp: r2(sum(P, (o) => o.v), 0), vu: Math.round(sum(all, (o) => o.vu) / 1e6),
    oc: Math.round(sum(C, (o) => o.oi)), op: Math.round(sum(P, (o) => o.oi)), on: Math.round(sum(all, (o) => o.oi) * S / 1e6),
    sk: pi != null && ci != null ? [new Date(t30).toISOString().slice(0, 10), r2(pi, 1), r2(ci, 1), r2(pi - ci, 1)] : null,
    term, top, unu, n: all.length,
  };
}

async function cryptoAll() {
  const [coins, btc, eth] = await Promise.allSettled([coinsAny(), deribit('BTC'), deribit('ETH')]);
  const ok = (x) => (x.status === 'fulfilled' ? x.value : null);
  if (!ok(coins) && !ok(btc) && !ok(eth)) throw new Error('加密数据都取不到');
  return { t: new Date().toISOString().slice(0, 16) + 'Z', coins: ok(coins) || [], opt: { BTC: ok(btc), ETH: ok(eth) },
    err: [coins, btc, eth].filter((x) => x.status === 'rejected').map((x) => String(x.reason && x.reason.message || x.reason)) };
}

// 同一个请求几分钟内只真正去取一次（Cloudflare 边缘缓存）
async function cached(url, ttl, make, ctx) {
  const cache = caches.default, key = new Request(url);
  const hit = await cache.match(key);
  if (hit) return hit.text();
  const body = JSON.stringify(await make());
  ctx.waitUntil(cache.put(key, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` } })));
  return body;
}

export default {
  // 用开头的时间判断是哪个定时，不要比较整句，改星期写法时不会出错
  async scheduled(event, env) { await trigger(env, /^0 13 /.test(event.cron) ? 'pre' : 'auto'); },
  // 只开放两个只读的新闻入口；不对外开放触发更新，避免被别人乱用
  async fetch(req, env, ctx) {
    const u = new URL(req.url), o = req.headers.get('Origin') || '';
    const h = { 'Access-Control-Allow-Origin': ALLOW.test(o) ? o : SITE, Vary: 'Origin', 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...h, 'Access-Control-Allow-Methods': 'GET' } });
    try {
      if (u.pathname === '/news') {
        const s = (u.searchParams.get('s') || '').toUpperCase().replace('.', '-');
        if (!/^[A-Z][A-Z0-9-]{0,9}$/.test(s)) return new Response('[]', { status: 400, headers: h });
        return new Response(await cached(`https://cache.local/news/${s}`, 300, () => yahooNews(s), ctx), { headers: h });
      }
      if (u.pathname === '/crypto') return new Response(await cached('https://cache.local/crypto', 60, cryptoAll, ctx), { headers: h });
      if (u.pathname === '/mkt') return new Response(await cached('https://cache.local/mkt', 60, sinaFlash, ctx), { headers: h });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 502, headers: h });
    }
    return new Response('ok');
  },
};
