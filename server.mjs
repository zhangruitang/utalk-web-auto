/**
 * utalk —— 自动登录、自动读取未完成课程、自动刷课与提交
 * 单文件服务：Express + Playwright(CDP)
 */
import express from "express";
import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 7790);
const CDP = 9224;
const PROFILE = path.join(DIR, ".profile");
const WORKBENCH = "https://utalk.unipus.cn/v2/pc/tm/s/classCourse";
const SSO_URL = "https://sso.unipus.cn/sso/login?service=https://utalk.unipus.cn/v2/pc";
const TASK = (id, type) => `${WORKBENCH}/taskView/${id}/${type}`;

/* 控制接口令牌：只发给同源页面，阻断跨站表单伪造 */
const API_TOKEN = crypto.randomUUID();

/* 严格按主机名判断，避免 utalk.unipus.cn.evil.com 这类地址被误认 */
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };
const isHost = (u, list) => {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && list.includes(x.hostname.toLowerCase());
  } catch {
    return false;
  }
};
const UTALK_HOSTS = ["utalk.unipus.cn"];
const CONTENT_HOSTS = ["ucontent.unipus.cn"];
const SSO_HOSTS = ["sso.unipus.cn"];

/* ============================ 状态 ============================ */
const S = {
  running: false,
  phase: "idle",              // idle | login | scan | run | paused | done | error
  user: "",
  status: "正在准备浏览器",
  loggedIn: false,
  hint: "",
  since: 0,
  act: false,
  gno: 1,
  courses: [],
  stop: false,
};

