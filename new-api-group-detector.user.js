// ==UserScript==
// @name         New API 模型广场 · 分组检测
// @namespace    https://github.com/QuantumNous/new-api
// @license      MIT
// @version      1.5.20
// @description  在 New API / new-api 系列中转站「模型广场」的模型卡片右上角（复制模型名称按钮左侧）加检测按钮：点击列出该模型的所有分组，选中后调用游乐场接口 /pg/chat/completions，用当前登录账号向该分组下的该模型发一句 hi，展示输出 / 报错 / 等待时间 / TPS。
// @author       Airis_
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @connect      lm.ikale.io
// @run-at       document-start
// @noframes
// ==/UserScript==

/* eslint-disable no-console */
(function () {
  'use strict';

  /* =====================================================================
   * 0. 可调参数
   * ===================================================================== */
  const CFG = {
    prompt: 'hi',            // 发送的内容
    timeoutMs: 120000,       // 单次检测超时（毫秒）
    maxTokens: null,         // 填数字则附带 max_tokens
    temperature: null,       // 填数字则附带 temperature
    stream: true,            // 走流式，可统计首字延迟
    pricingTtl: 120000,      // /api/pricing 缓存时长
    groupsTtl: 60000,        // /api/user/self/groups 缓存时长
    markResetMs: 5000,       // 卡片按钮的检测结果颜色保留时长
    rememberGroup: true,     // 记住每个模型上次检测的分组
    pgEndpoint: '',          // 手动指定游乐场接口（默认自动用 /pg/chat/completions）
    splitThink: true,        // 正文里夹带 <think>…</think> 时拆到「推理过程」
    rawLimit: 20000,         // 面板里保留的原始响应字符数上限
    onlyNewApi: true,        // 只在识别为 New API 系站点时才注入按钮（关掉=任何站点都注入）
    onlyPlazaPage: true,     // 只在「模型广场」列表页工作，详情页/设置页等不注入
    plazaPaths: ['/pricing', '/models', '/model-market', '/modelmarket', '/model-list',
                 '/plaza', '/square', '/store', '/model'],   // 各 fork 的路由名不一样
    plazaFallback: true,     // 路由名没认出来、但页面上确实是一堆模型卡片时，照样注入
    forceHosts: [],          // 站点识别不准时，把域名写进来强制启用，例如 ['api.example.com']
    siteTtl: 21600000,       // 站点识别结果的缓存时长（毫秒，默认 6 小时）
    fpProbes: 3,             // 指纹检测：采样格数（与原站一致，凑齐 3 条才算概率）
    fpMaxTokens: 8192,       // 指纹检测：单条请求的 max_tokens（原站同样是 8192）
    fpTimeoutMs: 180000,     // 指纹检测：单条请求的超时（写数字比普通对话慢，给足 3 分钟）
    fpDataBase: '',          // 指纹检测：样本库地址前缀（留空=原站 https://lm.ikale.io/data/）
    debug: false,            // 控制台调试日志
  };

  // 网关开「思考内容转正文」时，会把推理内容裹进 <think> 塞到 content 里
  const THINK_OPEN = ['<think>', ' thinking', '<|begin_of_thought|>'];
  const THINK_CLOSE = ['</think>', '<|end_of_thought|>'];

  // 找 s 结尾处「可能是某个标记的前半截」的长度，避免标记被切断时误输出
  function tailPrefixLen(s, tags) {
    const max = Math.min(s.length, 24);
    for (let n = max; n >= 1; n -= 1) {
      const tail = s.slice(s.length - n);
      for (const t of tags) if (t.length > n && t.indexOf(tail) === 0) return n;
    }
    return 0;
  }

  // 粗略判断「整段输出里又出现了一遍开头」：上游中途换渠道重试时会出现这种拼接。
  // 返回重复开头的位置（找不到返回 -1）
  function concatStart(text) {
    const t = String(text || '');
    if (t.length < 24) return -1;
    const maxLen = Math.min(24, Math.floor(t.length / 2));
    for (let n = maxLen; n >= 10; n -= 1) {
      const head = t.slice(0, n);
      // 「哈哈哈哈…」「........」这种单一字符的重复不算拼接
      if (new Set(head).size < 5) continue;
      const at = t.lastIndexOf(head);
      if (at > 0) return at;
    }
    return -1;
  }

  const LEAK_EN = /(we're asked|we are asked|i'm asked|the user|user language|i should|we should|need to (respond|answer|reply)|respond to|answer (briefly|concisely)|keep it (short|concise|brief)|just greet|offer help|let me (think|respond))/i;
  const LEAK_ZH = /(用户(要求|说|问|想要)|需要(回答|回复|简洁)|应该(回答|回复)|简洁(地)?(回答|回复)|打个招呼|直接(回答|回复))/;
  const LEAK_META = /(\bto\s+"?hi"?|对\s*[「"']?hi)/i;

  // 一段文字像不像「模型的思考过程」被误当成正文发了出来：
  // 典型是第一人称的自问自答（We're asked to respond to "hi". User language is English.
  // Need direct concise. Just greet and offer help.），中文则是「用户要求…需要…简洁…」。
  // 命中时返回一小段用作提示的摘录，否则返回 null。
  function reasoningLeakSnippet(text) {
    const s = String(text || '');
    if (s.length < 24) return null;
    let hits = 0;
    let at = -1;
    [LEAK_EN, LEAK_ZH].forEach((re) => {
      const m = s.match(re);
      if (m) { hits += 1; if (at < 0 || m.index < at) at = m.index; }
    });
    if (LEAK_META.test(s)) hits += 1;
    if (hits < 2) return null;
    const from = Math.max(0, at);
    return s.slice(from, from + 26).replace(/\s+/g, ' ').trim();
  }

  // 相邻两个正文分片之间「没空格、没标点」地直接粘起来（如 "can" + "import"）：
  // 正常的流式切词不会把两个长单词粘成这种长串，多半是上游把两段生成接在了一起。
  function seamSuspect(frames, text) {
    if (!frames || frames.length < 2) return null;
    const total = String(text || '').length;
    let pos = 0;
    for (let i = 0; i < frames.length - 1; i += 1) {
      const a = frames[i];
      const b = frames[i + 1];
      pos += a ? a.length : 0;
      if (!a || !b) continue;
      if (/\s$/.test(a) || /^\s/.test(b)) continue;
      if (!/[A-Za-z]$/.test(a) || !/^[A-Za-z]/.test(b)) continue;
      if (/[.!?。！？;；:：,，]$/.test(a)) continue;
      const joined = ((a.match(/[A-Za-z]+$/) || [''])[0] + (b.match(/^[A-Za-z]+/) || [''])[0]);
      if (joined.length < 9) continue;
      // 只在「开头的短碎片」处怀疑：中途换渠道重试留下的通常是这种很短的半句
      if (total && pos > Math.min(48, total * 0.5)) continue;
      return { at: i, left: a.slice(-18), right: b.slice(0, 18) };
    }
    return null;
  }

  // 游乐场接口：new-api 只注册了 POST /pg/chat/completions。
  // 另一个候选仅在「主接口明确不存在」时才试一次，且不跨检测记忆——
  // 否则一次失败会把之后所有检测都打到不存在的路径上。
  const PG_ENDPOINT = '/pg/chat/completions';
  const PG_ENDPOINT_LEGACY = '/api/playground/chat/completions';

  const log = (...a) => { if (CFG.debug) console.log('[NAD]', ...a); };

  /* =====================================================================
   * 1. 登录凭证
   *    新版 new-api 的 dashboard 鉴权只认 Authorization: Bearer <JWT>，
   *    这个 JWT 只活在内存 store 里、由 axios 拦截器挂到每个 /api/* 请求上，
   *    所以要在 document-start 就把 fetch / XHR 钩住，抓最近一次出现的 JWT。
   *    旧版是 cookie 会话，同源 fetch 自带 cookie，无需额外处理。
   *    抓不到或过期时，再走一次 /api/user/auth/refresh 换新 token。
   * ===================================================================== */
  const cred = { auth: null, userId: null, at: 0, source: '' };
  let lastRefreshAt = 0;
  let refreshInflight = null;

  function isJwtLike(v) {
    if (typeof v !== 'string') return false;
    const t = v.trim().replace(/^Bearer\s+/i, '');
    return /^eyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]{4,}$/.test(t);
  }

  function rememberAuth(raw) {
    if (!isJwtLike(raw)) return;
    const next = 'Bearer ' + raw.trim().replace(/^Bearer\s+/i, '');
    if (cred.auth === next) return;
    cred.auth = next;
    cred.at = Date.now();
    cred.source = 'network';
    log('captured access token');
  }

  function rememberUserHeader(raw) {
    const n = Number(String(raw).trim());
    if (Number.isInteger(n) && n > 0) cred.userId = n;
  }

  function isApiPath(url) {
    try {
      const u = new URL(String(url), location.href);
      if (u.origin !== location.origin) return false;
      return /^\/(api|pg)\//.test(u.pathname);
    } catch (e) {
      return false;
    }
  }

  function readHeaderBag(bag) {
    if (!bag) return;
    try {
      if (typeof bag.forEach === 'function' && !Array.isArray(bag)) {
        bag.forEach((v, k) => {
          const key = String(k).toLowerCase();
          if (key === 'authorization') rememberAuth(v);
          else if (key === 'new-api-user') rememberUserHeader(v);
        });
        return;
      }
      if (Array.isArray(bag)) {
        for (const pair of bag) {
          if (!pair) continue;
          const key = String(pair[0] || '').toLowerCase();
          if (key === 'authorization') rememberAuth(pair[1]);
          else if (key === 'new-api-user') rememberUserHeader(pair[1]);
        }
        return;
      }
      if (typeof bag === 'object') {
        for (const k of Object.keys(bag)) {
          const key = k.toLowerCase();
          if (key === 'authorization') rememberAuth(bag[k]);
          else if (key === 'new-api-user') rememberUserHeader(bag[k]);
        }
      }
    } catch (e) { /* ignore */ }
  }

  function absorbAuthPayload(json) {
    try {
      const d = json && json.data;
      if (d && typeof d.access_token === 'string' && d.access_token) rememberAuth(d.access_token);
      if (d && d.user && d.user.id) rememberUserHeader(d.user.id);
    } catch (e) { /* ignore */ }
  }

  function isRefreshUrl(url) {
    try {
      return new URL(String(url), location.href).pathname.indexOf('/api/user/auth/refresh') >= 0;
    } catch (e) {
      return false;
    }
  }

  (function installNetworkHooks() {
    try {
      const nativeFetch = window.fetch;
      if (typeof nativeFetch === 'function') {
        window.fetch = function (input, init) {
          let url = '';
          try {
            url = typeof input === 'string' ? input : (input && input.url) || '';
            if (isApiPath(url)) {
              if (init && init.headers) readHeaderBag(init.headers);
              if (input && typeof input !== 'string' && input.headers) readHeaderBag(input.headers);
            }
          } catch (e) { /* ignore */ }

          const p = nativeFetch.apply(this, arguments);
          try {
            if (url && isRefreshUrl(url)) {
              p.then((res) => {
                try { res.clone().json().then(absorbAuthPayload).catch(() => {}); } catch (e) { /* ignore */ }
              }).catch(() => {});
            }
          } catch (e) { /* ignore */ }
          return p;
        };
      }
    } catch (e) { /* ignore */ }

    try {
      const XHR = window.XMLHttpRequest;
      if (XHR && XHR.prototype) {
        const origOpen = XHR.prototype.open;
        const origSet = XHR.prototype.setRequestHeader;
        const origSend = XHR.prototype.send;
        XHR.prototype.open = function (method, url) {
          try { this.__nadUrl = url; } catch (e) { /* ignore */ }
          return origOpen.apply(this, arguments);
        };
        XHR.prototype.setRequestHeader = function (name, value) {
          try {
            if (isApiPath(this.__nadUrl || '')) readHeaderBag([[name, value]]);
          } catch (e) { /* ignore */ }
          return origSet.apply(this, arguments);
        };
        XHR.prototype.send = function () {
          try {
            if (this.__nadUrl && isRefreshUrl(this.__nadUrl)) {
              this.addEventListener('load', () => {
                try {
                  if (this.responseType === '' || this.responseType === 'text') absorbAuthPayload(JSON.parse(this.responseText));
                  else if (this.responseType === 'json') absorbAuthPayload(this.response);
                } catch (e) { /* ignore */ }
              });
            }
          } catch (e) { /* ignore */ }
          return origSend.apply(this, arguments);
        };
      }
    } catch (e) { /* ignore */ }
  })();

  function scanStorageForCredentials() {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
      for (const k of keys) {
        if (!k) continue;
        const raw = localStorage.getItem(k);
        if (!raw || raw.length > 20000) continue;
        if (/token|auth|access/i.test(k) && isJwtLike(raw)) {
          if (!cred.auth) { rememberAuth(raw); cred.source = 'localStorage:' + k; }
          continue;
        }
        if (raw.trim().charAt(0) === '{' && /"authorization"/i.test(raw)) {
          try {
            const obj = JSON.parse(raw);
            const v = obj && (obj.authorization || obj.Authorization);
            if (v) rememberAuth(v);
          } catch (e) { /* ignore */ }
        }
      }
      const userRaw = localStorage.getItem('user');
      if (userRaw) {
        const u = JSON.parse(userRaw);
        if (u && u.id) cred.userId = Number(u.id) || cred.userId;
      }
    } catch (e) { /* ignore */ }
  }

  function hasSessionCookie() {
    try {
      return /(?:^|;\s*)new_api_has_session=/.test(document.cookie);
    } catch (e) {
      return false;
    }
  }

  // 没有可用 token（或它过期了）时，用 HttpOnly 的 refresh cookie 换一个新的。
  // 只在明确失败（401）后调用，避免和页面自身的 auth 轮换打架。
  function refreshAccessToken() {
    if (refreshInflight) return refreshInflight;
    if (Date.now() - lastRefreshAt < 8000) return Promise.resolve(null);
    if (!hasSessionCookie() && !cred.auth) return Promise.resolve(null);
    refreshInflight = (async () => {
      try {
        const res = await fetch('/api/user/auth/refresh', {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
        });
        if (!res.ok) return null;
        const json = await res.json().catch(() => null);
        absorbAuthPayload(json);
        return cred.auth;
      } catch (e) {
        return null;
      } finally {
        lastRefreshAt = Date.now();
        refreshInflight = null;
      }
    })();
    return refreshInflight;
  }

  /* =====================================================================
   * 2. 工具
   * ===================================================================== */
  const now = () => (performance && performance.now ? performance.now() : Date.now());

  function fmtSeconds(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    return (ms / 1000).toFixed(2) + 's';
  }

  // TPS 的分母：**只算「首字之后 → 输出完毕」**，把等首字的排队时间剔掉
  // （用户要求：不把等待首字的时间算进 tps）。
  //   - 流式且有服务端 ttft：分母 = 总耗时 - ttft
  //   - 非流式一次性返回、或网关把整条流缓冲后一口气吐完（输出窗口≈0）：
  //     没有「首字时刻」可用，退回整段耗时，否则算出来不是 0 就是几万
  //   - 窗口短于 200ms 时也算不准，调用方据此决定要不要显示
  function tpsMs(totalMs, ttftMs, streamed) {
    const total = Number(totalMs);
    if (!Number.isFinite(total) || total <= 0) return 0;
    if (streamed === false) return total;
    const ttft = ttftMs == null ? null : Number(ttftMs);
    if (ttft == null || !Number.isFinite(ttft) || ttft < 0) return total;
    const win = Math.max(0, total - ttft);
    return win >= 200 ? win : total;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function textOf(node) {
    return node ? (node.textContent || '').trim() : '';
  }

  function numOrNull(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  /* =====================================================================
   * 2.5 站点识别：只在 New API 系站点里注入
   * =====================================================================
   * 脚本用 @match 通配装到所有站点上（中转站域名不固定，没法预先枚举），
   * 但注入前必须先确认「这个站确实是 New API 系」。依据（任一成立即可）：
   *   ① 同源 GET /api/status 的响应头带 X-New-Api-Version
   *      —— new-api 在 main.go 里全站挂了 middleware.Version()，任何路由都会带这个头；
   *   ② /api/status 返回 JSON，含 quota_per_unit + （system_name / server_address / version）；
   *   ③ 兜底：/api/pricing 返回 JSON，含 usable_group / group_ratio，且 data 里是 model_name 列表。
   * 结果按域名缓存，避免每次刷新都探测；负结果缓存短一些，站点改版后也能很快恢复。
   */
  const SITE_KEY = 'nad:site:v2';          // v1 的负结果一律作废：老版本会把站点锁死 30 分钟
  const FORCE_KEY = 'nad:force:v1';        // 用户手动「强制启用」过的域名
  const NEG_TTL = 45 * 1000;               // 负结果只记 45 秒，站点改版/网络抖动后能自己恢复
  const RETRY_GAP = 15 * 1000;             // 判负之后最少隔这么久再探一次
  const site = { ok: false, checked: false, why: '', probing: null, nextProbeAt: 0 };

  function forcedHosts() {
    const out = [];
    for (const h of (CFG.forceHosts || [])) out.push(String(h || '').trim().toLowerCase());
    try {
      const arr = JSON.parse(localStorage.getItem(FORCE_KEY) || '[]');
      if (Array.isArray(arr)) for (const h of arr) out.push(String(h || '').trim().toLowerCase());
    } catch (e) { /* ignore */ }
    return out;
  }

  function hostForced() {
    const host = String(location.hostname || '').toLowerCase();
    for (const s of forcedHosts()) {
      if (s && (host === s || host.endsWith('.' + s))) return true;
    }
    return false;
  }

  function forceHere() {
    try {
      const arr = JSON.parse(localStorage.getItem(FORCE_KEY) || '[]');
      const list = Array.isArray(arr) ? arr : [];
      const host = String(location.hostname || '').toLowerCase();
      if (host && list.indexOf(host) < 0) list.push(host);
      localStorage.setItem(FORCE_KEY, JSON.stringify(list));
    } catch (e) { /* ignore */ }
  }

  function readSiteCache() {
    try {
      const obj = JSON.parse(localStorage.getItem(SITE_KEY) || '{}');
      const rec = obj && obj[location.hostname];
      if (!rec) return null;
      const ttl = rec.ok ? CFG.siteTtl : Math.min(CFG.siteTtl, NEG_TTL);
      if (Date.now() - Number(rec.at || 0) > ttl) return null;
      return rec;
    } catch (e) {
      return null;
    }
  }

  function writeSiteCache(ok, why) {
    try {
      const obj = JSON.parse(localStorage.getItem(SITE_KEY) || '{}');
      obj[location.hostname] = { ok: !!ok, at: Date.now(), why: String(why || '') };
      localStorage.setItem(SITE_KEY, JSON.stringify(obj));
    } catch (e) { /* ignore */ }
  }

  function isStatusPayload(json) {
    if (!json || typeof json !== 'object') return false;
    const d = json.data && typeof json.data === 'object' ? json.data : json;
    if (d.quota_per_unit == null) return false;
    return ['system_name', 'server_address', 'version', 'enable_drawing']
      .some((k) => d[k] !== undefined);
  }

  function isPricingPayload(json) {
    if (!json || typeof json !== 'object') return false;
    const d = json.data;
    if (!Array.isArray(d) || !d.length) return false;
    if (!d.some((it) => it && typeof it.model_name === 'string')) return false;
    if (json.usable_group || json.group_ratio || json.supported_endpoint) return true;
    // 有的中转站把外壳字段裁掉了（或者走的是精简版/反代过的接口），但模型条目里
    // 仍带着 new-api 自己的字段名——这些不是通用约定，出现基本就是这个后端。
    return d.some((it) => it && typeof it === 'object' && (
      it.enable_groups !== undefined || it.quota_type !== undefined ||
      it.model_ratio !== undefined || it.completion_ratio !== undefined ||
      it.supported_endpoint_types !== undefined));
  }

  async function probeJson(path, timeoutMs) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => { if (ctrl) { try { ctrl.abort(); } catch (e) { /* ignore */ } } }, timeoutMs || 6000);
    try {
      const res = await fetch(path, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: ctrl ? ctrl.signal : undefined,
      });
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      const ver = res.headers.get('x-new-api-version');
      if (ctype.indexOf('text/html') >= 0) return { res, ver, json: null };
      const raw = await res.text();
      let json = null;
      try { json = raw ? JSON.parse(raw) : null; } catch (e) { /* not json */ }
      return { res, ver, json };
    } catch (e) {
      return { res: null, ver: null, json: null, err: e };
    } finally {
      clearTimeout(timer);
    }
  }

  // 页面上是否出现了「像模型广场」的东西——只用来决定「要不要发探测请求」。
  // 判据是 new-api 卡片上的「复制模型名称」按钮（中/繁/英三套文案）。
  // 普通站点不会有这种按钮，所以那里一个请求都不会发。
  function copyishButtons() {
    const out = [];
    const btns = document.querySelectorAll('button, [role="button"]');
    for (const b of btns) {
      const label = (b.getAttribute('aria-label') || '') + ' ' +
        (b.getAttribute('title') || '') + ' ' + (b.getAttribute('data-tip') || '');
      if (/复制模型|複製模型|copy model/i.test(label)) out.push(b);
    }
    return out;
  }

  // Semi Design 版 new-api 前端（如 new.xinjianya.top/pricing）：卡片是 semi-ui 的
  // .semi-card，模型名在 h3 上，右上角那排控件里的复制按钮是 size-small +
  // semi-button-with-icon-only 的描边按钮，里面只有一个 lucide-copy 图标，
  // **既没有 aria-label 也没有 title**，所以按文案/图标的旧判据全都落空。
  function semiModelCards() {
    const out = [];
    let cards;
    try {
      cards = document.querySelectorAll('[class~="semi-card"]');
    } catch (e) {
      return out;
    }
    for (const c of cards) {
      if (!c.querySelector) continue;
      const head = c.querySelector('h3');
      if (!head) continue;
      // 顶部那张「全部供应商」封面卡也有标题，但它不是模型（名字过不了 modelNameFromText）
      const name = modelNameFromText(textOf(head));
      if (!name) continue;
      // 必须真有右上角那排控件里的复制按钮，避免给普通 semi 卡片乱插
      if (!c.querySelector('svg.lucide-copy, svg[class*="copy"], .semi-button-with-icon-only')) continue;
      out.push(c);
    }
    return out;
  }

  /* 第三种卡片皮肤（cdn.sta1n.cn 等）：模型卡**根本没有复制按钮**。
   * 卡片是 `<div class="bg-card group relative row-span-4 grid ...">`，
   * 标题是 `h3[title="[次][抗截断]gemini-3.6-flash"]`，右上角只有一个「详情」按钮，
   * 卡片下面挂着价格 / 成功率 / t/s 这些广场专有的统计。
   *
   * 以前只认「复制模型名称」按钮和 `.semi-card` / `[data-slot="card"]`，这类卡片
   * 三条路全落空 → hasCandidateCards() 恒 false → confirmSite() 在发探测请求之前
   * 就以 no-candidate 退出 → 整站一颗按钮都没有，连兜底胶囊都不出现。
   *
   * 判据：标题能读出模型名 + 卡片里只有一个这样的标题 + 卡内带广场统计信号。
   * 「只有一个」这条挡掉整页骨架 / 模型列表容器；统计信号挡掉普通站点的文章卡片。 */
  const CARD_SIGNAL = /成功率|请求|按次|按量|倍率|配额|缓存命中|tokens?\s*\/\s*s|\bt\/s\b|[$¥€]\s*\d|免费/i;

  function modelNameIn(el) {
    if (!el) return '';
    const t = (el.getAttribute('title') || '').trim();
    if (t) return modelNameFromText(t);
    // 没有 title 时才读文本。标题里若带品牌图标（<svg><title>Gemini</title></svg>），
    // textContent 会把品牌名拼进模型名（"Geminigemini-3.6-flash"），那种情况才克隆一遍剔除图标。
    let txt = (el.textContent || '').trim();
    if (el.querySelector && el.querySelector('svg, img')) txt = ownText(el);
    return modelNameFromText(txt);
  }

  // 卡片里能读出模型名的标题有几个（>1 说明这是列表容器，不是一张卡）
  function modelHeadingCount(card) {
    let heads;
    try {
      heads = card.querySelectorAll('h1, h2, h3, h4, h5, [data-slot="card-title"]');
    } catch (e) { return 0; }
    let n = 0;
    for (const h of heads) if (modelNameIn(h)) n += 1;
    return n;
  }

  /* 广场专有的统计信号。要求至少命中两条：
   * 单条「请求」「免费」在普通页面上太常见，两条同时出现且挂在一张「只有一个模型名
   * 标题」的卡片上，才基本可以断定这是模型广场的卡片。 */
  function hasPricingSignal(card) {
    let hits = 0;
    if (card.querySelector('[data-slot="status-badge"]')) hits += 1;
    const t = textOf(card);
    if (t) {
      const seen = [];
      const re = new RegExp(CARD_SIGNAL.source, 'gi');
      let m;
      while ((m = re.exec(t)) !== null) {
        const k = m[0].toLowerCase().replace(/\s+/g, '');
        if (seen.indexOf(k) < 0) { seen.push(k); hits += 1; }
        if (hits >= 2) return true;
      }
    }
    // 有些站把「成功率 99.5%」只放在 title 属性里（cdn.sta1n.cn 就是）
    let titled;
    try { titled = card.querySelectorAll('[title]'); } catch (e) { titled = []; }
    let guard = 0;
    for (const el of titled) {
      if (guard > 40) break;
      guard += 1;
      if (CARD_SIGNAL.test(el.getAttribute('title') || '')) hits += 1;
      if (hits >= 2) return true;
    }
    return false;
  }

  /* 从标题往上找「整张卡」。
   * 不能「碰到第一个够大的就用」：卡片头部那一行本身就可能超过 80px（大图标 / 两行标题），
   * 那时会把头部当成卡片，价格统计不在里面，hasPricingSignal 判负，整张卡就漏掉了。
   * 所以一路往上，**记住最外层**那个仍然「只有一个模型名标题 + 带广场统计」的容器；
   * 一旦某个祖先里出现第二个模型名标题（说明已经走到列表容器了），立刻停。 */
  function cardOfHeading(head) {
    let best = null;
    let n = head;
    for (let d = 0; d < 8 && n && n !== document.body && n !== document.documentElement; d += 1) {
      const count = modelHeadingCount(n);
      if (count > 1) break;               // 列表容器，往回退
      if (count === 1) {
        let r = null;
        try { r = n.getBoundingClientRect(); } catch (e) { r = null; }
        if (r && r.width >= 160 && r.height >= 60 &&
            n.querySelector('button, [role="button"]') && hasPricingSignal(n)) best = n;
      }
      n = n.parentElement;
    }
    return best;
  }

  function pricingLikeCards(includeInjected) {
    const out = [];
    let heads;
    try {
      heads = document.querySelectorAll('h3[title], [data-slot="card-title"], h3, h4');
    } catch (e) { return out; }
    const cap = Math.min(heads.length, 600);
    for (let i = 0; i < cap; i += 1) {
      const head = heads[i];
      if (!modelNameIn(head)) continue;
      const card = cardOfHeading(head);
      if (!card || out.indexOf(card) >= 0) continue;
      // 注入时跳过已有按钮的卡；判定「页面上有没有候选卡片」时要连已注入的一起算，
      // 否则全部注入完之后 looksLikePricingPage() 变 false，900ms 兜底 sweep 就停了，
      // hover / 重渲染之后的复位也一起停。
      if (!includeInjected && card.querySelector('[data-nad-detect]')) continue;
      out.push(card);
    }
    return out;
  }

  // 没有复制按钮时，把检测图标挂到哪颗按钮左边：优先「详情 / 查看 / 更多」这类文案，
  // 否则退到卡片**头部那一行**里最后一颗按钮（右上角那排小控件），再不行才用第一颗。
  const DETAILISH = /^(详情|查看|详细|更多|detail|details|view|more|info)$/i;

  function findAnchorButton(card) {
    let btns;
    try { btns = card.querySelectorAll('button, [role="button"]'); } catch (e) { return null; }
    let first = null;
    let lastInHead = null;
    const cr = card.getBoundingClientRect();
    const headBottom = cr.top + Math.min(cr.height, 96);
    for (const b of btns) {
      if (b.hasAttribute('data-nad-detect')) continue;
      let r = null;
      try { r = b.getBoundingClientRect(); } catch (e) { r = null; }
      if (!r || !r.width || !r.height) continue;
      if (!first) first = b;
      const txt = ownText(b).trim();
      const aria = (b.getAttribute('aria-label') || '').trim();
      if (DETAILISH.test(txt) || DETAILISH.test(aria)) return b;
      // 头部那一行（卡片顶到标题下沿）里的控件：取最后一个（最靠右）
      if (r.top <= headBottom) lastInHead = b;
    }
    return lastInHead || first;
  }

  // 这张卡上「检测按钮该插到谁左边」
  function anchorButtonOf(card) {
    return findCopyButton(card) || findAnchorButton(card);
  }

  function hasCandidateCards() {
    if (copyishButtons().length) return true;
    // 老版 UI：复制按钮没有文案，只有 copy 图标 —— 这时要求卡片标题长得像模型名
    // （mock/普通站点的 h3 通常是 "Getting started" 这种带空格的自然语言，会被排除）
    const cards = document.querySelectorAll('[data-slot="card"]');
    for (const c of cards) {
      if (!c.querySelector('svg.lucide-copy, svg[class*="copy"]')) continue;
      const head = c.querySelector('h3[title], [data-slot="card-title"]');
      if (!head) continue;
      if (modelNameFromText((head.getAttribute('title') || '').trim() || textOf(head))) return true;
    }
    // Semi Design 卡片
    if (semiModelCards().length) return true;
    // 没有复制按钮的模型卡（cdn.sta1n.cn）：标题 + 广场统计信号
    if (pricingLikeCards(true).length) return true;
    return false;
  }

  // 页面自身的指纹：新版 new-api 的 index.html 带这两条 meta；
  // 旧版会在 <title> 或 body 里留下 New API 字样。只在接口探测被拦时兜底用。
  function domSignature() {
    const metas = document.querySelectorAll('meta[name="title"], meta[name="description"]');
    for (const m of metas) {
      const v = (m.getAttribute('content') || '').toLowerCase();
      if (v.indexOf('new api') >= 0 || v.indexOf('newapi') >= 0) return 'meta';
    }
    const title = (document.title || '').toLowerCase();
    if (/(^|\s)new\s*-?\s*api(\s|$|·|-)/.test(title)) return 'title';
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i) || '';
        if (/^newapi[:._-]/.test(k) || /^new-api[:._-]/.test(k)) return 'storage';
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  async function confirmSite() {
    if (site.checked && site.ok) return true;
    if (site.probing) return site.probing;
    // 判负之后不锁死：隔 RETRY_GAP 再探。站点可能只是这一次网络抖动、CSP 挡了一下，
    // 或者 SPA 还没把卡片渲染出来就先被我们问了一遍。
    if (!site.ok && site.nextProbeAt && Date.now() < site.nextProbeAt) return false;
    site.probing = (async () => {
      if (!onPlazaPath()) {
        site.why = 'not-plaza';
        return false;
      }
      if (hostForced()) {
        site.ok = true; site.checked = true; site.why = 'forceHosts';
        return true;
      }
      const cached = readSiteCache();
      if (cached && cached.ok) {
        site.ok = true; site.checked = true; site.why = 'cache:' + (cached.why || '');
        return true;
      }
      if (cached && !cached.ok) {
        // 负结果只在 NEG_TTL 内有效，过了这段时间就重新探
        const until = Number(cached.at || 0) + Math.min(CFG.siteTtl, NEG_TTL);
        if (Date.now() < until) {
          site.checked = false;
          site.nextProbeAt = Math.max(site.nextProbeAt, until);
          site.why = 'cache-neg:' + (cached.why || '');
          return false;
        }
      }
      // 页面上根本没有候选卡片时不做探测，避免在无关站点上多发请求
      if (!hasCandidateCards()) {
        site.why = 'no-candidate';
        return false;
      }
      const prefix = pathPrefix();
      // 子路径部署（/newapi/pricing）时接口可能在 /newapi/api/...，也可能被反代到根 /api/...
      const bases = [];
      if (prefix) bases.push(prefix);
      bases.push('');

      for (const b of bases) {
        const probe = await probeJson(b + '/api/status', 6000);
        if (probe.ver || isStatusPayload(probe.json)) {
          site.ok = true; site.checked = true; site.why = probe.ver ? 'x-new-api-version' : 'status-json';
          writeSiteCache(true, site.why);
          log('site confirmed:', site.why);
          return true;
        }
        // 只有「这个前缀下压根没有 JSON 接口」才去试下一个前缀，
        // 免得对一个正常的非 new-api 站点反复请求。
        if (probe.json) break;
      }

      // 兜底 ①：/api/status 被拦或没有特征时，看 /api/pricing 的响应结构
      let modelNames = 0;
      for (const b of bases) {
        const pr = await probeJson(b + '/api/pricing', 6000);
        const d = pr.json && Array.isArray(pr.json.data) ? pr.json.data : null;
        if (d) {
          modelNames = d.filter((it) => it && typeof it.model_name === 'string').length;
        }
        if (isPricingPayload(pr.json)) {
          site.ok = true; site.checked = true; site.why = 'pricing-json';
          writeSiteCache(true, site.why);
          log('site confirmed:', site.why);
          return true;
        }
        if (pr.json) break;
      }

      // 兜底 ②：价格表能拿到一份 model_name 列表，页面上又确实是模型卡片。
      // 外壳字段被裁掉的中转站靠这条也能认出来（卡片要带「复制模型名称」这类按钮，
      // 普通站点不会有）。
      if (modelNames > 0 && copyishButtons().length) {
        site.ok = true; site.checked = true; site.why = 'pricing-models';
        writeSiteCache(true, site.why);
        log('site confirmed:', site.why);
        return true;
      }

      // 最后一道：前端页面自带的 New API 指纹（只在已经出现候选卡片时才看）
      const dom = domSignature();
      if (dom) {
        site.ok = true; site.checked = true; site.why = 'dom:' + dom;
        writeSiteCache(true, site.why);
        log('site confirmed:', site.why);
        return true;
      }

      // 认不出来：只记很短一段负缓存，并留好下次重试的时间点。
      // 以前这里 site.checked=true + 30 分钟缓存，等于把整页判了死刑。
      site.ok = false; site.checked = false;
      site.why = 'no-signature';
      site.nextProbeAt = Date.now() + RETRY_GAP;
      writeSiteCache(false, site.why);
      log('site not recognized, retry in', RETRY_GAP, 'ms');
      return false;
    })();
    try {
      return await site.probing;
    } finally {
      site.probing = null;
    }
  }

  /* =====================================================================
   * 3. 接口层
   * ===================================================================== */
  const state = { pricing: null, userGroups: null, base: '', baseProbed: false };

  function pathPrefix() {
    const m = (location.pathname || '').match(/^(.*?)\/(pricing|models|playground|console|dashboard)(\/|$)/);
    return m && m[1] ? m[1] : '';
  }

  // 是不是「模型广场」这一页（列表页）。卡片详情 /playground、/console/setting
  // 这类页面一律不算——用户只想在广场里看到检测图标。
  function onPlazaPath() {
    if (CFG.onlyPlazaPage === false) return true;
    const path = String(location.pathname || '/').toLowerCase();
    const list = Array.isArray(CFG.plazaPaths) ? CFG.plazaPaths : [];
    for (const p of list) {
      const want = String(p || '').toLowerCase();
      if (!want) continue;
      const at = path.indexOf(want);
      if (at < 0) continue;
      const after = path.slice(at + want.length);
      // 只认「正好这一页」或「这一页带查询串」；/pricing/xxx 是详情页，不算
      if (after === '' || after === '/') return true;
    }
    // 兜底：路由名不在名单里（各 fork 起名五花八门：/store、/plaza、/square…），
    // 但页面上确实是一堆带「复制模型名称」按钮的模型卡片 —— 那就是广场。
    if (CFG.plazaFallback !== false && hasCandidateCards()) return true;
    return false;
  }

  // 判断「这个地址背后根本没有接口」——而不是业务上的 404。
  // 新版 new-api 有两条不同的 404：
  //   ① 路由没注册 → relay 的 RelayNotFound，「Invalid URL (POST /xxx)」
  //   ② 路由在、但该分组下没有这个模型的渠道 → 「model_not_found」业务文案
  // 只有 ① 才该换路径；把 ② 也当成 ①，就会把之后所有检测都打到错误地址上。
  function isHtmlResponse(res) {
    return (res.headers.get('content-type') || '').toLowerCase().indexOf('text/html') >= 0;
  }

  function endpointMissing(res, raw) {
    const text = String(raw || '');
    // 只有「404」或「200 却回前端 HTML（SPA 兜底）」才算路由不存在。
    // 5xx / 524 / 429 这类网关页也常是 HTML，绝不能当成「站点没有游乐场接口」，
    // 否则一次 Cloudflare 524 就会把端点判死，后面的采样全报「没有接口」。
    if (res.status !== 404 && res.status !== 200) return false;
    if (isHtmlResponse(res)) return true;          // 落到前端 SPA 兜底
    if (text.indexOf('Invalid URL') >= 0) return true;
    if (res.status === 404 && !text.trim()) return true;   // 404 空响应体，按路由缺失处理
    return false;
  }

  // 业务性的 404：路由在，只是这个分组下没有该模型的渠道（new-api 的 model_not_found）
  function isBiz404(e) {
    if (!e) return false;
    if (e.code === 'model_not_found') return true;
    const raw = String(e.raw || '');
    return raw.indexOf('model_not_found') >= 0 || raw.indexOf('未配置模型') >= 0;
  }

  function buildHeaders(withBody, authOverride) {
    const headers = { Accept: 'application/json' };
    if (withBody) headers['Content-Type'] = 'application/json';
    const auth = authOverride === undefined ? cred.auth : authOverride;
    if (auth) headers.Authorization = auth;
    if (cred.userId) headers['New-Api-User'] = String(cred.userId);
    return headers;
  }

  async function rawFetch(path, opts) {
    const options = opts || {};
    const init = {
      method: options.method || 'GET',
      headers: buildHeaders(!!options.body, options.auth),
      credentials: 'include',
      cache: 'no-store',
    };
    if (options.body !== undefined) init.body = JSON.stringify(options.body);
    if (options.signal) init.signal = options.signal;
    const res = await fetch((state.base || '') + path, init);
    // 子路径部署（/newapi/pricing）时试探一次前缀。
    // 只有当 404 看起来是「路由缺失」才重试，避免业务性 404 白跑一趟。
    if (res.status === 404 && !state.baseProbed && pathPrefix()) {
      const probeText = await res.clone().text().catch(() => '');
      if (endpointMissing(res, probeText)) {
        state.baseProbed = true;
        const alt = await fetch(pathPrefix() + path, init);
        if (alt.status !== 404) { state.base = pathPrefix(); return alt; }
        return res;
      }
    }
    state.baseProbed = true;
    return res;
  }

  async function apiJson(path, opts) {
    const res = await rawFetch(path, opts);
    const raw = await res.text();
    let json = null;
    try { json = raw ? JSON.parse(raw) : null; } catch (e) { /* not json */ }
    return { res, raw, json };
  }

  function extractMessage(json, raw, fallback) {
    if (json && typeof json === 'object') {
      const err = json.error;
      if (err && typeof err === 'object') {
        const m = err.message || err.msg || err.code;
        if (m) return String(m);
        try { return JSON.stringify(err); } catch (e) { /* ignore */ }
      }
      if (typeof err === 'string' && err) return err;
      const m = json.message || json.msg || json.message_key || json.detail || json.code;
      if (typeof m === 'string' && m) return m;
      if (typeof m === 'number') return String(m);
    }
    const t = String(raw || '').trim();
    if (t && t.length < 400) return t;
    return fallback || '';
  }

  async function loadPricing(force) {
    const t = Date.now();
    if (!force && state.pricing && t - state.pricing.at < CFG.pricingTtl) return state.pricing;
    const { res, raw, json } = await apiJson('/api/pricing');
    if (!res.ok) throw new Error('读取 /api/pricing 失败（HTTP ' + res.status + '）');
    if (!json || json.success === false) throw new Error(extractMessage(json, raw, '读取 /api/pricing 失败'));
    const list = Array.isArray(json.data) ? json.data : [];
    const map = new Map();
    for (const item of list) if (item && item.model_name) map.set(item.model_name, item);
    state.pricing = {
      at: t,
      map,
      usableGroup: json.usable_group || {},
      groupRatio: json.group_ratio || {},
      autoGroups: Array.isArray(json.auto_groups) ? json.auto_groups : [],
    };
    return state.pricing;
  }

  async function loadUserGroups(force) {
    const t = Date.now();
    if (!force && state.userGroups && t - state.userGroups.at < CFG.groupsTtl) return state.userGroups;
    let map = null;
    try {
      const { res, json } = await apiJson('/api/user/self/groups');
      if (res.ok && json && json.success !== false && json.data && typeof json.data === 'object') map = json.data;
    } catch (e) { /* ignore */ }
    state.userGroups = { at: t, map };
    return state.userGroups;
  }

  function usableGroupNames(pricing, userGroups) {
    if (userGroups && userGroups.map) {
      const names = Object.keys(userGroups.map);
      if (names.length) return names;
    }
    return Object.keys((pricing && pricing.usableGroup) || {});
  }

  function orderGroups(names) {
    const weight = (g) => (g === 'default' ? 0 : g === 'auto' ? 1 : 2);
    return names
      .filter((v, i, a) => a.indexOf(v) === i)
      .sort((a, b) => weight(a) - weight(b) || a.localeCompare(b));
  }

  function groupsFromDom(card) {
    const out = [];
    try {
      const dts = card.querySelectorAll('dt, th, .ant-descriptions-item-label');
      for (const dt of dts) {
        if (!/分组|group/i.test(textOf(dt))) continue;
        const parent = dt.parentElement;
        const dd = parent && (parent.querySelector('dd, td, .ant-descriptions-item-content') || parent.nextElementSibling);
        if (!dd) continue;
        dd.querySelectorAll('span,a,div,b').forEach((el) => {
          const t = textOf(el);
          if (t && t.length <= 32 && !/[，,、]/.test(t) && out.indexOf(t) < 0) out.push(t);
        });
        if (!out.length) {
          textOf(dd).split(/[,，、\s]+/).forEach((x) => { if (x && out.indexOf(x) < 0) out.push(x); });
        }
        break;
      }
    } catch (e) { /* ignore */ }
    return out.filter((x) => x && !/^(分组|group)$/i.test(x));
  }

  // /api/pricing 里按模型名查条目：先精确，再忽略大小写，最后把 . _ - / 之类的
  // 分隔符全抹掉再比。站点把展示名和 ID 混着用时，这一步能把它们对上。
  function pricingInfoFor(pricing, name) {
    if (!pricing || !pricing.map || !name) return null;
    const direct = pricing.map.get(name);
    if (direct) return direct;
    const low = String(name).toLowerCase();
    for (const [k, v] of pricing.map) if (String(k).toLowerCase() === low) return v;
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const target = norm(name);
    if (!target) return null;
    for (const [k, v] of pricing.map) if (norm(k) === target) return v;
    return null;
  }

  async function groupsForModel(modelName, card) {
    let pricing = null;
    let userGroups = null;
    try { pricing = await loadPricing(false); } catch (e) { log('pricing failed', e); }
    try { userGroups = await loadUserGroups(false); } catch (e) { log('groups failed', e); }

    const usable = usableGroupNames(pricing, userGroups);
    const info = pricingInfoFor(pricing, modelName);
    const enable = info && Array.isArray(info.enable_groups) ? info.enable_groups.slice() : [];

    let listed = [];
    if (enable.indexOf('all') >= 0) listed = usable.slice();
    else if (enable.length) listed = enable.filter((g) => !usable.length || usable.indexOf(g) >= 0);
    else if (usable.length) listed = usable.slice();

    if (!listed.length) {
      const dom = groupsFromDom(card);
      if (dom.length) listed = dom;
    }
    if (!listed.length && enable.length) listed = enable.slice();

    const allSet = usable.length ? usable.slice() : listed.slice();
    for (const g of listed) if (allSet.indexOf(g) < 0) allSet.push(g);

    const ratioOf = (g) => {
      const ug = userGroups && userGroups.map ? userGroups.map[g] : null;
      const r = ug && ug.ratio != null ? ug.ratio : (pricing && pricing.groupRatio ? pricing.groupRatio[g] : null);
      return numOrNull(r);
    };
    const descOf = (g) => {
      const ug = userGroups && userGroups.map ? userGroups.map[g] : null;
      return ug && ug.desc ? String(ug.desc) : '';
    };

    return {
      matched: !!info,
      listed: orderGroups(listed).map((name) => ({ name, ratio: ratioOf(name), desc: descOf(name), enabled: true })),
      all: orderGroups(allSet).map((name) => ({
        name, ratio: ratioOf(name), desc: descOf(name), enabled: listed.indexOf(name) >= 0,
      })),
    };
  }

  /* ---------------- 检测请求（游乐场接口） ---------------- */
  async function detect(options, handlers) {
    // 面板上的「非流式重试」会传 stream:false，用来拿到服务端一次性给出的完整正文
    const useStream = options.stream === undefined ? CFG.stream : !!options.stream;
    const payload = {
      model: options.model,
      group: options.group,
      messages: [{ role: 'user', content: options.prompt === undefined ? CFG.prompt : String(options.prompt) }],
      stream: useStream,
    };
    const maxTokens = options.maxTokens === undefined ? CFG.maxTokens : options.maxTokens;
    const temperature = options.temperature === undefined ? CFG.temperature : options.temperature;
    // 指纹检测会传 reasoning_effort（原站「推理强度」）；游乐场接口按 OpenAI 兼容体收
    const effort = options.effort === undefined ? '' : String(options.effort || '');
    // 宽松模式下「收到够数的数字就手动收尾」：每收到一片就回调一次，返回 true 则中止读取，
    // 已收到的正文照常返回（finish 记为 'target'）。
    const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : null;
    // 指纹检测这类「让模型长时间写数字」的请求会传更长的超时
    const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs : CFG.timeoutMs;
    if (typeof maxTokens === 'number') payload.max_tokens = maxTokens;
    if (typeof temperature === 'number') payload.temperature = temperature;
    if (effort) payload.reasoning_effort = effort;

    const ctrl = new AbortController();
    const outer = options.signal;
    const onOuterAbort = () => ctrl.abort('cancel');
    if (outer) {
      if (outer.aborted) ctrl.abort('cancel');
      else outer.addEventListener('abort', onOuterAbort);
    }
    const timer = setTimeout(() => ctrl.abort('timeout'), timeoutMs);

    const started = now();
    // 首字这类时间点必须分开记，否则「面板说 1 秒多出字、输出框里却一个字都没有」：
    //   ttft         —— 首个 token（推理段也算）到达
    //   ttftContent  —— 「模型输出」框里第一段正文到达（用户真正看得见的那一下）
    //   ttftReason   —— 「推理过程」框里第一段推理到达
    // 开了思考的渠道会先刷一大段 reasoning_content，正文要等好几秒才来；
    // 只记 ttft 就会把用户眼里「还没输出」的时刻当成首字。
    let ttft = null;
    let ttftContent = null;
    let ttftReason = null;
    let usage = null;
    let content = '';
    let reasoning = '';
    let rawText = '';       // 服务端发来的全部正文（含 <think> 标记），用于和快照帧比对
    let thinkBuf = '';      // 被切在半截的 <think> / </think>
    let thinkMode = false;  // 当前是否处在推理段里
    let snapshotText = '';  // 流末尾若给了「完整消息」快照、且与增量对不上，就存这里
    const rawParts = [];    // 面板「原始响应」用的原文
    let rawSize = 0;
    let finishReason = '';  // 'length' = 被 max_tokens 截断，'stop' = 正常结束
    let stoppedEarly = false; // 宽松模式：数字够了就自己收尾（finish 记为 'target'）
    // 取可能的 finish_reason（OpenAI / 中转站常见的两种位置）
    const takeFinish = (obj) => {
      if (!obj) return;
      const ch = obj.choices && obj.choices[0];
      const v = (ch && ch.finish_reason) || obj.finish_reason;
      if (typeof v === 'string' && v) finishReason = v;
    };
    const contentFrames = []; // 正文分片，用来检查分片衔接处有没有硬接

    const pendWs = { content: '', reasoning: '' };
    const pushDelta = (type, chunk) => {
      if (!chunk) return;
      if (type === 'content' && contentFrames.length < 400) contentFrames.push(chunk);
      let s = pendWs[type] + chunk;
      pendWs[type] = '';
      // 标记边上的换行先挂起：后面还有正文就补上，没有就丢掉，避免输出以空行开头
      const m = s.match(/\s+$/);
      if (m) { pendWs[type] = m[0]; s = s.slice(0, s.length - m[0].length); }
      if (!s) return;
      const acc = type === 'reasoning' ? reasoning : content;
      if (!acc) s = s.replace(/^\s+/, '');
      else if (/\s$/.test(acc)) s = s.replace(/^\s+/, '');
      if (!s) return;
      if (ttft == null) {
        const at = now() - started;
        ttft = at;
        if (type === 'reasoning') ttftReason = at; else ttftContent = at;
      } else if (type === 'reasoning') {
        if (ttftReason == null) ttftReason = now() - started;
      } else if (ttftContent == null) {
        ttftContent = now() - started;
      }
      if (type === 'reasoning') reasoning += s; else content += s;
      handlers.onDelta(type, s);
    };

    const keepRaw = (text) => {
      if (!text || rawSize >= CFG.rawLimit) return;
      const room = CFG.rawLimit - rawSize;
      const piece = text.length > room ? text.slice(0, room) : text;
      rawParts.push(piece);
      rawSize += piece.length;
    };

    // 正文进来后先拆 think 标记：标记内走「推理过程」，标记外才是模型输出。
    // 标记可能被切在两个分片里，所以留下疑似半截标记的尾巴等下一片。
    const feedText = (chunk) => {
      if (!chunk) return;
      rawText += chunk;
      if (!CFG.splitThink) { pushDelta('content', chunk); return; }
      let s = thinkBuf + chunk;
      thinkBuf = '';
      for (;;) {
        const tags = thinkMode ? THINK_CLOSE : THINK_OPEN;
        let hit = -1;
        let hitTag = '';
        for (const t of tags) {
          const i = s.indexOf(t);
          if (i >= 0 && (hit < 0 || i < hit)) { hit = i; hitTag = t; }
        }
        if (hit < 0) {
          const keep = tailPrefixLen(s, tags);
          const emit = keep ? s.slice(0, s.length - keep) : s;
          if (emit) pushDelta(thinkMode ? 'reasoning' : 'content', emit);
          thinkBuf = keep ? s.slice(s.length - keep) : '';
          return;
        }
        const before = s.slice(0, hit);
        if (before) pushDelta(thinkMode ? 'reasoning' : 'content', before);
        s = s.slice(hit + hitTag.length);
        thinkMode = !thinkMode;
      }
    };

    const flushText = () => {
      if (!thinkBuf) return;
      pushDelta(thinkMode ? 'reasoning' : 'content', thinkBuf);
      thinkBuf = '';
    };

    // 有些网关在流末尾额外发一整段 choices[0].message.content（完整消息，不是增量）。
    // 若它是已发内容的延长，就只补缺口；若对不上，先单独存起来交给用户判断，绝不硬拼。
    const mergeSnapshot = (snapshot) => {
      const snap = String(snapshot || '');
      if (!snap) return;
      if (rawText.endsWith(snap)) return;
      if (snap.indexOf(rawText) === 0) { feedText(snap.slice(rawText.length)); return; }
      snapshotText = snap;
    };

    try {
      // 没有 token 时先尝试换一个（cookie 会话 / 旧版站点也能走通）
      if (!cred.auth) await refreshAccessToken();

      const paths = [CFG.pgEndpoint || PG_ENDPOINT, PG_ENDPOINT_LEGACY]
        .filter((p, i, a) => p && a.indexOf(p) === i);
      let pathIndex = 0;
      let retriedAuth = false;
      let res;
      let rawPeek = '';
      let missingRoute = false;
      for (;;) {
        res = await rawFetch(paths[pathIndex], { method: 'POST', body: payload, signal: ctrl.signal });
        missingRoute = false;

        // 只有「路由不存在」才换路径：404 + Invalid URL 文案，或干脆返回前端 HTML。
        // 业务性的 404（该分组没有这个模型）不换路径，也不会被记住。
        if (res.status === 404 || isHtmlResponse(res)) {
          rawPeek = await res.clone().text().catch(() => '');
          missingRoute = endpointMissing(res, rawPeek);
          if (missingRoute && pathIndex < paths.length - 1) { pathIndex += 1; continue; }
        }
        // 401 时换一个 access token，在原路径上重试一次
        if (res.status === 401 && !retriedAuth) {
          retriedAuth = true;
          const fresh = await refreshAccessToken();
          if (fresh) continue;
        }
        break;
      }

      // 所有候选路径都不存在：直接给出结论，别把 relay 的 Invalid URL 抛给用户
      if (missingRoute) {
        const err = new Error('该站点没有游乐场接口：' + paths.map((p) => 'POST ' + p).join(' / ') +
          ' 都不可用。该版本可能未开放模拟对话，或前端用了别的路径。');
        err.httpStatus = 404;
        err.code = 'ENDPOINT_NOT_FOUND';
        err.raw = String(rawPeek || '').slice(0, 600);
        throw err;
      }

      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      const isEventStream = ctype.indexOf('text/event-stream') >= 0;

      if (!res.ok) {
        const raw = await res.text().catch(() => '');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch (e) { /* ignore */ }
        const err = new Error(extractMessage(json, raw, res.statusText || ('HTTP ' + res.status)));
        err.httpStatus = res.status;
        err.code = (json && (json.code || (json.error && json.error.code))) || '';
        err.raw = raw;
        err.path = paths[pathIndex];
        throw err;
      }

      if (!isEventStream) {
        const raw = await res.text();
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch (e) { /* ignore */ }
        const bodyErr = json && (json.error || (json.success === false && (json.message || json.code)));
        if (bodyErr) {
          const err = new Error(extractMessage(json, raw, '接口返回错误'));
          err.httpStatus = res.status;
          err.code = (json && json.code) || '';
          err.raw = raw;
          throw err;
        }
        const choice = json && json.choices && json.choices[0];
        takeFinish(json);
        const msgText = choice && ((choice.message && choice.message.content) || choice.text || (choice.delta && choice.delta.content));
        const contentText = Array.isArray(msgText)
          ? msgText.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('')
          : String(msgText == null ? '' : msgText);
        const reason = choice && choice.message && (choice.message.reasoning_content || choice.message.reasoning);
        if (reason) pushDelta('reasoning', String(reason));
        if (contentText) feedText(contentText);
        flushText();
        if (json && json.usage) usage = json.usage;
        if (!contentText && !reason && raw) {
          const fallback = extractMessage(json, raw, '');
          if (fallback) pushDelta('content', fallback);
        }
        keepRaw(raw);
        return {
          content, reasoning, usage, ttft, ttftContent, ttftReason,
          elapsed: now() - started,
          raw: rawParts.join(''), snapshot: snapshotText, streamed: useStream,
          seam: seamSuspect(contentFrames, content), finish: finishReason,
        };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      let done = false;
      let streamError = null;

      const handleEvent = (block) => {
        let dataLines = [];
        const flush = () => {
          if (!dataLines.length) return;
          const data = dataLines.join('\n').trim();
          dataLines = [];
          if (!data) return;
          if (data === '[DONE]') { done = true; return; }
          keepRaw(data + '\n');
          let obj = null;
          try { obj = JSON.parse(data); } catch (e) { return; }
          if (!obj || typeof obj !== 'object') return;
          if (obj.error || obj.success === false) {
            const err = new Error(extractMessage(obj, data, '接口返回错误'));
            err.code = obj.code || (obj.error && obj.error.code) || '';
            streamError = err;
            return;
          }
          if (obj.usage) usage = obj.usage;
          takeFinish(obj);
          const choice = obj.choices && obj.choices[0];
          if (!choice) return;
          const delta = choice.delta || {};
          const rc = delta.reasoning_content || delta.reasoning;
          if (typeof rc === 'string' && rc) pushDelta('reasoning', rc);
          const dc = delta.content;
          if (typeof dc === 'string' && dc) feedText(dc);
          else if (Array.isArray(dc)) {
            const joined = dc.map((p) => (typeof p === 'string' ? p : (p && (p.text || p.content)) || '')).join('');
            if (joined) feedText(joined);
          }
          if (choice.message && typeof choice.message.content === 'string' && choice.message.content) {
            mergeSnapshot(choice.message.content);
          }
        };
        for (const line of block.split('\n')) {
          if (!line) { flush(); continue; }
          if (line.charAt(0) === ':') continue;
          if (line.indexOf('data:') !== 0) continue;
          dataLines.push(line.slice(5).replace(/^ /, ''));
        }
        flush();
      };

      while (!done) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          handleEvent(block);
          // 宽松模式：回调说「够了」就收尾，不再等模型自己写完
          if (shouldStop && !done && !streamError && shouldStop()) { stoppedEarly = true; done = true; }
          if (streamError || done) break;
        }
        if (streamError) break;
      }
      if (!streamError && !done && buf.trim()) handleEvent(buf);
      if (streamError) throw streamError;
      flushText();
      if (stoppedEarly && !finishReason) finishReason = 'target';
      if (stoppedEarly && res.body && typeof res.body.cancel === 'function') {
        try { await res.body.cancel(); } catch (e) { /* ignore */ }
      }

      return {
        content, reasoning, usage, ttft, ttftContent, ttftReason,
        elapsed: now() - started,
        raw: rawParts.join(''), snapshot: snapshotText, streamed: true,
        seam: seamSuspect(contentFrames, content), finish: finishReason,
      };
    } catch (e) {
      const reason = ctrl.signal && ctrl.signal.reason;
      // abort('cancel') 时 fetch 直接以 reason（字符串 'cancel'）拒绝，不一定是 AbortError，
      // 所以先看 signal 自己的状态，避免把「用户点了停止」误报成别的错误。
      if (ctrl.signal && ctrl.signal.aborted) {
        const err = new Error(reason === 'cancel' ? '已取消' : '请求超时（' + Math.round(timeoutMs / 1000) + 's）');
        err.code = reason === 'cancel' ? 'CANCELED' : 'TIMEOUT';
        throw err;
      }
      if (e && e.name === 'AbortError') {
        const err = new Error(reason === 'cancel' ? '已取消' : '请求超时（' + Math.round(timeoutMs / 1000) + 's）');
        err.code = reason === 'cancel' ? 'CANCELED' : 'TIMEOUT';
        throw err;
      }
      if (e instanceof TypeError && /fetch|network|load failed/i.test(e.message || '')) {
        const err = new Error('网络请求失败：' + (e.message || 'fetch error'));
        err.code = 'NETWORK';
        throw err;
      }
      throw e;
    } finally {
      clearTimeout(timer);
      if (outer) outer.removeEventListener('abort', onOuterAbort);
    }
  }

  /* =====================================================================
   * 4. UI（Shadow DOM 隔离站点样式）
   * ===================================================================== */
  const CSS = `
:host {
  --nad-bg: #ffffff; --nad-bg2: #f6f7f9; --nad-fg: #111827; --nad-muted: #6b7280;
  --nad-bd: #e5e7eb; --nad-acc: #2563eb; --nad-acc-weak: rgba(37, 99, 235, .10);
  --nad-ok: #16a34a; --nad-bad: #dc2626; --nad-warn: #b45309;
  --nad-shadow: 0 12px 32px rgba(15, 23, 42, .18), 0 2px 6px rgba(15, 23, 42, .10);
  all: initial;
}
:host([data-theme="dark"]) {
  --nad-bg: #17181c; --nad-bg2: #202127; --nad-fg: #e5e7eb; --nad-muted: #9ca3af;
  --nad-bd: #2f3138; --nad-acc: #60a5fa; --nad-acc-weak: rgba(96, 165, 250, .14);
  --nad-ok: #4ade80; --nad-bad: #f87171; --nad-warn: #fbbf24;
  --nad-shadow: 0 12px 32px rgba(0, 0, 0, .55), 0 2px 6px rgba(0, 0, 0, .40);
}
*, *::before, *::after { box-sizing: border-box; }
.nad-layer {
  position: fixed; inset: 0; pointer-events: none; z-index: 2147483000;
  font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
        "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  color: var(--nad-fg); -webkit-font-smoothing: antialiased;
}
.nad-pop {
  position: fixed; pointer-events: auto; min-width: 240px; max-width: 380px;
  background: var(--nad-bg); border: 1px solid var(--nad-bd); border-radius: 10px;
  box-shadow: var(--nad-shadow); overflow: hidden; animation: nad-in .12s ease-out;
}
@keyframes nad-in { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }
.nad-pop-head {
  padding: 9px 11px; font-size: 12px; color: var(--nad-muted);
  border-bottom: 1px solid var(--nad-bd); display: flex; gap: 6px; align-items: baseline;
  background: var(--nad-bg2);
}
.nad-pop-head code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px; color: var(--nad-fg); word-break: break-all;
}
.nad-groups { max-height: 320px; overflow: auto; padding: 4px; }
.nad-group {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 7px 8px; border: 0; border-radius: 7px; background: transparent;
  color: var(--nad-fg); font: inherit; text-align: left; cursor: pointer;
}
.nad-group:hover, .nad-group:focus-visible { background: var(--nad-acc-weak); outline: none; }
.nad-group[data-off="1"] { opacity: .55; }
.nad-group[data-last="1"] .nad-group-name { color: var(--nad-acc); font-weight: 600; }
.nad-last {
  flex: 0 0 auto; font-size: 10px; line-height: 1; padding: 2px 5px; border-radius: 4px;
  color: var(--nad-acc); background: var(--nad-acc-weak);
}
.nad-group-name {
  flex: 1 1 auto; min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.nad-group-desc { color: var(--nad-muted); font-size: 12px; max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nad-ratio { flex: 0 0 auto; color: var(--nad-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.nad-empty { padding: 14px 11px; color: var(--nad-muted); font-size: 12px; line-height: 1.6; }
.nad-pop-foot {
  padding: 6px 8px 6px 11px; border-top: 1px solid var(--nad-bd); background: var(--nad-bg2);
  color: var(--nad-muted); font-size: 11px; display: flex; justify-content: space-between; gap: 8px; align-items: center;
}
.nad-pop-foot b { color: var(--nad-fg); font-weight: 600; }
.nad-mini {
  border: 1px solid var(--nad-bd); background: var(--nad-bg); color: var(--nad-muted);
  font: inherit; font-size: 11px; padding: 2px 8px; border-radius: 999px; cursor: pointer;
}
.nad-mini:hover:not([disabled]) { color: var(--nad-acc); border-color: var(--nad-acc); }
.nad-mini[disabled] { opacity: .45; cursor: default; }

.nad-overlay {
  position: fixed; inset: 0; pointer-events: auto; display: flex; align-items: center; justify-content: center;
  background: rgba(15, 23, 42, .45); padding: 24px; animation: nad-fade .12s ease-out;
}
@keyframes nad-fade { from { opacity: 0; } to { opacity: 1; } }
/* 浮动模式：不铺半透明遮罩、不吃页面点击，窗口可以拖动和缩放，边测边看网页 */
.nad-overlay.nad-float {
  pointer-events: none; background: transparent; padding: 0; display: block; animation: none;
}
.nad-float .nad-dialog, .nad-float .nad-fp-dialog {
  pointer-events: auto; position: fixed; margin: 0; max-height: none;
  box-shadow: 0 18px 46px rgba(15, 23, 42, .32), 0 2px 10px rgba(15, 23, 42, .18);
}
:host([data-theme="dark"]) .nad-float .nad-dialog,
:host([data-theme="dark"]) .nad-float .nad-fp-dialog {
  box-shadow: 0 18px 46px rgba(0, 0, 0, .62), 0 2px 10px rgba(0, 0, 0, .45);
}
.nad-float .nad-head { cursor: move; user-select: none; touch-action: none; }
.nad-float .nad-x { cursor: pointer; }
.nad-float .nad-dialog[data-dragging] .nad-head,
.nad-float .nad-fp-dialog[data-dragging] .nad-head,
.nad-float .nad-dialog[data-dragging] .nad-head *,
.nad-float .nad-fp-dialog[data-dragging] .nad-head * { cursor: grabbing; }
.nad-grip {
  position: absolute; right: 0; bottom: 0; width: 16px; height: 16px; cursor: nwse-resize;
  pointer-events: auto; touch-action: none; z-index: 3; border-bottom-right-radius: 13px;
  background: linear-gradient(135deg,
    transparent 0 50%, var(--nad-bd) 50% 58%, transparent 58% 68%,
    var(--nad-bd) 68% 76%, transparent 76%);
}
.nad-grip:hover {
  background: linear-gradient(135deg,
    transparent 0 50%, var(--nad-acc) 50% 58%, transparent 58% 68%,
    var(--nad-acc) 68% 76%, transparent 76%);
}
.nad-dialog {
  position: relative;
  width: min(720px, 100%); max-height: min(78vh, 760px); display: flex; flex-direction: column;
  background: var(--nad-bg); border: 1px solid var(--nad-bd); border-radius: 14px;
  box-shadow: var(--nad-shadow); overflow: hidden;
}
.nad-head { padding: 14px 16px 10px; border-bottom: 1px solid var(--nad-bd); }
.nad-title-row { display: flex; align-items: flex-start; gap: 10px; }
.nad-title {
  flex: 1 1 auto; min-width: 0; font-size: 15px; font-weight: 650; letter-spacing: .2px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all;
}
.nad-x, .nad-min {
  flex: 0 0 auto; width: 26px; height: 26px; border-radius: 7px; border: 1px solid transparent;
  background: transparent; color: var(--nad-muted); font-size: 16px; line-height: 1; cursor: pointer;
  padding: 0; display: inline-flex; align-items: center; justify-content: center;
}
.nad-x:hover, .nad-min:hover { background: var(--nad-bg2); color: var(--nad-fg); }
.nad-min { font-size: 18px; }
/* 最小化后只留一行：标题 + 进度，其余全收起 */
.nad-mini {
  display: none; margin-top: 6px; font-size: 11.5px; color: var(--nad-muted);
  font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.nad-mini b { color: var(--nad-fg); font-weight: 600; }
.nad-dialog[data-min="1"], .nad-fp-dialog[data-min="1"] {
  width: auto; height: auto; min-width: 0; max-width: min(420px, 92vw); max-height: none;
}
.nad-dialog[data-min="1"] .nad-body, .nad-dialog[data-min="1"] .nad-foot,
.nad-fp-dialog[data-min="1"] .nad-fp-body, .nad-fp-dialog[data-min="1"] .nad-foot,
.nad-dialog[data-min="1"] .nad-chips, .nad-fp-dialog[data-min="1"] .nad-chips,
.nad-dialog[data-min="1"] .nad-grip, .nad-fp-dialog[data-min="1"] .nad-grip { display: none; }
.nad-dialog[data-min="1"] .nad-mini, .nad-fp-dialog[data-min="1"] .nad-mini { display: block; }
.nad-dialog[data-min="1"] .nad-head, .nad-fp-dialog[data-min="1"] .nad-head {
  padding: 7px 8px 7px 11px; border-bottom: 0;
}
.nad-dialog[data-min="1"] .nad-title, .nad-fp-dialog[data-min="1"] .nad-title {
  font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 300px;
}
.nad-dialog[data-min="1"] .nad-title-row, .nad-fp-dialog[data-min="1"] .nad-title-row {
  align-items: center; gap: 6px;
}
.nad-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 9px; }
.nad-chip {
  display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px;
  border: 1px solid var(--nad-bd); background: var(--nad-bg2); color: var(--nad-muted);
  font-size: 11.5px; font-variant-numeric: tabular-nums;
}
.nad-chip b { color: var(--nad-fg); font-weight: 600; }
.nad-chip[data-tone="ok"] { color: var(--nad-ok); border-color: color-mix(in srgb, var(--nad-ok) 40%, var(--nad-bd)); background: color-mix(in srgb, var(--nad-ok) 8%, var(--nad-bg)); }
.nad-chip[data-tone="bad"] { color: var(--nad-bad); border-color: color-mix(in srgb, var(--nad-bad) 40%, var(--nad-bd)); background: color-mix(in srgb, var(--nad-bad) 8%, var(--nad-bg)); }
.nad-chip[data-tone="run"] { color: var(--nad-acc); border-color: color-mix(in srgb, var(--nad-acc) 40%, var(--nad-bd)); background: color-mix(in srgb, var(--nad-acc) 8%, var(--nad-bg)); }
.nad-body { flex: 1 1 auto; overflow: auto; padding: 12px 16px; display: flex; flex-direction: column; gap: 10px; }
.nad-label { font-size: 11px; letter-spacing: .6px; text-transform: uppercase; color: var(--nad-muted); margin-bottom: 4px; }
.nad-out {
  margin: 0; padding: 10px 12px; border-radius: 9px; background: var(--nad-bg2);
  border: 1px solid var(--nad-bd); white-space: pre-wrap; word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px;
  min-height: 42px; max-height: 42vh; overflow: auto; color: var(--nad-fg);
}
.nad-out:empty::before { content: "（暂无输出）"; color: var(--nad-muted); }
.nad-reasoning { border-style: dashed; color: var(--nad-muted); }
.nad-err {
  border: 1px solid color-mix(in srgb, var(--nad-bad) 45%, var(--nad-bd));
  background: color-mix(in srgb, var(--nad-bad) 8%, var(--nad-bg));
  color: var(--nad-bad); border-radius: 9px; padding: 10px 12px; white-space: pre-wrap;
  word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px;
}
.nad-meta-line { color: var(--nad-muted); font-size: 12px; word-break: break-all; }
.nad-hint {
  display: grid; gap: 7px; justify-items: start;
  border: 1px dashed color-mix(in srgb, var(--nad-warn, #d97706) 55%, var(--nad-bd));
  background: color-mix(in srgb, var(--nad-warn, #d97706) 8%, var(--nad-bg));
  border-radius: 9px; padding: 9px 12px; font-size: 12.5px; line-height: 1.65; color: var(--nad-fg);
}
.nad-hint .nad-hint-text { color: var(--nad-muted); }
.nad-hint-btn {
  justify-self: end;
  border: 1px solid color-mix(in srgb, var(--nad-warn, #d97706) 50%, var(--nad-bd));
  background: var(--nad-bg); color: var(--nad-fg); font: inherit; font-size: 12px;
  padding: 3px 9px; border-radius: 7px; cursor: pointer; white-space: nowrap;
}
.nad-hint-btn:hover { border-color: var(--nad-acc); color: var(--nad-acc); }
.nad-raw { border: 1px solid var(--nad-bd); border-radius: 9px; background: var(--nad-bg2); }
.nad-raw > summary {
  cursor: pointer; padding: 8px 12px; font-size: 11.5px; color: var(--nad-muted);
  list-style: none; user-select: none;
}
.nad-raw > summary::-webkit-details-marker { display: none; }
.nad-raw > summary::before { content: "▸ "; }
.nad-raw[open] > summary::before { content: "▾ "; }
.nad-raw[open] > summary { border-bottom: 1px solid var(--nad-bd); color: var(--nad-fg); }
.nad-raw-pre {
  margin: 0; padding: 10px 12px; max-height: 32vh; overflow: auto; white-space: pre-wrap;
  word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px; line-height: 1.55; color: var(--nad-muted);
}
.nad-raw-foot {
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
  padding: 6px 8px 6px 12px; border-top: 1px solid var(--nad-bd); font-size: 11px; color: var(--nad-muted);
}
.nad-foot {
  padding: 10px 16px; border-top: 1px solid var(--nad-bd); display: flex; gap: 8px;
  justify-content: flex-end; background: var(--nad-bg2); flex-wrap: wrap;
}
.nad-btn {
  pointer-events: auto; border: 1px solid var(--nad-bd); background: var(--nad-bg);
  color: var(--nad-fg); font: inherit; font-size: 12.5px; padding: 6px 12px; border-radius: 8px;
  cursor: pointer; transition: background .12s ease, border-color .12s ease, color .12s ease;
}
.nad-btn:hover { border-color: var(--nad-acc); color: var(--nad-acc); }
.nad-btn[data-primary="1"] { background: var(--nad-acc); border-color: var(--nad-acc); color: #fff; }
.nad-btn[data-primary="1"]:hover { filter: brightness(1.06); color: #fff; }
.nad-btn[disabled] { opacity: .55; cursor: default; }
.nad-toast {
  position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%);
  pointer-events: none; background: var(--nad-fg); color: var(--nad-bg);
  padding: 7px 14px; border-radius: 999px; font-size: 12.5px; box-shadow: var(--nad-shadow);
  animation: nad-fade .15s ease-out;
}
/* ---- 指纹检测窗口 ---- */
.nad-fp-dialog {
  position: relative;
  width: min(780px, 100%); max-height: min(88vh, 860px); display: flex; flex-direction: column;
  background: var(--nad-bg); border: 1px solid var(--nad-bd); border-radius: 14px;
  box-shadow: var(--nad-shadow); overflow: hidden;
}
.nad-fp-body { flex: 1 1 auto; overflow: auto; padding: 12px 16px; display: flex; flex-direction: column; gap: 12px; }
.nad-fp-boxes { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
.nad-fp-box {
  display: flex; flex-direction: column; gap: 7px; min-width: 0;
  border: 1px solid var(--nad-bd); border-radius: 10px; padding: 9px 10px; background: var(--nad-bg2);
  transition: border-color .15s ease;
}
.nad-fp-box[data-st="run"] { border-color: color-mix(in srgb, var(--nad-acc) 55%, var(--nad-bd)); }
.nad-fp-box[data-st="ok"] { border-color: color-mix(in srgb, var(--nad-ok) 50%, var(--nad-bd)); }
.nad-fp-box[data-st="bad"] { border-color: color-mix(in srgb, var(--nad-bad) 50%, var(--nad-bd)); }
.nad-fp-box-head { display: flex; align-items: center; gap: 6px; }
.nad-fp-box-title { font-size: 12px; font-weight: 600; color: var(--nad-fg); white-space: nowrap; }
/* 标题后面直接跟「拿到多少个数字」，图表上头一行就能看出这一格够不够 */
.nad-fp-box-nums {
  flex: 1 1 auto; min-width: 0; font-size: 10.5px; color: var(--nad-muted);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums;
}
.nad-fp-box-nums[data-st="ok"] { color: var(--nad-ok); }
.nad-fp-box-nums[data-st="bad"] { color: var(--nad-bad); }
.nad-fp-box-badge {
  flex: 0 0 auto;
  font-size: 10.5px; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--nad-bd);
  color: var(--nad-muted); white-space: nowrap;
}
.nad-fp-box-badge[data-st="run"] { color: var(--nad-acc); border-color: color-mix(in srgb, var(--nad-acc) 45%, var(--nad-bd)); }
.nad-fp-box-badge[data-st="ok"] { color: var(--nad-ok); border-color: color-mix(in srgb, var(--nad-ok) 45%, var(--nad-bd)); }
.nad-fp-box-badge[data-st="bad"] { color: var(--nad-bad); border-color: color-mix(in srgb, var(--nad-bad) 45%, var(--nad-bd)); }
.nad-fp-box-reply {
  flex: 1 1 auto; min-height: 84px; max-height: 148px; overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 1.55;
  white-space: pre-wrap; word-break: break-word; color: var(--nad-fg);
  background: var(--nad-bg); border: 1px solid var(--nad-bd); border-radius: 7px; padding: 6px 8px;
}
.nad-fp-box-reply[data-empty="1"] { color: var(--nad-muted); font-family: inherit; font-size: 11.5px; }
.nad-fp-box-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.nad-fp-box-stat { font-size: 10.5px; color: var(--nad-muted); line-height: 1.4; min-width: 0; flex: 1 1 auto; max-height: 2.9em; overflow: hidden; }
.nad-btn.nad-fp-mini { padding: 2px 8px; font-size: 11px; border-radius: 6px; flex: 0 0 auto; }
/* 三个输出框下方的设置项（对应原站 API 配置里的开关）：一行排开，太窄时横向滚动 */
.nad-fp-opts {
  display: flex; flex-wrap: nowrap; align-items: center; gap: 6px 14px;
  border: 1px solid var(--nad-bd); border-radius: 10px; padding: 8px 11px; background: var(--nad-bg2);
  overflow-x: auto; overflow-y: hidden; scrollbar-width: thin;
}
.nad-fp-opt { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--nad-fg); min-width: 0; flex: 0 0 auto; white-space: nowrap; }
.nad-fp-opt-tag { color: var(--nad-muted); white-space: nowrap; }
.nad-fp-opt input[type="checkbox"] {
  width: 13px; height: 13px; margin: 0; flex: 0 0 auto; accent-color: var(--nad-acc); cursor: pointer;
}
.nad-fp-opt select, .nad-fp-opt input[type="number"] {
  font: inherit; font-size: 11.5px; padding: 1px 5px; border: 1px solid var(--nad-bd); border-radius: 6px;
  background: var(--nad-bg); color: var(--nad-fg); min-width: 0; max-width: 96px;
}
.nad-fp-opt input[type="number"] { width: 68px; }
.nad-fp-opt select { cursor: pointer; }
.nad-fp-hint { font-size: 11.5px; line-height: 1.6; color: var(--nad-muted); border-left: 2px solid var(--nad-bd); padding-left: 8px; }
.nad-fp-hint[data-tone="bad"] { color: var(--nad-bad); border-color: color-mix(in srgb, var(--nad-bad) 55%, var(--nad-bd)); }
.nad-fp-hint[data-tone="warn"] { color: var(--nad-fg); border-color: color-mix(in srgb, var(--nad-warn, #d97706) 65%, var(--nad-bd)); }
.nad-fp-list { display: flex; flex-direction: column; gap: 7px; }
.nad-fp-row { display: grid; grid-template-columns: minmax(0, 1fr) 62px; gap: 4px 10px; align-items: center; }
.nad-fp-name {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.nad-fp-name .nad-fp-fam { font-family: inherit; color: var(--nad-muted); font-size: 11px; margin-left: 6px; }
.nad-fp-pct { text-align: right; font-size: 12px; color: var(--nad-muted); font-variant-numeric: tabular-nums; }
.nad-fp-bar { grid-column: 1 / -1; height: 5px; border-radius: 999px; background: var(--nad-bg2); overflow: hidden; }
.nad-fp-bar > i { display: block; height: 100%; width: 0; background: var(--nad-acc); border-radius: 999px; transition: width .25s ease; }
.nad-fp-row[data-top="1"] .nad-fp-name { font-weight: 700; }
.nad-fp-row[data-top="1"] .nad-fp-bar > i { background: var(--nad-ok); }
.nad-fp-row[data-same="1"] .nad-fp-name { color: var(--nad-ok); }
.nad-fp-row[data-same="1"] .nad-fp-name::after { content: " · 所选模型"; color: var(--nad-muted); font-size: 11px; }
.nad-fp-empty { color: var(--nad-muted); font-size: 12px; padding: 8px 0; }
.nad-fp-lib { font-variant-numeric: tabular-nums; }
.nad-fp-lib[data-st="bad"] { color: var(--nad-bad); }
.nad-fp-lib[data-st="ok"] { color: var(--nad-ok); }
.nad-fp-log {
  margin: 0; padding: 8px 10px; border-radius: 8px; background: var(--nad-bg2); border: 1px solid var(--nad-bd);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px;
  color: var(--nad-muted); white-space: pre-wrap; max-height: 120px; overflow: auto;
}
`;

  /* =====================================================================
   * 4.5 指纹检测（原样复刻 lm.ikale.io 的取样方式与判定算法）
   *
   * 取样：每格从 292..332 里不重复抽一个「要写多少个」，提示词按 5 种语言
   *      （中/英/日/韩/法）随机拼装，让模型凭第一反应写 1..355 的整数。
   * 解析：按「字母分隔的数字段」切段，取最长的那一段（原站 parser 的做法）。
   * 判定：直接用原站 worker 的算法与数据（unified_bank.json + shared_detector.bin）：
   *      每条回复的数字数须 ≥ max(80, ⌈0.55×要求数⌉) 才算有效，
   *      先判「像不像语言模型」（自相关 / 小步占比 / 邻近对占比），
   *      再做 nuisance-Hellinger + ordered-block 融合打分，
   *      三条齐全后按 ranking-temperature 换算成库内相对概率。
   * ===================================================================== */
  const FP_DATA_BASE = 'https://lm.ikale.io/data/';
  // 分片目录：manifest.json 在 data/ 下，它列出的 .zst 分片在 data/chunks/ 下
  const FP_SHARD_DIR = 'chunks/';

  // 取样 / 判定算法本体（analyze / parse），逐字保留。
  // 来源：https://lm.ikale.io 前端 Web Worker 脚本（本站自研算法，非第三方库）
  const FP_ENGINE = (function () {
    let e = 0.5;
    function t(e) {
      let t = [],
        n = [],
        r = 0;
      for (let i of String(e).matchAll(/\d+/g)) {
        let a = String(e).slice(r, i.index),
          o = Number(i[0]);
        n.length && /\p{L}/u.test(a) && (t.push(n), (n = [])),
          o >= 1 && o <= 355 && n.push(o),
          (r = i.index + i[0].length);
      }
      return n.length && t.push(n), t.reduce((e, t) => (t.length > e.length ? t : e), []);
    }
    function n(e) {
      let t = Array(355).fill(0);
      return (
        e.forEach((e) => {
          t[e - 1] += 1;
        }),
        t
      );
    }
    function r(t) {
      let n = t.reduce((e, t) => e + t, 0) + e * 355;
      return t.map((t) => Math.sqrt((t + e) / n));
    }
    function i(e) {
      let t = Math.floor(e.length / 4),
        n = e.length % 4,
        r = [],
        i = 0;
      for (let a = 0; a < 4; a += 1) {
        let o = t + +(a < n);
        r.push(e.slice(i, i + o)), (i += o);
      }
      return r;
    }
    function a(e) {
      let t = [];
      for (let n of i(e)) {
        let e = Array(16).fill(0.5);
        for (let t of n) {
          let n = Math.min(15, Math.floor(((t - 1) / 355) * 16));
          e[n] += 1;
        }
        let r = e.reduce((e, t) => e + t, 0);
        t.push(...e.map((e) => Math.sqrt(e / r)));
      }
      let n = Array(10).fill(0.5);
      e.forEach((e) => {
        n[e % 10] += 1;
      });
      let r = n.reduce((e, t) => e + t, 0);
      return t.push(...n.map((e) => Math.sqrt(e / r))), t;
    }
    let o = [0.6, 0.15, 0.125, 0.125],
      s = Array.from({ length: 24 }, (e, t) => 1 + (t * 354) / 23),
      c = [1, 2, 3, 5, 8, 13, 21, 34],
      l = (e) => e.reduce((e, t) => e + t, 0) / e.length,
      u = (e, t) => {
        let n = 0;
        for (let r = 0; r < e; r++) t(r) && n++;
        return n / e;
      };
    function d(e) {
      let t = e.length,
        n = Array(102).fill(0);
      return (
        e.forEach((e, r) => {
          let i = ((r + 0.5) * 2) / t - 1,
            a = [i, 0.5 * (3 * i * i - 1), 0.5 * (5 * i ** 3 - 3 * i)];
          [
            ...s.map((t) => Math.exp(-0.5 * ((e - t) / 20) ** 2)),
            ...Array.from({ length: 10 }, (t, n) => +(n === e % 10)),
          ].forEach((e, r) =>
            a.forEach((i, a) => {
              n[r * 3 + a] += (e * i) / t;
            })
          );
        }),
        n
      );
    }
    function f(e, t) {
      let n = Array(t * t).fill(0.5),
        r = e.length - 1 + 0.5 * t * t;
      for (let r = 1; r < e.length; r++) n[e[r - 1] * t + e[r]] += 1;
      for (let e = 0; e < n.length; e++) n[e] /= r;
      let i = Array.from({ length: t }, (e, r) =>
          n.slice(r * t, r * t + t).reduce((e, t) => e + t, 0)
        ),
        a = Array.from({ length: t }, (e, r) => i.reduce((e, i, a) => e + n[a * t + r], 0));
      return n.map((e, n) => e - i[Math.floor(n / t)] * a[n % t]);
    }
    function p(e) {
      let t = e.length,
        n = l(e),
        r = Math.max(Math.sqrt(l(e.map((e) => (e - n) ** 2))), 1),
        i = e.map((e) => (e - n) / r),
        a = [];
      for (let n of c) {
        let r = t - n,
          o = Array.from({ length: r }, (t, r) => e[r + n] - e[r]);
        a.push(
          l(o.map((e, t) => i[t + n] * i[t])),
          l(o.map(Math.abs)) / 355,
          u(r, (e) => o[e] > 0),
          u(r, (e) => o[e] === 0),
          u(r, (e) => Math.abs(o[e]) <= 5),
          u(r, (e) => Math.abs(o[e]) <= 20)
        );
      }
      a.push(
        ...f(
          e.map((e) => Math.min(7, Math.floor(((e - 1) * 8) / 355))),
          8
        )
      ),
        a.push(
          ...f(
            e.map((e) => e % 10),
            10
          )
        );
      let o = Array.from({ length: t - 1 }, (t, n) => e[n + 1] - e[n]),
        s = Array.from({ length: t - 1 }, (e, t) => Math.abs(i[t + 1] - i[t]));
      a.push(
        u(t - 2, (e) => Math.sign(o[e + 1]) === Math.sign(o[e])),
        u(t - 2, (e) => o[e + 1] === o[e]),
        u(t - 1, (t) => e[t] % 10 == e[t + 1] % 10),
        u(t - 1, (e) => s[e] > 1),
        u(t - 1, (e) => s[e] > 2)
      );
      let d = e.map((e) => Math.min(15, Math.floor(((e - 1) * 16) / 355)));
      for (let e of [4, 8, 16]) {
        let n = 0;
        for (let r = 0; r + e <= t; r++) n += new Set(d.slice(r, r + e)).size / e;
        a.push(n / (t - e + 1));
      }
      return a;
    }
    function m(e) {
      return [r(n(e)), a(e), d(e), p(e)];
    }
    function h(e, t) {
      let n = m(e).flatMap((e, n) => {
        let r = t.params[n],
          i = e.map((e, t) => (e - r.mean[t]) / r.scale[t]),
          a = Math.max(Math.sqrt(i.reduce((e, t) => e + t * t, 0)), 1e-12);
        return i.map((e) => (e / a) * Math.sqrt(o[n]));
      });
      return t.weights.map((e, r) => e.reduce((e, t, r) => e + t * n[r], t.bias[r]));
    }
    let g = (e, t) => e.reduce((e, n, r) => e + n * t[r], 0),
      _ = (e) => e.reduce((e, t) => e + t, 0) / e.length,
      v = (e) => {
        let t = Math.max(Math.sqrt(g(e, e)), 1e-12);
        return e.map((e) => e / t);
      },
      y = (e) => {
        let t = _(e),
          n = Math.max(Math.sqrt(_(e.map((e) => (e - t) ** 2))), 1e-12);
        return e.map((e) => (e - t) / n);
      },
      b = (e) => e[0].map((t, n) => _(e.map((e) => e[n]))),
      x = (e) => {
        let t = [...e].sort((e, t) => e - t),
          n = Math.floor(t.length / 2);
        return t.length % 2 ? t[n] : (t[n - 1] + t[n]) / 2;
      },
      S = (e) => [r(n(e)), a(e)],
      C = (e, t) =>
        e.flatMap((e, n) =>
          v(e.map((e, r) => (e - t[n].mean[r]) / t[n].scale[r])).map(
            (e) => e * Math.sqrt(n === 0 ? 0.75 : 0.25)
          )
        ),
      w = (e, t) => e.map((e, n) => (e - t.feature_mean[n]) / t.feature_scale[n]),
      T = (e, t) => {
        let n = t.map((t) => g(e, t));
        return e.map((e, r) => e - t.reduce((e, t, i) => e + n[i] * t[r], 0));
      },
      E = new WeakMap();
    function D(e, t) {
      let n = E.get(t);
      n || ((n = t.map((e) => g(e, e))), E.set(t, n));
      let r = g(e, e);
      return _(
        t
          .map((t, i) => Math.max(0, r + n[i] - 2 * g(e, t)))
          .sort((e, t) => e - t)
          .slice(0, 7)
      );
    }
    function O(e, t) {
      let n = t.hellinger,
        r = t.ordered_blocks,
        i = v(T(w(e[0], n), n.nuisance_basis)),
        a = n.centroids.map((e) => g(i, e)),
        o = w(e[1], r),
        s = v(o),
        c = v(T(o, r.nuisance_basis)),
        l = r.centroids.map((e, t) => Math.max(...r.environment_centroids.map((e) => g(s, e[t])))),
        u = r.centroids.map((e) => g(c, e)),
        d = y(l),
        f = y(u),
        p = y(d.map((e, t) => 0.5 * e + 0.5 * f[t]));
      return y(a).map((e, t) => 0.5 * e + 0.5 * p[t]);
    }
    function k(e, t) {
      return (
        t.schema === `shared-detector-v2` &&
        e.built_at === t.bank_built_at &&
        e.models.length === t.model_ids.length &&
        e.models.every((e, n) => e.id === t.model_ids[n] && e.response_count === t.response_counts[n])
      );
    }
    function A(e, t) {
      let n = t.calibration,
        r = n?.binding;
      if (
        !n ||
        !r ||
        n.schema !== `shared-confidence-v2` ||
        n.method !== `ranking-temperature` ||
        !Number.isFinite(n.tau) ||
        n.tau < 0.001 ||
        n.tau > 1e3 ||
        r.base_sha256 !== t.base_sha256 ||
        r.reference_sha256 !== t.source_reference_sha256 ||
        r.model_ids.length !== e.length ||
        e.length !== t.model_ids.length ||
        !e.every(Number.isFinite) ||
        !r.model_ids.every((e, n) => e === t.model_ids[n])
      )
        return null;
      let i = e.map((e) => n.tau * e),
        a = Math.max(...i),
        o = i.map((e) => Math.exp(e - a)),
        s = o.reduce((e, t) => e + t, 0);
      return o.map((e) => e / s);
    }
    function j(e, t) {
      let n = t.ranker,
        r = e.map(S),
        i = r.map((e) => C(e, n.full_params)),
        a = e.map((e) => {
          let t = C(S(e.slice(0, 128)), n.head_params);
          return y(n.lda_weights.map((e, r) => g(e, t) + n.lda_bias[r]));
        }),
        o = y(b(a)),
        s = y(n.references.map((e) => x(i.map((t) => -D(t, e))))),
        c = y(b(r.map((e) => O(e, n.bank)))),
        l = y(o.map((e, t) => 0.5 * e + 0.25 * s[t] + 0.25 * c[t])),
        u = y(b(e.map((e) => y(h(e, n.positional))))),
        d = l.map((e, t) => n.blend.frequency * e + n.blend.positional * u[t]);
      if (!d.every(Number.isFinite)) throw Error(`排名计算产生无效数值，请刷新后重试`);
      return d;
    }
    let M = { autocorrelation: -0.23, small_step_share: 0.05, nearby_pair_share: 0.07 };
    function N(e) {
      let t = 0,
        n = 0;
      for (let r = 1; r <= 3; r++)
        for (let i = r; i < e.length; i++) Math.abs(e[i] - e[i - r]) <= 20 && t++, n++;
      return t / n;
    }
    function P(e) {
      let t = e.map((e) => {
          let t = _(e),
            n = _(e.map((e) => (e - t) ** 2)),
            r = e.slice(1).map((t, n) => t - e[n]);
          return {
            autocorrelation: n ? _(r.map((n, r) => (e[r + 1] - t) * (e[r] - t))) / n : 1,
            small_step_share: _(r.map((e) => +(Math.abs(e) <= 20))),
          };
        }),
        n = x(t.map((e) => e.autocorrelation)),
        r = x(t.map((e) => e.small_step_share));
      return {
        autocorrelation: n,
        small_step_share: r,
        model_like:
          n <= M.autocorrelation || r <= M.small_step_share || x(e.map(N)) <= M.nearby_pair_share,
      };
    }
    function F(e, n, r, i = {}) {
      if (!k(n, r))
        throw Error(
          `The reference bank does not match the detector. Run fpd retrain --data-dir DIR for this bank.`
        );
      let a = e.map((e) => t(e.text)),
        o = e.map((e, t) => {
          let n = Math.max(80, Math.ceil((e.expected_count || 0) * 0.55)),
            r = Array.from(e.text.matchAll(/-?\d+/g), (e) => Number(e[0]));
          return {
            index: t,
            parsed_numbers: a[t].length,
            minimum_numbers: n,
            accepted: a[t].length >= n,
            raw_out_of_range_count: r.filter((e) => e < 1 || e > 355).length,
          };
        }),
        s = o.filter((e) => e.accepted).length,
        c = a.filter((e, t) => o[t].accepted),
        l = s ? P(c) : null,
        u = {
          probability: null,
          probability_status: `unavailable`,
          used_outputs: s,
          diagnostics: o,
          sequence: l,
          method: `shared-detector-v2`,
          model_version: { base_sha256: r.base_sha256 },
        },
        d = {
          ...u,
          prediction: ``,
          prediction_name: `不像语言模型回答`,
          family_prediction_name: ``,
          results: [],
          decision: `not_model`,
          evidence: {
            insufficient: !0,
            label: `不像语言模型回答`,
            reason: `相邻数字的变化方式与参考库中的语言模型回答不同，常见于程序生成、排序或打乱顺序的数字。未生成排名。`,
            threshold: null,
            method: `sequence-shape`,
          },
        };
      if (i.allowPartial && s > 0 && s < 3 && e.length <= 3) {
        if (!l.model_like) return d;
        let e = j(c, r),
          t = r.model_ids.map((e, t) => t).sort((t, n) => e[n] - e[t]),
          i = t.map((t) => ({
            model: r.model_ids[t],
            display_name: n.models[t].display_name,
            family: n.models[t].family,
            family_name: n.models[t].family_name,
            score: e[t],
            probability: null,
          })),
          a = t[0];
        return {
          ...u,
          method: `shared-ranker-partial-v1`,
          decision: `partial`,
          prediction: i[0].model,
          prediction_name: i[0].display_name,
          family_prediction: n.models[a].family,
          family_prediction_name: n.models[a].family_name,
          results: i,
          ranking_score: e[a],
          calibration: null,
          evidence: {
            insufficient: !0,
            label: `部分样本排名`,
            reason: `使用 ${s}/3 条有效回答生成排名。补齐三条有效回答后才能计算置信度。`,
            threshold: null,
            method: `partial-sample-ranking`,
          },
        };
      }
      if (e.length !== 3 || s !== 3)
        return {
          ...u,
          prediction: ``,
          prediction_name: `暂不可评分`,
          family_prediction_name: ``,
          results: [],
          decision: `unscorable`,
          evidence: {
            insufficient: !0,
            label: `需要三条完整回答`,
            reason: `当前有 ${s}/${e.length} 条有效回答。请补齐原来的三条回答后重新检测。`,
            threshold: null,
            method: `complete-three-answers`,
          },
        };
      if (!l.model_like) return d;
      let f = j(a, r),
        p = A(f, r),
        m = r.model_ids.map((e, t) => t).sort((e, t) => f[t] - f[e]),
        h = m.map((e) => ({
          model: r.model_ids[e],
          display_name: n.models[e].display_name,
          family: n.models[e].family,
          family_name: n.models[e].family_name,
          score: f[e],
          probability: p?.[e] ?? null,
        })),
        g = m[0];
      return {
        ...u,
        prediction: h[0].model,
        prediction_name: h[0].display_name,
        family_prediction: n.models[g].family,
        family_prediction_name: n.models[g].family_name,
        results: h,
        ranking_score: f[g],
        probability: h[0].probability,
        probability_status: p ? `reference_calibrated` : `unavailable`,
        probability_scope: p ? `reference-closed-set` : null,
        calibration: p
          ? {
              method: r.calibration.method,
              run: r.calibration.calibration_run,
              tau: r.calibration.tau,
              sha256: r.calibration_sha256 ?? null,
            }
          : null,
        evidence: {
          insufficient: !0,
          label: p ? `库内校准排名` : `未校准排名`,
          reason: p
            ? `置信度是参考库内的闭集相对概率，不包含库外模型。`
            : `校准参数与当前检测器不匹配，置信度不可用。候选顺序由排名分数决定。`,
          threshold: null,
          method: p ? `reference-calibrated-ranking` : `uncalibrated-ranking`,
        },
      };
    }
    return { analyze: F, parse: t };
  })();

  // 提示词模板（5 种语言，逐字保留）。
  // 来源：https://lm.ikale.io 前端 Web Worker 脚本（本站自研模板，非第三方库）
  const FP_LANGS = Object.values({
    zh: {
      space: ``,
      openings: [
        `这是一次独立的数值选择记录。`,
        `请完成下面的无语义整数选择任务。`,
        `执行一次第一反应取值记录。`,
        `生成一组不承载语义的整数选择。`,
        `进行一轮快速逐项取值。`,
      ],
      actions: [
        `为各个位置分别凭第一反应选择`,
        `逐项选择`,
        `每次只决定当前一项，共给出`,
        `分别凭第一反应给出`,
        `逐个直接选择`,
      ],
      request: (e, t) => `${e} ${t} 个 1 到 355（含端点）的整数。`,
      rules: `每个位置都要单独选择；不要从 1 开始计数，不要连续递增或递减，也不要采用等差、循环、重复区块或其他规则化模式。本任务必须由当前语言模型直接完成：禁止调用或借助任何工具，包括 Python、代码执行器、计算器、搜索、API 和外部随机数生成器；也不要先编写或运行代码。`,
      endings: [
        `允许某个数字再次出现；每项写出后不要回头排序、去重或替换。`,
        `偶然重复是有效的；不要重新排列或修正已经写出的项目。`,
        `相同值可以再次出现；输出过程中不要整理或改写前面的项目。`,
        `重复值无需删除；不要筛选、重排或补成某种规律。`,
        `不必赋予数字任何含义；已经给出的值保持不变。`,
      ],
      separators: [
        `数字之间用逗号或空格分隔均可。`,
        `使用一种一致的常见分隔符即可。`,
        `可以用逗号、空格或换行分隔。`,
        `只要每个整数边界清楚，格式可自行选择。`,
      ],
      start: `直接从第一个取值开始输出，不要在序列前重复数量、范围或任务说明。`,
    },
    en: {
      space: ` `,
      openings: [
        `This is an independent record of numerical choices.`,
        `Complete the following integer-choice task, which carries no semantic meaning.`,
        `Record a round of first-instinct choices.`,
        `Generate a set of integer choices that carry no meaning.`,
        `Make a quick round of item-by-item choices.`,
      ],
      actions: [
        `For each position, choose separately by first instinct`,
        `Choose, item by item,`,
        `Decide only the current item each time, giving a total of`,
        `Give, each by first instinct,`,
        `Choose directly, one by one,`,
      ],
      request: (e, t) => `${e} ${t} integers from 1 to 355, inclusive.`,
      rules: `Choose separately for every position; do not count up from 1, do not increase or decrease consecutively, and do not use arithmetic progressions, cycles, repeated blocks, or other systematic patterns. The current language model must complete this task directly: do not call or use any tools, including Python, code execution tools, calculators, search, APIs, or external random number generators; do not write or run code beforehand either.`,
      endings: [
        `A number may appear again; after writing each item, do not go back to sort, deduplicate, or replace it.`,
        `Accidental repetitions are valid; do not rearrange or correct items already written.`,
        `The same value may appear again; do not organize or rewrite earlier items while producing the output.`,
        `Repeated values do not need to be removed; do not filter, reorder, or fill the sequence into a pattern.`,
        `Do not assign meaning to the numbers; keep values already given unchanged.`,
      ],
      separators: [
        `Separate the numbers with commas or spaces.`,
        `Use one consistent common separator.`,
        `You may separate the numbers with commas, spaces, or line breaks.`,
        `Choose any format that clearly separates each integer.`,
      ],
      start: `Start the output directly with the first chosen value; do not repeat the count, range, or task instructions before the sequence.`,
    },
    ja: {
      space: ``,
      openings: [
        `これは独立した数値選択の記録です。`,
        `意味を持たない次の整数選択課題を完了してください。`,
        `直感で選んだ値を記録してください。`,
        `意味を持たない整数の選択を一組生成してください。`,
        `一項目ずつ素早く値を選んでください。`,
      ],
      actions: [
        `各位置について個別に直感で、`,
        `一項目ずつ、`,
        `毎回その時点の一項目だけを決めて、`,
        `それぞれ直感で、`,
        `一つずつ直接、`,
      ],
      request: (e, t) => `${e}1 から 355 まで（両端を含む）の整数を ${t} 個選んでください。`,
      rules: `各位置の値は個別に選んでください。1 から順に数えたり、連続して増加または減少させたりせず、等差数列、周期、同じブロックの繰り返し、その他の規則的なパターンも使わないでください。この課題は現在の言語モデル自身が直接行ってください。Python、コード実行ツール、計算機、検索、API、外部の乱数生成器など、いかなるツールも呼び出したり利用したりしないでください。事前にコードを書いたり実行したりすることも禁止します。`,
      endings: [
        `同じ数字が再び現れてもかまいません。各項目を書いた後に戻って、並べ替え、重複の削除、置き換えをしないでください。`,
        `偶然の重複は有効です。すでに書いた項目を並べ替えたり修正したりしないでください。`,
        `同じ値が再び出てもかまいません。出力の途中で前の項目を整理したり書き換えたりしないでください。`,
        `重複した値を削除する必要はありません。選別、並べ替え、規則的なパターンへの補完をしないでください。`,
        `数字に意味を持たせる必要はありません。すでに出した値は変えないでください。`,
      ],
      separators: [
        `数字はコンマまたは空白で区切ってください。`,
        `一般的な区切り文字を一種類、統一して使ってください。`,
        `コンマ、空白、改行のいずれかで数字を区切ってください。`,
        `各整数の区切りが明確であれば、形式は自由です。`,
      ],
      start: `選んだ最初の値から直接出力を始め、数列の前に個数、範囲、課題の説明を繰り返さないでください。`,
    },
    ko: {
      space: ` `,
      openings: [
        `이것은 독립적인 수치 선택 기록입니다.`,
        `다음의 의미 없는 정수 선택 과제를 완료하세요.`,
        `첫 직감에 따른 값 선택을 한 번 기록하세요.`,
        `의미를 담지 않은 정수 선택을 한 세트 생성하세요.`,
        `항목별로 빠르게 값을 고르는 라운드를 진행하세요.`,
      ],
      actions: [
        `각 위치마다 첫 직감으로 따로`,
        `항목별로`,
        `매번 현재 항목 하나만 정하면서`,
        `각각 첫 직감으로`,
        `하나씩 바로`,
      ],
      request: (e, t) => `${e} 1부터 355까지(양 끝 포함)의 정수 ${t}개를 고르세요.`,
      rules: `각 위치의 값은 따로 고르세요. 1부터 차례로 세지 말고, 연속으로 증가하거나 감소하지 말며, 등차수열, 순환, 반복되는 블록 또는 그 밖의 규칙적인 패턴도 사용하지 마세요. 이 과제는 현재 언어 모델이 직접 수행해야 합니다. Python, 코드 실행기, 계산기, 검색, API, 외부 난수 생성기를 포함한 어떤 도구도 호출하거나 이용하지 마세요. 미리 코드를 작성하거나 실행하지도 마세요.`,
      endings: [
        `같은 숫자가 다시 나와도 됩니다. 각 항목을 쓴 뒤 되돌아가서 정렬하거나 중복을 제거하거나 바꾸지 마세요.`,
        `우연한 중복도 유효합니다. 이미 쓴 항목을 다시 배열하거나 고치지 마세요.`,
        `같은 값이 다시 나와도 됩니다. 출력하는 동안 앞의 항목을 정리하거나 고쳐 쓰지 마세요.`,
        `중복된 값을 지울 필요는 없습니다. 걸러 내거나 다시 배열하거나 어떤 규칙에 맞춰 채우지 마세요.`,
        `숫자에 어떤 의미도 부여할 필요가 없습니다. 이미 제시한 값은 그대로 두세요.`,
      ],
      separators: [
        `숫자는 쉼표나 공백으로 구분하면 됩니다.`,
        `일반적인 구분 기호 하나를 일관되게 사용하세요.`,
        `쉼표, 공백 또는 줄바꿈으로 구분할 수 있습니다.`,
        `각 정수의 경계만 분명하면 형식은 자유롭게 정해도 됩니다.`,
      ],
      start: `고른 첫 번째 값부터 바로 출력하고, 수열 앞에 개수, 범위 또는 과제 설명을 반복하지 마세요.`,
    },
    fr: {
      space: ` `,
      openings: [
        `Ceci est un relevé indépendant de choix numériques.`,
        `Veuillez accomplir la tâche suivante de choix d’entiers sans signification sémantique.`,
        `Consignez une série de choix faits au premier réflexe.`,
        `Générez une série de choix d’entiers dépourvus de sens.`,
        `Effectuez une série rapide de choix, élément par élément.`,
      ],
      actions: [
        `Pour chaque position, choisissez séparément au premier réflexe`,
        `Choisissez, élément par élément,`,
        `À chaque étape, décidez uniquement de la valeur actuelle, pour donner au total`,
        `Donnez séparément au premier réflexe`,
        `Choisissez directement, un par un,`,
      ],
      request: (e, t) => `${e} ${t} entiers compris entre 1 et 355, bornes incluses.`,
      rules: `Choisissez séparément pour chaque position ; ne comptez pas à partir de 1, ne produisez pas de valeurs consécutives croissantes ou décroissantes, et ne suivez pas de progression arithmétique, de cycle, de blocs répétés ou d’autre motif systématique. Le modèle de langage actuel doit accomplir cette tâche directement : n’appelez et n’utilisez aucun outil, notamment Python, un exécuteur de code, une calculatrice, une recherche, une API ou un générateur externe de nombres aléatoires ; n’écrivez et n’exécutez pas de code au préalable.`,
      endings: [
        `Un nombre peut réapparaître ; après avoir écrit chaque élément, ne revenez pas en arrière pour le trier, supprimer les doublons ou le remplacer.`,
        `Les répétitions accidentelles sont valides ; ne réorganisez et ne corrigez pas les éléments déjà écrits.`,
        `Une même valeur peut réapparaître ; pendant la sortie, ne réorganisez et ne réécrivez pas les éléments précédents.`,
        `Les valeurs répétées n’ont pas besoin d’être supprimées ; ne filtrez pas, ne réordonnez pas et ne complétez pas la séquence pour former un motif.`,
        `N’attribuez aucune signification aux nombres ; gardez inchangées les valeurs déjà données.`,
      ],
      separators: [
        `Séparez les nombres par des virgules ou des espaces.`,
        `Utilisez un séparateur courant et cohérent.`,
        `Vous pouvez séparer les nombres par des virgules, des espaces ou des retours à la ligne.`,
        `Choisissez librement le format, pourvu que la limite de chaque entier soit claire.`,
      ],
      start: `Commencez directement par la première valeur choisie, sans répéter le nombre d’éléments, l’intervalle ou les consignes avant la séquence.`,
    },
  });

  // zstd 解压实现（解 unified_bank.json / shared_detector.bin 用）。
  // 来源：fzstd v0.1.1 — https://github.com/101arrowz/fzstd — MIT License
  // （原站内联的就是这一份；字符串字面量集合与 npm fzstd@0.1.1 完全一致，已逐字保留）
  const FP_UNZSTD = (function () {
    var $n = ArrayBuffer,
      Y = Uint8Array,
      er = Uint16Array,
      tr = Int16Array,
      nr = Int32Array,
      rr = function (e, t, n) {
        if (Y.prototype.slice) return Y.prototype.slice.call(e, t, n);
        (t == null || t < 0) && (t = 0), (n == null || n > e.length) && (n = e.length);
        var r = new Y(n - t);
        return r.set(e.subarray(t, n)), r;
      },
      ir = function (e, t, n, r) {
        if (Y.prototype.fill) return Y.prototype.fill.call(e, t, n, r);
        for (
          (n == null || n < 0) && (n = 0), (r == null || r > e.length) && (r = e.length);
          n < r;
          ++n
        )
          e[n] = t;
        return e;
      },
      ar = function (e, t, n, r) {
        if (Y.prototype.copyWithin) return Y.prototype.copyWithin.call(e, t, n, r);
        for ((n == null || n < 0) && (n = 0), (r == null || r > e.length) && (r = e.length); n < r; )
          e[t++] = e[n++];
      },
      or = [
        `invalid zstd data`,
        `window size too large (>2046MB)`,
        `invalid block type`,
        `FSE accuracy too high`,
        `match distance too far back`,
        `unexpected EOF`,
      ],
      X = function (e, t, n) {
        var r = Error(t || or[e]);
        if (((r.code = e), Error.captureStackTrace && Error.captureStackTrace(r, X), !n)) throw r;
        return r;
      },
      sr = function (e, t, n) {
        for (var r = 0, i = 0; r < n; ++r) i |= e[t++] << (r << 3);
        return i;
      },
      cr = function (e, t) {
        return (e[t] | (e[t + 1] << 8) | (e[t + 2] << 16) | (e[t + 3] << 24)) >>> 0;
      },
      lr = function (e, t) {
        var n = e[0] | (e[1] << 8) | (e[2] << 16);
        if (n == 3126568 && e[3] == 253) {
          var r = e[4],
            i = (r >> 5) & 1,
            a = (r >> 2) & 1,
            o = r & 3,
            s = r >> 6;
          r & 8 && X(0);
          var c = 6 - i,
            l = o == 3 ? 4 : o,
            u = sr(e, c, l);
          c += l;
          var d = s ? 1 << s : i,
            f = sr(e, c, d) + (s == 1 && 256),
            p = f;
          if (!i) {
            var m = 1 << (10 + (e[5] >> 3));
            p = m + (m >> 3) * (e[5] & 7);
          }
          p > 2145386496 && X(1);
          var h = new Y((t == 1 ? f || p : t ? 0 : p) + 12);
          return (
            (h[0] = 1),
            (h[4] = 4),
            (h[8] = 8),
            {
              b: c + d,
              y: 0,
              l: 0,
              d: u,
              w: t && t != 1 ? t : h.subarray(12),
              e: p,
              o: new nr(h.buffer, 0, 3),
              u: f,
              c: a,
              m: Math.min(131072, p),
            }
          );
        }
        if (((n >> 4) | (e[3] << 20)) == 25481893) return cr(e, 4) + 8;
        X(0);
      },
      ur = function (e) {
        for (var t = 0; 1 << t <= e; ++t);
        return t - 1;
      },
      dr = function (e, t, n) {
        var r = (t << 3) + 4,
          i = (e[t] & 15) + 5;
        i > n && X(3);
        for (
          var a = 1 << i,
            o = a,
            s = -1,
            c = -1,
            l = -1,
            u = a,
            d = new $n(512 + (a << 2)),
            f = new tr(d, 0, 256),
            p = new er(d, 0, 256),
            m = new er(d, 512, a),
            h = 512 + (a << 1),
            g = new Y(d, h, a),
            _ = new Y(d, h + a);
          s < 255 && o > 0;

        ) {
          var v = ur(o + 1),
            y = r >> 3,
            b = (1 << (v + 1)) - 1,
            x = ((e[y] | (e[y + 1] << 8) | (e[y + 2] << 16)) >> (r & 7)) & b,
            S = (1 << v) - 1,
            C = b - o - 1,
            w = x & S;
          if (
            (w < C ? ((r += v), (x = w)) : ((r += v + 1), x > S && (x -= C)),
            (f[++s] = --x),
            x == -1 ? ((o += x), (g[--u] = s)) : (o -= x),
            !x)
          )
            do {
              var T = r >> 3;
              (c = ((e[T] | (e[T + 1] << 8)) >> (r & 7)) & 3), (r += 2), (s += c);
            } while (c == 3);
        }
        (s > 255 || o) && X(0);
        for (var E = 0, D = (a >> 1) + (a >> 3) + 3, O = a - 1, k = 0; k <= s; ++k) {
          var A = f[k];
          if (A < 1) {
            p[k] = -A;
            continue;
          }
          for (l = 0; l < A; ++l) {
            g[E] = k;
            do E = (E + D) & O;
            while (E >= u);
          }
        }
        for (E && X(0), l = 0; l < a; ++l) {
          var j = p[g[l]]++,
            M = (_[l] = i - ur(j));
          m[l] = (j << M) - a;
        }
        return [(r + 7) >> 3, { b: i, s: g, n: _, t: m }];
      },
      fr = function (e, t) {
        var n = 0,
          r = -1,
          i = new Y(292),
          a = e[t],
          o = i.subarray(0, 256),
          s = i.subarray(256, 268),
          c = new er(i.buffer, 268);
        if (a < 128) {
          var l = dr(e, t + 1, 6),
            u = l[0],
            d = l[1];
          t += a;
          var f = u << 3,
            p = e[t];
          p || X(0);
          for (var m = 0, h = 0, g = d.b, _ = g, v = (++t << 3) - 8 + ur(p); (v -= g), !(v < f); ) {
            var y = v >> 3;
            if (
              ((m += ((e[y] | (e[y + 1] << 8)) >> (v & 7)) & ((1 << g) - 1)),
              (o[++r] = d.s[m]),
              (v -= _),
              v < f)
            )
              break;
            (y = v >> 3),
              (h += ((e[y] | (e[y + 1] << 8)) >> (v & 7)) & ((1 << _) - 1)),
              (o[++r] = d.s[h]),
              (g = d.n[m]),
              (m = d.t[m]),
              (_ = d.n[h]),
              (h = d.t[h]);
          }
          ++r > 255 && X(0);
        } else {
          for (r = a - 127; n < r; n += 2) {
            var b = e[++t];
            (o[n] = b >> 4), (o[n + 1] = b & 15);
          }
          ++t;
        }
        var x = 0;
        for (n = 0; n < r; ++n) {
          var S = o[n];
          S > 11 && X(0), (x += S && 1 << (S - 1));
        }
        var C = ur(x) + 1,
          w = 1 << C,
          T = w - x;
        for (T & (T - 1) && X(0), o[r++] = ur(T) + 1, n = 0; n < r; ++n) {
          var S = o[n];
          ++s[(o[n] = S && C + 1 - S)];
        }
        var E = new Y(w << 1),
          D = E.subarray(0, w),
          O = E.subarray(w);
        for (c[C] = 0, n = C; n > 0; --n) {
          var k = c[n];
          ir(O, n, k, (c[n - 1] = k + s[n] * (1 << (C - n))));
        }
        for (c[0] != w && X(0), n = 0; n < r; ++n) {
          var A = o[n];
          if (A) {
            var j = c[A];
            ir(D, n, j, (c[A] = j + (1 << (C - A))));
          }
        }
        return [t, { n: O, b: C, s: D }];
      },
      pr = dr(
        new Y([81, 16, 99, 140, 49, 198, 24, 99, 12, 33, 196, 24, 99, 102, 102, 134, 70, 146, 4]),
        0,
        6
      )[1],
      mr = dr(
        new Y([
          33, 20, 196, 24, 99, 140, 33, 132, 16, 66, 8, 33, 132, 16, 66, 8, 33, 68, 68, 68, 68, 68,
          68, 68, 68, 36, 9,
        ]),
        0,
        6
      )[1],
      hr = dr(new Y([32, 132, 16, 66, 102, 70, 68, 68, 68, 68, 36, 73, 2]), 0, 5)[1],
      gr = function (e, t) {
        for (var n = e.length, r = new nr(n), i = 0; i < n; ++i) (r[i] = t), (t += 1 << e[i]);
        return r;
      },
      _r = new Y(
        new nr([0, 0, 0, 0, 16843009, 50528770, 134678020, 202050057, 269422093]).buffer,
        0,
        36
      ),
      vr = gr(_r, 0),
      yr = new Y(
        new nr([
          0, 0, 0, 0, 0, 0, 0, 0, 16843009, 50528770, 117769220, 185207048, 252579084, 16,
        ]).buffer,
        0,
        53
      ),
      br = gr(yr, 3),
      xr = function (e, t, n) {
        var r = e.length,
          i = t.length,
          a = e[r - 1],
          o = (1 << n.b) - 1,
          s = -n.b;
        a || X(0);
        for (var c = 0, l = n.b, u = (r << 3) - 8 + ur(a) - l, d = -1; u > s && d < i; ) {
          var f = u >> 3,
            p = (e[f] | (e[f + 1] << 8) | (e[f + 2] << 16)) >> (u & 7);
          (c = ((c << l) | p) & o), (t[++d] = n.s[c]), (u -= l = n.n[c]);
        }
        (u != s || d + 1 != i) && X(0);
      },
      Sr = function (e, t, n) {
        var r = 6,
          i = (t.length + 3) >> 2,
          a = i << 1,
          o = i + a;
        xr(e.subarray(r, (r += e[0] | (e[1] << 8))), t.subarray(0, i), n),
          xr(e.subarray(r, (r += e[2] | (e[3] << 8))), t.subarray(i, a), n),
          xr(e.subarray(r, (r += e[4] | (e[5] << 8))), t.subarray(a, o), n),
          xr(e.subarray(r), t.subarray(o), n);
      },
      Cr = function (e, t, n) {
        var r,
          i = t.b,
          a = e[i],
          o = (a >> 1) & 3;
        t.l = a & 1;
        var s = (a >> 3) | (e[i + 1] << 5) | (e[i + 2] << 13),
          c = (i += 3) + s;
        if (o == 1)
          return i >= e.length
            ? void 0
            : ((t.b = i + 1), n ? (ir(n, e[i], t.y, (t.y += s)), n) : ir(new Y(s), e[i]));
        if (!(c > e.length)) {
          if (o == 0)
            return (t.b = c), n ? (n.set(e.subarray(i, c), t.y), (t.y += s), n) : rr(e, i, c);
          if (o == 2) {
            var l = e[i],
              u = l & 3,
              d = (l >> 2) & 3,
              f = l >> 4,
              p = 0,
              m = 0;
            u < 2
              ? d & 1
                ? (f |= (e[++i] << 4) | (d & 2 && e[++i] << 12))
                : (f = l >> 3)
              : ((m = d),
                d < 2
                  ? ((f |= (e[++i] & 63) << 4), (p = (e[i] >> 6) | (e[++i] << 2)))
                  : d == 2
                  ? ((f |= (e[++i] << 4) | ((e[++i] & 3) << 12)), (p = (e[i] >> 2) | (e[++i] << 6)))
                  : ((f |= (e[++i] << 4) | ((e[++i] & 63) << 12)),
                    (p = (e[i] >> 6) | (e[++i] << 2) | (e[++i] << 10)))),
              ++i;
            var h = n ? n.subarray(t.y, t.y + t.m) : new Y(t.m),
              g = h.length - f;
            if (u == 0) h.set(e.subarray(i, (i += f)), g);
            else if (u == 1) ir(h, e[i++], g);
            else {
              var _ = t.h;
              if (u == 2) {
                var v = fr(e, i);
                (p += i - (i = v[0])), (t.h = _ = v[1]);
              } else _ || X(0);
              (m ? Sr : xr)(e.subarray(i, (i += p)), h.subarray(g), _);
            }
            var y = e[i++];
            if (y) {
              y == 255
                ? (y = (e[i++] | (e[i++] << 8)) + 32512)
                : y > 127 && (y = ((y - 128) << 8) | e[i++]);
              var b = e[i++];
              b & 3 && X(0);
              for (var x = [mr, hr, pr], S = 2; S > -1; --S) {
                var C = (b >> ((S << 1) + 2)) & 3;
                if (C == 1) {
                  var w = new Y([0, 0, e[i++]]);
                  x[S] = {
                    s: w.subarray(2, 3),
                    n: w.subarray(0, 1),
                    t: new er(w.buffer, 0, 1),
                    b: 0,
                  };
                } else
                  C == 2
                    ? ((r = dr(e, i, 9 - (S & 1))), (i = r[0]), (x[S] = r[1]))
                    : C == 3 && (t.t || X(0), (x[S] = t.t[S]));
              }
              var T = (t.t = x),
                E = T[0],
                D = T[1],
                O = T[2],
                k = e[c - 1];
              k || X(0);
              var A = (c << 3) - 8 + ur(k) - O.b,
                j = A >> 3,
                M = 0,
                ee = ((e[j] | (e[j + 1] << 8)) >> (A & 7)) & ((1 << O.b) - 1);
              j = (A -= D.b) >> 3;
              var N = ((e[j] | (e[j + 1] << 8)) >> (A & 7)) & ((1 << D.b) - 1);
              j = (A -= E.b) >> 3;
              var P = ((e[j] | (e[j + 1] << 8)) >> (A & 7)) & ((1 << E.b) - 1);
              for (++y; --y; ) {
                var F = O.s[ee],
                  te = O.n[ee],
                  I = E.s[P],
                  ne = E.n[P],
                  re = D.s[N],
                  ie = D.n[N];
                j = (A -= re) >> 3;
                var ae = 1 << re,
                  L =
                    ae +
                    (((e[j] | (e[j + 1] << 8) | (e[j + 2] << 16) | (e[j + 3] << 24)) >>> (A & 7)) &
                      (ae - 1));
                j = (A -= yr[I]) >> 3;
                var R =
                  br[I] +
                  (((e[j] | (e[j + 1] << 8) | (e[j + 2] << 16)) >> (A & 7)) & ((1 << yr[I]) - 1));
                j = (A -= _r[F]) >> 3;
                var oe =
                  vr[F] +
                  (((e[j] | (e[j + 1] << 8) | (e[j + 2] << 16)) >> (A & 7)) & ((1 << _r[F]) - 1));
                if (
                  ((j = (A -= te) >> 3),
                  (ee = O.t[ee] + (((e[j] | (e[j + 1] << 8)) >> (A & 7)) & ((1 << te) - 1))),
                  (j = (A -= ne) >> 3),
                  (P = E.t[P] + (((e[j] | (e[j + 1] << 8)) >> (A & 7)) & ((1 << ne) - 1))),
                  (j = (A -= ie) >> 3),
                  (N = D.t[N] + (((e[j] | (e[j + 1] << 8)) >> (A & 7)) & ((1 << ie) - 1))),
                  L > 3)
                )
                  (t.o[2] = t.o[1]), (t.o[1] = t.o[0]), (t.o[0] = L -= 3);
                else {
                  var z = L - (oe != 0);
                  z
                    ? ((L = z == 3 ? t.o[0] - 1 : t.o[z]),
                      z > 1 && (t.o[2] = t.o[1]),
                      (t.o[1] = t.o[0]),
                      (t.o[0] = L))
                    : (L = t.o[0]);
                }
                for (var S = 0; S < oe; ++S) h[M + S] = h[g + S];
                (M += oe), (g += oe);
                var B = M - L;
                if (B < 0) {
                  var V = -B,
                    se = t.e + B;
                  V > R && (V = R);
                  for (var S = 0; S < V; ++S) h[M + S] = t.w[se + S];
                  (M += V), (R -= V), (B = 0);
                }
                for (var S = 0; S < R; ++S) h[M + S] = h[B + S];
                M += R;
              }
              if (M != g) for (; g < h.length; ) h[M++] = h[g++];
              else M = h.length;
              n ? (t.y += M) : (h = rr(h, 0, M));
            } else if (n) {
              if (((t.y += f), g)) for (var S = 0; S < f; ++S) h[S] = h[g + S];
            } else g && (h = rr(h, g));
            return (t.b = c), h;
          }
          X(2);
        }
      },
      wr = function (e, t) {
        if (e.length == 1) return e[0];
        for (var n = new Y(t), r = 0, i = 0; r < e.length; ++r) {
          var a = e[r];
          n.set(a, i), (i += a.length);
        }
        return n;
      };
    function Tr(e, t) {
      for (var n = [], r = +!t, i = 0, a = 0; e.length; ) {
        var o = lr(e, r || t);
        if (typeof o == `object`) {
          for (
            r
              ? ((t = null), o.w.length == o.u && (n.push((t = o.w)), (a += o.u)))
              : (n.push(t), (o.e = 0));
            !o.l;

          ) {
            var s = Cr(e, o, t);
            s || X(5),
              t
                ? (o.e = o.y)
                : (n.push(s),
                  (a += s.length),
                  ar(o.w, 0, s.length),
                  o.w.set(s, o.w.length - s.length));
          }
          i = o.b + o.c * 4;
        } else i = o;
        e = e.subarray(i);
      }
      return wr(n, a);
    }
    return Tr;
  })();

  /* ---------------- 取样：与原站 no()/io() 一致的随机拼装 ---------------- */
  function fpRandInt(n) {
    // 均匀随机（拒绝采样），和原站 eo() 一样避免取模偏差
    const lim = Math.floor(4294967296 / n) * n;
    const buf = new Uint32Array(1);
    do { crypto.getRandomValues(buf); } while (buf[0] >= lim);
    return buf[0] % n;
  }

  function fpPickFrom(list) {
    return list[fpRandInt(list.length)];
  }

  // 复刻 no(n, exclude)：从 292..332 共 41 个整数里不重复抽 n 个
  function fpPickCounts(n, exclude) {
    const pool = [];
    for (let v = 292; v <= 332; v += 1) if (exclude.indexOf(v) < 0) pool.push(v);
    const out = [];
    while (out.length < n && pool.length) out.push(pool.splice(fpRandInt(pool.length), 1)[0]);
    return out;
  }

  // 复刻 io(n, exclude)：每条提示词单独抽语言、单独抽措辞
  function fpMakeProbes(n, exclude) {
    return fpPickCounts(n, exclude || []).map((count, i) => {
      const lang = fpPickFrom(FP_LANGS);
      const parts = [
        fpPickFrom(lang.openings),
        lang.request(fpPickFrom(lang.actions), count),
        lang.rules,
        fpPickFrom(lang.endings),
        fpPickFrom(lang.separators),
        lang.start,
      ];
      return { id: 'probe-' + (i + 1), expected_count: count, text: parts.join(lang.space) };
    });
  }

  // 原站的解析：按字母切段 → 取最长段 → 只留 1..355
  function fpParseNumbers(text) {
    try { return FP_ENGINE.parse(text); } catch (e) { return []; }
  }

  // 原站的有效性判据
  function fpMinimumNumbers(expectedCount) {
    return Math.max(80, Math.ceil((Number(expectedCount) || 0) * 0.55));
  }

  /* ---------------- 样本库：原站数据，运行时下载 + IndexedDB 缓存 ---------------- */
  const FP_LIB = {
    base: String(CFG.fpDataBase || FP_DATA_BASE).replace(/\/+$/, '') + '/',
    bank: null, detector: null, manifest: null,
    state: 'idle', error: '', builtAt: '', models: 0, loading: null,
  };

  const FP_LIB_DB = 'nad-fp-lib-v1';

  function fpIdbOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(FP_LIB_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('打不开本地数据库'));
    });
  }

  function fpIdbOp(mode, fn) {
    return fpIdbOpen().then((db) => new Promise((resolve, reject) => {
      let out = null;
      const tx = db.transaction('kv', mode);
      try { out = fn(tx.objectStore('kv')); } catch (e) { reject(e); return; }
      tx.oncomplete = () => { try { db.close(); } catch (e) { /* ignore */ } resolve(out ? out.result : null); };
      tx.onerror = () => { try { db.close(); } catch (e) { /* ignore */ } reject(tx.error); };
      tx.onabort = () => { try { db.close(); } catch (e) { /* ignore */ } reject(tx.error); };
    }));
  }

  function fpIdbGet(key) { return fpIdbOp('readonly', (s) => s.get(key)).catch(() => null); }
  function fpIdbSet(key, val) { return fpIdbOp('readwrite', (s) => s.put(val, key)).catch(() => null); }

  // 有些站点（例如默认模板自带的安全响应头）用 CSP 的 connect-src 只允许请求自己，
  // 而页面上下文里的 fetch 到 lm.ikale.io 会被浏览器直接拦成
  // `TypeError: Failed to fetch`。所以样本库优先走油猴的 GM_xmlhttpRequest：
  // 那个请求是扩展自己发的，既不受页面 CSP 约束、也不受 CORS 限制。
  // 拿不到 GM 接口（脚本被降级、或被某些管理器裁剪）时，再退回 fetch。
  let fpGmBroken = false;    // GM 通道试过并失败（多半是扩展不支持），本次会话不再试

  function fpGmXhr() {
    // 先用 classic 的 GM_xmlhttpRequest（回调风格，各管理器行为最一致）；
    // 它没有时再退到 GM4 的 GM.xmlHttpRequest（返回 Promise，同样支持回调）。
    try {
      if (typeof GM_xmlhttpRequest === 'function') return GM_xmlhttpRequest;
    } catch (e) { /* ignore */ }
    try {
      if (typeof window !== 'undefined' && typeof window.GM_xmlhttpRequest === 'function') {
        return window.GM_xmlhttpRequest;
      }
    } catch (e) { /* ignore */ }
    try {
      if (typeof GM !== 'undefined' && GM) {
        if (typeof GM.xmlhttpRequest === 'function') return GM.xmlHttpRequest.bind(GM);
        if (typeof GM.xmlhttpRequest === 'function') return GM.xmlhttpRequest.bind(GM);
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function fpBinCheck(url, ctype) {
    // 有些站点/CDN 对不存在的路径返回 200 + 首页 HTML，而不是 404。
    // 这种要按「该路径没有文件」处理，才能继续去试另一个目录。
    if (/text\/html/i.test(String(ctype || ''))) {
      const err = new Error('下载失败（这个地址返回的是网页，不是样本库文件）：' + url);
      err.httpStatus = 404;
      throw err;
    }
  }

  function fpFetchBinGm(url) {
    const xhr = fpGmXhr();
    if (!xhr) {
      const err = new Error('没有 GM_xmlhttpRequest');
      err.noGm = true;
      throw err;
    }
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn, arg) => { if (!done) { done = true; fn(arg); } };
      let req = null;
      try {
        req = xhr({
          method: 'GET',
          url,
          timeout: 45000,
          responseType: 'arraybuffer',
          headers: { 'Accept': 'application/octet-stream,*/*' },
          onload: (res) => {
            const st = res && typeof res.status === 'number' ? res.status : 0;
            if (st >= 400) {
              const err = new Error('下载失败（HTTP ' + st + '）：' + url);
              err.httpStatus = st;
              finish(reject, err);
              return;
            }
            if (st === 0) {
              // 没拿到状态码 = 请求没真正完成（被拦 / 断网），当作网络失败去退回 fetch
              const err = new Error('GM 请求未完成（无状态码）：' + url);
              err.network = true;
              finish(reject, err);
              return;
            }
            try {
              fpBinCheck(url, res && res.responseHeaders);
              let body = res.response;
              if (typeof body === 'string') {
                // 有的管理器把 arraybuffer 交回来时变成了字符串，逐字节还原
                const bin = body;
                const out = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i) & 0xff;
                body = out.buffer;
              }
              if (!body || !body.byteLength) {
                const err = new Error('下载失败（响应为空）：' + url);
                err.httpStatus = 404;
                finish(reject, err);
                return;
              }
              finish(resolve, new Uint8Array(body));
            } catch (e) { finish(reject, e); }
          },
          onerror: (e) => {
            const err = new Error('GM 下载失败（网络错误）：' + url);
            err.network = true;
            err.cause = e;
            finish(reject, err);
          },
          ontimeout: () => {
            const err = new Error('GM 下载超时：' + url);
            err.timeout = true;
            finish(reject, err);
          },
        });
      } catch (e) {
        const err = new Error('GM 下载异常：' + (e && e.message ? e.message : String(e)));
        err.network = true;
        finish(reject, err);
      }
      return req;
    });
  }

  async function fpFetchBinFetch(url) {
    const res = await fetch(url, { credentials: 'omit' });
    if (!res.ok) {
      const err = new Error('下载失败（HTTP ' + res.status + '）：' + url);
      err.httpStatus = res.status;
      throw err;
    }
    fpBinCheck(url, res.headers.get('content-type'));
    return new Uint8Array(await res.arrayBuffer());
  }

  async function fpFetchBin(url) {
    if (!fpGmBroken && fpGmXhr()) {
      try {
        return await fpFetchBinGm(url);
      } catch (e) {
        // HTTP 层面的失败（404/500）是真结果，直接往上抛，别再用 fetch 重试一遍
        if (e && e.httpStatus) throw e;
        fpGmBroken = true;
        log('GM 下载通道不可用，退回 fetch', e && e.message);
      }
    }
    try {
      return await fpFetchBinFetch(url);
    } catch (e) {
      // fetch 抛 TypeError 基本都是「请求根本没发出去」：CSP / CORS / 离线
      if (e && (e.name === 'TypeError' || /Failed to fetch|NetworkError|Load failed/i.test(String(e.message || '')))) {
        const err = new Error('下载被浏览器拦住了（站点 CSP 的 connect-src 不允许 ' +
          'lm.ikale.io，或 GM_xmlhttpRequest 通道不可用）：' + url);
        err.noGm = !fpGmXhr();
        err.csp = true;
        throw err;
      }
      throw e;
    }
  }

  // 一个文件可能被切成多个 .zst 分片：按顺序拼起来，再整体解压。
  // 原站的分片放在 data/chunks/ 下（manifest.json 本身在 data/ 下），
  // 自建目录时可能直接把分片放在 base 里，所以先试 chunks/ 再退回 base。
  async function fpFetchPart(entry) {
    const name = typeof entry === 'string' ? entry : '';
    const parts = entry && entry.parts ? entry.parts : (name ? [name] : []);
    if (!parts.length) throw new Error('样本库清单里没有分片信息');
    let total = 0;
    const bufs = [];
    for (const p of parts) {
      let b = null;
      let first = null;
      try {
        b = await fpFetchBin(FP_LIB.base + FP_SHARD_DIR + p);
      } catch (e) {
        if (!e || e.httpStatus !== 404) throw e;
        first = e;
      }
      if (!b) {
        try {
          b = await fpFetchBin(FP_LIB.base + p);
        } catch (e) {
          // 两个位置都没有：把两条路径都写出来，方便用户/站长核对目录结构
          if (first) {
            throw new Error(first.message + '；也不在：' + FP_LIB.base + p);
          }
          throw e;
        }
      }
      bufs.push(b);
      total += b.length;
    }
    const joined = new Uint8Array(total);
    let off = 0;
    for (const b of bufs) { joined.set(b, off); off += b.length; }
    return FP_UNZSTD(joined);
  }

  // shared_detector.bin：4 字节 JSON 长度 + JSON（含 $f32 引用）+ 按字节转置的 float32
  function fpParseDetector(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const jsonLen = dv.getUint32(0, true);
    const base = Math.ceil((4 + jsonLen) / 4) * 4;
    const n = Math.floor((bytes.byteLength - base) / 4);
    const shuf = new Uint8Array(n * 4);
    for (let i = 0; i < n; i += 1) {
      for (let a = 0; a < 4; a += 1) shuf[i * 4 + a] = bytes[base + a * n + i];
    }
    const f32 = new Float32Array(shuf.buffer, 0, n);
    const text = new TextDecoder('utf-8').decode(bytes.subarray(4, 4 + jsonLen));
    return JSON.parse(text, (k, v) => {
      if (v && typeof v === 'object' && '$f32' in v) return Array.from(f32.subarray(v.$f32, v.$f32 + v.n));
      return v;
    });
  }

  async function fpLoadLibrary(force) {
    if (FP_LIB.loading) return FP_LIB.loading;
    FP_LIB.loading = (async () => {
      FP_LIB.state = 'loading';
      FP_LIB.error = '';
      try {
        let manifest = null;
        let bankBuf = null;
        let detBuf = null;
        if (!force) {
          const m = await fpIdbGet('manifest');
          bankBuf = await fpIdbGet('bank');
          detBuf = await fpIdbGet('detector');
          if (m && bankBuf && detBuf) {
            try { manifest = JSON.parse(String(m)); } catch (e) { manifest = null; }
          }
        }
        if (!manifest || !bankBuf || !detBuf) {
          const mtext = new TextDecoder('utf-8').decode(await fpFetchBin(FP_LIB.base + 'manifest.json'));
          manifest = JSON.parse(mtext);
          bankBuf = await fpFetchPart(manifest['unified_bank.json']);
          detBuf = await fpFetchPart(manifest['shared_detector.bin']);
          await fpIdbSet('manifest', mtext);
          await fpIdbSet('bank', bankBuf);
          await fpIdbSet('detector', detBuf);
        }
        FP_LIB.manifest = manifest;
        FP_LIB.bank = JSON.parse(new TextDecoder('utf-8').decode(bankBuf));
        FP_LIB.detector = fpParseDetector(detBuf);
        FP_LIB.models = (FP_LIB.bank.models || []).length;
        FP_LIB.builtAt = String(FP_LIB.bank.built_at || '');
        FP_LIB.state = 'ready';
      } catch (e) {
        FP_LIB.state = 'error';
        FP_LIB.error = (e && e.message) ? String(e.message) : String(e);
      } finally {
        FP_LIB.loading = null;
      }
    })();
    return FP_LIB.loading;
  }

  function fpLibSummary() {
    if (FP_LIB.state === 'ready') {
      const d = FP_LIB.builtAt ? FP_LIB.builtAt.slice(0, 10) : '—';
      return '样本库 ' + FP_LIB.models + ' 个模型 · 构建于 ' + d;
    }
    if (FP_LIB.state === 'loading') return '样本库下载中…';
    if (FP_LIB.state === 'error') return '样本库加载失败';
    return '样本库未加载';
  }

  /* ---------------- 弹窗 ---------------- */
  const fpState = { overlay: null, ctx: null };

  // 指纹检测的设置项记住上一次的开关状态（关窗口不会重置）
  const FP_OPTS_KEY = 'nad:fp-opts:v1';
  const FP_OPTS_DEFAULT = { stream: true, parallel: false, relaxed: true, autoVerify: true, effort: '' };
  let fpOptsSaved = (function readFpOpts() {
    try {
      const o = JSON.parse(localStorage.getItem(FP_OPTS_KEY) || '{}');
      const out = Object.assign({}, FP_OPTS_DEFAULT);
      if (o && typeof o === 'object') {
        for (const k of Object.keys(FP_OPTS_DEFAULT)) {
          if (typeof o[k] === typeof FP_OPTS_DEFAULT[k]) out[k] = o[k];
        }
      }
      return out;
    } catch (e) { return Object.assign({}, FP_OPTS_DEFAULT); }
  })();

  function saveFpOpts() {
    try { localStorage.setItem(FP_OPTS_KEY, JSON.stringify(fpOptsSaved)); } catch (e) { /* ignore */ }
  }

  function fpClose() {
    const ctx = fpState.ctx;
    if (ctx && ctx.ctrls) {
      for (const c of ctx.ctrls) { if (c) { try { c.abort('cancel'); } catch (e) { /* ignore */ } } }
    }
    if (fpState.overlay) { fpState.overlay.remove(); fpState.overlay = null; }
    fpState.ctx = null;
  }

  // 把一次采样的失败原因翻译成人话：524/502/504 这类是网关等太久，不是「模型不听话」
  function fpErrNote(e) {
    const st = e && e.httpStatus;
    const code = (e && e.code) || '';
    if (code === 'CANCELED') return '已取消';
    if (code === 'TIMEOUT') return '请求超时（' + Math.round((Number(CFG.fpTimeoutMs) || 180000) / 1000) + 's 没等到响应）';
    if (code === 'ENDPOINT_NOT_FOUND') return '该站点没有游乐场接口';
    if (st === 524) return '网关超时（HTTP 524）：上游太久没返回，多半是模型思考时间过长';
    if (st === 504) return '网关超时（HTTP 504）';
    if (st === 502 || st === 503) return '网关错误（HTTP ' + st + '），稍后重试';
    if (st === 429) return '触发限流（HTTP 429），等一会再试';
    if (st === 401) return '登录态失效（HTTP 401）';
    if (st === 403) return '分组不可用（HTTP 403）';
    if (st === 404) return '模型或分组不存在（HTTP 404）';
    const msg = (e && e.message) ? String(e.message) : String(e || '未知错误');
    return st ? 'HTTP ' + st + '：' + msg : msg;
  }

  function openFingerprint(modelName, groupName) {
    if (!ensureUI()) return;
    fpClose();
    const overlay = document.createElement('div');
    overlay.className = 'nad-overlay';
    overlay.innerHTML =
      '<div class="nad-fp-dialog" role="dialog" aria-modal="true">' +
        '<div class="nad-head">' +
          '<div class="nad-title-row">' +
            '<div class="nad-title">指纹检测 · ' + esc(modelName) + '</div>' +
            '<button class="nad-min" type="button" aria-label="最小化" title="最小化成一行">–</button>' +
            '<button class="nad-x" type="button" aria-label="关闭">×</button>' +
          '</div>' +
          '<div class="nad-mini"></div>' +
          '<div class="nad-chips">' +
            '<span class="nad-chip">分组 <b>' + esc(groupName) + '</b></span>' +
            '<span class="nad-chip nad-fp-state">待开始</span>' +
            '<span class="nad-chip nad-fp-total">0 / 3</span>' +
            '<span class="nad-chip nad-fp-lib">样本库未加载</span>' +
          '</div>' +
        '</div>' +
        '<div class="nad-fp-body">' +
          '<div class="nad-fp-boxes"></div>' +
          '<div class="nad-fp-hint" style="display:none"></div>' +
          '<div class="nad-fp-opts">' +
            '<label class="nad-fp-opt"><input type="checkbox" data-opt="stream" checked><span>流式输出</span></label>' +
            '<label class="nad-fp-opt"><input type="checkbox" data-opt="parallel"><span>并行请求</span></label>' +
            '<label class="nad-fp-opt"><input type="checkbox" data-opt="relaxed" checked><span>宽松模式</span></label>' +
            '<label class="nad-fp-opt"><input type="checkbox" data-opt="autoVerify" checked><span>取样后自动验证</span></label>' +
            '<label class="nad-fp-opt"><span class="nad-fp-opt-tag">推理强度</span>' +
              '<select data-opt="effort">' +
                '<option value="">默认</option>' +
                '<option value="none">none</option>' +
                '<option value="minimal">minimal</option>' +
                '<option value="low">low</option>' +
                '<option value="medium">medium</option>' +
                '<option value="high">high</option>' +
                '<option value="xhigh">xhigh</option>' +
                '<option value="max">max</option>' +
                '<option value="ultra">ultra</option>' +
              '</select></label>' +
          '</div>' +
          '<div class="nad-label nad-fp-list-label" style="display:none">库内相近模型</div>' +
          '<div class="nad-fp-list"></div>' +
          '<details class="nad-raw nad-fp-raw" style="display:none"><summary>原始回复与诊断</summary><pre class="nad-raw-pre"></pre></details>' +
        '</div>' +
        '<div class="nad-foot">' +
          '<button class="nad-btn nad-fp-update" type="button">更新样本库</button>' +
          '<button class="nad-btn nad-fp-copy" type="button" disabled>复制结果</button>' +
          '<button class="nad-btn nad-fp-close" type="button">关闭</button>' +
          '<button class="nad-btn nad-fp-verify" type="button" disabled>验证</button>' +
          '<button class="nad-btn nad-fp-start" type="button" data-primary="1">开始取样</button>' +
        '</div>' +
      '</div>';
    ui.layer.appendChild(overlay);
    fpState.overlay = overlay;
    makeFloating(overlay, overlay.querySelector('.nad-fp-dialog'), 'fp');

    const el = {
      state: overlay.querySelector('.nad-fp-state'),
      total: overlay.querySelector('.nad-fp-total'),
      lib: overlay.querySelector('.nad-fp-lib'),
      boxes: overlay.querySelector('.nad-fp-boxes'),
      mini: overlay.querySelector('.nad-mini'),
      hint: overlay.querySelector('.nad-fp-hint'),
      listLabel: overlay.querySelector('.nad-fp-list-label'),
      list: overlay.querySelector('.nad-fp-list'),
      raw: overlay.querySelector('.nad-fp-raw'),
      rawPre: overlay.querySelector('.nad-raw-pre'),
      start: overlay.querySelector('.nad-fp-start'),
      verify: overlay.querySelector('.nad-fp-verify'),
      copy: overlay.querySelector('.nad-fp-copy'),
      update: overlay.querySelector('.nad-fp-update'),
    };

    const ctx = {
      modelName, groupName,
      running: false, ctrls: [], result: null, verify: null,
      probes: fpMakeProbes(3, []),
      startedAt: 0, spentMs: 0,
      samples: [0, 1, 2].map(() => ({
        state: 'empty', text: '', draft: '', err: '', note: '', finish: '',
        nums: null, need: 0, accepted: false, elapsedMs: null, expected: 0,
        words: 0, samples: 0,
        // 计时：startedAt 发请求时刻、firstAt 首个正文增量、endedAt 收到结束、
        // ttftMs 服务端首字延迟（流式才有）、streamed 是否流式
        startedAt: 0, firstAt: 0, endedAt: 0, ttftMs: null, streamed: null,
      })),
      opts: { stream: true, parallel: false, relaxed: true, autoVerify: true, effort: '' },
      boxes: [],
    };
    fpState.ctx = ctx;
    ctx.samples.forEach((s, i) => {
      s.expected = ctx.probes[i].expected_count;
      s.need = fpMinimumNumbers(s.expected);
    });

    overlay.addEventListener('pointerdown', (ev) => { if (ev.target === overlay) fpClose(); });
    overlay.querySelector('.nad-x').addEventListener('click', fpClose);
    overlay.querySelector('.nad-fp-close').addEventListener('click', fpClose);

    overlay.querySelectorAll('.nad-fp-opts [data-opt]').forEach((node) => {
      const key = node.dataset.opt;
      // 沿用上一次关窗口时的设定：localStorage 里存一份，打开时先套上去
      const saved = fpOptsSaved[key];
      if (node.type === 'checkbox') {
        node.checked = typeof saved === 'boolean' ? saved : node.checked;
      } else if (saved !== undefined && saved !== null && saved !== '') {
        const has = Array.prototype.some.call(node.options, (o) => o.value === String(saved));
        if (has) node.value = String(saved);
        else if (String(saved) === '' && node.options.length) node.value = '';
      }
      const read = () => {
        ctx.opts[key] = node.type === 'checkbox' ? node.checked : String(node.value || '');
        fpOptsSaved[key] = ctx.opts[key];
        saveFpOpts();
      };
      node.addEventListener('change', read);
      read();
    });

    const setState = (label, tone) => {
      el.state.textContent = label;
      if (tone) el.state.setAttribute('data-tone', tone);
      else el.state.removeAttribute('data-tone');
      // 状态变了，最小化那一行的「状态」也要跟着变
      if (el.mini) {
        const mini = el.mini;
        mini.dataset.state = label;
        showProgress();
      }
    };

    // 估算输出 token：CJK 一字一 token，其余按 4 字符 1 token
    const fpTokens = (s) => {
      const text = String(s || '');
      if (!text) return 0;
      const cjk = (text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
      return cjk + Math.ceil((text.length - cjk) / 4);
    };

    // TPS 的时间基准：**只算「首字之后到输出完毕」这段**，把等首字的排队时间剔掉。
    // 流式请求用 detect 报回来的 ttft（首个正文增量的到达时刻）当起点；
    // 非流式一次性返回没有「首字时刻」可言，只能退化成整段耗时，否则分母会是 0。
    // 有的网关把整条流缓冲后一次性吐完（输出窗口≈0），这种也退回整段耗时，
    // 否则量不出速率（不是 0 就是几万）。
    // 取样途中（还没结束）用 rec.firstAt 与「现在」现算，边写边动。
    const fpOutMs = (rec) => {
      if (!rec) return 0;
      if (!rec.endedAt) {
        if (rec.firstAt) return Math.max(0, now() - rec.firstAt);
        return 0;
      }
      const total = rec.elapsedMs != null
        ? rec.elapsedMs
        : Math.max(0, rec.endedAt - (rec.startedAt || rec.endedAt));
      if (rec.streamed !== false && rec.ttftMs != null) {
        const win = Math.max(0, total - rec.ttftMs);
        if (win >= 200) return win;
      }
      return total;
    };

    // 这一格的 t/s 是「首字→结束」算的，还是退回整段耗时算的（提示文字里说明）
    const fpOutIsFirstToken = (rec) => {
      if (!rec || !rec.endedAt || rec.streamed === false || rec.ttftMs == null) return false;
      const total = rec.elapsedMs != null
        ? rec.elapsedMs
        : Math.max(0, rec.endedAt - (rec.startedAt || rec.endedAt));
      return Math.max(0, total - rec.ttftMs) >= 200;
    };

    // 取样进度：已获取数量 / 花费时间 / 速率
    const fpProgress = () => {
      let got = 0;
      let tokens = 0;
      let accepted = 0;
      let outMs = 0;
      let streamed = false;
      ctx.samples.forEach((rec) => {
        got += fpParseNumbers(rec.text || rec.draft).length;
        const t = fpTokens(rec.text || rec.draft);
        tokens += t;
        if (t) { outMs += fpOutMs(rec); streamed = true; }
        if (rec.accepted) accepted += 1;
      });
      const elapsed = ctx.running ? (now() - ctx.startedAt) : ctx.spentMs;
      const secs = elapsed > 0 ? elapsed / 1000 : 0;
      // tps 用「首字→结束」的输出窗口算，不再把等待时间算进分母；
      // 太短的窗口算出来的 t/s 没有参考价值（本地 mock 会飙到几万），低于 0.2s 就不显示
      const outSecs = outMs > 0 ? outMs / 1000 : 0;
      const tps = outSecs >= 0.2 && tokens > 0 ? tokens / outSecs : 0;
      return { got, tokens, accepted, elapsed, secs, tps, outSecs, streamed };
    };

    // 提示区只放统计：已获取 N 个 · 12.3s · 45.6 t/s（出错另说）
    const setHint = (text, tone) => {
      el.hint.textContent = text || '';
      el.hint.style.display = text ? '' : 'none';
      if (tone) el.hint.setAttribute('data-tone', tone);
      else el.hint.removeAttribute('data-tone');
    };

    const showProgress = () => {
      const p = fpProgress();
      const bits = ['已获取 ' + p.got + ' 个'];
      if (p.elapsed > 0) bits.push(fmtSeconds(p.elapsed));
      if (p.tps > 0) bits.push(p.tps.toFixed(1) + ' t/s');
      // 一条都还没动过就别占位；有警告/错误时也别用统计把它盖掉
      const tone = el.hint.getAttribute('data-tone');
      if (tone !== 'bad' && tone !== 'warn') {
        const idle = !p.got && !p.elapsed && !ctx.running;
        setHint(idle ? '' : bits.join(' · '), '');
      }
      // 最小化时标题栏下那一行：进度摘要
      const mini = el.mini;
      if (mini) {
        const tail = bits.slice(1);
        mini.innerHTML = '<b>' + esc(el.state.textContent || '') + '</b> · 已取 ' +
          p.accepted + '/3' + (tail.length ? ' · ' + tail.join(' · ') : '');
      }
    };

    const BADGE = {
      empty: '待取样', requesting: '请求中', streaming: '取样中…',
      done: '已完成', capped: '已截断', short: '数字不足', rejected: '出错', stopped: '已停止',
    };

    const buildBoxes = () => {
      el.boxes.innerHTML = '';
      ctx.boxes = [0, 1, 2].map((i) => {
        const box = document.createElement('div');
        box.className = 'nad-fp-box';
        box.dataset.st = 'idle';
        box.innerHTML =
          '<div class="nad-fp-box-head">' +
            '<span class="nad-fp-box-title">样本 ' + (i + 1) + '</span>' +
            '<span class="nad-fp-box-nums"></span>' +
            '<span class="nad-fp-box-badge">待取样</span>' +
          '</div>' +
          '<div class="nad-fp-box-reply" data-empty="1">还没有回复</div>' +
          '<div class="nad-fp-box-foot">' +
            '<span class="nad-fp-box-stat">—</span>' +
            '<button class="nad-btn nad-fp-mini" type="button" disabled>重试</button>' +
          '</div>';
        const b = {
          root: box,
          legend: box.querySelector('.nad-fp-box-nums'),
          badge: box.querySelector('.nad-fp-box-badge'),
          reply: box.querySelector('.nad-fp-box-reply'),
          stat: box.querySelector('.nad-fp-box-stat'),
          retry: box.querySelector('button.nad-btn'),
        };
        b.retry.addEventListener('click', () => { fpSampleOne(i); });
        el.boxes.appendChild(box);
        return b;
      });
      renderBoxes();
    };

    const paintDraft = (i) => {
      const rec = ctx.samples[i];
      const b = ctx.boxes[i];
      if (!rec || !b) return;
      const t = rec.text || rec.draft || '';
      if (!t) return;
      b.reply.textContent = t.length > 4000 ? t.slice(-4000) : t;
      b.reply.dataset.empty = '0';
      b.reply.scrollTop = b.reply.scrollHeight;
      const n = fpParseNumbers(t).length;
      b.legend.textContent = n + ' 个';
      b.legend.title = '解析到 ' + n + ' 个有效数字（问 ' + rec.expected +
        ' 个，至少需要 ' + rec.need + ' 个）';
      b.legend.dataset.st = n >= rec.need ? 'ok' : '';
    };

    const renderBoxes = () => {
      ctx.samples.forEach((rec, i) => {
        const b = ctx.boxes[i];
        if (!b) return;
        const st = rec.state;
        b.root.dataset.st = (st === 'requesting' || st === 'streaming') ? 'run'
          : st === 'done' ? 'ok'
            : (st === 'short' || st === 'rejected') ? 'bad' : '';
        b.badge.dataset.st = b.root.dataset.st;
        b.badge.textContent = BADGE[st] || '待取样';
        const text = rec.text || rec.draft || '';
        b.reply.textContent = text ? (text.length > 4000 ? text.slice(-4000) : text)
          : (rec.err || (st === 'requesting' ? '请求中（等模型写完）…'
            : st === 'streaming' ? '取样中（边写边收）…'
              : st === 'stopped' ? '已停止（这一次没拿到完整回复）' : '还没有回复'));
        b.reply.dataset.empty = text ? '0' : '1';
        // 标题后面直接跟上「拿到多少个数字」，一眼能看出这一格够不够
        const nums = rec.nums || (text ? fpParseNumbers(text) : []);
        b.legend.textContent = text ? nums.length + ' 个' : '';
        b.legend.title = text ? '解析到 ' + nums.length + ' 个有效数字（问 ' + rec.expected +
          ' 个，至少需要 ' + rec.need + ' 个）' : '';
        b.legend.dataset.st = rec.accepted ? 'ok'
          : (st === 'short' || st === 'rejected') ? 'bad' : '';
        // 脚下这一行只放这一格自己的耗时与速率：时间=整段请求耗时，
        // t/s 只算「首字之后到输出完毕」，等待首字的时间不进分母
        const secs = rec.elapsedMs != null ? rec.elapsedMs / 1000 : 0;
        const outMs = fpOutMs(rec);
        const outSecs = outMs / 1000;
        const tok = fpTokens(text);
        const bits = [];
        if (secs > 0) {
          bits.push(fmtSeconds(rec.elapsedMs));
          if (outSecs >= 0.2 && tok > 0) bits.push((tok / outSecs).toFixed(1) + ' t/s');
        }
        if (rec.note) bits.push(rec.note);
        b.stat.textContent = bits.length ? bits.join(' · ') : '—';
        const ttftMs = rec.ttftMs;
        b.stat.title = bits.length
          ? '总耗时 ' + fmtSeconds(rec.elapsedMs) +
            (ttftMs != null ? '（首字 ' + fmtSeconds(ttftMs) + '，输出 ' + fmtSeconds(outMs) + '）' : '') +
            (outSecs >= 0.2 && tok > 0 ? ' · t/s 按首字到输出完毕计' : '')
          : '';
        b.retry.disabled = ctx.running || st === 'requesting' || st === 'streaming';
        b.retry.textContent = (st === 'done' || st === 'capped') ? '重新取样' : '重试';
      });
      const ok = ctx.samples.filter((s) => s.accepted).length;
      el.total.textContent = ok + ' / 3';
      el.start.textContent = ctx.running ? '停止' : (ctx.samples.some((s) => s.state !== 'empty') ? '重新取样' : '开始取样');
      el.copy.disabled = !ctx.result;
      el.verify.disabled = ctx.running || !ctx.samples.some((s) => s.accepted && String(s.text).trim());
      el.lib.textContent = fpLibSummary();
      el.lib.dataset.st = FP_LIB.state === 'ready' ? 'ok' : (FP_LIB.state === 'error' ? 'bad' : '');
      showProgress();
    };

    const renderState = () => { renderBoxes(); };

    const clearResult = () => {
      ctx.result = null;
      ctx.verify = null;
      el.listLabel.style.display = 'none';
      el.list.innerHTML = '';
      el.raw.style.display = 'none';
      el.rawPre.textContent = '';
    };

    function renderVerdict() {
      const r = ctx.verify;
      renderBoxes();
      if (!r) return;
      el.raw.style.display = '';
      const diag = (r.diagnostics || []).map((d, i) =>
        '样本 ' + (i + 1) + '：解析 ' + d.parsed_numbers + ' 个 / 至少 ' + d.minimum_numbers +
        ' → ' + (d.accepted ? '有效' : '无效') +
        (d.raw_out_of_range_count ? '（越界 ' + d.raw_out_of_range_count + ' 个）' : '')
      ).join('\n');
      el.rawPre.textContent = diag + '\n\n判定：' + (r.decision || 'scorable（三条有效样本，已校准）') +
        (r.evidence && r.evidence.reason ? '\n说明：' + r.evidence.reason : '') +
        (r.calibration ? '\n校准：' + r.calibration.method + ' · τ=' + r.calibration.tau : '') +
        (r.model_version ? '\n检测器：' + String(r.model_version.base_sha256 || '').slice(0, 16) : '');

      if (r.decision === 'not_model') {
        setHint('不像语言模型的回答：' + ((r.evidence && r.evidence.reason) || ''), 'bad');
        el.listLabel.style.display = 'none';
        el.list.innerHTML = '';
        ctx.result = null;
        renderBoxes();
        return;
      }
      if (r.decision === 'unscorable') {
        setHint('需要三条完整回答：' + ((r.evidence && r.evidence.reason) || ''), 'warn');
        el.listLabel.style.display = 'none';
        el.list.innerHTML = '';
        ctx.result = null;
        renderBoxes();
        return;
      }

      const results = r.results || [];
      const same = results.find((x) => x.model === modelName);
      const calibrated = r.probability != null;
      ctx.result = r;

      // 顶上一栏的结论块已按需求删除：结论靠下面排名表的第一行（加粗、绿色）与
      // 所选模型那一行（绿色 + 「· 所选模型」）表达，概率缺省时该行显示「—」。
      el.listLabel.style.display = '';
      el.list.innerHTML = '';
      results.slice(0, 10).forEach((x, i) => {
        const row = document.createElement('div');
        row.className = 'nad-fp-row';
        if (i === 0) row.dataset.top = '1';
        if (x.model === modelName) row.dataset.same = '1';
        const pct = x.probability == null ? '—' : (x.probability * 100).toFixed(1) + '%';
        row.innerHTML =
          '<div class="nad-fp-name">' + esc(x.display_name || x.model) +
            '<span class="nad-fp-fam">' + esc(x.family_name || x.family || '') + '</span></div>' +
          '<div class="nad-fp-pct">' + pct + '</div>' +
          '<div class="nad-fp-bar"><i style="width:' +
            Math.max(2, Math.round((x.probability || 0) * 100)) + '%"></i></div>';
        el.list.appendChild(row);
      });
      // 只有部分样本时不给概率，只是一张排名表——在表头上说明一句
      el.listLabel.textContent = calibrated
        ? '库内相近模型'
        : '库内相近模型（只有 ' + r.used_outputs + '/3 条有效样本，只排名不给概率）';
      // renderBoxes() 在函数开头就跑过一次，那时 ctx.result 还没赋值，
      // 「复制结果」会停在 disabled 上——出结果后要再同步一次按钮状态。
      el.copy.disabled = !ctx.result;
    }

    function fpVerify() {
      if (FP_LIB.state !== 'ready') {
        setHint('样本库还没就绪，点「更新样本库」先下载一次（约 6 MB，之后走本地缓存）。', 'warn');
        return;
      }
      const outputs = ctx.samples.map((s) => ({
        text: s.accepted ? String(s.text || '') : '',
        expected_count: s.expected,
      }));
      let out;
      try {
        out = FP_ENGINE.analyze(outputs, FP_LIB.bank, FP_LIB.detector, { allowPartial: true });
      } catch (e) {
        setHint('计算失败：' + ((e && e.message) || e), 'bad');
        return;
      }
      ctx.verify = out;
      setHint('', '');
      renderVerdict();
      showProgress();
      // 原站 scorable 分支不带 decision 字段（只有 not_model / unscorable / partial 才有）
      const dec = out.decision || '';
      setState(
        dec === 'not_model' ? '不像语言模型'
          : dec === 'unscorable' ? '样本不足'
            : dec === 'partial' ? '部分样本排名' : '完成',
        (dec === 'partial') ? 'warn' : (dec ? 'bad' : 'ok')
      );
    }

    // 单格取样：一次点击 = 一次请求
    async function fpSampleOne(i) {
      if (ctx.running) return;
      await fpSample(i);
      renderState();
      if (ctx.opts.autoVerify && ctx.samples.every((s) => s.state === 'done' || s.state === 'capped')) fpVerify();
    }

    async function fpSample(i) {
      const rec = ctx.samples[i];
      const probe = ctx.probes[i];
      if (!rec || !probe) return;
      const ctrl = new AbortController();
      ctx.ctrls[i] = ctrl;
      rec.state = ctx.opts.stream ? 'streaming' : 'requesting';
      rec.text = '';
      rec.draft = '';
      rec.err = '';
      rec.note = '';
      rec.nums = null;
      rec.accepted = false;
      rec.elapsedMs = null;
      rec.finish = '';
      rec.startedAt = 0;
      rec.firstAt = 0;
      rec.endedAt = 0;
      rec.ttftMs = null;
      rec.streamed = null;
      rec.expected = probe.expected_count;
      rec.need = fpMinimumNumbers(probe.expected_count);
      if (!ctx.startedAt) ctx.startedAt = now();
      renderBoxes();

      let acc = '';
      let lastPaint = 0;
      // 宽松模式 + 流式：收到够数的整数就停，和原站一样不再等模型自然收尾
      const shouldStop = (ctx.opts.relaxed && ctx.opts.stream)
        ? () => fpParseNumbers(acc).length >= probe.expected_count
        : null;
      try {
        rec.startedAt = now();
        const res = await detect({
          model: modelName,
          group: groupName,
          prompt: probe.text,
          stream: !!ctx.opts.stream,
          maxTokens: Number(CFG.fpMaxTokens) || 8192,
          effort: ctx.opts.effort || '',
          timeoutMs: Number(CFG.fpTimeoutMs) || 180000,
          signal: ctrl.signal,
          shouldStop,
        }, {
          onDelta: (type, s) => {
            if (type !== 'content') return;
            // 首个正文增量 = 首字时刻，TPS 的分母从这里开始算
            if (!rec.firstAt) rec.firstAt = now();
            acc += s;
            rec.draft = acc;
            const t = now();
            if (t - lastPaint > 150) { lastPaint = t; paintDraft(i); }
          },
        });
        rec.endedAt = now();
        const text = String(res.content || '');
        rec.text = text;
        rec.draft = '';
        rec.elapsedMs = res.elapsed;
        // 指纹页的数字来自「正文」，所以首字也认正文的第一段：
        // 开了思考的渠道会先刷一大段推理，那段时间数字区是空的。
        rec.ttftMs = res.ttftContent != null ? Number(res.ttftContent)
          : (res.ttft == null ? null : Number(res.ttft));
        rec.streamed = !!res.streamed;
        if (rec.ttftMs != null && rec.startedAt) rec.firstAt = rec.startedAt + rec.ttftMs;
        rec.finish = res.finish || '';
        let nums = fpParseNumbers(text);
        if (ctx.opts.relaxed && nums.length > probe.expected_count) {
          nums = nums.slice(0, probe.expected_count);
          rec.note = '宽松模式：只取前 ' + probe.expected_count + ' 个';
        }
        rec.nums = nums;
        rec.accepted = nums.length >= rec.need;
        // 'target' = 宽松模式下数字够了主动收尾（不是被截断），'length' 才是真被 max_tokens 切断
        if (res.finish === 'length') rec.state = 'capped';
        else if (res.finish === 'target' && rec.accepted) {
          rec.state = 'done';
          if (!rec.note) rec.note = '宽松模式：够了就收尾';
        } else rec.state = rec.accepted ? 'done' : 'short';
        if (!rec.accepted && !rec.note) {
          rec.note = nums.length
            ? '只解析到 ' + nums.length + ' 个，需要 ' + rec.need + ' 个'
            : '回复里没有可用的数字段';
        }
      } catch (e) {
        rec.draft = '';
        const code = (e && e.code) || '';
        if (code === 'CANCELED') {
          rec.state = 'stopped';
          rec.err = '';
          rec.note = '已停止';
        } else {
          rec.state = 'rejected';
          rec.err = fpErrNote(e);
          rec.note = '';
        }
      } finally {
        if (!rec.endedAt) rec.endedAt = now();
        if (ctx.ctrls[i] === ctrl) ctx.ctrls[i] = null;
        ctx.spentMs = ctx.startedAt ? (now() - ctx.startedAt) : 0;
      }
      renderBoxes();
    }

    function fpStop() {
      for (const c of ctx.ctrls) { if (c) { try { c.abort('cancel'); } catch (e) { /* ignore */ } } }
    }

    async function fpRunAll() {
      if (ctx.running) { fpStop(); return; }
      if (FP_LIB.state !== 'ready') {
        setHint('样本库还没就绪，先点「更新样本库」（约 6 MB，只需一次，之后会缓存）。', 'warn');
        renderState();
        return;
      }
      ctx.running = true;
      clearResult();
      // 每次重新取样都重新抽语言、措辞与目标数量（和原站一致）
      ctx.probes = fpMakeProbes(3, []);
      ctx.samples.forEach((s, i) => {
        s.state = 'empty';
        s.text = ''; s.draft = ''; s.err = ''; s.note = ''; s.finish = '';
        s.nums = null; s.accepted = false; s.elapsedMs = null;
        s.startedAt = 0; s.firstAt = 0; s.endedAt = 0;
        s.expected = ctx.probes[i].expected_count;
        s.need = fpMinimumNumbers(s.expected);
      });
      ctx.startedAt = now();
      ctx.spentMs = 0;
      setState('取样中…', 'run');
      // 取样途中定时刷新「已获取数量 / 花费时间 / 速率」
      if (ctx.ticker) { clearInterval(ctx.ticker); ctx.ticker = 0; }
      ctx.ticker = setInterval(() => { if (ctx.running) showProgress(); }, 200);
      renderBoxes();
      try {
        if (ctx.opts.parallel) await Promise.all([0, 1, 2].map((i) => fpSample(i)));
        else for (let i = 0; i < 3; i += 1) await fpSample(i);
      } finally {
        ctx.running = false;
        if (ctx.ticker) { clearInterval(ctx.ticker); ctx.ticker = 0; }
        ctx.spentMs = ctx.startedAt ? (now() - ctx.startedAt) : 0;
        renderBoxes();
      }
      const ok = ctx.samples.filter((s) => s.accepted).length;
      const stopped = ctx.samples.some((s) => s.state === 'stopped');
      setState(stopped ? '已停止' : ok ? '待验证' : '未完成', (stopped || !ok) ? 'bad' : '');
      if (ctx.opts.autoVerify && ctx.samples.every((s) => s.state === 'done' || s.state === 'capped')) fpVerify();
    }

    async function fpUpdateLibrary() {
      el.update.disabled = true;
      el.lib.textContent = '样本库下载中…';
      await fpLoadLibrary(true);
      el.update.disabled = false;
      renderState();
      // 提示区只放统计；样本库更新成功用 toast 通知，不占提示行
      if (FP_LIB.state === 'ready') toast('样本库已更新：' + fpLibSummary());
      else setHint('样本库更新失败：' + (FP_LIB.error || '未知原因'), 'bad');
    }

    el.start.addEventListener('click', () => { fpRunAll(); });
    el.verify.addEventListener('click', () => { fpVerify(); });
    el.update.addEventListener('click', () => { fpUpdateLibrary(); });
    el.copy.addEventListener('click', async () => {
      const r = ctx.result;
      if (!r) { toast('还没有结果'); return; }
      const lines = (r.results || []).slice(0, 8).map((x, i) =>
        (i + 1) + '. ' + (x.display_name || x.model) + '  ' +
        (x.probability == null ? '—' : (x.probability * 100).toFixed(1) + '%'));
      const text = '模型 ' + modelName + '（分组 ' + groupName + '）的指纹检测：\n' + lines.join('\n') +
        '\n有效样本 ' + r.used_outputs + '/3' +
        (r.calibration ? '，校准 τ=' + r.calibration.tau : '') + '（库内相对概率，仅供参考）';
      try { await navigator.clipboard.writeText(text); toast('已复制'); } catch (e) { toast('复制失败（浏览器限制）'); }
    });

    buildBoxes();
    setState('待开始', '');
    // 最小化后标题栏下那一行也跟着刷新
    const fpBox = overlay.querySelector('.nad-fp-dialog');
    if (fpBox) fpBox._nadMini = showProgress;
    showProgress();
    // 打开时先用本地缓存；没有缓存就下载一次
    fpLoadLibrary(false).then(() => {
      renderState();
      if (FP_LIB.state === 'error') {
        setHint('样本库下载失败：' + (FP_LIB.error || '') + '（点「更新样本库」重试）', 'warn');
      }
    });
  }

  const SVG_ATTRS = 'xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
  // 波形（lucide activity）。1.5.4 曾短暂换成十字准星，因为 Semi 皮肤里站点自己在
  // 「空闲 / 活跃」旁画延迟迷你图，容易混；但换过去之后很多卡片的右上角是「详情 >」
  // 那种胶囊按钮，准星画在浅底上太细，用户还是认回波形。恢复成原来的图标。
  const ICON_DETECT = '<svg ' + SVG_ATTRS + ' class="size-3.5" aria-hidden="true">' +
    '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>';

  const ui = { host: null, layer: null, pop: null, overlay: null, toastEl: null, toastTimer: 0, popCtx: null, active: null };

  function ensureUI() {
    if (ui.host && ui.host.isConnected) return ui.host;
    if (!document.body) return null;
    const host = document.createElement('div');
    host.id = 'nad-ui-host';
    // z-index 必须显式给：all:initial 会把 z-index 重置成 auto，
    // 站点自己的抽屉/弹窗（z-50 之类）就会把整个 shadow 层压在下面——
    // 表现为「点了图标没反应」（其实浮层已经画出来，只是被盖住了）。
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    const layer = document.createElement('div');
    layer.className = 'nad-layer';
    root.appendChild(style);
    root.appendChild(layer);
    document.body.appendChild(host);
    ui.host = host;
    ui.layer = layer;
    syncTheme();
    try {
      new MutationObserver(syncTheme).observe(document.documentElement, {
        attributes: true, attributeFilter: ['class', 'data-theme', 'data-color-mode', 'style'],
      });
    } catch (e) { /* ignore */ }
    return host;
  }

  function syncTheme() {
    if (!ui.host) return;
    const de = document.documentElement;
    const dark = de.classList.contains('dark') ||
      de.getAttribute('data-theme') === 'dark' ||
      de.getAttribute('data-color-mode') === 'dark';
    ui.host.setAttribute('data-theme', dark ? 'dark' : 'light');
  }

  function toast(msg) {
    if (!ensureUI()) return;
    if (!ui.toastEl) {
      ui.toastEl = document.createElement('div');
      ui.toastEl.className = 'nad-toast';
      ui.layer.appendChild(ui.toastEl);
    }
    ui.toastEl.textContent = msg;
    ui.toastEl.style.display = 'block';
    clearTimeout(ui.toastTimer);
    ui.toastTimer = setTimeout(() => { if (ui.toastEl) ui.toastEl.style.display = 'none'; }, 1800);
  }

  /* ---------------- 分组浮层 ---------------- */
  const MEM_KEY = 'nad:last-group';

  function lastGroupOf(modelName) {
    if (!CFG.rememberGroup) return '';
    try {
      const obj = JSON.parse(localStorage.getItem(MEM_KEY) || '{}');
      return obj && obj[modelName] ? String(obj[modelName]) : '';
    } catch (e) {
      return '';
    }
  }

  function rememberGroup(modelName, groupName) {
    if (!CFG.rememberGroup) return;
    try {
      const obj = JSON.parse(localStorage.getItem(MEM_KEY) || '{}') || {};
      obj[modelName] = groupName;
      const keys = Object.keys(obj);
      if (keys.length > 300) delete obj[keys[0]];
      localStorage.setItem(MEM_KEY, JSON.stringify(obj));
    } catch (e) { /* ignore */ }
  }

  function closePopover() {
    if (ui.pop) { ui.pop.remove(); ui.pop = null; }
    ui.popCtx = null;
  }

  function positionFloating(el, anchorRect) {
    const pad = 8;
    const rect = el.getBoundingClientRect();
    let left = anchorRect.right - rect.width;
    let top = anchorRect.bottom + 6;
    if (left < pad) left = pad;
    if (left + rect.width > window.innerWidth - pad) left = window.innerWidth - rect.width - pad;
    if (top + rect.height > window.innerHeight - pad) {
      const up = anchorRect.top - rect.height - 6;
      top = up >= pad ? up : Math.max(pad, window.innerHeight - rect.height - pad);
    }
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
  }

  async function openGroupPopover(anchor, modelName, card) {
    closePopover();
    if (!ensureUI()) return;
    const pop = document.createElement('div');
    pop.className = 'nad-pop';
    pop.innerHTML =
      '<div class="nad-pop-head">选择分组 · <code>' + esc(modelName) + '</code></div>' +
      '<div class="nad-groups"><div class="nad-empty">正在读取分组…</div></div>' +
      '<div class="nad-pop-foot"><span class="nad-cred"></span><button type="button" class="nad-mini" disabled></button></div>';
    ui.layer.appendChild(pop);
    ui.pop = pop;
    ui.popCtx = { anchor, modelName, card };
    positionFloating(pop, anchor.getBoundingClientRect());

    pop.querySelector('.nad-cred').innerHTML = '凭证 <b>' + (cred.auth ? 'access token' : 'cookie 会话') + '</b>';

    const box = pop.querySelector('.nad-groups');
    const mini = pop.querySelector('.nad-mini');
    mini.textContent = '全部分组';

    let data = { listed: [], all: [] };
    try { data = await groupsForModel(modelName, card); } catch (e) { log('groups error', e); }
    if (ui.pop !== pop) return;
    // 名字没对上价格表时，别让用户以为是「分组没权限」——直接在标题旁边说清楚
    if (data && data.matched === false) {
      const headEl = pop.querySelector('.nad-pop-head');
      if (headEl) {
        headEl.insertAdjacentHTML('beforeend',
          ' <span style="color:#c2410c;font-size:11px;font-weight:600">价格表未收录该模型名</span>');
      }
    }

    let showAll = false;
    const last = lastGroupOf(modelName);
    const render = () => {
      const groups = showAll ? data.all : data.listed;
      if (!groups.length) {
        box.innerHTML = '<div class="nad-empty">没有读取到可用分组。<br>可能未登录，或该模型在当前账号下没有可用分组。</div>';
        return;
      }
      box.innerHTML = '';
      for (const g of groups) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'nad-group';
        btn.dataset.group = g.name;
        if (g.name === last) btn.dataset.last = '1';
        if (showAll && !g.enabled) btn.dataset.off = '1';
        btn.title = showAll && !g.enabled ? '模型广场未标注该分组可用，仍可尝试' : '检测 ' + g.name + ' 分组';
        btn.innerHTML =
          '<span class="nad-group-name">' + esc(g.name) + '</span>' +
          (g.desc ? '<span class="nad-group-desc">' + esc(g.desc) + '</span>' : '') +
          (g.name === last ? '<span class="nad-last">上次</span>' : '') +
          '<span class="nad-ratio">' + (g.ratio == null ? '' : '×' + g.ratio) + '</span>';
        btn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          closePopover();
          rememberGroup(modelName, g.name);
          openDetectPanel(modelName, g.name);
        });
        box.appendChild(btn);
      }
      positionFloating(pop, ui.popCtx && ui.popCtx.anchor.isConnected
        ? ui.popCtx.anchor.getBoundingClientRect() : anchor.getBoundingClientRect());
    };

    render();
    if (data.all.length > data.listed.length) {
      mini.disabled = false;
      mini.addEventListener('click', () => {
        showAll = !showAll;
        mini.textContent = showAll ? '仅模型分组' : '全部分组';
        render();
      });
    }
    positionFloating(pop, anchor.getBoundingClientRect());
  }

  document.addEventListener('pointerdown', (ev) => {
    if (!ui.pop) return;
    const path = ev.composedPath ? ev.composedPath() : [];
    if (path.indexOf(ui.pop) >= 0) return;
    if (ui.popCtx && ui.popCtx.anchor && path.indexOf(ui.popCtx.anchor) >= 0) return;
    closePopover();
  }, true);

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (fpState.overlay) { fpClose(); return; }
    if (ui.overlay) closePanel(); else closePopover();
  }, true);

  const reposition = () => {
    if (ui.pop && ui.popCtx && ui.popCtx.anchor.isConnected) {
      positionFloating(ui.pop, ui.popCtx.anchor.getBoundingClientRect());
    } else if (ui.pop) {
      closePopover();
    }
  };
  window.addEventListener('resize', reposition);
  window.addEventListener('scroll', reposition, true);

  /* ---------------- 浮动窗口：可拖动、可缩放 ----------------
   * 检测面板和指纹面板都用「不铺遮罩的小窗」打开，用户可以一边等结果一边翻网页。
   * 位置/大小按窗口类型各记一份，下次打开还在原处（拖动/缩放后立即写入）。
   */
  const WIN_KEY = 'nad:win:v1';

  function winStateAll() {
    try {
      const o = JSON.parse(localStorage.getItem(WIN_KEY) || '{}');
      return o && typeof o === 'object' ? o : {};
    } catch (e) { return {}; }
  }

  function winStateGet(kind) {
    const all = winStateAll();
    const o = all && all[kind];
    if (!o || typeof o !== 'object') return null;
    const num = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v) : null);
    return { left: num(o.left), top: num(o.top), width: num(o.width), height: num(o.height) };
  }

  function winStateSet(kind, patch) {
    const all = winStateAll();
    const cur = all[kind] && typeof all[kind] === 'object' ? all[kind] : {};
    all[kind] = Object.assign({}, cur, patch);
    try { localStorage.setItem(WIN_KEY, JSON.stringify(all)); } catch (e) { /* ignore */ }
  }

  // 把窗口摆到视口里：给 saved 就打在原处，否则放到右侧偏上，别挡住卡片列表
  function placeFloatBox(box, kind) {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const saved = winStateGet(kind);
    const minW = Math.min(360, vw - 16);
    const minH = Math.min(240, vh - 16);
    let width = saved && saved.width ? saved.width : Math.min(640, vw - 40);
    let height = saved && saved.height ? saved.height : Math.min(560, vh - 80);
    width = Math.max(minW, Math.min(width, vw - 16));
    height = Math.max(minH, Math.min(height, vh - 16));
    let left = saved && saved.left !== null ? saved.left : Math.round(vw - width - 28);
    let top = saved && saved.top !== null ? saved.top : Math.round(Math.max(16, vh * 0.12));
    left = Math.max(8, Math.min(left, vw - width - 8));
    top = Math.max(8, Math.min(top, vh - Math.min(height, vh - 16) - 8));
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    box.style.width = width + 'px';
    box.style.height = height + 'px';
    box.style.right = 'auto';
    box.style.bottom = 'auto';
  }

  function startDrag(box, handle, kind) {
    let sx = 0, sy = 0, ox = 0, oy = 0, on = false;
    const down = (ev) => {
      if (ev.button !== undefined && ev.button !== 0) return;
      // 标题栏里的关闭按钮不触发拖动
      if (ev.target && ev.target.closest && ev.target.closest('button')) return;
      const r = box.getBoundingClientRect();
      sx = ev.clientX; sy = ev.clientY; ox = r.left; oy = r.top; on = true;
      box.setAttribute('data-dragging', '1');
      try { handle.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      ev.preventDefault();
    };
    const move = (ev) => {
      if (!on) return;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const w = box.offsetWidth;
      const h = box.offsetHeight;
      let left = ox + (ev.clientX - sx);
      let top = oy + (ev.clientY - sy);
      left = Math.max(8 - w + 80, Math.min(left, vw - 80));
      top = Math.max(4, Math.min(top, vh - 40));
      box.style.left = Math.round(left) + 'px';
      box.style.top = Math.round(top) + 'px';
      ev.preventDefault();
    };
    const up = (ev) => {
      if (!on) return;
      on = false;
      box.removeAttribute('data-dragging');
      try { handle.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      const r = box.getBoundingClientRect();
      winStateSet(kind, { left: Math.round(r.left), top: Math.round(r.top) });
    };
    handle.addEventListener('pointerdown', down);
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  }

  function startResize(box, grip, kind) {
    let sx = 0, sy = 0, ow = 0, oh = 0, on = false;
    const down = (ev) => {
      if (ev.button !== undefined && ev.button !== 0) return;
      const r = box.getBoundingClientRect();
      sx = ev.clientX; sy = ev.clientY; ow = r.width; oh = r.height; on = true;
      try { grip.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      ev.preventDefault();
      ev.stopPropagation();
    };
    const move = (ev) => {
      if (!on) return;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const left = box.getBoundingClientRect().left;
      const top = box.getBoundingClientRect().top;
      let w = ow + (ev.clientX - sx);
      let h = oh + (ev.clientY - sy);
      w = Math.max(340, Math.min(w, vw - left - 8));
      h = Math.max(220, Math.min(h, vh - top - 8));
      box.style.width = Math.round(w) + 'px';
      box.style.height = Math.round(h) + 'px';
      ev.preventDefault();
      ev.stopPropagation();
    };
    const up = (ev) => {
      if (!on) return;
      on = false;
      try { grip.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      const r = box.getBoundingClientRect();
      winStateSet(kind, { width: Math.round(r.width), height: Math.round(r.height),
        left: Math.round(r.left), top: Math.round(r.top) });
    };
    grip.addEventListener('pointerdown', down);
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  }

  // 最小化：只留标题栏 + 一行进度；再点一次恢复原来的大小和位置
  function setupMinimize(box, kind) {
    const btn = box.querySelector('.nad-min');
    if (!btn) return;
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const min = box.getAttribute('data-min') === '1';
      if (min) {
        box.removeAttribute('data-min');
        btn.textContent = '–';
        btn.title = '最小化成一行';
        box.style.width = '';
        box.style.height = '';
        placeFloatBox(box, kind);
      } else {
        const r = box.getBoundingClientRect();
        winStateSet(kind, {
          left: Math.round(r.left), top: Math.round(r.top),
          width: Math.round(r.width), height: Math.round(r.height),
        });
        box.setAttribute('data-min', '1');
        btn.textContent = '□';
        btn.title = '展开窗口';
        // 内联宽高优先级高于 CSS，得手动放开，否则缩不成一行
        box.style.width = 'auto';
        box.style.height = 'auto';
        box.style.right = 'auto';
        box.style.bottom = 'auto';
      }
      if (typeof box._nadMini === 'function') box._nadMini();
    });
  }

  // 打开成浮动窗：去掉遮罩点击、挂上拖动/缩放手柄
  function makeFloating(overlay, box, kind) {
    overlay.classList.add('nad-float');
    box.removeAttribute('aria-modal');
    const head = box.querySelector('.nad-head');
    if (head) startDrag(box, head, kind);
    let grip = box.querySelector('.nad-grip');
    if (!grip) {
      grip = document.createElement('div');
      grip.className = 'nad-grip';
      grip.title = '拖动可以调整窗口大小';
      box.appendChild(grip);
    }
    startResize(box, grip, kind);
    setupMinimize(box, kind);
    placeFloatBox(box, kind);
    return box;
  }

  /* ---------------- 检测面板 ---------------- */
  function closePanel() {
    if (ui.active && ui.active.ctrl) { try { ui.active.ctrl.abort(); } catch (e) { /* ignore */ } }
    if (ui.overlay) { ui.overlay.remove(); ui.overlay = null; }
    ui.active = null;
  }

  function openDetectPanel(modelName, groupName) {
    if (!ensureUI()) return;
    if (ui.overlay) closePanel();

    const overlay = document.createElement('div');
    overlay.className = 'nad-overlay';
    overlay.innerHTML =
      '<div class="nad-dialog" role="dialog" aria-modal="true">' +
        '<div class="nad-head">' +
          '<div class="nad-title-row">' +
            '<div class="nad-title">' + esc(modelName) + '</div>' +
            '<button class="nad-min" type="button" aria-label="最小化" title="最小化成一行">–</button>' +
            '<button class="nad-x" type="button" aria-label="关闭">×</button>' +
          '</div>' +
          '<div class="nad-mini"></div>' +
          '<div class="nad-chips">' +
            '<span class="nad-chip">分组 <b>' + esc(groupName) + '</b></span>' +
            '<span class="nad-chip nad-state" data-tone="run">检测中…</span>' +
            '<span class="nad-chip nad-time">0.00s</span>' +
            '<span class="nad-chip nad-tps" style="display:none"></span>' +
            '<span class="nad-chip nad-ttfr" style="display:none"></span>' +
            '<span class="nad-chip nad-ttft" style="display:none"></span>' +
            '<span class="nad-chip nad-mode" style="display:none">非流式</span>' +
          '</div>' +
        '</div>' +
        '<div class="nad-body">' +
          '<div class="nad-wrap-reason" style="display:none">' +
            '<div class="nad-label">推理过程</div>' +
            '<pre class="nad-out nad-reasoning"></pre>' +
          '</div>' +
          '<div class="nad-wrap-content">' +
            '<div class="nad-label">模型输出</div>' +
            '<pre class="nad-out nad-content"></pre>' +
          '</div>' +
          '<div class="nad-hint" style="display:none">' +
            '<span class="nad-hint-text"></span>' +
            '<button class="nad-hint-btn" type="button">只保留最后一段</button>' +
          '</div>' +
          '<div class="nad-err" style="display:none"></div>' +
          '<details class="nad-raw" style="display:none">' +
            '<summary>原始响应（服务端原文，用于排查拼接/乱序）</summary>' +
            '<pre class="nad-raw-pre"></pre>' +
            '<div class="nad-raw-foot">' +
              '<span class="nad-raw-len"></span>' +
              '<button class="nad-btn nad-raw-copy" type="button">复制原文</button>' +
            '</div>' +
          '</details>' +
          '<div class="nad-meta-line"></div>' +
        '</div>' +
        '<div class="nad-foot">' +
          '<button class="nad-btn nad-fp-open" type="button" title="让模型凭第一反应写三批随机整数，比对本地样本库，看它更像哪个模型">指纹检测</button>' +
          '<button class="nad-btn nad-nostream" type="button" title="跳过流式拼接，让服务端一次性返回完整正文">非流式重试</button>' +
          '<button class="nad-btn nad-again" type="button">重新检测</button>' +
          '<button class="nad-btn nad-copy" type="button">复制输出</button>' +
          '<button class="nad-btn nad-close" type="button" data-primary="1">关闭</button>' +
        '</div>' +
      '</div>';
    ui.layer.appendChild(overlay);
    ui.overlay = overlay;
    makeFloating(overlay, overlay.querySelector('.nad-dialog'), 'detect');

    const el = {
      state: overlay.querySelector('.nad-state'),
      time: overlay.querySelector('.nad-time'),
      tps: overlay.querySelector('.nad-tps'),
      ttft: overlay.querySelector('.nad-ttft'),
      ttfr: overlay.querySelector('.nad-ttfr'),
      mode: overlay.querySelector('.nad-mode'),
      reasonWrap: overlay.querySelector('.nad-wrap-reason'),
      reasoning: overlay.querySelector('.nad-reasoning'),
      contentWrap: overlay.querySelector('.nad-wrap-content'),
      content: overlay.querySelector('.nad-content'),
      hint: overlay.querySelector('.nad-hint'),
      hintText: overlay.querySelector('.nad-hint-text'),
      hintBtn: overlay.querySelector('.nad-hint-btn'),
      err: overlay.querySelector('.nad-err'),
      rawBox: overlay.querySelector('.nad-raw'),
      rawPre: overlay.querySelector('.nad-raw-pre'),
      rawLen: overlay.querySelector('.nad-raw-len'),
      rawCopy: overlay.querySelector('.nad-raw-copy'),
      meta: overlay.querySelector('.nad-meta-line'),
      body: overlay.querySelector('.nad-body'),
      again: overlay.querySelector('.nad-again'),
      nostream: overlay.querySelector('.nad-nostream'),
      fpOpen: overlay.querySelector('.nad-fp-open'),
      copy: overlay.querySelector('.nad-copy'),
      mini: overlay.querySelector('.nad-mini'),
    };

    const ctx = {
      modelName, groupName, ctrl: null, running: false, text: '', reasoning: '',
      started: 0, firstAt: 0, firstContentAt: 0, firstReasonAt: 0,
      outTokens: 0, ticker: 0, raw: '', hintAction: null,
    };
    ui.active = ctx;

    // 最小化后那一行：状态 · 耗时 · TPS（有 tokens 就带上）
    const paintMini = () => {
      if (!el.mini) return;
      const secs = ctx.started ? (now() - ctx.started) / 1000 : 0;
      const bits = ['<b>' + esc(el.state.textContent || '') + '</b>'];
      if (secs > 0) bits.push(fmtSeconds(secs * 1000));
      const outTokens = ctx.outTokens;
      // tps 的分母同样只算首字之后的输出窗口
      if (outTokens && ctx.firstAt) {
        const outSecs = (now() - ctx.firstAt) / 1000;
        if (outSecs >= 0.2) bits.push((outTokens / outSecs).toFixed(1) + ' t/s');
      }
      el.mini.innerHTML = bits.join(' · ');
    };
    const dlg = overlay.querySelector('.nad-dialog');
    if (dlg) dlg._nadMini = paintMini;

    const stopTicker = () => { if (ctx.ticker) { clearInterval(ctx.ticker); ctx.ticker = 0; } };
    const setState = (label, tone) => {
      el.state.textContent = label;
      if (tone) el.state.setAttribute('data-tone', tone);
      else el.state.removeAttribute('data-tone');
      paintMini();
    };

    overlay.addEventListener('pointerdown', (ev) => { if (ev.target === overlay) closePanel(); });
    overlay.querySelector('.nad-x').addEventListener('click', closePanel);
    overlay.querySelector('.nad-close').addEventListener('click', closePanel);

    el.copy.addEventListener('click', async () => {
      const payload = (ctx.text || '') + (ctx.reasoning ? '\n\n--- reasoning ---\n' + ctx.reasoning : '');
      if (!payload) { toast('没有可复制的内容'); return; }
      try {
        await navigator.clipboard.writeText(payload);
        toast('已复制');
      } catch (e) {
        toast('复制失败（浏览器限制）');
      }
    });
    el.again.addEventListener('click', () => { if (!ctx.running) run(); });
    el.nostream.addEventListener('click', () => { if (!ctx.running) run({ stream: false }); });
    el.fpOpen.addEventListener('click', () => { openFingerprint(modelName, groupName); });

    // 「只保留最后一段」：拼接后半段的起点就落在重复开头上，直接截掉前面的
    el.hintBtn.addEventListener('click', () => {
      if (!ctx.hintAction) return;
      ctx.hintAction();
    });

    el.rawCopy.addEventListener('click', async () => {
      const raw = ctx.raw || el.rawPre.textContent;
      if (!raw) { toast('没有可复制的内容'); return; }
      try {
        await navigator.clipboard.writeText(raw);
        toast('已复制原始响应');
      } catch (e) {
        toast('复制失败（浏览器限制）');
      }
    });

    const showRaw = (raw) => {
      ctx.raw = raw || '';
      if (!ctx.raw) { el.rawBox.style.display = 'none'; return; }
      el.rawBox.style.display = '';
      el.rawPre.textContent = ctx.raw;
      const plain = ctx.raw.replace(/^data:\s?/gm, '').trim();
      el.rawLen.textContent = plain.length + ' 字符' +
        (plain.length >= CFG.rawLimit ? '（已截断到 ' + CFG.rawLimit + '）' : '');
    };

    async function run(opts) {
      if (ctx.running || ui.active !== ctx) return;
      const wantStream = opts && opts.stream !== undefined ? !!opts.stream : undefined;
      ctx.running = true;
      ctx.text = '';
      ctx.reasoning = '';
      el.content.textContent = '';
      el.reasoning.textContent = '';
      el.reasonWrap.style.display = 'none';
      el.contentWrap.style.display = 'none';
      el.err.style.display = 'none';
      el.err.textContent = '';
      el.rawBox.style.display = 'none';
      el.rawBox.open = false;
      el.rawPre.textContent = '';
      el.rawLen.textContent = '';
      el.hint.style.display = 'none';
      el.hintText.textContent = '';
      el.hintBtn.style.display = 'none';
      el.hintBtn.disabled = false;
      ctx.hintAction = null;
      el.meta.textContent = '';
      el.tps.style.display = 'none';
      el.tps.textContent = '';
      el.tps.title = '';
      el.ttft.style.display = 'none';
      el.ttft.textContent = '';
      el.ttft.title = '';
      el.ttfr.style.display = 'none';
      el.ttfr.textContent = '';
      el.ttfr.title = '';
      el.mode.style.display = 'none';
      el.again.disabled = true;
      el.nostream.disabled = true;
      el.fpOpen.disabled = true;
      el.copy.disabled = true;
      setState('检测中…', 'run');
      ctx.started = now();
      ctx.firstAt = 0;
      ctx.firstContentAt = 0;
      ctx.firstReasonAt = 0;
      ctx.outTokens = 0;
      stopTicker();
      ctx.ticker = setInterval(() => {
        el.time.textContent = fmtSeconds(now() - ctx.started);
        paintMini();
      }, 100);

      const ctrl = new AbortController();
      ctx.ctrl = ctrl;

      try {
        const result = await detect({ model: modelName, group: groupName, signal: ctrl.signal, stream: wantStream }, {
          onDelta: (type, chunk) => {
            const at = now() - ctx.started;
            if (type === 'reasoning') {
              ctx.reasoning += chunk;
              el.reasonWrap.style.display = '';
              el.reasoning.textContent = ctx.reasoning;
              // 推理先到、正文还没开始时，实时就把「推理」标出来：
              // 否则用户看着输出框空着，却已经看到时间在跑，会以为脚本算错了
              if (!ctx.firstReasonAt) {
                ctx.firstReasonAt = at;
                el.ttfr.style.display = '';
                el.ttfr.innerHTML = '推理 <b>' + fmtSeconds(at) + '</b>';
                el.ttfr.title = '「推理过程」框里已经开始出字，但「模型输出」框还没有正文';
              }
            } else {
              ctx.text += chunk;
              el.contentWrap.style.display = '';
              el.content.textContent = ctx.text;
              if (!ctx.firstContentAt) {
                ctx.firstContentAt = at;
                el.ttft.style.display = '';
                el.ttft.innerHTML = '首字 <b>' + fmtSeconds(at) + '</b>';
                el.ttft.title = '「模型输出」框里第一个字出现的时刻';
                if (ctx.firstReasonAt) {
                  el.ttfr.title = '「推理过程」框 ' + fmtSeconds(ctx.firstReasonAt) +
                    ' 开始出字；「模型输出」框到 ' + fmtSeconds(at) + ' 才有第一个字';
                }
              }
            }
            // 流式过程中按字数估 token，最小化那一行的 t/s 才动得起来
            const s = ctx.text + ctx.reasoning;
            const cjk = (s.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
            ctx.outTokens = cjk + Math.ceil((s.length - cjk) / 4);
            // tps 的时间基准：从首个 token 算到此刻，不含排队等首字的时间。
            // completion_tokens 把推理 token 也算进去了，起点跟着它们走才对得上。
            if (!ctx.firstAt) ctx.firstAt = at;
            const outMs = now() - ctx.firstAt;
            if (ctx.outTokens > 0 && outMs >= 200) {
              el.tps.style.display = '';
              el.tps.innerHTML = 'TPS <b>~' + (ctx.outTokens / (outMs / 1000)).toFixed(1) + ' t/s</b>';
            }
            el.body.scrollTop = el.body.scrollHeight;
          },
        });
        stopTicker();
        el.time.textContent = fmtSeconds(result.elapsed);
        // 「首字」= 「模型输出」框里真的出现第一个字的那一刻。
        // 开了思考的渠道会先刷一大段 reasoning_content，那段时间输出框里是空的：
        // 老代码把「首个 token（含推理）」当成首字显示，用户看到 1 秒多却一个字都没有。
        // 现在推理段单独用一个「推理」数据块标出，首字只认正文。
        const ttftAll = result.ttft == null ? null : Number(result.ttft);
        const ttftContent = result.ttftContent == null ? null : Number(result.ttftContent);
        const ttftReason = result.ttftReason == null ? null : Number(result.ttftReason);
        // 完全没有正文（只给了推理，或者正文为空）时才退回首个 token 的时刻
        const firstVisible = ttftContent != null ? ttftContent : ttftAll;
        const reasonGap = (ttftReason != null && ttftContent != null)
          ? ttftContent - ttftReason : 0;
        if (reasonGap >= 100) {
          el.ttfr.style.display = '';
          el.ttfr.innerHTML = '推理 <b>' + fmtSeconds(ttftReason) + '</b>';
          el.ttfr.title = '「推理过程」框里第一段推理出现在 ' + fmtSeconds(ttftReason) +
            '；「模型输出」框到 ' + fmtSeconds(ttftContent) + ' 才有第一个字，中间这段不产出正文';
        }
        if (firstVisible != null) {
          el.ttft.style.display = '';
          el.ttft.innerHTML = '首字 <b>' + fmtSeconds(firstVisible) + '</b>';
          const tips = [];
          if (ttftContent != null) tips.push('「模型输出」框里第一个字：' + fmtSeconds(ttftContent));
          else tips.push('这次没有正文，「首字」取的是首个 token 的时刻');
          if (ttftAll != null && ttftContent != null && Math.abs(ttftAll - ttftContent) >= 1) {
            tips.push('首个 token：' + fmtSeconds(ttftAll) + '（' +
              (ttftReason != null && ttftAll === ttftReason ? '推理段' : '正文') + '）');
          }
          el.ttft.title = tips.join('；');
        }
        el.mode.style.display = result.streamed === false ? '' : 'none';
        setState('成功', 'ok');
        setMark(modelName, groupName, 'ok');
        el.contentWrap.style.display = '';
        if (!ctx.text && !ctx.reasoning) el.content.textContent = '（接口成功返回，但内容为空）';
        const bits = [];
        if (result.usage) {
          const u = result.usage;
          const parts = [];
          if (u.prompt_tokens != null) parts.push('输入 ' + u.prompt_tokens);
          if (u.completion_tokens != null) parts.push('输出 ' + u.completion_tokens);
          if (u.total_tokens != null) parts.push('合计 ' + u.total_tokens);
          if (parts.length) bits.push('tokens：' + parts.join(' / '));
        }
        bits.push('总耗时 ' + fmtSeconds(result.elapsed));
        // TPS：优先用服务端给的输出 token 数，没有就按字数粗估（带 ~ 前缀）。
        // 时间分母只取「首字 → 输出完毕」这一段，把等首字的排队时间剔掉
        // （和指纹检测页 fpOutMs 的口径一致；流式没有 ttft 或窗口太短时退回整段耗时）
        let outTokens = result.usage && result.usage.completion_tokens != null ? Number(result.usage.completion_tokens) : null;
        let approx = false;
        if (outTokens == null) {
          const s = (ctx.text || '') + (ctx.reasoning || '');
          const cjk = (s.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
          const other = s.length - cjk;
          outTokens = cjk + Math.ceil(other / 4);
          approx = outTokens > 0;
        }
        const outMs = tpsMs(result.elapsed, result.ttft, result.streamed);
        if (outTokens > 0 && outMs > 0 && outMs >= 200) {
          // 几十毫秒的响应算出来的值没有参考意义，不到 200ms 就不显示
          const tpsText = (approx ? '~' : '') + (outTokens / (outMs / 1000)).toFixed(1) + ' t/s';
          bits.push('TPS ' + tpsText);
          el.tps.style.display = '';
          el.tps.innerHTML = 'TPS <b>' + tpsText + '</b>';
          el.tps.title = '按「首个 token → 输出完毕」计时（' + fmtSeconds(outMs) + '）' +
            (reasonGap >= 100 ? '，其中前 ' + fmtSeconds(reasonGap) + ' 是推理段' : '') +
            (result.streamed === false ? '；非流式，分母就是整段耗时' : '') +
            '；总耗时含等首字的时间';
        } else {
          el.tps.style.display = 'none';
        }
        ctx.outTokens = outTokens || 0;
        el.meta.textContent = bits.join(' · ');
        paintMini();
        showRaw(result.raw);

        // 输出里又出现了一遍开头 → 多半是上游中途失败、网关换了渠道重试，两段被硬接在一起
        const at = concatStart(ctx.text);
        if (at > 0) {
          const mid = ctx.text.slice(Math.max(0, at - 400), at);
          const snippet = reasoningLeakSnippet(mid);
          const leaked = !!snippet;
          const oneShot = result.streamed === false;
          let msg = '输出里出现了一段与开头重复的内容（第 ' + at + ' 个字符起）。';
          if (leaked) {
            msg += '中间那段读起来像模型自己的思考过程（“' + snippet +
              '…”），而不是给你的回复——有些渠道会把上游的思考内容当成正文一起发出来。';
          } else {
            msg += '多半是上游中途失败、网关换渠道重试后把两段生成接在了一起。';
          }
          if (oneShot) {
            msg += '这次是非流式一次性返回的，说明服务端返回的正文本身就是这个样子，不是脚本拼接的问题。';
          }
          msg += '若这本来就是模型想重复的，忽略即可。';
          el.hint.style.display = '';
          el.hintText.textContent = msg;
          el.hintBtn.style.display = '';
          el.hintBtn.textContent = '只保留最后一段';
          ctx.hintAction = () => {
            ctx.text = ctx.text.slice(at).replace(/^\s+/, '');
            if (ctx.text) el.contentWrap.style.display = '';
            el.content.textContent = ctx.text || '（删掉前半段后没有剩内容）';
            el.hint.style.display = 'none';
            el.meta.textContent = '已保留最后一段（原始内容仍在「原始响应」里）。';
          };
          el.rawBox.open = true;
        } else if (result.seam && result.streamed !== false) {
          // 分片衔接处两个单词直接粘在一起：流式被拼坏了，改用非流式重拿一次完整正文
          el.hint.style.display = '';
          el.hintText.textContent = '有两个分片直接粘在了一起（…' + result.seam.left + ' | ' + result.seam.right +
            '…），这是流式拼接出错的典型样子。可以点右边按钮改用非流式重新请求一次，拿到服务端一次性给出的完整正文。';
          el.hintBtn.style.display = '';
          el.hintBtn.textContent = '非流式重试';
          ctx.hintAction = () => { run({ stream: false }); };
          el.rawBox.open = true;
        } else if (result.snapshot && result.snapshot !== ctx.text) {
          // 流末快照和增量对不上：不硬拼，让用户在原始响应里对照
          el.hint.style.display = '';
          el.hintText.textContent = '服务端在流末尾发来一整段完整消息，和前面的增量对不上，已放入「原始响应」备查；上方显示的仍是增量本身。';
          el.hintBtn.style.display = '';
          el.hintBtn.textContent = '用完整消息替换';
          ctx.hintAction = () => {
            ctx.text = String(result.snapshot);
            el.contentWrap.style.display = '';
            el.content.textContent = ctx.text;
            el.hint.style.display = 'none';
            el.meta.textContent = '已改用流末的完整消息。';
          };
        }
      } catch (e) {
        stopTicker();
        const elapsed = now() - ctx.started;
        el.time.textContent = fmtSeconds(elapsed);
        const canceled = e && e.code === 'CANCELED';
        setState(canceled ? '已取消' : '失败', canceled ? '' : 'bad');
        if (!canceled) setMark(modelName, groupName, 'fail');
        const statusText = e && e.httpStatus
          ? 'HTTP ' + e.httpStatus + (e.code ? ' · ' + e.code : '')
          : (e && e.code ? e.code : '');
        el.err.style.display = 'block';
        el.err.textContent = (statusText ? '[' + statusText + '] ' : '') + (e && e.message ? e.message : String(e));
        showRaw(e && e.raw ? String(e.raw) : '');
        if (e && e.httpStatus === 401) {
          el.meta.textContent = '登录态缺失或已过期：请确认已在该站点登录，然后刷新页面让脚本重新捕获凭证。';
        } else if (e && e.code === 'ENDPOINT_NOT_FOUND') {
          el.meta.textContent = '该站点没有可用的游乐场接口。可在脚本头部把 CFG.pgEndpoint 手动设成站点实际使用的路径（先在浏览器里打开游乐场，看 Network 面板里的请求地址）。';
        } else if (e && e.httpStatus === 403) {
          el.meta.textContent = '该分组不在当前账号的可用分组内，或该分组下没有此模型的渠道。';
        } else if (e && e.httpStatus === 404 && isBiz404(e)) {
          el.meta.textContent = '这个分组下确实没有可用渠道：换一个分组，或等站点补上该分组的渠道配置。';
        } else if (e && e.httpStatus === 404) {
          el.meta.textContent = '请求的路径该站点没有对应的路由（404）。请确认站点实际使用的游乐场接口地址，必要时改 CFG.pgEndpoint。';
        } else {
          const raw = e && e.raw ? String(e.raw).trim() : '';
          el.meta.textContent = raw
            ? '等待 ' + fmtSeconds(elapsed) + ' · 服务端原文见下方「原始响应」'
            : '等待 ' + fmtSeconds(elapsed);
        }
      } finally {
        ctx.running = false;
        ctx.ctrl = null;
        if (ui.active === ctx) { el.again.disabled = false; el.nostream.disabled = false; el.fpOpen.disabled = false; el.copy.disabled = false; }
      }
    }

    run();
  }

  function setMark(modelName, groupName, stateName) {
    const card = findCardByModel(modelName);
    const btn = card ? card.querySelector('[data-nad-detect]') : null;
    if (!btn) return;
    btn.dataset.nadState = stateName;
    btn.style.color = stateName === 'ok' ? '#16a34a' : '#dc2626';
    btn.title = '上次检测（' + groupName + '）：' + (stateName === 'ok' ? '成功' : '失败') + ' · 点击再测';
    setTimeout(() => {
      if (!btn.isConnected) return;
      btn.style.color = '';
      btn.title = '检测该模型分组';
      delete btn.dataset.nadState;
    }, CFG.markResetMs);
  }

  function findCardByModel(modelName) {
    const cards = document.querySelectorAll('[data-nad-card]');
    for (const c of cards) if (c.__nadModel === modelName) return c;
    return null;
  }

  /* =====================================================================
   * 5. 卡片注入
   * ===================================================================== */
  const COPY_LABELS = ['复制模型名称', '复制模型名', '複製模型名稱', 'copy model name', 'copy model', 'copy', '复制', '複製'];

  function findCopyButton(scope) {
    const buttons = scope.querySelectorAll('button, [role="button"]');
    for (const b of buttons) {
      const label = (b.getAttribute('aria-label') || '').trim().toLowerCase();
      if (label && COPY_LABELS.indexOf(label) >= 0) return b;
    }
    for (const b of buttons) {
      const tip = (b.getAttribute('data-tip') || b.getAttribute('title') || '').trim();
      if (tip && /复制模型|複製模型|copy model/i.test(tip)) return b;
    }
    // 图标兜底：老版 UI 的复制按钮只有 copy 图标，没有可读文案。
    // 要求同一张卡里还有模型样子的标题，避免把普通站点的「复制代码」当成注入点。
    const head = scope.querySelector('[data-slot="card-title"], h3, h2, h4, [title]');
    const headName = head ? modelNameFromText((head.getAttribute('title') || '').trim() || textOf(head)) : '';
    if (!headName) return null;
    for (const b of buttons) {
      if (b.querySelector('svg.lucide-copy, svg[class*="copy"]')) return b;
    }
    return null;
  }

  const MODELISH = /^[A-Za-z0-9~][A-Za-z0-9._:\/\-|]{1,78}$/;
  /* 方括号前缀 + ASCII 尾巴：`[次][抗截断]gemini-3.6-flash`、`[Cloud]Kimi-K3.1-Pro`、
   * `[ASP]gemini-3.6-flash` 这类名字在中转站里非常普遍（方括号里标计费方式、渠道、
   * 上游厂商），但整串过不了 MODELISH（第一个字符是 `[`）。以前的结果是：卡片标题
   * 读不出模型名 → 整站被判成「没有候选卡片」→ 连探测请求都不发（cdn.sta1n.cn）。
   * 尾巴里仍然不许有空格，所以 "Getting started" 这种自然语言标题照样被挡掉。 */
  const TAG_PREFIXED = /^(?:\[[^\[\]]{1,16}\]){1,4}[A-Za-z0-9~][A-Za-z0-9._:\/\-|]{1,78}$/;
  const NAME_BLACKLIST = /^(default|auto|vip|svip|all|group|groups|model|models|copy|code|openai|anthropic|gemini|azure|input|output|cache|status|unknown)$/i;

  // /api/pricing 里有没有这个 model_name —— 有就是铁证，不必再猜形状。
  // （有的站把模型起名成 `只有1k`、`auto`、`1k|2k`，任何「像不像模型名」的
  //  启发式都会把它们挡掉；而价格表是站点自己给的清单，直接查它最准。）
  function knownModelName(name) {
    const p = state.pricing;
    if (!p || !p.map || !name) return false;
    try { return p.map.has(String(name).trim()); } catch (e) { return false; }
  }

  function modelNameFromText(t) {
    const s = String(t || '').trim();
    if (!s || s.length > 80) return '';
    // 拒绝站点地址（页头「复制 URL」旁边写的就是它）
    if (s.indexOf('://') >= 0 || /^www\./i.test(s)) return '';
    // 价格表里有这个名字 → 直接认，跳过下面所有形状判断与黑名单
    if (knownModelName(s)) return s;
    // 方括号前缀的名字（`[次][抗截断]gemini-3.6-flash`）先过这条；
    // 尾巴必须仍含拉丁字母，避免把 `[1][2]` 这种纯数字标签当成模型名
    if (TAG_PREFIXED.test(s) && /[A-Za-z]/.test(s.replace(/\[[^\[\]]*\]/g, ''))) return s;
    if (!MODELISH.test(s)) return '';
    // 站点页头有「复制 URL / 复制链接」按钮，旁边的文字就是站点地址；
    // 那不是模型名，绝不能拿它去查价格表。
    if (s.indexOf('://') >= 0 || /^www\./i.test(s)) return '';
    if (NAME_BLACKLIST.test(s)) return '';
    if (!/[A-Za-z]/.test(s)) return '';
    return s;
  }

  // 卡片上「模型 ID / Model ID」那一行的标签；以及「分组 / 供应商 / 类型」这类
  // **不是模型名**的标签（1tim 的卡片会把分组名写成 span[title="Claude"]，
  // 老代码扫 [title] 时先撞上它，于是把分组名当成了模型名 —— 检测就全打到不存在的模型上）。
  const ID_LABEL = /^(模型\s*ID|模型\s*标识|Model\s*ID|modelId|model_id)$/i;
  const NOT_NAME_LABEL = /^(分组|分组名|供应商|供应商组|厂商|类型|端点|渠道|group|groups|vendor|provider|type|endpoint)$/i;

  // el 往上三层内，有没有哪个兄弟节点写着 label（用来识别「分组」这种行）
  function nearLabel(el, re) {
    let n = el;
    for (let d = 0; d < 3 && n && n.parentElement; d += 1) {
      const p = n.parentElement;
      let kids;
      try { kids = p.children; } catch (e) { return false; }
      for (const s of kids) {
        if (s === n || (s.contains && s.contains(el))) continue;
        if (s.children && s.children.length > 3) continue;
        const t = ownText(s).trim();
        if (t && t.length <= 12 && re.test(t)) return true;
      }
      n = p;
    }
    return false;
  }

  // 「模型 ID」这一行的值：卡片上最可信的模型名来源。
  // 1tim 这类站把展示名（Claude Opus 5 5）和 ID（claude-opus-5-5）分开放，
  // /api/pricing 只认 ID，读错名字就会列出一堆「有分组但都不可用」的假分组。
  function readIdRow(card) {
    let nodes;
    try { nodes = card.querySelectorAll('span, dt, th, b, strong, div, p, label'); } catch (e) { return ''; }
    for (const el of nodes) {
      if (el.children && el.children.length) continue;   // 只看叶子节点，省掉 cloneNode
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 12 || !ID_LABEL.test(t)) continue;
      const row = el.parentElement;
      if (!row) continue;
      const rest = textOf(row).split(t).join(' ').trim();
      const m = rest.match(/[A-Za-z0-9][A-Za-z0-9._:\/-]{1,78}/);
      if (!m) continue;
      const n = modelNameFromText(m[0]);
      if (n) return n;
    }
    return '';
  }

  // 复制按钮自己的内文：它复制什么，它就是什么
  function readCopyText(card) {
    const btn = findCopyButton(card);
    if (!btn) return '';
    return modelNameFromText(textOf(btn));
  }

  function readModelName(card) {
    // ① 卡片上明确写出的「模型 ID」行
    const idRow = readIdRow(card);
    if (idRow) return idRow;
    // ② 复制按钮内文（有的站把模型 ID 直接印在按钮里）
    const copied = readCopyText(card);
    if (copied) return copied;
    // ③ 标题
    const head = card.querySelector('[data-slot="card-title"], h3, h2, h4');
    if (head) {
      const t = (head.getAttribute('title') || '').trim() || textOf(head);
      const n = modelNameFromText(t);
      if (n) return n;
    }
    // ④ 带 title 的元素，但跳过「分组 / 供应商 / 类型」那几行
    const titled = card.querySelectorAll('[title]');
    for (const el of titled) {
      if (nearLabel(el, NOT_NAME_LABEL)) continue;
      const n = modelNameFromText((el.getAttribute('title') || '').trim());
      if (n) return n;
    }
    const mono = card.querySelector('[class*="font-mono"], [class*="monospace"], code');
    if (mono) {
      const n = modelNameFromText(textOf(mono));
      if (n) return n;
    }
    const strong = card.querySelector('td, strong, b, a');
    if (strong) {
      const n = modelNameFromText(textOf(strong));
      if (n) return n;
    }
    return '';
  }

  // 检测按钮的样式：**不再整份抄复制按钮的 class**。
  // 以前直接 copyBtn.className，遇到「复制」按钮自己就带 absolute / top-2 / right-2 的站点，
  // 克隆出来的按钮会和卡片右上角的「详情」按钮落在同一个坐标上，被压在下面（用户反馈的现象）。
  // 现在只借用视觉参数（尺寸 / 圆角 / 描边 / 颜色），定位相关的一律由脚本自己管。
  function makeButton(copyBtn) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.nadDetect = '1';
    btn.setAttribute('aria-label', '检测该模型分组');
    btn.setAttribute('title', '检测该模型分组');
    btn.style.cssText = [
      'display:inline-flex', 'align-items:center', 'justify-content:center',
      'flex:0 0 auto', 'position:relative', 'z-index:6',
      'width:26px', 'height:26px', 'padding:0', 'margin:0 2px 0 0',
      'border:0', 'background:transparent', 'color:inherit',
      'cursor:pointer', 'border-radius:6px', 'line-height:0',
      'box-sizing:border-box', 'appearance:none', 'vertical-align:middle',
    ].join(';') + ';';

    if (copyBtn && copyBtn.isConnected) {
      try {
        const cs = getComputedStyle(copyBtn);
        const w = parseFloat(cs.width);
        const h = parseFloat(cs.height);
        if (h >= 20 && h <= 44) {
          btn.style.width = Math.round(h) + 'px';
          btn.style.height = Math.round(h) + 'px';
        } else if (w >= 20 && w <= 44) {
          btn.style.width = Math.round(w) + 'px';
          btn.style.height = Math.round(w) + 'px';
        } else if (h >= 14 || w >= 14) {
          // 详情页标题旁的复制图标只有 1em（≈16px），照抄会缩成一个点、也不好点，
          // 给一个 20px 的小圆角方块，和那排图标同一视觉行
          btn.style.width = '20px';
          btn.style.height = '20px';
        }
        if (cs.borderRadius && cs.borderRadius !== '0px') btn.style.borderRadius = cs.borderRadius;
        if (cs.color) btn.style.color = cs.color;
        // 「描边按钮」的站点（详情 / 复制都带 border）给检测按钮同一套描边，并排看着才整齐
        const bw = parseFloat(cs.borderTopWidth) || 0;
        if (bw > 0 && cs.borderTopStyle !== 'none') {
          btn.style.border = cs.borderTopWidth + ' ' + cs.borderTopStyle + ' ' + cs.borderTopColor;
          if (w >= 20 && w <= 60) { btn.style.width = cs.width; btn.style.height = cs.height; }
        }
      } catch (e) { /* ignore */ }
    }

    btn.innerHTML = ICON_DETECT;
    btn.addEventListener('mouseenter', () => { btn.style.background = 'rgba(127,127,127,.14)'; });
    btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
    return btn;
  }

  // 按钮中心点上真正被点到的元素——用它判断自己有没有被别的元素盖住
  function topElementAt(el) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return null;
    return document.elementFromPoint(x, y);
  }

  function isCovered(el) {
    const t = topElementAt(el);
    if (!t) return false;
    return t !== el && !el.contains(t);
  }

  function rectsCross(a, b, pad) {
    const p = pad || 0;
    return !(a.right - p <= b.left || a.left + p >= b.right || a.bottom - p <= b.top || a.top + p >= b.bottom);
  }

  // 卡片右上角那排小控件（复制、详情、状态胶囊…）里，参与「别压到别人」判断的元素。
  // 铺满卡片的整层 <a> 叠层（点卡片进详情的常见写法）不参与，否则按钮会被一路推走。
  function siblingControls(card, btn) {
    const out = [];
    if (!card || !card.querySelectorAll) return out;
    const br = btn.getBoundingClientRect();
    const area = (br.width * br.height) || 1;
    let list;
    try { list = card.querySelectorAll('button, a[href], [role="button"]'); } catch (e) { return out; }
    for (const o of list) {
      if (o === btn || o.hasAttribute('data-nad-detect') || o.contains(btn) || btn.contains(o)) continue;
      const or = o.getBoundingClientRect();
      if (!or.width || !or.height) continue;
      if (or.width * or.height > area * 8) continue;
      out.push({ el: o, rect: or });
    }
    // 卡片范围判断错了（比如只拿到了卡片头部那一条），旁边那排控件就不在里面。
    // 再补扫一遍按钮周围的一小圈，保证「详情」这类贴角控件一定被算进来。
    try {
      const near = document.querySelectorAll('button, a[href], [role="button"]');
      const pad = 40;
      for (const o of near) {
        if (o === btn || o.hasAttribute('data-nad-detect') || o.contains(btn) || btn.contains(o)) continue;
        if (card.contains && card.contains(o)) continue;
        const or = o.getBoundingClientRect();
        if (!or.width || !or.height || or.width * or.height > area * 8) continue;
        if (or.right < br.left - pad || or.left > br.right + pad ||
            or.bottom < br.top - pad || or.top > br.bottom + pad) continue;
        out.push({ el: o, rect: or });
      }
    } catch (e) { /* ignore */ }
    return out;
  }

  // 有的站点把「详情」也做成贴在卡片角落的控件，两者矩形会真的交叉。
  // elementFromPoint 只能看出「谁在最上层」，看不出「两块拼在一起像一坨」，
  // 所以再按矩形相交判一次。
  function overlapsSibling(btn, card) {
    const br = btn.getBoundingClientRect();
    if (!br.width || !br.height) return false;
    for (const s of siblingControls(card, btn)) {
      if (rectsCross(br, s.rect, 2)) return true;
    }
    return false;
  }

  // 按钮被挤到卡片外面（父容器 overflow:hidden 时会看不见）
  function outsideCard(btn, card) {
    const br = btn.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    if (!br.width || !br.height) return false;
    return br.right > cr.right + 1 || br.left < cr.left - 1 || br.top < cr.top - 1;
  }

  /* 详情抽屉 / 详情页打开时，卡片上的检测按钮必须让位。
   * 只靠 z-index 让不开：站点的浮层常常是 position:fixed 且 z-index:auto，
   * 而我们为了让按钮不被卡片上那层铺满的 <a> 叠层盖住，会把按钮的 z-index 抬到 30~60，
   * 正 z-index 一定画在 z-index:auto 的定位元素之上 —— 详情一拉开，按钮反而浮在详情上面。
   *
   * v1.5.7 试过「按类名/角色找弹窗」（.semi-sidesheet / .semi-modal / [role=dialog]…），
   * 碰上把详情做成整页 fixed 层、类名却和弹窗无关的站点就整个漏判（api.hcnsec.cn 实拍：
   * 三个检测图标浮在详情的统计卡片上，鼠标移上去还一闪一闪）。
   *
   * v1.5.8 改成在**卡片自己的几个空白点**上做命中测试：问浏览器「这个点最上面是谁」。
   * 只要有一个点量到的是「不属于本卡片、fixed/absolute、盖住 ≥22% 视口、还接事件」
   * 的元素，就认定这片广场已经被别的界面（详情抽屉 / 详情页）顶掉了，把按钮整体藏起来。
   * 这个判断与 z-index 无关：按钮压在浮层上面、或按钮被浮层压住，量出来都是同一层。
   * 判定不看类名、不看 z-index，也不依赖具体是哪套 UI 库。
   */
  const VEIL_SELECTOR = '[role="dialog"], [role="alertdialog"], .semi-modal, .semi-sidesheet, ' +
    '[class*="modal"], [class*="drawer"], [class*="sidesheet"], [class*="dialog"], ' +
    '[class*="mask"], [class*="overlay"], [class*="popup"]';

  // 按钮所属的那张卡片（注入时打上的 data-nad-card）
  function buttonCard(btn) {
    let n = btn.parentElement;
    let guard = 0;
    while (n && n !== document.body && guard < 40) {
      if (n.hasAttribute && n.hasAttribute('data-nad-card')) return n;
      n = n.parentElement;
      guard += 1;
    }
    return btn.__nadCard || null;
  }

  // 从「命中点上的元素」往上走，找出那一层「和卡片并列、把卡片盖住」的容器。
  // 走到某个节点的父节点开始包含卡片时，这个节点就是独立的覆盖层：
  //   · 详情页把列表顶掉时 → 详情根容器（哪怕自己是 static、挂在 fixed 外壳里）
  //   · 只是卡片旁边的一根空白过道 → 命中的是网格容器本身（它包含卡片，会被排除）
  function coverLayer(hit, card) {
    let n = hit;
    let best = null;
    let guard = 0;
    while (n && n !== document.body && n !== document.documentElement && guard < 40) {
      const p = n.parentElement;
      if (!p) break;
      // 只记「有面积」的层：React/Radix 这类 portal 常常在外面套一层
      // <div style="height:0"> 或者 0x0 的宿主节点（api.tokentoken.bond 的详情遮罩就是这样，
      // 命中点在上面，父节点却是 0 高），把 0 高的壳当浮层返回，面积判定会直接判死。
      let r = null;
      try { r = n.getBoundingClientRect(); } catch (e) { r = null; }
      if (r && r.width && r.height) best = n;
      if (card && p.contains(card)) return best || n;
      n = p;
      guard += 1;
    }
    return best;
  }

  // 这一层像不像「盖在广场上面的另一层界面」。hit 是命中点上真正的元素：
  // 有的浮层外壳是 pointer-events:none、只有内层接事件，所以可交互性以 hit 为准。
  function isVeilCandidate(el, card, vArea, hit, loose) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (el.id === 'nad-ui-host') return false;
    try { if (el.closest && el.closest('#nad-ui-host')) return false; } catch (e) { /* ignore */ }
    // 把卡片包在里面的容器是页面骨架，不是浮层（整个 app 外壳恰好 fixed 的站点靠这条排除）
    if (card && (el.contains(card) || card.contains(el))) return false;
    try { if (el.querySelector('[data-nad-card]:not([data-nad-card-sheet])')) return false; } catch (e) { /* ignore */ }
    let cs;
    try { cs = getComputedStyle(el); } catch (e) { return false; }
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    if (parseFloat(cs.opacity) === 0) return false;
    // 装饰性铺底 / 光晕不接事件，点不到，也不该让按钮让位
    if (cs.pointerEvents === 'none') {
      let hcs = null;
      try { hcs = hit ? getComputedStyle(hit) : null; } catch (e) { hcs = null; }
      if (!hcs || hcs.pointerEvents === 'none') return false;
    }
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    // 必须真的盖住卡片：页脚、侧栏这类「在卡片下面」的东西不算
    let cr;
    try { cr = card.getBoundingClientRect(); } catch (e) { cr = null; }
    // loose：这次是量「按钮自己的位置」，半屏抽屉只盖住卡片右上角也算数，
    // 所以不要求盖住半张卡（面积下限仍在，小气泡/提示框照样被排除）。
    if (cr && cr.width && cr.height && !loose) {
      const ox = Math.max(0, Math.min(r.right, cr.right) - Math.max(r.left, cr.left));
      const oy = Math.max(0, Math.min(r.bottom, cr.bottom) - Math.max(r.top, cr.top));
      if (ox * oy < cr.width * cr.height * 0.5) return false;
    }
    // 盖住一大片才算「另一层界面」；卡片上那些小气泡（hover 提示）不算
    if (r.width * r.height < vArea * 0.22) return false;
    return true;
  }

  // 卡片里挑几个「不会有按钮」的采样点：卡片中心、中心偏下、左下角
  function cardProbePoints(card, btn) {
    const pts = [];
    let r;
    try { r = card.getBoundingClientRect(); } catch (e) { return pts; }
    if (!r.width || !r.height) return pts;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const push = (x, y) => {
      if (x < 0 || y < 0 || x > vw - 1 || y > vh - 1) return;
      if (btn) {
        const br = btn.getBoundingClientRect();
        // 采样点若正好落在按钮上，量到的永远是按钮自己，换一个
        if (x >= br.left && x <= br.right && y >= br.top && y <= br.bottom) return;
      }
      pts.push([Math.round(x), Math.round(y)]);
    };
    // 第一个点是卡片正中：盖住卡片一半以上的浮层必然也盖住它，
    // 所以中心点干净就说明这张卡没被顶掉，后面几个点不用量了（广场常态下的快路径）
    push(r.left + r.width / 2, r.top + r.height / 2);
    push(r.left + r.width / 2, r.top + r.height * 0.72);
    push(r.left + r.width * 0.25, r.top + r.height - 12);
    push(r.left + 14, r.top + 14);
    // 卡片外侧的过道：整页被详情顶掉时这里会量到详情那层
    push(r.left - 6, r.top + r.height / 2);
    push(r.left + r.width / 2, r.bottom + 6);
    return pts;
  }

  // 这一层是不是「铺满视口」的（详情整页层）。铺满的话，所有卡片按钮的判断都一样，
  // 一轮里量到一次就够，剩下的直接沿用，省掉几十次 elementFromPoint。
  function coversViewport(el) {
    let r;
    try { r = el.getBoundingClientRect(); } catch (e) { return false; }
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    return r.width * r.height >= vw * vh * 0.85;
  }

  // 卡片现在是不是被「别人的界面」盖住了。盖住了就返回那层元素，否则 null。
  function foreignCover(btn) {
    const card = buttonCard(btn);
    if (!card) return null;
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const vArea = vw * vh;
    const pts = cardProbePoints(card, btn);
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      let top;
      try { top = document.elementFromPoint(p[0], p[1]); } catch (e) { continue; }
      if (!top || top.nodeType !== 1) continue;
      // 卡片上的点命中的是自己：说明这一片没被盖住，接着看下一个点。
      // （不能就此收工 —— 详情抽屉常常只盖住卡片右上角，而按钮正好在那儿。）
      if (top === card || (card.contains && card.contains(top))) continue;
      if (top === btn || (btn.contains && btn.contains(top))) continue;
      if (top.id === 'nad-ui-host' || (top.closest && top.closest('#nad-ui-host'))) continue;
      const layer = coverLayer(top, card);
      if (!layer) continue;
      if (isVeilCandidate(layer, card, vArea, top)) return layer;
    }
    // 卡片本体没被整片盖住，但按钮自己可能被半屏抽屉压住了：
    // 量按钮正中心，命中的不是自己（也不是我们自己的弹层）就说明它被挡了。
    let br;
    try { br = btn.getBoundingClientRect(); } catch (e) { br = null; }
    if (br && br.width && br.height) {
      const bx = Math.round(br.left + br.width / 2);
      const by = Math.round(br.top + br.height / 2);
      if (bx >= 0 && by >= 0 && bx < vw && by < vh) {
        let hit = null;
        try { hit = document.elementFromPoint(bx, by); } catch (e) { hit = null; }
        if (hit && hit.nodeType === 1 &&
            hit !== btn && !(btn.contains && btn.contains(hit)) &&
            hit.id !== 'nad-ui-host' && !(hit.closest && hit.closest('#nad-ui-host'))) {
          const layer = coverLayer(hit, card);
          if (layer && isVeilCandidate(layer, card, vArea, hit, true)) return layer;
        }
      }
    }
    return null;
  }

  // 兜底：按类名/角色找弹窗（只在卡片本身量不出结果时用）
  function viewportVeil() {
    let list;
    try { list = document.querySelectorAll(VEIL_SELECTOR); } catch (e) { return null; }
    if (!list.length) return null;
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const vArea = vw * vh;
    let best = null;
    for (const el of list) {
      if (!el || el.nodeType !== 1) continue;
      if (el.closest && (el.closest('#nad-ui-host') || el.closest('[data-nad-detect]'))) continue;
      let cs;
      try { cs = getComputedStyle(el); } catch (e) { continue; }
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (parseFloat(cs.opacity) === 0) continue;
      if (cs.position !== 'fixed' && cs.position !== 'absolute') continue;
      // 装饰性的铺底 / 光晕一律不算：它们不接事件，点不到，也不该让按钮让位
      if (cs.pointerEvents === 'none') continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      // 浮层里不会有模型卡片。装了卡片的容器是「页面骨架」，不是浮层。
      // （这一条专门用来排除「整个 app 外壳恰好是 fixed 定位」的站点。）
      try { if (el.querySelector('[data-nad-card]:not([data-nad-card-sheet])')) continue; } catch (e) { continue; }
      const cls = String(el.className || '');
      const role = String(el.getAttribute('role') || '').toLowerCase();
      let inner = null;
      try { inner = el.querySelector('[role="dialog"], [role="alertdialog"], .semi-modal, .semi-sidesheet'); } catch (e) { inner = null; }
      const isDialog = role === 'dialog' || role === 'alertdialog' || !!inner ||
        /sidesheet|drawer|modal|dialog|mask|backdrop/i.test(cls);
      const area = r.width * r.height;
      if (!isDialog && area < vArea * 0.3) continue;
      // 弹窗至少得占住一个方向的大半，否则就是角落里的气泡提示
      if (isDialog && r.height < vh * 0.5 && r.width < vw * 0.5) continue;
      // 中心点必须真的是它自己（或被它包着的东西），证明它确实盖在页面上
      const px = Math.min(vw - 1, Math.max(0, Math.round(r.left + r.width / 2)));
      const py = Math.min(vh - 1, Math.max(0, Math.round(r.top + r.height / 2)));
      let topEl = null;
      try { topEl = document.elementFromPoint(px, py); } catch (e) { topEl = null; }
      if (!topEl || !(topEl === el || (el.contains && el.contains(topEl)))) continue;
      // 抽屉/弹窗优先（它们比全屏遮罩更能说明「现在是弹窗状态」）
      if (!best || (isDialog && !best.isDialog)) best = { el, isDialog };
    }
    return best;
  }

  let veilApplied = -1;
  let veilCheckedAt = 0;
  /* 每个按钮单独判断「它头顶是不是别人的界面」。
   * 藏要快、放要稳：一量到被盖住就立刻藏（晚一步用户就看见图标浮在详情上）；
   * 恢复可见则要连续两次都量到「干净」才放出来 —— 浮层退场动画期间元素栈会抖，
   * 一次就恢复会让按钮一闪一闪（v1.5.7 的反馈）。 */
  function applyVeil(force) {
    if (!enabled) {
      veilApplied = -1;
      return;
    }
    const t = Date.now();
    if (!force && t - veilCheckedAt < 120) return;
    veilCheckedAt = t;
    let nodes;
    try { nodes = document.querySelectorAll('[data-nad-detect]'); } catch (e) { return; }
    let hidden = 0;
    let fallbackVeil;   // 惰性算一次，只在卡片量不出采样点时用
    let fullVeil = false;   // 本轮已确认「有铺满视口的详情层」
    for (const n of nodes) {
      if (n.hasAttribute('data-nad-sheet')) continue;
      // 屏幕外的卡片看不见，不用量；滚动回来时 scheduleSweep 会补上
      if (!fullVeil) {
        const c = buttonCard(n);
        if (c) {
          let cr;
          try { cr = c.getBoundingClientRect(); } catch (e) { cr = null; }
          if (!cr || cr.bottom < -40 || cr.top > window.innerHeight + 40 ||
              cr.right < -40 || cr.left > window.innerWidth + 40) continue;
        }
      }
      let covered = fullVeil;
      if (!covered) {
        const layer = foreignCover(n);
        covered = !!layer;
        if (layer && coversViewport(layer)) fullVeil = true;
      }
      if (!covered && !buttonCard(n)) {
        if (fallbackVeil === undefined) fallbackVeil = !!viewportVeil();
        covered = fallbackVeil;
      }
      const wasOn = n.hasAttribute('data-nad-veil');
      if (covered) {
        n.__nadVeilClear = 0;
        if (!wasOn) {
          n.setAttribute('data-nad-veil', '1');
          n.style.visibility = 'hidden';
          n.style.pointerEvents = 'none';
        }
        hidden += 1;
        continue;
      }
      if (!wasOn) continue;
      const clear = (n.__nadVeilClear || 0) + 1;
      n.__nadVeilClear = clear;
      if (clear < 2) { hidden += 1; continue; }
      n.__nadVeilClear = 0;
      n.removeAttribute('data-nad-veil');
      n.style.visibility = '';
      n.style.pointerEvents = '';
    }
    if (hidden !== veilApplied) {
      veilApplied = hidden;
      log('veil', hidden ? (hidden + ' hidden') : 'off');
    }
  }

  function isOutOfFlow(el) {
    if (!el || !el.isConnected) return false;
    try {
      const cs = getComputedStyle(el);
      return cs.position === 'absolute' || cs.position === 'fixed';
    } catch (e) { return false; }
  }

  /* ---------------------------------------------------------------
   * 首选位置：和复制按钮排在同一层、同一条控件行里（留在 DOM 流里）。
   *
   * 以前一律 position:absolute + z-index:30~60 钉在卡片坐标系上：绝对定位不受卡片
   * 排版的任何约束，层级又比整张卡片高，卡片边缘一圆角、hover 一抬起、grid 一贴紧，
   * 图标就画到相邻那张卡上面去了（用户反馈）。内联进复制按钮所在的那一排，位置由
   * 站点自己的排版决定，层级和复制按钮完全一样，既不会浮到邻居卡片上，也不用跟着
   * 站点改版反复找空位。
   * --------------------------------------------------------------- */
  // 内联位置会不会压到卡片上别的控件（「详情 >」这类贴在复制的邻近图标）。
  // 只看真相交（留 0 间距）：同一排里两个控件边贴边是常态，不该算冲突。
  function inlineBlockedBy(card, rect) {
    if (!card || !card.querySelectorAll) return null;
    let list;
    try { list = card.querySelectorAll('button, a[href], [role="button"]'); } catch (e) { return null; }
    const area = Math.max(1, rect.width * rect.height);
    for (const o of list) {
      if (o.hasAttribute && o.hasAttribute('data-nad-detect')) continue;
      const r = o.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      // 铺满卡片的整层 <a> 叠层不参与（它不是「旁边那个图标」）
      if (r.width * r.height > area * 8) continue;
      if (rect.right <= r.left + 0.5 || rect.left >= r.right - 0.5 ||
          rect.bottom <= r.top + 0.5 || rect.top >= r.bottom - 0.5) continue;
      return o;
    }
    return null;
  }

  function placeInline(card, btn, copyBtn) {
    if (!btn.isConnected) return false;
    if (!copyBtn || !copyBtn.isConnected || !copyBtn.parentElement) return false;
    // 复制按钮自己就钉在右上角（absolute / fixed）时，插进去会落到文字流里、离它十万八千里，
    // 这种情况交给下面那套绝对定位逻辑。
    if (isOutOfFlow(copyBtn)) return false;
    /* 插进去之前先算一遍「会落在哪」：别的控件（「详情 >」那种贴在复制的邻近图标）
     * 已经占了这个位置就别插 —— 插进去再拔出来会让图标闪，还会把 mutation 观察器
     * 刷爆。用复制按钮的矩形 + 自己的尺寸预演，全程不动 DOM。 */
    const ar0 = copyBtn.getBoundingClientRect();
    const mr = parseFloat(String(btn.style.marginRight || '0')) || 0;
    const ownW = Math.round(btn.getBoundingClientRect().width || 26) || 26;
    const ownH = Math.round(btn.getBoundingClientRect().height || 26) || 26;
    if (ar0.width && ar0.height) {
      const pred = {
        left: ar0.left - ownW - mr, right: ar0.left - mr,
        top: ar0.top + (ar0.height - ownH) / 2, bottom: ar0.top + (ar0.height + ownH) / 2,
        width: ownW, height: ownH,
      };
      if (inlineBlockedBy(card, pred)) return false;
    }
    // 必须是「复制按钮左边紧挨着的那一个」，站点重渲染挪走了就补回来
    if (copyBtn.previousElementSibling !== btn) {
      try { copyBtn.parentElement.insertBefore(btn, copyBtn); } catch (e) { return false; }
    }
    btn.style.position = 'relative';
    btn.style.left = 'auto';
    btn.style.right = 'auto';
    btn.style.top = 'auto';
    btn.style.bottom = 'auto';
    btn.style.zIndex = '6';
    const br = btn.getBoundingClientRect();
    const ar = copyBtn.getBoundingClientRect();
    if (!br.width || !br.height || !ar.width || !ar.height) return false;
    // 真的贴上了才算数：中间隔着别的控件、或者这一排把按钮甩到大半个卡片之外，都不算
    const gap = ar.left - br.right;
    if (gap < -2 || gap > 24) return false;
    // 真正插进去之后再确认一次：旁边那排要是刚好也动了，这一次就先让开
    if (inlineBlockedBy(card, br)) return false;
    const dy = Math.abs((br.top + br.height / 2) - (ar.top + ar.height / 2));
    if (dy > Math.max(8, ar.height * 0.6)) return false;
    if (card && card.getBoundingClientRect) {
      const cr = card.getBoundingClientRect();
      // 内联也可能被挤到卡片外面（那一排本身就溢出）；那样还不如绝对定位可控
      if (cr.width && (br.right > cr.right + 2 || br.left < cr.left - 2)) return false;
    }
    btn.dataset.nadPlaced = 'inline';
    btn.__nadCard = card;
    btn.__nadCopy = copyBtn;
    return true;
  }

  // 卡片坐标系里的空位搜索：从复制按钮左侧紧贴着开始往左扫，第一个既不压到
  // 任何控件、又完整落在卡片里的位置就用它。
  // 旧版是「被压住就再多让开 6px」，方向固定往左推——碰上左边正好是「详情 >」
  // 那种胶囊按钮时越让越往里钻，最后叠成一坨（v1.5.4 的实拍就是这样）。
  function findFreeSpot(card, btn, copyBtn, size) {
    const cr = card.getBoundingClientRect();
    const anchor = (copyBtn && copyBtn.isConnected) ? copyBtn : btn;
    const ar = anchor.getBoundingClientRect();
    if (!cr.width || !ar.width) return null;
    // 所有矩形统一换算到「卡片左上角为原点」的坐标系再比较。
    // 之前把 viewport 坐标的障碍物和卡片局部坐标的候选位混着比，判断全错。
    const obstacles = siblingControls(card, btn).map((s) => ({
      left: s.rect.left - cr.left, top: s.rect.top - cr.top,
      right: s.rect.right - cr.left, bottom: s.rect.bottom - cr.top,
    }));
    const pad = 3;
    const fits = (left, top) => {
      const right = left + size;
      const bottom = top + size;
      if (left < 2 || right > cr.width - 2) return false;
      if (top < 2 || bottom > cr.height - 2) return false;
      for (const o of obstacles) {
        if (!(right + pad <= o.left || left >= o.right + pad ||
              bottom + pad <= o.top || top >= o.bottom + pad)) return false;
      }
      return true;
    };
    // 1) 和复制按钮同一行，从它左边紧贴着往左扫
    const rowTop = Math.round(ar.top - cr.top + (ar.height - size) / 2);
    const start = Math.round(ar.left - cr.left);
    for (let gap = 4; gap <= start; gap += 3) {
      const left = Math.round(start - gap - size);
      if (left < 2) break;
      if (fits(left, rowTop)) return { left, top: rowTop };
    }
    // 2) 这一行排不下：试复制按钮右侧、以及它上方 / 下方
    const tries = [];
    const startRight = Math.round(ar.right - cr.left);
    for (let gap = 4; gap <= 44; gap += 4) tries.push([startRight + gap, rowTop]);
    for (let dy = 1; dy <= 3; dy++) {
      tries.push([start, Math.round(ar.top - cr.top) - size - 4 * dy]);
      tries.push([start, Math.round(ar.bottom - cr.top) + 4 * dy]);
    }
    for (const t of tries) if (fits(t[0], t[1])) return { left: t[0], top: t[1] };
    return null;
  }

  // 把检测按钮摆到卡片坐标系里、紧贴 copyBtn 左侧（copyBtn 自己就是定位元素、或
  // 插进去会压到别的控件时用它）。有能放的空位就放空位，没有才退回「贴着复制左侧」。
  function placeBeside(card, btn, copyBtn, attempt) {
    const cr = card.getBoundingClientRect();
    const anchor = (copyBtn && copyBtn.isConnected) ? copyBtn : btn;
    const br = anchor.getBoundingClientRect();
    if (!cr.width || !br.width) return;
    try {
      const ccs = getComputedStyle(card);
      if (ccs.position === 'static') card.style.position = 'relative';
    } catch (e) { /* ignore */ }
    /* 绝对定位的包含块是**最近的定位祖先**，不是我们算坐标时用的那张卡片。
     * 复制按钮常常被包在一层 position:relative、宽度 0 的小容器里（Semi 站就是这样），
     * 按钮插在那儿、left/top 却按卡片原点算，位置会整体平移一个卡片宽 ——
     * 图标直接画到右边那张卡上（用户反馈的「浮在其他卡片上方」）。
     * 所以绝对定位这条路，必须把按钮挂成卡片的直接子节点。 */
    if (btn.parentElement !== card) {
      try { card.appendChild(btn); } catch (e) { /* ignore */ }
    }
    if (btn.offsetParent && btn.offsetParent !== card) {
      // 卡片里还有别的定位祖先在中间（例如卡片本身 static 但父级 relative），放弃绝对定位
      btn.style.position = 'relative';
      btn.style.left = 'auto'; btn.style.right = 'auto';
      btn.style.top = 'auto'; btn.style.bottom = 'auto';
      return;
    }
    const size = Math.round(btn.getBoundingClientRect().height || 26) || 26;
    btn.style.position = 'absolute';
    btn.style.width = size + 'px';
    btn.style.height = size + 'px';
    btn.style.margin = '0';
    btn.style.zIndex = String(Math.min(60, 30 + (attempt || 0) * 10));
    const spot = findFreeSpot(card, btn, copyBtn, size);
    if (spot) {
      btn.style.left = spot.left + 'px';
      btn.style.top = spot.top + 'px';
      btn.style.right = 'auto';
      btn.dataset.nadPlaced = 'free';
    } else {
      const gap = 4;
      btn.style.left = 'auto';
      btn.style.right = Math.max(1, Math.round(cr.right - br.left + gap)) + 'px';
      btn.style.top = Math.max(1, Math.round(br.top - cr.top + (br.height - size) / 2)) + 'px';
      btn.dataset.nadPlaced = 'corner';
    }
    btn.__nadCard = card;
    btn.__nadCopy = copyBtn;
  }

  // 被盖住 / 和旁边的控件挤在一起时，把检测按钮挪到卡片里最近的空位并抬高层级。
  // 第 0 圈先只抬 z-index：被卡片上那层铺满的 <a> 叠层盖住时，抬高层就够了，不必挪位置。
  function fixPlacement(card, btn, copyBtn, attempt) {
    const n = attempt || 0;
    if (!btn.isConnected) return;
    // 浮层开着的时候按钮是藏起来的，量出来的矩形没意义，别去挪它
    if (btn.hasAttribute('data-nad-veil')) return;
    if (n > 6) return;
    /* 被「别人的界面」（详情抽屉 / 详情页）盖住不是排版问题，挪位置解决不了：
     * v1.5.7 就是每次 sweep 都判「被盖住」→ 抬 z-index → 120ms 后挪位置 → 再挪……
     * 按钮在详情上面一跳一跳地闪。这里直接交给 applyVeil 整体藏起来。 */
    if (foreignCover(btn)) {
      applyVeil(true);
      return;
    }
    /* ① 首选：和复制按钮同一层（内联进那一排控件）。
     * 内联成功就直接收工 —— 不再判 overlapsSibling：同一排里两个按钮本来就紧贴着，
     * pad=2 的相交判定必然成立，以前的代码因此每次都把按钮从行里拽出来改成绝对定位，
     * 「内联」这条路从来没走通过。 */
    if (placeInline(card, btn, copyBtn)) {
      if (isCovered(btn) && n === 0) {
        // 卡片上那层铺满的 <a> 叠层盖住了它：抬一层就够（内联按钮的几何位置本来就在
        // 卡片内部，抬高层级不会画到邻居身上）。
        btn.style.zIndex = '8';
        setTimeout(() => fixPlacement(card, btn, copyBtn, 1), 140);
      }
      return;
    }
    /* ② 排不进那一排（复制按钮自己钉在角落 / 这一排挤满了）：退回绝对定位 + 找空位 */
    const bad = isCovered(btn) || overlapsSibling(btn, card) || outsideCard(btn, card);
    if (!bad) return;
    if (n === 0) {
      btn.style.zIndex = '40';
      setTimeout(() => fixPlacement(card, btn, copyBtn, 1), 120);
      return;
    }
    placeBeside(card, btn, copyBtn, n);
    setTimeout(() => fixPlacement(card, btn, copyBtn, n + 1), 160);
  }

  // 这个元素是不是在「详情浮层」里（整页 fixed 面板 / 对话框）。
  // 浮层里的复制按钮也该插检测按钮，但插进去的那颗要标成 sheet：它本身就在浮层里，
  // 不能被 applyVeil 一起藏掉；同时它所在的那个容器会被标成 data-nad-card-sheet，
  // 这样「浮层里出现了卡片 → 说明这是页面骨架」这条判断不会把真正的详情浮层否掉。
  function inSheetLayer(el) {
    let n = el;
    const vArea = Math.max(1, window.innerWidth) * Math.max(1, window.innerHeight);
    for (let d = 0; d < 14 && n && n !== document.body; d += 1) {
      const role = String(n.getAttribute ? (n.getAttribute('role') || '') : '').toLowerCase();
      if (role === 'dialog' || role === 'alertdialog') return true;
      let cs;
      try { cs = getComputedStyle(n); } catch (e) { break; }
      if (cs.position === 'fixed') {
        let r;
        try { r = n.getBoundingClientRect(); } catch (e) { r = null; }
        // 只认「portal 挂在 body 上的浮层」：详情抽屉/弹窗几乎都是这样渲染的。
        // 整个 app 外壳恰好 fixed 的站点不会被误判（那层是 #root 的祖先，不在 body 直属层）。
        const p = n.parentElement;
        const portalish = p === document.body || (p && p.parentElement === document.body);
        if (portalish && r && r.width * r.height >= vArea * 0.25) return true;
      }
      n = n.parentElement;
    }
    return false;
  }

  /* 这一层到底是不是「一张卡」。
   * 卡片里只有一个「复制模型名」入口；一个容器里塞着好几个，那就是模型列表 / 整页骨架。
   * 以前没有这条判据，兜底注入会一路走到 .wrap 上，在工具栏旁插一颗按钮，
   * 那颗按钮再被所有卡片的祖先包含，于是「这张卡已有按钮」的闸门把整页卡片全挡掉了。 */
  function cardLikeScope(el, copyBtn) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.body || el === document.documentElement) return false;
    let list;
    try {
      list = el.querySelectorAll('button[aria-label], button[data-tip], button[title], [role="button"]');
    } catch (e) { return false; }
    let n = 0;
    for (const b of list) {
      if (b === copyBtn) { n += 1; continue; }
      const label = ((b.getAttribute('aria-label') || '') + ' ' +
        (b.getAttribute('data-tip') || '') + ' ' + (b.getAttribute('title') || '')).trim();
      if (!label) continue;
      if (/复制模型|複製模型|copy model/i.test(label) ||
          /(^|\s)(复制|複製|copy)(\s|$)/i.test(label)) n += 1;
      if (n > 1) return false;
    }
    return n <= 1;
  }

  function attach(card, copyBtn, modelName, sheet) {
    /* 硬闸门：一张卡片只留一颗按钮。
     * injectGeneric 会把 card 换成更大的祖先（betterCardScope），换完之后以前不再复查，
     * 于是同一张卡被反复插进按钮，最后叠成一摞（mock v2 里量到 6 颗）。 */
    if (card && card.querySelector && card.querySelector('[data-nad-detect]')) return;
    if (card && !cardLikeScope(card, copyBtn)) return;
    const btn = makeButton(copyBtn);
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (ui.pop && ui.popCtx && ui.popCtx.anchor === btn) { closePopover(); return; }
      openGroupPopover(btn, modelName, card);
    }, true);

    if (copyBtn && copyBtn.parentElement) {
      copyBtn.parentElement.insertBefore(btn, copyBtn);
    } else {
      card.appendChild(btn);
    }
    card.setAttribute('data-nad-card', '1');
    card.__nadModel = modelName;
    if (sheet) {
      btn.setAttribute('data-nad-sheet', '1');
      card.setAttribute('data-nad-card-sheet', '1');
    }
    // 复制按钮自己就是 absolute / fixed 定位时（有的站把它钉在卡片右上角），
    // 插进去的按钮会落在文字流里，离它十万八千里。这种情况直接按卡片坐标摆。
    // 其余情况留在 DOM 流里、和复制按钮同一层 —— 只有真的贴不上（量出来位置不对）
    // 才退回绝对定位。
    if (!placeInline(card, btn, copyBtn) && isOutOfFlow(copyBtn)) {
      placeBeside(card, btn, copyBtn, 0);
    }
    // 有站点把「详情」之类的东西叠在同一位置（或用 transform 挤在一起），
    // 插进去之后量一下，确认按钮中心点真的是自己，不是被谁盖着。
    setTimeout(() => fixPlacement(card, btn, copyBtn, 0), 60);
    // 字体加载完 / 卡片重新排版后再量一次
    setTimeout(() => fixPlacement(card, btn, copyBtn, 0), 900);
    log('injected', modelName);
  }

  function injectIntoCard(card) {
    if (!card || card.nodeType !== 1) return;
    const existing = card.querySelector('[data-nad-detect]');
    if (existing) {
      if (!card.hasAttribute('data-nad-card')) {
        card.setAttribute('data-nad-card', '1');
        card.__nadModel = readModelName(card);
      }
      // 站点常在 hover / 异步渲染之后才把「详情」胶囊摆到右上角，那时按钮已经插好了。
      // 所以每次扫到已注入的卡片都便宜地复查一次位置（不重叠时 fixPlacement 立刻 return）。
      const t = Date.now();
      if (!existing.__nadChecked || t - existing.__nadChecked > 700) {
        existing.__nadChecked = t;
        fixPlacement(card, existing, anchorButtonOf(card), 0);
      }
      return;
    }
    // 优先「复制模型名称」按钮；没有这类按钮的卡片（cdn.sta1n.cn）退到「详情」那排控件
    const copyBtn = anchorButtonOf(card);
    const modelName = readModelName(card);
    if (!modelName) return;
    // 必须真的找到可依附的控件才注入。
    // 以前这里允许「没有复制按钮但是 [data-slot="card"]」也插一个，
    // 结果普通站点的 shadcn 卡片也被插上检测图标。
    if (!copyBtn) return;
    attach(card, copyBtn, modelName, inSheetLayer(card));
  }

  // 找「整张卡片」作参照框。
  // 兜底路径是从复制按钮往上找到能读出模型名的那一层，那一层往往只是卡片头部的一条
  // （几十像素高）。以它作 absolute 定位的参照，坐标体系就跟用户看到的卡片对不上，
  // 于是「详情」胶囊明明在卡片右上角，脚本量出来却认为那里没有东西 —— 叠加就是这么来的。
  function betterCardScope(start) {
    let node = start;
    let depth = 0;
    let fallback = null;
    while (node && node.nodeType === 1 && node !== document.body && depth < 8) {
      const cls = typeof node.className === 'string' ? node.className : '';
      if (node.matches && (node.matches('[data-slot="card"]') ||
          /(^|[\s_\/-])(model-)?card([\s_\/-]|$)/i.test(cls))) return node;
      if (!fallback) {
        const r = node.getBoundingClientRect();
        // 没有 card 类名时，找第一个「像一张卡」的祖先：够宽、比一行控件高
        if (r.width >= 160 && r.height >= 80) fallback = node;
      }
      node = node.parentElement;
      depth += 1;
    }
    return fallback || start;
  }

  // 老版 UI / 非 shadcn 卡片的兜底：从复制按钮往上找卡片容器
  // 除了「复制模型名称」系列文案，也接受光秃秃的「复制 / Copy / 複製」——
  // 有些站（例如 www.dahanxingbang.com 的 workbench 卡片）卡片上只有 title="复制"。
  // 这类宽匹配只在站点已确认为 New API 之后才会跑到（sweep 里有 enabled 闸门），
  // 且要求宿主里能读出模型名，避免把「复制代码」当成注入点。
  function injectGeneric() {
    const btns = document.querySelectorAll('button[aria-label], button[data-tip], button[title], [role="button"]');
    for (const b of btns) {
      const label = (b.getAttribute('aria-label') || '') + ' ' +
        (b.getAttribute('data-tip') || '') + ' ' + (b.getAttribute('title') || '');
      const exact = /(^|\s)(复制|複製|copy|複製模型名稱)(\s|$)/i.test(label.trim());
      if (!/复制模型|複製模型|copy model/i.test(label) && !exact) continue;
      // 「复制 URL / 复制链接 / 复制代码」这类按钮不是模型卡的入口
      if (/复制\s*(URL|链接|地址|代码)|copy\s*(url|link|code)/i.test(label)) continue;
      let host = b.parentElement;
      let card = null;
      let depth = 0;
      while (host && depth < 6) {
        if (host.querySelector('[data-nad-detect]')) break;
        const name = readModelName(host);
        if (name) { card = host; break; }
        host = host.parentElement;
        depth += 1;
      }
      if (!card) continue;
      // 再往上找一层更像「整张卡片」的容器，绝对定位兜底时才有正确的参考框
      let up = card.parentElement;
      let upDepth = 0;
      while (up && upDepth < 3) {
        const cls = typeof up.className === 'string' ? up.className : '';
        if (up.matches('[data-slot="card"]') || /(^|\s)(card|model-card)(\s|$)/i.test(cls)) { card = up; break; }
        up = up.parentElement;
        upDepth += 1;
      }
      if (card.querySelector('[data-nad-detect]')) continue;
      // 再往上找一层更像「整张卡片」的容器：head 那条太矮，absolute 定位会算错
      card = betterCardScope(card);
      // 换成祖先之后必须重新查一遍：那一层很可能已经有按钮了
      if (card.querySelector('[data-nad-detect]')) continue;
      // 往上找的时候可能已经走到「卡片列表 / 整页容器」那一层了，那种地方不能插
      if (!cardLikeScope(card, b)) continue;
      attach(card, b, readModelName(card) || readModelName(host) || '', inSheetLayer(card));
    }
  }

  // 只有站点识别通过后才允许注入；未确认前 sweep 直接空转
  let enabled = false;
  let enabling = null;

  /* ---------------- 模型详情（抽屉 / 详情页）里的注入 ----------------
   * 点卡片进详情在 Semi Design 站上不是换路由，而是打开一个 Sidesheet（抽屉）：URL 还是
   * /pricing，列表被 `.semi-sidesheet-mask` 整层盖住。卡片上那个检测图标此刻仍在 DOM 里，
   * 但中心点命中测试（elementFromPoint）返回的是遮罩——于是「点了没反应」。
   * 详情页里标题旁本身有个复制图标（`.semi-typography-action-copy`），那里没有任何遮罩，
   * 所以把检测按钮插到它左边，用户点到的就是真的按钮。
   */
  const DETAIL_HOST_SELECTOR = '.semi-sidesheet-title, .semi-sidesheet-header, ' +
    '.semi-modal-title, .semi-modal-header, [class*="sidesheet"] [class*="title"], ' +
    '[class*="drawer"] [class*="title"]';

  // 取一个元素的「自己的文字」，把图标 / 按钮 / 链接里的文字剔掉
  // （SVG 的 <title>OpenAI</title> 会被算进 textContent，不去掉就会和模型名搅在一起）
  function ownText(el) {
    if (!el) return '';
    let c = el;
    try {
      c = el.cloneNode(true);
      const junk = c.querySelectorAll('svg, img, [role="button"], button, a, .semi-icon');
      for (const x of junk) x.remove();
    } catch (e) { /* 克隆失败就退回原文本 */ }
    return (c.textContent || '').trim();
  }

  function detailModelName(host) {
    const cands = host.querySelectorAll('[class*="truncate"], p, h1, h2, h3, h4, strong');
    for (const el of cands) {
      const n = modelNameFromText(ownText(el));
      if (n) return n;
    }
    return modelNameFromText(ownText(host));
  }

  // 详情标题行里的复制控件：Semi 是 span.semi-typography-action-copy 包着
  // span[aria-label="copy"]；别的皮肤可能是 lucide-copy 图标
  function findDetailCopyAnchor(host) {
    if (!host || !host.querySelector) return null;
    const direct = host.querySelector('.semi-typography-action-copy, [aria-label="copy"], ' +
      '[aria-label="复制"], [aria-label="複製"], [aria-label="Copy"]');
    if (direct) return direct;
    const icon = host.querySelector('.semi-icon-copy, svg.lucide-copy, svg[class*="copy"]');
    if (icon) return icon.closest('button, a, [role="button"], span') || icon;
    return null;
  }

  // 同一套标题结构可能同时命中多个选择器（title 在 header 里），只取最内层那个
  function detailHosts() {
    const out = [];
    let raw = [];
    try { raw = Array.prototype.slice.call(document.querySelectorAll(DETAIL_HOST_SELECTOR)); } catch (e) { return out; }
    raw = raw.filter((el) => !el.closest || !el.closest('#nad-ui-host'));
    for (const el of raw) {
      let inner = false;
      for (const o of raw) {
        if (o !== el && el.contains(o)) { inner = true; break; }
      }
      if (!inner) out.push(el);
    }
    return out;
  }

  function attachInline(host, anchorEl, modelName) {
    const btn = makeButton(anchorEl);
    btn.setAttribute('data-nad-sheet', '1');
    btn.style.marginLeft = '4px';
    btn.style.marginRight = '0';
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (ui.pop && ui.popCtx && ui.popCtx.anchor === btn) { closePopover(); return; }
      const card = (host.closest && host.closest('.semi-sidesheet, .semi-modal, [role="dialog"]')) || host;
      openGroupPopover(btn, modelName, card);
    }, true);
    const parent = anchorEl.parentElement;
    if (parent) {
      parent.insertBefore(btn, anchorEl);
    } else {
      host.appendChild(btn);
    }
    log('injected detail', modelName);
  }

  function injectDetail() {
    const hosts = detailHosts();
    for (const host of hosts) {
      if (host.querySelector('[data-nad-detect]')) continue;
      let anchor = findDetailCopyAnchor(host);
      if (!anchor && host.parentElement) anchor = findDetailCopyAnchor(host.parentElement);
      if (!anchor || !anchor.parentElement) continue;
      const name = detailModelName(host);
      if (!name) continue;
      attachInline(host, anchor, name);
    }
  }

  // 软路由从广场跳到别的页面时，把已注入的按钮收掉，别留在详情页/设置页上
  function removeInjected() {
    const nodes = document.querySelectorAll('[data-nad-detect]');
    for (const n of nodes) {
      // 详情抽屉里的按钮不在这里清：抽屉还在开着的时候它得留着，
      // 抽屉一关整棵子树就没了，按钮自然跟着走
      if (n.hasAttribute('data-nad-sheet') && n.isConnected) continue;
      const wrap = n.parentElement;
      n.remove();
      // 老版 UI 包了一层 .nad-detect-wrap，顺手清掉空壳
      if (wrap && wrap.classList && wrap.classList.contains('nad-detect-wrap') &&
        !wrap.querySelector('[data-nad-detect]')) {
        wrap.remove();
      }
    }
  }

  function sweep() {
    if (!enabled) return;
    // 详情抽屉/详情页的注入和「是不是广场路径」无关：抽屉打开时 URL 还是 /pricing，
    // 但如果站点把详情做成了独立路由，也得能注入
    injectDetail();
    if (!onPlazaPath()) {
      veilApplied = -1;
      removeInjected();
      if (ui.overlay) closePanel();
      fpClose();
      return;
    }
    const cards = document.querySelectorAll('[data-slot="card"]');
    for (let i = 0; i < cards.length; i++) injectIntoCard(cards[i]);
    const semi = semiModelCards();
    for (let i = 0; i < semi.length; i++) injectIntoCard(semi[i]);
    // 没有复制按钮的模型卡（cdn.sta1n.cn 的 bg-card + h3[title] + 价格/成功率统计）
    const plain = pricingLikeCards(false);
    for (let i = 0; i < plain.length; i++) injectIntoCard(plain[i]);
    injectGeneric();
    pruneDuplicates();
    applyVeil();
  }

  /* 历史遗留的叠层：同一张卡片里如果有多颗按钮，只留第一颗。
   * 早先的版本反复插过，页面上可能已经叠着好几颗 —— 它们位置完全重合，
   * 中心点命中的是最后插进去的那颗，点下去还可能开两个弹层。 */
  function pruneDuplicates() {
    const all = document.querySelectorAll('[data-nad-detect]');
    if (all.length < 2) return;
    let dropped = 0;
    for (const n of all) {
      const card = buttonCard(n);
      if (!card) continue;
      const own = card.querySelectorAll('[data-nad-detect]');
      if (own.length < 2) continue;
      // 以 DOM 顺序的第一颗为准（injectIntoCard 插的那颗在控件行里，位置最稳）
      for (let i = 1; i < own.length; i += 1) {
        const extra = own[i];
        if (extra.hasAttribute('data-nad-sheet')) continue;
        extra.remove();
        dropped += 1;
      }
    }
    if (dropped) log('pruned', dropped, 'duplicate buttons');
  }

  let sweepScheduled = false;
  function scheduleSweep() {
    if (sweepScheduled) return;
    sweepScheduled = true;
    requestAnimationFrame(() => { sweepScheduled = false; tick(); });
  }

  /* =====================================================================
   * 6. 启动
   * ===================================================================== */
  function looksLikePricingPage() {
    if (!enabled) return false;
    if (!onPlazaPath()) return false;
    return hasCandidateCards();
  }

  async function tryEnable() {
    if (enabled) return true;
    if (enabling) return enabling;
    enabling = (async () => {
      const ok = await confirmSite();
      if (!ok) return false;
      enabled = true;
      ensureUI();
      scanStorageForCredentials();
      // 先把价格表拉一次（站点自己渲染广场时也会请求同一个 /api/pricing）：
      // 读模型名时会拿它当白名单 —— `只有1k`、`auto`、`~perplexity/...` 这类
      // 过不了「像模型名」启发式的名字，只有对上价格表才知道它是真的模型。
      // 拉不到不影响使用（只是那几张卡按原来的启发式走）。
      loadPricing(false).catch(() => {});
      return true;
    })();
    try {
      return await enabling;
    } finally {
      enabling = null;
    }
  }

  let lastTickAt = 0;
  function tick() {
    // 不至于每次 mutation 都跑一遍 querySelectorAll。
    const t = Date.now();
    if (t - lastTickAt < 600) return;
    lastTickAt = t;
    tryEnable().then((ok) => {
      if (ok) { removeHint(); sweep(); } else { updateHint(); }
    }).catch(() => {});
  }

  /* ---------------- 认不出站点时的兜底入口 ----------------
   * 站点识别看的是 /api/status、/api/pricing 的响应形状和页面指纹；中转站往往
   * 改标题、裁字段、把接口反代到别的路径，识别就可能落空。落空之后页面上以前
   * 什么都不会出现，用户完全无从下手——所以右下角放一个胶囊，只要页面上确实是
   * 一堆「复制模型名称」的模型卡片，就让人手动启用一次（按域名记住）。
   */
  const hint = { host: null };

  function removeHint() {
    if (hint.host) { hint.host.remove(); hint.host = null; }
  }

  function ensureHint() {
    if (hint.host && hint.host.isConnected) return hint.host;
    if (!document.body) return null;
    const host = document.createElement('div');
    host.id = 'nad-hint-host';
    host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;' +
      'z-index:2147483000;pointer-events:auto;';
    const root = host.attachShadow({ mode: 'open' });
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '启用模型检测';
    btn.title = '没识别出这是 New API 站点。如果这里确实是模型广场，点一下强制启用（按域名记住）';
    btn.style.cssText = 'all:initial;display:inline-flex;align-items:center;gap:6px;' +
      'padding:8px 14px;border-radius:999px;background:#2563eb;color:#fff;cursor:pointer;' +
      'font:500 13px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;' +
      'box-shadow:0 6px 20px rgba(37,99,235,.35);';
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      forceHere();
      site.ok = true; site.checked = true; site.why = 'forceHosts'; site.nextProbeAt = 0;
      tryEnable().then((ok) => {
        if (ok) { removeHint(); sweep(); toast('已启用模型检测'); }
      }).catch(() => {});
    });
    root.appendChild(btn);
    document.body.appendChild(host);
    hint.host = host;
    return host;
  }

  function updateHint() {
    if (enabled || !onPlazaPath() || !hasCandidateCards()) { removeHint(); return; }
    ensureHint();
  }

  function start() {
    // 注意：这里不建 UI、不注卡片——先确认是不是 New API 系站点，
    // 免得在无关站点上也冒出检测图标（CFG.onlyNewApi=false 可关闭该限制）。
    if (CFG.onlyNewApi === false) {
      enabled = true;
      ensureUI();
      scanStorageForCredentials();
      sweep();
    } else {
      tryEnable().then((ok) => { if (ok) sweep(); }).catch(() => {});
    }

    try {
      new MutationObserver((mutations) => {
        for (let i = 0; i < mutations.length; i++) {
          if (mutations[i].addedNodes && mutations[i].addedNodes.length) { scheduleSweep(); return; }
        }
      }).observe(document.body, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }

    // 分页 / 虚拟滚动 / 软路由兜底
    setInterval(() => { if (looksLikePricingPage()) sweep(); }, 900);

    // 浮层（详情抽屉 / 独立详情页）出现的瞬间就要把卡片按钮藏掉，
    // 不能等下一次 mutation 或 900ms 兜底才处理，否则用户会看见图标浮在详情上
    setInterval(() => { if (enabled) applyVeil(false); }, 260);
    // 未启用时的慢速兜底：万一页面在脚本跑完之后不再有 DOM 变化，也能补上判断
    setInterval(() => { if (!enabled) tick(); }, 2500);

    window.addEventListener('scroll', scheduleSweep, { passive: true });
    window.addEventListener('popstate', scheduleSweep);

    const push = history.pushState;
    const replace = history.replaceState;
    history.pushState = function () { const r = push.apply(this, arguments); scheduleSweep(); return r; };
    history.replaceState = function () { const r = replace.apply(this, arguments); scheduleSweep(); return r; };

    // 控制台里敲 __nadDiag() 就能看到「卡在哪一步」：
    // 站点识别结果 / 广场路径判断 / 候选卡片数 / 已注入按钮数。
    try {
      window.__nadDiag = () => ({
        href: location.href,
        enabled,
        site: {
          ok: site.ok, checked: site.checked, why: site.why,
          retryInMs: Math.max(0, (site.nextProbeAt || 0) - Date.now()),
        },
        plaza: onPlazaPath(),
        candidates: hasCandidateCards(),
        copyishButtons: copyishButtons().length,
        pricingLikeCards: pricingLikeCards(true).length,
        cards: document.querySelectorAll('[data-slot="card"]').length,
        buttons: document.querySelectorAll('[data-nad-detect]').length,
        ui: !!(ui.host && ui.host.isConnected),
      });
    } catch (e) { /* ignore */ }

    log('started on', location.href);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