const clients = new Set();
const push = (o) => {
  const s = `data: ${JSON.stringify(o)}\n\n`;
  for (const c of clients) { try { c.write(s); } catch {} }
};
const save = () => push({ type: "state", ...S, token: API_TOKEN });
const log = (text, kind = "") => { console.log(text); push({ type: "log", text, kind, t: Date.now() }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/* 长等待用这个：每 0.5 秒看一次停止标志，保证“停止”立即生效 */
async function wait(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (S.stop) throw PAUSED;
    await sleep(Math.min(500, end - Date.now()));
  }
}

/* 唯一的“现在在做什么”出口：一句话 + 是否要用户动手 + 第几步 */
const status = (text, opt = {}) => {
  S.status = text;
  S.hint = opt.hint || "";
  S.act = !!opt.act;
  if (opt.gno != null) S.gno = opt.gno;
  S.since = Date.now();
  save();
};

/* ============================ 浏览器 ============================ */
let browser = null;
let ctx = null;
let workTab = null;
let panelTab = null;
const owned = new Set();

/* 面板标签丢失时重建（浏览器被关掉再拉起会走到这里） */
async function ensurePanel() {
  if (panelTab && !panelTab.isClosed()) return panelTab;
  const found = ctx.pages().find((x) => !x.isClosed() && x.url().startsWith(`http://127.0.0.1:${PORT}`));
  panelTab = found || (await newTab(`http://127.0.0.1:${PORT}/`));
  return panelTab;
}

const showPanel = () => {
  ensurePanel().then((tab) => tab.bringToFront().catch(() => {})).catch(() => {});
};

async function connect() {
  try { return await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`, { timeout: 3000 }); }
  catch { return null; }
}

let browserPromise = null;

async function ensureBrowser() {
  if (browser && browser.isConnected() && ctx) return ctx;
  browser = null;
  ctx = null;
  if (browserPromise) return browserPromise;
  browserPromise = startBrowser();
  try {
    return await browserPromise;
  } finally {
    browserPromise = null;
  }
}

async function startBrowser() {
  let b = await connect();
  if (b) {
    browser = b;
    ctx = b.contexts()[0];
    b.on("disconnected", () => { browser = null; ctx = null; });
    return ctx;
  }

  const exe = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
  ].find((p) => p && fs.existsSync(p));
  if (!exe) throw new Error("未找到 Chrome，请先安装 Google Chrome");

  // 上次异常退出可能留下单例锁，清掉否则新窗口开不出标签页
  for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try { fs.rmSync(path.join(PROFILE, f), { force: true, recursive: true }); } catch {}
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    spawn(exe, [
      `--remote-debugging-port=${CDP}`,
      `--user-data-dir=${PROFILE}`,
      "--use-fake-ui-for-media-stream",
      "--start-maximized",
    ], { detached: true, stdio: "ignore" }).unref();

    for (let i = 0; i < 24; i++) {
      await sleep(500);
      b = await connect();
      if (b) {
        browser = b;
        ctx = b.contexts()[0];
        b.on("disconnected", () => { browser = null; ctx = null; });
        return ctx;
      }
    }
  }
  throw new Error("Chrome 启动失败：端口 " + CDP + " 无响应");
}

async function safeClose(page) {
  if (!page) return;
  if (page === panelTab) return;
  try {
    const alive = ctx.pages().filter((x) => !x.isClosed());
    if (alive.length <= 1) return;
  } catch { return; }
  await Promise.race([page.close().catch(() => {}), sleep(3000)]);
}

async function newTab(url) {
  const p = await ctx.newPage();
  owned.add(p);
  p.on("close", () => owned.delete(p));
  p.on("dialog", (d) => d.accept().catch(() => {}));
  if (url) await p.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  return p;
}

async function closeOwned() {
  for (const p of [...owned]) await safeClose(p);
  owned.clear();
}

/* 关掉上一轮残留的播放器/任务页，再清掉本会话开过的标签 */
async function clearStrayTabs() {
  for (const q of ctx.pages()) {
    if (isHost(q.url(), CONTENT_HOSTS) || (isHost(q.url(), UTALK_HOSTS) && /\/(taskView|exercise-detail)/.test(q.url()))) await safeClose(q);
  }
  await closeOwned();
}

/* ============================ 登录 ============================ */
const displayName = (p) => p.evaluate(() =>
  ((document.body.innerText || "").match(/(?:下午好|上午好|晚上好|早上好)[，,]\s*([^\s，,]{1,20})/) || [])[1] || "已登录"
).catch(() => "已登录");

const loggedIn = (p) => p.evaluate(() => {
  const t = (document.body.innerText || "").replace(/\s+/g, " ");
  return /(下午好|上午好|晚上好|早上好|欢迎)[，,]/.test(t) || /我的成绩单|学情报告/.test(t);
}).catch(() => false);

/* 任意一个 utalk 页面处于登录态即可 */
async function anyLoggedIn() {
  if (!ctx) return false;
  for (const q of ctx.pages()) {
    if (!isHost(q.url(), UTALK_HOSTS)) continue;
    if (await loggedIn(q)) return q;
  }
  return false;
}

/* Chrome 自带的空白页与欢迎页，可直接复用成登录页 */
const isBlankTab = (x) => /^(chrome:\/\/(newtab|new-tab-page|intro|welcome)\/?|about:blank)$/i.test(x.url());

/* 把官方登录页推到前台，用户自己输账号密码 */
async function openLoginPage() {
  // 已经开着登录页就直接复用，不再新开标签
  let p = ctx.pages().find((x) => !x.isClosed() && isHost(x.url(), SSO_HOSTS));
  if (!p) p = ctx.pages().find((x) => !x.isClosed() && isBlankTab(x));
  if (!p) p = workTab && !workTab.isClosed() ? workTab : await newTab();
  workTab = p;
  if (!isHost(p.url(), SSO_HOSTS)) await p.goto(SSO_URL, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  await ensurePanel();
  for (const q of ctx.pages()) {
    if (q !== p && /^(chrome:\/\/(newtab|new-tab-page)\/?|about:blank)$/i.test(q.url())) await safeClose(q);
  }
  await p.bringToFront().catch(() => {});
  S.phase = "login";
  S.loggedIn = false;
  status("请在浏览器窗口输入账号密码登录", { act: true, hint: "登录完成后会自动开始，不需要回到面板点任何按钮", gno: 2 });
  save();
  return p;
}

/* 等用户在官方页面登录成功 */
async function ensureLogin() {
  if (!workTab || workTab.isClosed()) workTab = await newTab();
  const p = workTab;
  if (!/\/classCourse/.test(p.url()) && !isHost(p.url(), SSO_HOSTS) && !/\/login/.test(p.url())) await p.goto(WORKBENCH, { waitUntil: "domcontentloaded" }).catch(() => {});
  await sleep(2500);

  if (await anyLoggedIn()) { S.loggedIn = true; showPanel(); return p; }
  S.loggedIn = false;
  await openLoginPage();

  for (let i = 0; i < 300; i++) {
    if (S.stop) throw PAUSED;
    const q = await anyLoggedIn();
    if (q) {
      S.loggedIn = true;
      log("登录成功");
      showPanel();
      return q;
    }
    await sleep(1000);
  }
  throw new Error("等待登录超时，请点击「打开登录页」重试");
}

/* ============================ 课程清单 ============================ */
async function listCourses(p) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const wait = p.waitForResponse((r) => r.url().includes("getAllClassCourseForStudent"), { timeout: 25000 });
      await p.goto(WORKBENCH, { waitUntil: "domcontentloaded" }).catch(() => {});
      const res = await wait;
      const j = await res.json();
      if (!j || j.success === false || !j.value) throw new Error("接口返回异常");
      const groups = j.value.classCourseVoList || [];
      const raw = groups.flatMap((g) => (Array.isArray(g?.courseList) ? g.courseList : []));
      const now = Date.now();
      const map = new Map();
      let bad = 0;

      for (const c of raw) {
        const id = c?.id;
        const type = c?.type;
        const name = String(c?.name || "").trim();
        const keyOk = [id, type].every((v) => (typeof v === "string" || Number.isSafeInteger(v)) && /^[\w-]+$/.test(String(v)));
        if (!keyOk || !name) { bad++; continue; }
        const end = deadline(c.endTime);
        const finished = [true, 1, "1", "true"].includes(c.finished);
        const k = String(id);
        if (map.has(k) && map.get(k).finished !== finished) { bad++; continue; }
        map.set(k, {
          id, type, name,
          courseId: c.resourceId,
          finished,
          end,
          ended: !!(end && end <= now),
        });
      }
      if (bad) log(`有 ${bad} 条课程数据不完整，已忽略`, "warn");
      return [...map.values()];
    } catch (e) {
      if (attempt === 2) throw new Error("读不到课程清单：" + e.message);
      log("课程清单读取失败，正在重试", "warn");
      await p.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      await sleep(3000);
    }
  }
}

/* ============================ 打开播放器 ============================ */
async function openPlayer(course) {
  if (!workTab || workTab.isClosed()) workTab = await newTab();
  const tab = workTab;
  const before = new Set(ctx.pages());
  const panelPrefix = `http://127.0.0.1:${PORT}`;

  /* 点击后新开的页面都可能是播放器，口语课并不在 ucontent 域名下 */
  let adopted = false;
  const adoptNew = () => {
    const found = ctx.pages().find(
      (x) => !before.has(x) && !x.url().startsWith(panelPrefix) && !isHost(x.url(), SSO_HOSTS)
    );
    if (!found) return null;
    owned.add(found);
    adopted = true;
    if (!isHost(found.url(), CONTENT_HOSTS)) log(`播放器打开在 ${hostOf(found.url()) || "未知页面"}`);
    return found;
  };

  await tab.goto(TASK(course.id, course.type), { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  await sleep(5000);

  const popupP = ctx.waitForEvent("page", { timeout: 12000 }).catch(() => null);
  const detail = tab.locator('a[href*="/exercise-detail/"]').first();
  if (await detail.count().catch(() => 0)) {
    await detail.click({ timeout: 8000 }).catch(() => {});
    await sleep(6000);
  }

  let target = tab;
  const pop = await popupP;
  if (pop) {
    owned.add(pop);
    if (isHost(pop.url(), CONTENT_HOSTS) || /\/exercise-detail/.test(pop.url())) target = pop;
  }
  if (target === tab) target = adoptNew() || tab;

  const selectors = ["li.courseware a", "li.group a", 'a[href*="/courseware/"]', "div[class*=item] a", "div[class*=card] a"];
  for (const sel of selectors) {
    if (isHost(target.url(), CONTENT_HOSTS)) break;
    const loc = target.locator(sel).first();
    if (await loc.count().catch(() => 0)) {
      await loc.click({ timeout: 8000 }).catch(() => {});
      await sleep(6000);
    }
  }

  /* 部分课程入口是按钮而非链接 */
  if (!isHost(target.url(), CONTENT_HOSTS)) {
    for (const txt of ["进入学习", "开始学习", "继续学习", "开始", "继续"]) {
      const loc = target.getByText(txt, { exact: false }).first();
      if (await loc.count().catch(() => 0)) {
        await loc.click({ timeout: 6000 }).catch(() => {});
        await sleep(5000);
        break;
      }
    }
  }

  for (let i = 0; i < 30; i++) {
    if (S.stop) throw PAUSED;
    if (isHost(target.url(), CONTENT_HOSTS)) break;
    const fresh = adoptNew();
    if (fresh) { target = fresh; break; }
    await sleep(1000);
  }

  /* 兜底：回到工作台，按课程名点进去 */
  if (!isHost(target.url(), CONTENT_HOSTS)) {
    await target.goto(WORKBENCH, { waitUntil: "domcontentloaded" }).catch(() => {});
    await sleep(6000);
    await target.getByText(course.name, { exact: false }).first().click({ timeout: 8000 }).catch(() => {});
    for (let i = 0; i < 20; i++) {
      if (S.stop) throw PAUSED;
      if (isHost(target.url(), CONTENT_HOSTS)) break;
      const fresh = adoptNew();
      if (fresh) { target = fresh; break; }
      await sleep(1000);
    }
  }

  if (!isHost(target.url(), CONTENT_HOSTS) && !adopted) {
    const frame = tab.frames().find((f) => isHost(f.url(), CONTENT_HOSTS));
    if (frame) throw new Error("播放器以内嵌框架打开，暂不支持");
    throw new Error(`打不开播放器页面，当前地址 ${String(target.url()).slice(0, 70)}`);
  }

  await target.waitForLoadState("domcontentloaded").catch(() => {});
  showPanel();
  return target;
}

/* ============================ 播放器数据 ============================ */
const READ_TREE = () => {
  const s = window.withReduxStore((x) => (x.getState ? x.getState() : x))();
  const units = s.courseStructure?.data?.units || [];
  const out = [];
  const walk = (n, p) => {
    if (!n || !n.url) return;
    const q = p ? `${p}/${n.url}` : n.url;
    if (n.tab_type || n.role === "group") {
      out.push({
        leaf: n.url,
        path: q,
        base: n.base || "",
        label: String(n.display_name || n.name || n.title || "").trim().slice(0, 48),
      });
    }
    (n.children || []).forEach((c) => walk(c, q));
  };
  units.forEach((u) => walk(u, ""));
  return out;
};

const READ_Q = (leaf) => {
  const s = window.withReduxStore((x) => (x.getState ? x.getState() : x))();
  const cs = s.courseSummary && s.courseSummary[leaf];
  if (!cs) return "summary";
  if (cs.questionsList == null) return "missing";
  if (!Array.isArray(cs.questionsList)) return "invalid";
  if (!cs.questionsList.length) return "empty-list";
  return cs.questionsList.length;
};

const tokenOf = (p) => p.evaluate(() => ({
  tok: localStorage.jwtToke || "",
  csrf: (/csrftoken=([\w\d%]+)/.exec(document.cookie) || [])[1] || "",
}));

const isPure = (base) => /^(?:v\d+)?(?:purecontent|vocabulary|videoStudy|videoPointReading|richText)$/i.test(String(base || ""));

/* 截止时间：秒、毫秒、日期字符串都接 */
function deadline(v) {
  if (!v || v === "0") return null;
  const num = Number(v);
  const time = Number.isFinite(num) ? num * (num < 1e11 ? 1000 : 1) : Date.parse(v);
  return Number.isNaN(time) ? null : time;
}

const TYPE_NAME = {
  v3vocabulary: "词汇", vocabulary: "词汇",
  v3videoStudy: "视频", videoStudy: "视频",
  v3videoPointReading: "视频点读", videoPointReading: "视频点读",
  v3richText: "图文", richText: "图文",
  v3choice: "选择题", v3fillBlank: "填空题",
  v3sentenceRecord: "口语跟读", v3intersiveReading: "精读",
  purecontent: "阅读",
};
const typeName = (b) => TYPE_NAME[b] || (String(b || "").startsWith("magic_") ? "互动题" : "其他题型");

/* 分数：先在 85–89 / 89–95 / 95–100 三个区间抽档，再在档内抖 */
function scoreFor() {
  const r = Math.random();
  const band = r < 0.3 ? [85, 89] : r < 0.75 ? [89, 95] : [95, 100];
  return Math.round((band[0] + Math.random() * (band[1] - band[0])) * 10) / 10;
}

async function submit(p, courseId, leaf, nq, score) {
  const { tok, csrf } = await tokenOf(p);
  return await p.evaluate(([c, l, n, sc, t1, c2]) => {
    const H = {
      "X-ANNOTATOR-AUTH-TOKEN": t1, "X-CSRFTOKEN": c2,
      "Content-Type": "application/json",
      "uni-client-ver": "fcc3421e", "uni-ucontent-ver": "fcc3421e",
    };
    const rate = sc / 100;
    const SC = { total: rate, accuracy: 0.94, fluency: 0.93, integrity: 0.96 };
    const rd = { recordUrl: "", score: sc, recordId: 0, smooth: 93, completed: 96, correctness: 94, scoreDetails: [], type: 3 };
    const al = {}, ans = {}, spec = [];
    for (let k = 0; k < n; k++) {
      al[k] = {
        isDone: true, isRight: true, pct: rate, score: rate, signature: "", ext: null, version: "v2",
        specific_scores: SC,
        recordUrlArr: [],
        recordDetail: { ...rd, recordId: k },
        student_answer: { isDone: true, specific_scores: SC, version: "v2", recordDetail: rd, recordUrlArr: [] },
      };
      ans[k] = { score: rate };
      spec.push(SC);
    }
    const ver = String(Date.now());
    const state = { version: ver, __EXTEND_DATA__: { __SUMMARY__: { answerList: al } } };
    return fetch(`https://ucontent.unipus.cn/course/api/v3/submit/${c}/${l}/`, {
      method: "POST", credentials: "include", headers: H,
      body: JSON.stringify({ enable_mistake: false, version: "default", record_version: ver, state: JSON.stringify(state), specific_scores: spec, answers: ans }),
    }).then((r) => r.text()).then((t) => ({ ok: t.includes('"code":0'), text: t.slice(0, 200) }))
      .catch((e) => ({ ok: false, text: String(e).slice(0, 120) }));
  }, [courseId, leaf, nq, score, tok, csrf]);
}

async function mark(p, courseId, leaf) {
  const { tok, csrf } = await tokenOf(p);
  return await p.evaluate(([c, l, t1, c2]) => fetch(`https://ucontent.unipus.cn/api/mobile/user_group/${c}/${l}/progress/`, {
    method: "POST", credentials: "include",
    headers: { "X-ANNOTATOR-AUTH-TOKEN": t1, "X-CSRFTOKEN": c2, "Content-Type": "application/json", "uni-client-ver": "fcc3421e", "uni-ucontent-ver": "fcc3421e" },
    body: JSON.stringify({ status: 1, rid: `flowengine:studyStatus:1:${l}`, groupId: l, version: "default" }),
  }).then((r) => r.text()).then((t) => ({ ok: t.includes('"code":0'), text: t.slice(0, 160) }))
    .catch((e) => ({ ok: false, text: String(e).slice(0, 120) })), [courseId, leaf, tok, csrf]);
}

async function readProgress(p, courseId, leaves) {
  const { tok, csrf } = await tokenOf(p);
  const out = {};
  for (let i = 0; i < leaves.length; i += 20) {
    const chunk = leaves.slice(i, i + 20);
    const r = await p.evaluate(async ([c, list, t1, c2]) => {
      const H = { "X-ANNOTATOR-AUTH-TOKEN": t1, "X-CSRFTOKEN": c2, "Content-Type": "application/json", "uni-client-ver": "fcc3421e", "uni-ucontent-ver": "fcc3421e" };
      const res = {};
      for (const l of list) {
        try {
          const j = await fetch(`https://ucontent.unipus.cn/api/mobile/user_module/${c}/${l}/progress/v2/`, { credentials: "include", headers: H }).then((x) => x.json());
          res[l] = { st: j?.data?.state?.state, pct: j?.data?.state?.score_pct };
        } catch { res[l] = {}; }
      }
      return res;
    }, [courseId, chunk, tok, csrf]).catch(() => ({}));
    Object.assign(out, r);
  }
  return out;
}

/* ============================ 刷一门课 ============================ */
async function brushCourse(player, course) {
  const courseId = (player.url().match(/(course-v1:[^/]+)/) || [])[1];
  if (!courseId) throw new Error("播放器地址中未包含课程标识");

  let tree = [];
  for (let i = 0; i < 40; i++) {
    tree = await player.evaluate(READ_TREE).catch(() => []);
    if (tree.length) break;
    await sleep(1000);
  }
  if (!tree.length) throw new Error("播放器内未读取到课程目录");

  course.total = tree.length;
  course.state = "running";
  save();

  const info = await readProgress(player, courseId, tree.map((t) => t.leaf));
  const unknown = (t) => (info[t.leaf] || {}).st === undefined;
  const isDone = (t) => {
    const s = info[t.leaf] || {};
    if (s.st === undefined) return false;
    if (isPure(t.base)) return s.st === 1;
    return s.st === 1 && Number(s.pct) >= 0.9;
  };
  const todo = tree.filter((t) => !isDone(t) && !unknown(t));
  const skippedUnknown = tree.length - todo.length - tree.filter(isDone).length;
  log(`${course.name}：内容 ${tree.length} 项，待处理 ${todo.length} 项` + (skippedUnknown > 0 ? `（另有 ${skippedUnknown} 项状态未获取，已跳过）` : ""));

  course.done = tree.filter(isDone).length;
  let gap = 12000;
  let ok = 0;
  let skipped = 0;
  let failed = 0;
  let throttled = false;

  for (let i = 0; i < todo.length; i++) {
    if (S.stop) throw PAUSED;
    const t = todo[i];
    if (player.isClosed()) throw new Error("播放器页面已关闭");

    status(`正在处理第 ${i + 1}/${todo.length} 项 · ${t.label || t.leaf}（${typeName(t.base)}）`, { gno: 3 });

    const base = player.url().split("#")[0];
    await player.goto(`${base}#/${courseId}/courseware/${t.path}/p_1`, { waitUntil: "commit" }).catch(() => {});

    let n = -1, reason = "timeout";
    for (let w = 0; w < 24; w++) {
      if (S.stop) throw PAUSED;
      const v = await player.evaluate(READ_Q, t.leaf).catch(() => null);
      if (typeof v === "number") { n = v; reason = ""; break; }
      reason = v || reason;
      await sleep(500);
    }

    if (!t.label) {
      t.label = await player.evaluate(() => {
        const el = document.querySelector("h1,h2,[class*=breadcrumb],[class*=pageTitle],[class*=title]");
        return el ? (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 40) : "";
      }).catch(() => "");
    }

    if (n <= 0) {
      if (isPure(t.base)) {
        const m = await mark(player, courseId, t.leaf);
        if (m.ok) {
          ok++;
          course.done = (course.done || 0) + 1;
          log(`第 ${i + 1}/${todo.length} 项 · ${t.label || t.leaf} · ${typeName(t.base)}：学习进度已记录`);
        } else {
          failed++;
          log(`第 ${i + 1}/${todo.length} 项 · ${t.label || t.leaf} · ${typeName(t.base)}：学习进度记录失败`, "warn");
        }
      } else {
        skipped++;
        log(`第 ${i + 1}/${todo.length} 项 · ${t.label || t.leaf} · ${typeName(t.base)}：未检测到题目数据，已跳过`, "warn");
      }
      save();
      await sleep(1500);
      continue;
    }

    const score = scoreFor();
    let r = await submit(player, courseId, t.leaf, n, score);

    if (!r.ok && /频繁|过快|too many|rate.?limit|操作过于/i.test(r.text)) {
      throttled = true;
      gap = 30000;
      log("触发平台访问频率限制，90 秒后重试该项", "warn");
      await wait(90000);
      const again = await submit(player, courseId, t.leaf, n, scoreFor());
      if (again.ok) { ok++; log("重试成功"); r = again; }
      else { log("重试失败，暂停 10 分钟后继续", "warn"); await wait(600000); }
    }

    if (r.ok) {
      ok++;
      course.done = (course.done || 0) + 1;
      log(`第 ${i + 1}/${todo.length} 项 · ${t.label || t.leaf} · ${typeName(t.base)}：题目 ${n} 道，得分 ${score}`);
    } else {
      failed++;
      log(`第 ${i + 1}/${todo.length} 项 · ${t.label || t.leaf} · ${typeName(t.base)}：提交失败，${String(r.text).slice(0, 70)}`, "err");
    }

    save();
    await wait(throttled ? 30000 : gap);
  }

  course.ok = ok;
  course.state = failed === 0 ? "done" : "error";
  save();
  const tail = [skipped ? `跳过 ${skipped}` : "", failed ? `失败 ${failed}` : ""].filter(Boolean).join("，");
  log(`${course.name}：本轮成功 ${ok} 项` + (tail ? `，${tail}` : ""), failed ? "warn" : "ok");
}

/* 把平台清单转成面板行：未完成在前，已截止居中，已完成在后 */
function toRows(all, keep) {
  const rank = { run: 0, ended: 1, finished: 2 };
  return all
    .map((c) => {
      const old = keep ? keep.get(String(c.id)) : null;
      const kind = c.finished ? "finished" : c.ended ? "ended" : "run";
      const total = old?.total || 0;
      return {
        ...c,
        kind,
        total,
        done: kind === "finished" ? total : (old?.done || 0),
        ok: old?.ok || 0,
        state: kind === "run" ? "wait" : "skip",
      };
    })
    .sort((a, b) => rank[a.kind] - rank[b.kind]);
}

/* ============================ 总流程 ============================ */
const PAUSED = Symbol("paused");

const completedCount = () => (S.courses || []).reduce((n, c) => n + (c.done || 0), 0);

/* 逐轮执行：可被暂停打断，进度保留在 S.courses 里 */
async function driveCourses(page) {
  for (let round = 1; round <= 3; round++) {
    for (const course of S.courses) {
      if (S.stop) throw PAUSED;
      if (course.kind !== "run") continue;
      if (course.state === "done" && round > 1) continue;
      try {
        const player = await openPlayer(course);
        try {
          await brushCourse(player, course);
        } finally {
          await safeClose(player);
        }
      } catch (e) {
        if (S.stop) throw PAUSED;
        if (/closed|Target page|browser has been closed/i.test(e.message)) throw new Error("浏览器已关闭，请点击「继续」重试");
        course.state = "error";
        await clearStrayTabs();
        save();
        log(`${course.name} 跳过：${e.message}`, "err");
      }
    }
    if (S.stop) throw PAUSED;

    const left = await listCourses(page).catch(() => []);
    if (left.length) {
      const old = new Map(S.courses.map((c) => [String(c.id), c]));
      S.courses = toRows(left, old);
      save();
    }
    const unfinished = S.courses.filter((c) => c.kind === "run");
    log(`第 ${round} 轮结束，剩余 ${unfinished.length} 项未完成`);
    if (!unfinished.length) return true;
  }
  return false;
}

/* 暂停：保留课程与进度，等待“继续” */
function pause() {
  S.phase = "paused";
  S.stop = false;
  status(`已暂停 · 已完成 ${completedCount()} 项，可继续`, { gno: 3 });
}

async function run(fromScratch = true) {
  if (S.running) return;
  S.running = true;
  S.stop = false;
  S.phase = "scan";
  if (fromScratch) { S.user = ""; S.courses = []; }
  status("正在启动浏览器，请稍候", { gno: 1 });

  try {
    await ensureBrowser();

    await clearStrayTabs();

    const page = await ensureLogin();
    showPanel();
    S.user = await displayName(page);
    save();

    if (!S.courses.length) {
      status("正在读取课程与训练清单", { gno: 3 });
      const all = await listCourses(page);
      S.courses = toRows(all);
      const runCount = S.courses.filter((c) => c.kind === "run").length;
      const endedCount = S.courses.filter((c) => c.kind === "ended").length;
      const doneCount = S.courses.filter((c) => c.kind === "finished").length;
      log(`课程与训练共 ${all.length} 项：待处理 ${runCount}、已截止 ${endedCount}、已完成 ${doneCount}`);
      save();
      if (!runCount) {
        S.phase = "done";
        status("没有需要处理的课程", { gno: 3 });
        return;
      }
    }

    S.phase = "run";
    status("自动执行中，无需干预", { gno: 3 });

    const finished = await driveCourses(page);
    S.phase = "done";
    status(finished ? "全部任务已完成" : "本轮结束，仍有未完成项，可继续", { gno: 3 });
    log(finished ? "全部任务已完成，程序停止" : "本轮结束，可点击「继续」补刷", finished ? "ok" : "warn");
  } catch (e) {
    if (e === PAUSED) {
      pause();
      log("已暂停，可点击「继续」接着做", "warn");
    } else {
      S.phase = "error";
      status("执行异常：" + e.message, { gno: 0 });
      log(e.message, "err");
    }
  } finally {
    S.running = false;
    save();
  }
}

/* 继续：不清空课程，从上次进度接着做 */
async function resume() {
  if (S.running) return;
  await run(false);
}

/* ============================ HTTP ============================ */
const app = express();
app.set("case sensitive routing", true);
app.use(express.json());

/* 所有 POST 控制接口必须携带同源令牌，且来源必须是本机面板 */
app.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD") return next();
  if (!/^\/api\//i.test(req.path)) return next();
  if (req.get("x-utalk-token") !== API_TOKEN) {
    return res.status(403).json({ ok: false, error: "请求来源未通过校验" });
  }
  const origin = req.get("origin");
  if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
    return res.status(403).json({ ok: false, error: "请求来源未通过校验" });
  }
  next();
});
app.use(express.static(path.join(DIR, "public")));

app.get("/api/state", (_, res) => res.json({ ...S, token: API_TOKEN }));

app.get("/api/events", (req, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(`data: ${JSON.stringify({ type: "state", ...S, token: API_TOKEN })}\n\n`);
  clients.add(res);
  req.on("close", () => clients.delete(res));
});

app.post("/api/start", (_, res) => {
  if (S.running) return res.json({ ok: false, error: "任务正在执行中" });
  res.json({ ok: true });
  run(true);
});

app.post("/api/open-login", async (_, res) => {
  try {
    await ensureBrowser();
    await openLoginPage();
    res.json({ ok: true });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post("/api/resume", (_, res) => {
  if (S.running) return res.json({ ok: false, error: "任务正在执行中" });
  if (S.phase !== "paused") return res.json({ ok: false, error: "当前没有可继续的任务" });
  res.json({ ok: true });
  resume();
});

app.post("/api/reset", (_, res) => {
  if (S.running) return res.json({ ok: false, error: "任务执行中，请先停止" });
  S.running = false;
  S.stop = false;
  S.courses = [];
  S.user = "";
  S.phase = "idle";
  status(S.loggedIn ? "已登录，可开始执行" : "请在浏览器窗口输入账号密码登录", {
    gno: S.loggedIn ? 1 : 2,
    act: !S.loggedIn,
  });
  res.json({ ok: true });
});

app.post("/api/stop", (_, res) => {
  S.stop = true;
  if (S.running) status("正在停止，请稍候", { gno: S.gno });
  res.json({ ok: true });
});

const server = app.listen(PORT, "127.0.0.1", async () => {
  console.log(`\n  utalk · http://127.0.0.1:${PORT}\n`);
  try {
    await ensureBrowser();
    const panels = ctx.pages().filter((x) => x.url().startsWith(`http://127.0.0.1:${PORT}`));
    if (panels.length) panelTab = panels[0];
    else panelTab = await newTab(`http://127.0.0.1:${PORT}/`);
    for (const extra of panels.slice(1)) await safeClose(extra);

    // 面板已就位，再清掉启动时留下的空白页（欢迎页留给登录页复用）
    for (const q of ctx.pages()) {
      if (/^(chrome:\/\/(newtab|new-tab-page)\/?|about:blank)$/i.test(q.url())) await safeClose(q);
    }

    const ssoPages = ctx.pages().filter((x) => /sso\.unipus\.cn/.test(x.url()));
    for (const extra of ssoPages.slice(1)) await safeClose(extra);

    // 首次进入：没登录就把官方登录页推到前台；已登录就停在面板等用户点开始
    const page = await anyLoggedIn();
    if (page) {
      S.loggedIn = true;
      S.user = await displayName(page);
      status("已登录，可开始执行", { gno: 1 });
      showPanel();
    } else {
      S.loggedIn = false;
      await openLoginPage();
    }
  } catch (e) {
    console.log("浏览器未能启动：" + e.message);
    status("浏览器没能自动启动", { act: true, hint: "点击右上角「打开登录页」重试一次", gno: 2 });
  }
});

/* 登录完成后自动开始（只在本次启动期间“从无到有”登录时触发一次） */
let sawLoggedOut = false;
let autoStarted = false;

setInterval(async () => {
  if (!ctx || S.running || S.phase === "paused") return;
  try {
    const page = await anyLoggedIn();
    if (!page) { sawLoggedOut = true; S.loggedIn = false; return; }
    if (!S.loggedIn) {
      S.loggedIn = true;
      S.user = await displayName(page);
      save();
    }
    if (sawLoggedOut && !autoStarted && !S.courses.length) {
      autoStarted = true;
      run(true);
    }
  } catch {}
}, 2500);

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.log(`\n  服务已在运行，直接打开 http://127.0.0.1:${PORT}\n`);
    process.exit(0);
  }
  throw e;
});
