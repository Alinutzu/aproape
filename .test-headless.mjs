// Test headless pentru Aproape.
// Rulare: node .test-headless.mjs   (pornește singur Chromium, dacă nu rulează deja)
// Variabile:
//   REAL   — pagina reală (implicit http://aproape.local/)
//   PAGE   — pagina cu cârlig de test (implicit REAL; HTML-ul e servit prin CDP, nu scris pe disc)
//   HUB    — pagina hub-ului (implicit URL-ul Tailscale; HUB= gol => sari peste testul din hub)
//   CHROME — calea către Chromium/Chrome (dacă lipsește, se caută automat)
//   DEBUG_PORT — portul CDP (implicit 9333)
//   KEEP=1 — păstrează capturile în .shots (implicit se șterg)
// Testul salvează localStorage de la început și îl pune la loc la final.
// Chromium pornește cu un profil temporar nou, șters la final.
import { writeFileSync, readFileSync, mkdirSync, rmSync, mkdtempSync, existsSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';

const REAL = process.env.REAL || 'http://aproape.local/';
const PAGE = process.env.PAGE || REAL;
const HUB = process.env.HUB === undefined ? 'https://alinu-all-series.tail2979da.ts.net/' : process.env.HUB;
const SHOTS = '.shots';
const KEEP = process.env.KEEP === '1';
const DEBUG_PORT = +(process.env.DEBUG_PORT || 9333);

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const c = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/microsoft-edge'];
  const cache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(cache)) {
    for (const d of readdirSync(cache).filter((x) => x.startsWith('chromium-')).sort().reverse()) {
      for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-linux/headless_shell']) c.push(join(cache, d, sub));
    }
  }
  return c.find((p) => existsSync(p));
}

rmSync(SHOTS, { recursive: true, force: true });
mkdirSync(SHOTS, { recursive: true });

// copia de test: index.html + cârligul de inspecție, ținută în memorie
// (nu se mai scrie test.html în folderul site-ului)
const testHtml = (() => {
  const src = readFileSync('index.html', 'utf8');
  const i = src.lastIndexOf('})();');
  if (i < 0) throw new Error('nu găsesc finalul scriptului în index.html');
  const hook = 'window.__test = { G, CFG, LEVELS, RULES, I18N, TITLES, levelDef, genLevel, startLevel, stopAndJudge, nextRound, endRun, speedAt, placeTarget, pickQuote, setLang, useBrake, renderAll, goIdle, startDaily, dailyDef, dailyToday, shareText, openCollection, closeCollection, titleOf, getLang: () => lang, getUnlocked: () => UNLOCKED, getTitles: () => titles, resetTitles: () => { titles.length = 0; localStorage.removeItem(\'aproape_titles\'); }, resetDaily: () => { dailyRec = null; localStorage.removeItem(\'aproape_daily\'); } };\n})();';
  return src.slice(0, i) + hook + src.slice(i + '})();'.length);
})();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpUp() {
  try {
    const r = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
    return r.ok;
  } catch { return false; }
}

let chromeProc = null;
let profileDir = null;
if (!(await cdpUp())) {
  const chrome = findChrome();
  if (!chrome) { console.error('Chromium nu a fost găsit. Setează CHROME=/cale/către/chrome.'); process.exit(1); }
  profileDir = mkdtempSync(join(tmpdir(), 'aproape-test-'));
  chromeProc = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profileDir}`, '--window-size=1100,720', 'about:blank'
  ], { stdio: 'ignore' });
  for (let i = 0; i < 40 && !(await cdpUp()); i++) await sleep(150);
  if (!(await cdpUp())) {
    console.error('Chromium nu a pornit');
    if (profileDir) { try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {} }
    process.exit(1);
  }
}

// Dacă testul se oprește brusc (eroare), închide Chromium și șterge profilul temporar.
function cleanupOnExit() {
  try { if (chromeProc) chromeProc.kill('SIGKILL'); } catch {}
  if (profileDir) {
    for (let i = 0; i < 10; i++) {
      try { rmSync(profileDir, { recursive: true, force: true }); return; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); }
    }
  }
}
process.on('exit', cleanupOnExit);

const created = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?about:blank`, { method: 'PUT' })).json();
const ws = new WebSocket(created.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let seq = 0;
const pending = new Map();
const errors = [];
let serveHook = false;
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Fetch.requestPaused') {
    const { requestId, request } = m.params;
    if (serveHook && request.url === PAGE) {
      send('Fetch.fulfillRequest', {
        requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }, { name: 'Cache-Control', value: 'no-store' }],
        body: Buffer.from(testHtml).toString('base64')
      }).catch(() => {});
    } else {
      send('Fetch.continueRequest', { requestId }).catch(() => {});
    }
    return;
  }
  if (m.method === 'Runtime.exceptionThrown') {
    errors.push('exception: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '));
  }
};
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, (msg) => (msg.error ? rej(new Error(method + ': ' + JSON.stringify(msg.error))) : res(msg.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
const evalJS = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
};
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(`${SHOTS}/${name}.png`, Buffer.from(r.data, 'base64'));
};
const key = async (code, keyName, vk) => {
  const base = { code, key: keyName, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
};
const click = async (x, y) => {
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
};

const results = [];
const check = (name, cond, detail) => results.push({ name, ok: !!cond, detail: cond ? '' : JSON.stringify(detail) });

const readUI = () => evalJS(`(() => {
  const t = window.__test;
  return {
    state: t ? t.G.state : null,
    level: t ? t.G.level : null,
    line1: document.querySelector('#msg .line1').textContent,
    line2: document.querySelector('#msg .line2').textContent,
    line3: document.querySelector('#msg .line3').textContent,
    line4: document.querySelector('#msg .line4').textContent,
    cls: document.querySelector('#msg').className,
    sub: document.querySelector('#sub').textContent,
    progress: document.querySelector('#progress').textContent,
    levelLab: document.querySelector('#levelLab').textContent,
    near: document.querySelector('#nearBest').textContent,
    best: document.querySelector('#best').textContent,
    brake: document.querySelector('#brake').textContent,
    brakeDis: document.querySelector('#brake').disabled,
    dailyBtn: document.getElementById('daily').textContent,
    shareHidden: document.getElementById('share').hidden,
    colBtn: document.getElementById('collectionBtn').textContent,
    toast: document.getElementById('toast').textContent,
    langBtn: document.querySelector('#lang').textContent,
    title: document.title,
    htmlLang: document.documentElement.lang,
    dots: [...document.querySelectorAll('#levels button.lv')].map(b => ({ n: b.textContent, dis: b.disabled, cur: b.classList.contains('cur'), done: b.classList.contains('done') })),
    pg: [...document.querySelectorAll('#levels button.pg')].map(b => b.disabled)
  };
})()`);

await send('Page.enable');
await send('Runtime.enable');
await send('Network.enable');
await send('Network.setCacheDisabled', { cacheDisabled: true });
await send('Network.setBypassServiceWorker', { bypass: true });
await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false });

// salvează localStorage existent, ca să fie pus la loc la final
await send('Page.navigate', { url: REAL });
await sleep(800);
const savedLS = await evalJS('(() => Object.fromEntries(Object.entries(localStorage)))()');

// pagina de test: HTML-ul cu cârlig e servit prin CDP la adresa PAGE (fără test.html pe disc)
serveHook = true;
await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
await send('Page.navigate', { url: PAGE });
await sleep(800);
await evalJS('localStorage.clear(); localStorage.setItem("aproape_lang","ro")');
await send('Page.navigate', { url: PAGE });
await sleep(700);

// 1. Ecranul de start
let s = await readUI();
check('idle: hook exista', s.state === 'idle', s);
check('idle: titlu APROAPE', s.line1 === 'APROAPE' && s.cls === 'show-idle', s);
check('idle: subtitlu', s.line2 === 'Oprește bara în zona verde.', s);
check('idle: fără replică', s.line3 === '', s);
check('idle: sub', s.sub === 'Apasă / atinge ca să începi', s);
check('idle: nivelul 1 în HUD', s.progress === '0/3' && s.levelLab === 'Nivelul 1 · Încălzire' && s.best === 'cel mai aproape · record 0 la rând' && s.near === '—', s);
check('idle: 6 puncte pe pagină, doar primul activ, săgețile oprite', s.dots.length === 6 && s.dots[0].n === '1' && !s.dots[0].dis && s.dots[0].cur && s.dots[1].dis && s.dots[5].dis && s.pg[0] === true && s.pg[1] === true, s.dots);
await shot('01-idle');

// 2. Space pornește bara
await key('Space', ' ', 32);
await sleep(100);
s = await readUI();
check('space: pornește (run, nivelul 1)', s.state === 'run' && s.level === 1 && s.sub === 'Apasă / atinge ca să oprești bara', s);
const p1 = await evalJS('window.__test.G.pos');
await sleep(150);
const p2 = await evalJS('window.__test.G.pos');
check('bara se mișcă', p2 > p1, { p1, p2 });

// 3. Click oprește bara
await click(550, 300);
await sleep(80);
s = await readUI();
check('click: oprește bara', s.state !== 'run', s);

// 4. Nivelul 1: 3 reușite → nivel trecut, se deblochează nivelul 2
const clr = await evalJS(`(() => {
  const t = window.__test, G = t.G, out = [];
  t.startLevel(1);
  for (let i = 0; i < 3; i++) {
    G.pos = (G.x0 + G.x1) / 2;
    t.stopAndJudge();
    out.push({ state: G.state, streak: G.streak, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent, l3: document.querySelector('#msg .line3').textContent });
    if (i < 2) t.nextRound();
  }
  return { out, unlocked: t.getUnlocked(), ls: localStorage.getItem('aproape_level'), sub: document.querySelector('#sub').textContent,
    dots: [...document.querySelectorAll('#levels button.lv')].map(b => b.disabled) };
})()`);
check('nivel 1: reușitele arată BUN! fără replică', clr.out.slice(0, 2).every((o) => o.state === 'pause' && o.l1 === 'BUN!' && o.l3 === ''), clr.out);
check('nivel 1: 3/3 = NIVEL TRECUT', clr.out[2].state === 'clear' && clr.out[2].l1 === 'NIVEL TRECUT' && clr.out[2].l2 === '3/3', clr.out[2]);
check('nivel 1: urmează Ritmul', clr.out[2].l3 === 'Urmează: Ritmul' && clr.sub === 'apasă / atinge ca să continui', clr);
check('nivel 1: se deblochează nivelul 2 și se salvează', clr.unlocked === 2 && clr.ls === '2' && clr.dots[1] === false && clr.dots[2] === true, clr);
await shot('02-clear');

// 5. Space pe ecranul de nivel trecut → pornește nivelul 2
await sleep(250);
await key('Space', ' ', 32);
await sleep(100);
s = await readUI();
check('după nivel trecut: Space pornește nivelul 2', s.state === 'run' && s.level === 2 && s.progress === '0/5' && s.levelLab === 'Nivelul 2 · Ritmul', s);

// 6. Nivelul 2: BUN! fără replică, ținta se micșorează, viteza crește
const hit2 = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(2);
  const w0 = G.width, s0 = G.speed;
  G.pos = (G.x0 + G.x1) / 2;
  t.stopAndJudge();
  return { state: G.state, streak: G.streak, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent,
    l3: document.querySelector('#msg .line3').textContent, w0, w1: G.width, s0, s1: G.speed, prog: document.querySelector('#progress').textContent };
})()`);
check('nivel 2: BUN! fără replică, seria 1', hit2.state === 'pause' && hit2.l1 === 'BUN!' && hit2.l2 === '' && hit2.l3 === '' && hit2.streak === 1 && hit2.prog === '1/5', hit2);
check('nivel 2: ținta se micșorează și viteza crește', hit2.w1 < hit2.w0 && hit2.s1 > hit2.s0, hit2);

// 7. Viteza are ritm (nivelul 2+), nivelul 1 e constant
const prof = await evalJS(`(() => {
  const t = window.__test;
  t.startLevel(2);
  const r = { a: t.speedAt(0), m: t.speedAt(0.5), b: t.speedAt(1) };
  t.startLevel(1);
  r.flat = [t.speedAt(0), t.speedAt(0.5), t.speedAt(1)];
  return r;
})()`);
check('viteza are ritm: mijlocul e mai rapid decât capetele', prof.m > prof.a * 1.5 && Math.abs(prof.a - prof.b) < 1e-9, prof);
check('nivelul 1: viteză constantă', Math.abs(prof.flat[0] - prof.flat[1]) < 1e-9 && Math.abs(prof.flat[1] - prof.flat[2]) < 1e-9, prof.flat);

// 8. Ratare apropiată în nivelul 2: 96%, apoi ecranul de final cu reîncercare
const near = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(2);
  for (let i = 0; i < 2; i++) { G.pos = (G.x0 + G.x1) / 2; t.stopAndJudge(); t.nextRound(); }
  t.CFG.pauseNear = 5;
  G.pos = G.x0 - G.width * 0.04;
  t.stopAndJudge();
  return { state: G.state, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent,
    l3: document.querySelector('#msg .line3').textContent, cls: document.querySelector('#msg').className, near: document.querySelector('#nearBest').textContent,
    streak: document.querySelector('#progress').textContent, pool: t.I18N.ro.comments.near, sub: document.querySelector('#sub').textContent };
})()`);
check('aproape: APROAPE! cu clasa show-near', near.l1 === 'APROAPE!' && near.cls === 'show-near', near);
check('aproape: 96%', near.l2 === '96%', near);
check('aproape: HUD cel mai aproape', near.near === '96%', near);
check('aproape: state near', near.state === 'near', near);
check('aproape: reușitele din nivel se păstrează (2/5)', near.streak === '2/5', near);
check('aproape: replică secă din lista near', near.pool.includes(near.l3), near);
await shot('03-near');

// după freeze trece singur pe ecranul de final
await evalJS(`(() => { const t = window.__test; t.CFG.pauseNear = 0.65; t.G.timer = 0.03; })()`);
await sleep(200);
s = await readUI();
check('aproape: trece în over, tot nivelul 2', s.state === 'over' && s.level === 2, s);
check('aproape: sub cere reîncercarea nivelului', s.sub === 'Nivelul 2 · Ritmul — 2/5 — apasă / atinge ca să reiei', s);
await shot('04-over-near');

// Space după over → reia nivelul 2 de la 0
await sleep(250);
await key('Space', ' ', 32);
await sleep(100);
s = await readUI();
check('după over: Space reia nivelul 2 de la 0', s.state === 'run' && s.level === 2 && s.progress === '0/5' && s.line1 === '', s);

// 9. Pragurile
const missCase = (frac) => evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(1);
  G.pos = G.x0 - G.width * ${frac};
  t.stopAndJudge();
  return { state: G.state, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent,
    l3: document.querySelector('#msg .line3').textContent, near: document.querySelector('#nearBest').textContent };
})()`);

let m = await missCase(0.10);
check('prag 90%: APROAPE! 90%', m.l1 === 'APROAPE!' && m.l2 === '90%' && m.state === 'near', m);
m = await missCase(0.11);
check('prag 89%: RATARE 89%', m.l1 === 'RATARE' && m.l2 === '89%' && m.state === 'over', m);
m = await missCase(0.30);
check('70%: RATARE 70%', m.l1 === 'RATARE' && m.l2 === '70%', m);
m = await missCase(0.60);
check('40%: RATARE. fără procent', m.l1 === 'RATARE.' && m.l2 === '' && m.state === 'over' && m.l3 !== '', m);
m = await missCase(0.0005);
check('maxim 99%', m.l1 === 'APROAPE!' && m.l2 === '99%' && m.near === '99%', m);

// 10. Marginile țintei se socotesc reușită
const edge = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(1);
  G.pos = G.x0; t.stopAndJudge();
  const a = { streak: G.streak, l1: document.querySelector('#msg .line1').textContent };
  t.nextRound();
  G.pos = G.x1; t.stopAndJudge();
  const b = { streak: G.streak, l1: document.querySelector('#msg .line1').textContent };
  return { a, b };
})()`);
check('marginea din stânga = reușită', edge.a.streak === 1 && edge.a.l1 === 'BUN!', edge);
check('marginea din dreapta = reușită', edge.b.streak === 2 && edge.b.l1 === 'BUN!', edge);

// 11. Comentatorul: replici la APROAPE! și la RATARE, fără repetiție în 5 runde
const quotes = await evalJS(`(() => {
  const t = window.__test, G = t.G, out = [];
  for (let i = 0; i < 8; i++) {
    t.startLevel(1);
    G.pos = G.x0 - G.width * 0.05;
    t.stopAndJudge();
    out.push(document.querySelector('#msg .line3').textContent);
  }
  return { out, pool: t.I18N.ro.comments.near };
})()`);
check('comentator: replică la fiecare APROAPE!', quotes.out.every((q) => quotes.pool.includes(q)), quotes);
let rep = -1;
for (let i = 5; i < quotes.out.length; i++) {
  if (quotes.out.slice(i - 5, i).some((q) => q === quotes.out[i])) { rep = i; break; }
}
check('comentator: fără repetiție în 5 runde', rep === -1, { rep, q: quotes.out });

// 12. Nivelul 3: ținta stă la început, apoi se mișcă după 2 reușite
const move = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(3);
  const beforeMoving = G.moving;
  G.pos = (G.x0 + G.x1) / 2; t.stopAndJudge(); t.nextRound();
  const afterOne = G.moving;
  G.pos = (G.x0 + G.x1) / 2; t.stopAndJudge(); t.nextRound();
  const afterTwo = { moving: G.moving, state: G.state };
  G.cx = 0.5; G.amp = 0.05; G.phase = 0; t.placeTarget(); const x0a = G.x0;
  G.phase = Math.PI / 2; t.placeTarget(); const x0b = G.x0;
  G.cx = 0.21; G.amp = 0.05; G.phase = -Math.PI / 2; t.placeTarget(); const bnd = { x0: G.x0, x1: G.x1 };
  return { beforeMoving, afterOne, afterTwo, x0a, x0b, bnd, lo: t.CFG.targetLo, hi: t.CFG.targetHi };
})()`);
check('nivel 3: ținta stă pe loc la început', move.beforeMoving === false && move.afterOne === false, move);
check('nivel 3: după 2 reușite ținta se mișcă', move.afterTwo.moving === true && move.afterTwo.state === 'run', move);
check('nivel 3: ținta rămâne pe pistă', move.bnd.x0 >= move.lo - 1e-9 && move.bnd.x1 <= move.hi + 1e-9, move);

const mv0 = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(3);
  for (let i = 0; i < 2; i++) { G.pos = (G.x0 + G.x1) / 2; t.stopAndJudge(); t.nextRound(); }
  G.cx = 0.5; G.amp = 0.05; G.phase = 0; t.placeTarget();
  G.pos = 0.05; G.dir = 1;
  return { x0: G.x0, state: G.state, moving: G.moving };
})()`);
await sleep(300);
const mv1 = await evalJS(`(() => { const G = window.__test.G; return { x0: G.x0, state: G.state }; })()`);
check('nivel 3: ținta se mișcă în timpul rundei', mv0.moving && mv1.state === 'run' && Math.abs(mv1.x0 - mv0.x0) > 0.008, { mv0, mv1 });

// 13. Nivelul 4: ținta sare o dată în fiecare rundă, după 0,55 s
const jump0 = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(4);
  G.pos = 0.05; G.dir = 1;
  return { jumped: G.jumped, t: G.roundT, state: G.state };
})()`);
check('nivel 4: ținta nu sare imediat', jump0.jumped === false && jump0.state === 'run', jump0);
await sleep(120);
const jump1 = await evalJS(`(() => { const G = window.__test.G; return { jumped: G.jumped, t: G.roundT }; })()`);
check('nivel 4: ținta nu sare prea repede', jump1.jumped === false && jump1.t < 0.55, jump1);
await sleep(600);
const jump1b = await evalJS(`(() => { const G = window.__test.G; return { jumped: G.jumped, t: G.roundT }; })()`);
check('nivel 4: ținta sare după ~0,55 s', jump1b.jumped === true && jump1b.t >= 0.55, jump1b);
const jump2 = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.nextRound();
  const a = G.jumped === false;
  G.roundT = 0.6;
  return { a, roundT: G.roundT };
})()`);
await sleep(100);
const jump3 = await evalJS(`(() => { const G = window.__test.G; return { jumped: G.jumped, inBounds: G.x0 >= 0.20 - 1e-9 && G.x1 <= 0.80 + 1e-9 }; })()`);
check('nivel 4: sarul se reia în runda următoare', jump2.a && jump3.jumped && jump3.inBounds, { jump2, jump3 });

// 14. Nivelul 5: două bare; amândouă trebuie în țintă
const dbl = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(5);
  const start = { cx: G.cx, pos: G.pos, pos2: G.pos2, dir: G.dir, dir2: G.dir2 };
  return start;
})()`);
check('nivel 5: ținta e la mijloc, barele pornesc din capete opuse', dbl.cx === 0.5 && dbl.pos === 0 && dbl.pos2 === 1 && dbl.dir === 1 && dbl.dir2 === -1, dbl);
await sleep(200);
const dblMov = await evalJS(`(() => { const G = window.__test.G; return { pos: G.pos, pos2: G.pos2, state: G.state }; })()`);
check('nivel 5: ambele bare se mișcă', dblMov.state === 'run' && dblMov.pos > 0 && dblMov.pos2 < 1, dblMov);

const dblJudge = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(5);
  G.pos = 0.5; G.pos2 = 0.5; t.stopAndJudge();
  const both = { state: G.state, streak: G.streak, l1: document.querySelector('#msg .line1').textContent };
  t.nextRound();
  G.pos = 0.5; G.pos2 = 0.2; t.stopAndJudge();
  const one = { state: G.state, streak: G.streak, l1: document.querySelector('#msg .line1').textContent };
  return { both, one };
})()`);
check('nivel 5: ambele bare în țintă = reușită', dblJudge.both.state === 'pause' && dblJudge.both.streak === 1 && dblJudge.both.l1 === 'BUN!', dblJudge);
check('nivel 5: una singură în țintă = ratare', dblJudge.one.state === 'over' && dblJudge.one.streak === 1 && /RATARE/.test(dblJudge.one.l1), dblJudge);
await evalJS(`window.__test.startLevel(5); window.__test.G.pos = 0.42; window.__test.G.pos2 = 0.58;`);
await sleep(60);
await shot('05-double');

// 15. Frâna: se câștigă la nivelurile 2+, se folosește o dată pe încercare, nu oprește bara
const brake = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(1);
  const l1 = { brake: G.brake, dis: document.querySelector('#brake').disabled };
  t.startLevel(2);
  const l2 = { brake: G.brake, dis: document.querySelector('#brake').disabled, txt: document.querySelector('#brake').textContent };
  document.getElementById('brake').click();
  const used = { brake: G.brake, t: G.brakeT, state: G.state, dis: document.querySelector('#brake').disabled, txt: document.querySelector('#brake').textContent };
  document.getElementById('brake').click();
  const again = { brake: G.brake, t: G.brakeT };
  return { l1, l2, used, again };
})()`);
check('frâna: nu există la nivelul 1', brake.l1.brake === 0 && brake.l1.dis === true, brake.l1);
check('frâna: la nivelul 2 ai una, butonul e activ', brake.l2.brake === 1 && brake.l2.dis === false && brake.l2.txt === 'Frâna · 1', brake.l2);
check('frâna: se consumă și pornește încetinirea', brake.used.brake === 0 && brake.used.t > 0 && brake.used.dis === true && brake.used.txt === 'Frâna…', brake.used);
check('frâna: apăsarea nu oprește bara', brake.used.state === 'run', brake.used);
check('frâna: nu se poate folosi de două ori', brake.again.brake === 0 && brake.again.t === brake.used.t, brake);

// 16. Punctele de nivel: se poate trece pe un nivel deblocat, nu pe unul blocat
const dots = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(2);
  const all = [...document.querySelectorAll('#levels button.lv')];
  all[0].click();
  const after1 = { level: G.level, state: G.state };
  all[0].click();
  all[3].click();
  const locked = { level: G.level };
  all[1].click();
  const after2 = { level: G.level, state: G.state, brake: G.brake };
  return { after1, locked, after2 };
})()`);
check('puncte: click pe nivelul 1 te duce în nivelul 1', dots.after1.level === 1 && dots.after1.state === 'run', dots);
check('puncte: nivelul blocat nu pornește', dots.locked.level === 1, dots);
check('puncte: click pe nivelul 2 te duce în nivelul 2', dots.after2.level === 2 && dots.after2.state === 'run' && dots.after2.brake === 1, dots);

// 16b. Nivelurile 6-12: fiecare cu regula lui
const lvlFlags = await evalJS(`(() => window.__test.LEVELS.map(L => ({ hits: L.hits, rule: !!L.rule, slide: !!L.slide, shy: !!L.shy, heart: !!L.heart, bj: !!L.bounceJump, clock: L.clock || 0 })))()`);
check('12 niveluri, fiecare cu regulă (de la 2 în sus)', lvlFlags.length === 12 && lvlFlags.slice(1).every(x => x.rule) && !lvlFlags[0].rule, lvlFlags);

// 6. Ulei: bara alunecă după oprire
const grease = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(6);
  const s = t.CFG.slide;
  G.pos = (G.x0 + G.x1) / 2 - s;
  t.stopAndJudge();
  const hit = { state: G.state, streak: G.streak, pos: G.pos, center: (G.x0 + G.x1) / 2, w: G.width };
  t.startLevel(6);
  G.pos = G.x1 + 0.02;
  t.stopAndJudge();
  const miss = { state: G.state, pos: G.pos, x1: G.x1, w: G.width, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent };
  return { hit, miss, s };
})()`);
const greasePct = Math.round(100 * (1 - (0.02 + grease.s) / grease.miss.w)) + '%';
check('ulei: bara alunecă până în țintă = reușită', grease.hit.state === 'pause' && grease.hit.streak === 1 && Math.abs(grease.hit.pos - grease.hit.center) < 1e-6, grease);
check('ulei: bara alunecă pe lângă țintă = ratare', grease.miss.state === 'over' && grease.miss.l1 === 'RATARE' && grease.miss.l2 === greasePct && grease.miss.pos > grease.miss.x1 + grease.s, { grease, greasePct });
await evalJS(`window.__test.startLevel(6); window.__test.G.pos = 0.42;`);
await sleep(60);
await shot('05b-grease');

// 7. Fricos: ținta fuge de bară
const shy = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(7);
  G.speed = 0.0001; G.cx = 0.5; G.pos = 0.42; G.dir = 1; t.placeTarget();
  return { cx: G.cx };
})()`);
await sleep(300);
const shy1 = await evalJS(`(() => { const G = window.__test.G; return { cx: G.cx, state: G.state, hi: 0.80 - G.width / 2 }; })()`);
check('fricos: ținta fuge de bară și se oprește la margine', shy1.state === 'run' && shy1.cx > shy.cx + 0.02 && shy1.cx <= shy1.hi + 1e-6, { shy, shy1 });
const shy2 = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(7);
  G.speed = 0.0001; G.cx = 0.5; G.pos = 0.1; G.dir = 1; t.placeTarget();
  return { cx: G.cx };
})()`);
await sleep(250);
const shy3 = await evalJS(`(() => { const G = window.__test.G; return { cx: G.cx }; })()`);
check('fricos: departe de bară, ținta stă pe loc', Math.abs(shy3.cx - shy2.cx) < 1e-9, { shy2, shy3 });

// 8. Inima: ținta respiră
const heart = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(8);
  G.speed = 0.0001; G.pos = 0.95; G.dir = -1;
  const w0 = G.effW;
  G.hPhase = Math.PI / 2; t.placeTarget(); const wMax = G.effW;
  G.hPhase = -Math.PI / 2; t.placeTarget(); const wMin = G.effW;
  G.hPhase = Math.PI / 2; t.placeTarget();
  G.pos = G.x0 - G.effW * 0.04;
  t.stopAndJudge();
  return { w0, wMax, wMin, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent };
})()`);
check('inima: ținta crește și scade', heart.wMax > heart.w0 && heart.wMin < heart.w0, heart);
check('inima: procentul folosește lățimea de acum', heart.l1 === 'APROAPE!' && heart.l2 === '96%', heart);

// 9. Plictisit: ținta se mută după fiecare săritură a barei
const bored = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(9);
  G.cx = 0.5; G.pos = 0.98; G.dir = 1; G.speed = 1.0; t.placeTarget();
  return { cx: G.cx };
})()`);
await sleep(250);
const bored1 = await evalJS(`(() => { const G = window.__test.G; return { cx: G.cx, state: G.state, dir: G.dir }; })()`);
check('plictisit: ținta se mută după săritura barei', bored1.state === 'run' && bored1.dir === -1 && bored1.cx !== bored.cx, { bored, bored1 });
const pass0 = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(9);
  G.speed = 2.0; G.cx = 0.5; t.placeTarget();
  G.pos = G.x1 - 0.005; G.dir = 1;
  return { cx: G.cx };
})()`);
await sleep(50);
const pass1 = await evalJS(`(() => { const G = window.__test.G; return { cx: G.cx, state: G.state, dir: G.dir }; })()`);
check('plictisit: ținta pleacă dacă bara trece prin ea', pass1.state === 'run' && pass1.dir === 1 && pass1.cx !== pass0.cx, { pass0, pass1 });

// 10. Ceas: 1,6 secunde pe rundă
const clock = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  const save = t.LEVELS[9].clock;
  t.LEVELS[9].clock = 0.25;
  t.startLevel(10);
  G.pos = 0.5; G.dir = 1; G.speed = 0.01;
  return { save, clockT: G.clockT, state: G.state, sub: document.querySelector('#sub').textContent };
})()`);
check('ceas: regula apare pe ecran', clock.state === 'run' && clock.clockT === 0 && clock.sub.includes('1,6 secunde'), clock);
await sleep(450);
const clock1 = await evalJS(`(() => { const t = window.__test; return { state: t.G.state, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent, l3: document.querySelector('#msg .line3').textContent, pool: t.I18N.ro.comments.miss, sub: document.querySelector('#sub').textContent }; })()`);
await evalJS(`window.__test.LEVELS[9].clock = ${clock.save};`);
check('ceas: dacă nu apeși la timp = RATARE, ai adormit', clock1.state === 'over' && clock1.l1 === 'RATARE' && clock1.l2 === 'ai adormit' && clock1.pool.includes(clock1.l3), clock1);

// 11. Ac: ținta e mică și nu se micșorează
const needle = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(11);
  const w0 = G.width;
  const out = [];
  for (let i = 0; i < 4; i++) {
    G.pos = (G.x0 + G.x1) / 2;
    t.stopAndJudge();
    out.push({ state: G.state, w: G.width });
    if (i < 3) t.nextRound();
  }
  return { w0, out, unlocked: t.getUnlocked(), dot12: [...document.querySelectorAll('#levels button.lv')][5].disabled };
})()`);
check('ac: ținta are 5% și nu se micșorează', needle.w0 === 0.05 && needle.out.every(o => o.w === 0.05), needle);
check('ac: 4 reușite = nivel trecut, se deblochează Haos', needle.out[3].state === 'clear' && needle.unlocked === 12 && needle.dot12 === false, needle);

// 12. Haos: totul deodată; apoi finalul jocului
const chaos = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(12);
  G.pos = 0.98; G.dir = 1; G.speed = 1.0; G.cx = 0.5; t.placeTarget();
  return { cx: G.cx, w: G.width };
})()`);
await sleep(250);
const chaos1 = await evalJS(`(() => { const G = window.__test.G; return { cx: G.cx, hPhase: G.hPhase, effW: G.effW }; })()`);
check('haos: ulei, inimă și sărituri în același nivel', chaos1.hPhase > 0 && Math.abs(chaos1.effW - chaos.w) > 1e-9 && chaos1.cx !== chaos.cx, { chaos, chaos1 });
const win = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(12);
  for (let i = 0; i < 8; i++) {
    G.pos = (G.x0 + G.x1) / 2 - G.dir * t.CFG.slide;
    t.stopAndJudge();
    if (i < 7) t.nextRound();
  }
  return { state: G.state, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent, l3: document.querySelector('#msg .line3').textContent, sub: document.querySelector('#sub').textContent };
})()`);
check('haos: 8 reușite = AI TERMINAT nivelurile făcute de mână', win.state === 'win' && win.l1 === 'AI TERMINAT' && win.l2 === 'nivelurile făcute de mână' && win.sub === 'apasă / atinge ca să continui', win);
await shot('05c-win');
await sleep(250);
await key('Space', ' ', 32);
await sleep(100);
const l13 = await evalJS(`(() => { const L = window.__test.levelDef(13); return { hits: L.hits, ro: L.ro, en: L.en, ruleRo: L.rule.ro, ruleEn: L.rule.en }; })()`);
s = await readUI();
check('după AI TERMINAT: Space pornește nivelul 13 (generat)', s.state === 'run' && s.level === 13 && s.progress === '0/' + l13.hits && s.levelLab === 'Nivelul 13 · ' + l13.ro && s.sub === l13.ruleRo, { s, l13 });
await sleep(60);
await shot('05d-level13');

// 16c. Generatorul: nivelurile 13+ sunt aceleași pentru toți și se pot termina
const gen = await evalJS(`(() => {
  const t = window.__test, out = [];
  for (let n = 13; n <= 40; n++) {
    const L = t.levelDef(n);
    const fl = [];
    if (L.moveAfter > 0) fl.push('moving');
    if (L.jump) fl.push('jump');
    if (L.double) fl.push('double');
    if (L.slide) fl.push('slide');
    if (L.shy) fl.push('shy');
    if (L.heart) fl.push('heart');
    if (L.passJump) fl.push('bored');
    if (L.clock) fl.push('clock');
    const needle = L.width0 === 0.05;
    out.push({ n, ro: L.ro, en: L.en, hits: L.hits, w0: L.width0, shrink: L.shrink, base: L.base, rule: !!(L.rule && L.rule.ro && L.rule.en),
      lastW: L.width0 * Math.pow(L.shrink, L.hits - 1), needle, double: !!L.double, clock: L.clock || 0, rc: fl.length + (needle ? 1 : 0) });
  }
  const A = t.levelDef(27), B = t.levelDef(27);
  return { out, same: A === B, names: new Set(out.map(x => x.ro)).size };
})()`);
const gl = (n) => gen.out.find(x => x.n === n);
check('generator: nivelurile 13-40 au nume RO+EN și regulă scrisă', gen.out.every(x => x.ro && x.en && x.rule), gen.out.slice(0, 3));
check('generator: nivelul 13 are 6 reușite și o regulă', gl(13).hits === 6 && gl(13).rc === 1, gl(13));
check('generator: nivelul 27 e la fel de fiecare dată', gen.same, gen.same);
check('generator: numele se schimbă', gen.names > 8, gen.out.map(x => x.ro));
check('generator: numele 13-40 sunt unice', gen.names === gen.out.length, gen.out.map(x => x.ro));
check('generator: fiecare nivel se poate termina (ultima țintă ≥ 7%, sau Ac 5%)', gen.out.every(x => x.needle || x.lastW >= 0.07 - 1e-9), gen.out.filter(x => !x.needle && x.lastW < 0.07 - 1e-9));
check('generator: nivelurile cu Ceas au viteză mică (timp suficient)', gen.out.every(x => !x.clock || x.base <= 0.7401), gen.out.filter(x => x.clock && x.base > 0.7401));
check('generator: nivelurile 13-16 au o regulă, 17-19 au două, de la 20 trei', [13, 14, 15, 16].every(n => gl(n).rc === 1) && [17, 18, 19].every(n => gl(n).rc === 2) && gen.out.filter(x => x.n >= 20).every(x => x.rc === 3), [13, 14, 15, 16, 17, 18, 19, 20, 21, 26, 27].map(gl));
check('generator: reușitele urcă 6→9 (Ac 4, Două max 5), Ac apare și nu se micșorează', gen.out.some(x => x.needle) && gen.out.every(x => x.needle ? (x.hits === 4 && x.shrink === 1) : x.double ? x.hits <= 5 : x.hits >= 6) && gl(13).hits === 6 && gl(36).hits === 9, [gl(13), gl(16), gl(22), gl(36)].map(x => ({ n: x.n, hits: x.hits, needle: x.needle, double: x.double, shrink: x.shrink })));
check('generator: nivelul 30 e mai rapid decât 13', gl(30).base > gl(13).base, [gl(13), gl(30)]);

// 17. Limba: comutator, texte, mesaje, salvare
const lang1 = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(2);
  G.pos = G.x0 - G.width * 0.04; t.stopAndJudge();
  const ro = { l1: document.querySelector('#msg .line1').textContent, l3: document.querySelector('#msg .line3').textContent, qi: G.msg.qi };
  document.getElementById('lang').click();
  const en = { l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent, l3: document.querySelector('#msg .line3').textContent,
    state: G.state, sub: document.querySelector('#sub').textContent, levelLab: document.querySelector('#levelLab').textContent, best: document.querySelector('#best').textContent,
    brake: document.querySelector('#brake').textContent, langBtn: document.querySelector('#lang').textContent, title: document.title, htmlLang: document.documentElement.lang,
    poolEn: t.I18N.en.comments.near, poolRo: t.I18N.ro.comments.near, ls: localStorage.getItem('aproape_lang') };
  return { ro, en };
})()`);
check('limba: mesajul trece pe engleză (ALMOST!)', lang1.ro.l1 === 'APROAPE!' && lang1.en.l1 === 'ALMOST!' && lang1.en.l2 === '96%' && lang1.en.state === 'near', lang1);
check('limba: replica se traduce, același număr', lang1.en.poolEn[lang1.ro.qi] === lang1.en.l3 && lang1.en.poolRo[lang1.ro.qi] === lang1.ro.l3 && lang1.en.l3 !== lang1.ro.l3, lang1);
check('limba: HUD, butoane și titlu în engleză', lang1.en.levelLab === 'Level 2 · Rhythm' && lang1.en.best.startsWith('closest · best ') && lang1.en.brake === 'Brake' && lang1.en.langBtn === 'RO' && lang1.en.title === 'A Pixel Away' && lang1.en.htmlLang === 'en' && lang1.en.ls === 'en', lang1.en);

// reload: limba și progresul rămân; pornește în idle pe ultimul nivel deblocat
const pre = await evalJS(`(() => {
  const t = window.__test, n = t.getUnlocked(), L = t.levelDef(n);
  return { n, hits: L.hits, nameEn: L.en, nameRo: L.ro, ruleEn: L.rule.en, best: document.querySelector('#best').textContent, near: document.querySelector('#nearBest').textContent };
})()`);
await send('Page.navigate', { url: PAGE });
await sleep(700);
s = await readUI();
check('reload: limba engleză păstrată', s.line1 === 'A PIXEL AWAY' && s.line2 === pre.ruleEn && s.sub === 'Tap / click to start' && s.langBtn === 'RO', { s, pre });
check('reload: ultimul nivel deblocat e selectat', s.state === 'idle' && s.level === pre.n && s.levelLab === 'Level ' + pre.n + ' · ' + pre.nameEn && s.progress === '0/' + pre.hits && s.dots.length === 6 && s.dots[0].cur && s.dots[1].dis && s.pg[0] === false && s.pg[1] === true, { s, pre });
check('reload: recordurile păstrate', s.near === pre.near && s.best === pre.best, { s, pre });
const pg = await evalJS(`(() => {
  const g = window.__test.G;
  const btns = () => [...document.querySelectorAll('#levels button.pg')];
  btns()[0].click();
  const a = [...document.querySelectorAll('#levels button.lv')].map(b => ({ n: b.textContent, dis: b.disabled, done: b.classList.contains('done'), cur: b.classList.contains('cur') }));
  btns()[1].click();
  const b = [...document.querySelectorAll('#levels button.lv')].map(b => b.textContent);
  return { a, b, level: g.level, state: g.state, page: g.page };
})()`);
check('pagini: înapoi arată 7-12, înainte revine la 13-18, fără să pornească nivelul', pg.a.length === 6 && pg.a[0].n === '7' && pg.a[5].n === '12' && pg.a[5].done === true && pg.a[5].dis === false && pg.b[0] === '13' && pg.level === pre.n && pg.state === 'idle' && pg.page === 2, pg);
await shot('06-en-idle');

await evalJS('window.__test.setLang("ro")');
s = await readUI();
check('limba: înapoi pe română', s.line1 === 'APROAPE' && s.levelLab === 'Nivelul ' + pre.n + ' · ' + pre.nameRo && s.brake === 'Frâna', s);

// 17b. Nivelul zilei (sămânța = data de azi) și colecția de „Aproape”
const daily = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.resetDaily(); t.resetTitles();
  const D1 = t.dailyDef(), D2 = t.dailyDef();
  const unl0 = t.getUnlocked();
  t.startDaily();
  const L = t.levelDef(G.level);
  return {
    key: D1.key, n: D1.n, same: D1 === D2, between: D1.n >= 16 && D1.n <= 40,
    state: G.state, daily: !!G.daily, nEq: G.level === D1.n, isDailyDef: L === D1.def,
    nameRo: L.ro, hits: L.hits, ruleRo: L.rule.ro, lab: document.querySelector('#levelLab').textContent,
    prog: document.querySelector('#progress').textContent, sub: document.querySelector('#sub').textContent,
    dateRo: t.I18N.ro.dailyDate(D1.key), dailyBtn: document.getElementById('daily').textContent,
    shareHidden: document.getElementById('share').hidden, unlocked: t.getUnlocked(), unl0
  };
})()`);
check('ziua: nivelul zilei e stabil și între 16 și 40', daily.same && daily.between && /^\d{4}-\d{2}-\d{2}$/.test(daily.key), daily);
check('ziua: pornește nivelul zilei, nu nivelul normal cu același număr', daily.state === 'run' && daily.daily && daily.nEq && daily.isDailyDef && daily.lab === 'Nivelul zilei · ' + daily.dateRo + ' · ' + daily.nameRo && daily.prog === '0/' + daily.hits && daily.sub === daily.ruleRo, daily);
check('ziua: butonul Ziua, fără Copiază înainte de joc, nivelurile deblocate nu se schimbă', daily.dailyBtn === 'Ziua' && daily.shareHidden === true && daily.unlocked === daily.unl0, daily);

const dailyNear = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  const L = t.levelDef(G.level);
  t.CFG.pauseNear = 5;
  const off = G.effW * (1 - 0.97);
  const k = L.slide ? t.CFG.slide : 0;
  G.pos = G.x0 - off - G.dir * k;
  G.pos2 = G.x1 + off - G.dir2 * k;
  t.stopAndJudge();
  const rec = t.dailyToday();
  return {
    state: G.state, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent,
    l3: document.querySelector('#msg .line3').textContent, l4: document.querySelector('#msg .line4').textContent,
    pool: t.I18N.ro.comments.near, titles: t.getTitles().slice(), ls: localStorage.getItem('aproape_titles'),
    rec, dailyBtn: document.getElementById('daily').textContent, shareHidden: document.getElementById('share').hidden,
    share: t.shareText(), nameRo: L.ro, dateRo: t.I18N.ro.dailyDate(t.dailyDef().key), hits: L.hits, streak: G.streak
  };
})()`);
check('ziua: ratare apropiată = 97% și titlul „O clipă” (nou)', dailyNear.state === 'near' && dailyNear.l1 === 'APROAPE!' && dailyNear.l2 === '97%' && dailyNear.l4 === '★ Titlu nou: „O clipă”' && dailyNear.pool.includes(dailyNear.l3), dailyNear);
check('ziua: titlul se salvează', dailyNear.titles.join(',') === '97' && dailyNear.ls === '[97]', dailyNear);
check('ziua: rezultatul zilei salvat, butonul și Copiază apar', !!dailyNear.rec && dailyNear.rec.pct === 97 && dailyNear.rec.cleared === false && dailyNear.dailyBtn === 'Ziua · 97%' && dailyNear.shareHidden === false, dailyNear);
check('ziua: textul de partajat (97%)', dailyNear.share === 'Aproape · ' + dailyNear.dateRo + ' · Nivelul zilei „' + dailyNear.nameRo + '”: 97% — aproape!', dailyNear);
await shot('10-daily-near');

const dailyAgain = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(G.level, G.daily);
  const L = t.levelDef(G.level);
  const off = G.effW * (1 - 0.97);
  const k = L.slide ? t.CFG.slide : 0;
  G.pos = G.x0 - off - G.dir * k;
  G.pos2 = G.x1 + off - G.dir2 * k;
  t.stopAndJudge();
  return { l4: document.querySelector('#msg .line4').textContent, titles: t.getTitles().slice(), isNew: G.msg.isNew };
})()`);
check('ziua: același titlu a doua oară nu e nou', dailyAgain.l4 === 'Titlu: „O clipă”' && dailyAgain.isNew === false && dailyAgain.titles.join(',') === '97', dailyAgain);

const dailyMiss = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(G.level, G.daily);
  const L = t.levelDef(G.level);
  const off = G.effW * (1 - 0.88);
  const k = L.slide ? t.CFG.slide : 0;
  G.pos = G.x0 - off - G.dir * k;
  G.pos2 = G.x1 + off - G.dir2 * k;
  t.stopAndJudge();
  const rec = t.dailyToday();
  return {
    state: G.state, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent,
    l4: document.querySelector('#msg .line4').textContent, titles: t.getTitles().slice(), rec,
    sub: document.querySelector('#sub').textContent, dateRo: t.I18N.ro.dailyDate(G.daily.key), hits: L.hits, streak: G.streak
  };
})()`);
check('ziua: 88% nu e titlu, nivelul se oprește la 0', dailyMiss.state === 'over' && dailyMiss.l1 === 'RATARE' && dailyMiss.l2 === '88%' && dailyMiss.l4 === '' && dailyMiss.titles.join(',') === '97' && dailyMiss.rec.pct === 97, dailyMiss);
check('ziua: sub cere reîncercarea nivelului zilei, cu cel mai bine', dailyMiss.sub === 'Nivelul zilei · ' + dailyMiss.dateRo + ' — ' + dailyMiss.streak + '/' + dailyMiss.hits + ' — cel mai bine 97% — apasă / atinge ca să reiei', dailyMiss);

await sleep(250);
await key('Space', ' ', 32);
await sleep(100);
s = await readUI();
const dailyRetryUI = await evalJS(`(() => { const t = window.__test, G = t.G; return { daily: !!G.daily, level: G.level, dailyLevel: t.dailyDef().n }; })()`);
check('ziua: Space reia nivelul zilei de la 0', s.state === 'run' && dailyRetryUI.daily && dailyRetryUI.level === dailyRetryUI.dailyLevel && s.progress === '0/' + daily.hits && s.sub === daily.ruleRo, { s, dailyRetryUI });

const dailyClear = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  const L = t.levelDef(G.level);
  const k = L.slide ? t.CFG.slide : 0;
  for (let i = 0; i < L.hits; i++) {
    const c = (G.x0 + G.x1) / 2;
    G.pos = c - G.dir * k;
    G.pos2 = c - G.dir2 * k;
    t.stopAndJudge();
    if (i < L.hits - 1) t.nextRound();
  }
  const rec = t.dailyToday();
  return {
    state: G.state, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent,
    l3: document.querySelector('#msg .line3').textContent, sub: document.querySelector('#sub').textContent,
    unlocked: t.getUnlocked(), rec, dailyBtn: document.getElementById('daily').textContent,
    shareHidden: document.getElementById('share').hidden, share: t.shareText(), dateRo: t.I18N.ro.dailyDate(G.daily.key),
    nameRo: L.ro, hits: L.hits, streak: G.streak, colBtn: document.getElementById('collectionBtn').textContent
  };
})()`);
check('ziua: nivelul zilei trecut = ecran propriu', dailyClear.state === 'dailyClear' && dailyClear.l1 === 'NIVELUL ZILEI' && dailyClear.l2 === 'TRECUT ' + dailyClear.hits + '/' + dailyClear.hits && dailyClear.l3 === 'Poți copia rezultatul cu „Copiază”.' && dailyClear.sub === 'apasă / atinge ca să te întorci la niveluri', dailyClear);
check('ziua: modul zi nu deblochează niveluri', dailyClear.unlocked === daily.unl0, dailyClear);
check('ziua: rezultatul zilei e salvat ca trecut', !!dailyClear.rec && dailyClear.rec.cleared === true && dailyClear.rec.pct === 97 && dailyClear.rec.streak === dailyClear.hits && dailyClear.dailyBtn === 'Ziua ✓' && dailyClear.shareHidden === false, dailyClear);
check('ziua: textul de partajat (trecut)', dailyClear.share === 'Aproape · ' + dailyClear.dateRo + ' · Nivelul zilei „' + dailyClear.nameRo + '”: TRECUT (' + dailyClear.hits + '/' + dailyClear.hits + ').' && dailyClear.colBtn === 'Colecția 1/10', dailyClear);
await shot('11-daily-clear');

const dailyEn = await evalJS(`(() => {
  const t = window.__test;
  t.setLang('en');
  const out = { share: t.shareText(), dailyBtn: document.getElementById('daily').textContent, copy: document.getElementById('share').textContent, colBtn: document.getElementById('collectionBtn').textContent, nameEn: t.dailyDef().def.en };
  t.setLang('ro');
  return out;
})()`);
check('ziua: în engleză textul și butoanele se traduc', dailyEn.share === 'A Pixel Away · ' + daily.key + ' · Daily level “' + dailyEn.nameEn + '”: CLEARED (' + dailyClear.hits + '/' + dailyClear.hits + ').' && dailyEn.dailyBtn === 'Daily ✓' && dailyEn.copy === 'Copy' && dailyEn.colBtn === 'Collection 1/10', dailyEn);

const shareLow = await evalJS(`(() => {
  const t = window.__test;
  const L = t.dailyDef().def, key = t.dailyDef().key;
  const d = t.I18N.ro.dailyDate(key);
  return {
    ro: t.I18N.ro.share(d, L.ro, { cleared: false, pct: 30, hits: 7 }),
    en: t.I18N.en.share(key, L.en, { cleared: false, pct: 30, hits: 7 }),
    ro50: t.I18N.ro.share(d, L.ro, { cleared: false, pct: 50, hits: 7 }),
    nameEn: L.en
  };
})()`);
check('ziua: sub 50% textul de partajat spune RATARE./MISS., nu „aproape”', shareLow.ro === 'Aproape · ' + daily.dateRo + ' · Nivelul zilei „' + daily.nameRo + '”: RATARE.' && shareLow.en === 'A Pixel Away · ' + daily.key + ' · Daily level “' + shareLow.nameEn + '”: MISS.' && shareLow.ro50 === 'Aproape · ' + daily.dateRo + ' · Nivelul zilei „' + daily.nameRo + '”: 50% — aproape!', shareLow);

await sleep(250);
await key('Space', ' ', 32);
await sleep(100);
s = await readUI();
const dailyExit = await evalJS('(() => { const t = window.__test; return { daily: t.G.daily, unlocked: t.getUnlocked() }; })()');
check('ziua: după nivelul zilei trecut, Space te întoarce la niveluri', s.state === 'idle' && s.level === pre.n && s.levelLab === 'Nivelul ' + pre.n + ' · ' + pre.nameRo && s.line1 === 'APROAPE' && s.sub === 'Apasă / atinge ca să începi' && dailyExit.daily === null && dailyExit.unlocked === pre.n, { s, dailyExit });

const shareCopy = await evalJS(`(async () => {
  const t = window.__test;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (x) => { window.__copied = x; return Promise.resolve(); } } });
  document.getElementById('share').click();
  await new Promise(r => setTimeout(r, 30));
  const out = { copied: window.__copied, text: t.shareText(), toast: document.getElementById('toast').textContent, on: document.getElementById('toast').classList.contains('on'), state: t.G.state, level: t.G.level };
  delete navigator.clipboard;
  return out;
})()`);
check('ziua: Copiază trimite rezultatul și confirmă', shareCopy.copied === shareCopy.text && shareCopy.copied.includes('TRECUT') && shareCopy.toast === 'Copiat!' && shareCopy.on && shareCopy.state === 'idle' && shareCopy.level === pre.n, shareCopy);

const dailyReplay = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startDaily();
  const L = t.levelDef(G.level);
  const off = G.effW * (1 - 0.88);
  const k = L.slide ? t.CFG.slide : 0;
  G.pos = G.x0 - off - G.dir * k;
  G.pos2 = G.x1 + off - G.dir2 * k;
  t.stopAndJudge();
  const rec = t.dailyToday();
  const out = {
    rec, state: G.state, sub: document.querySelector('#sub').textContent,
    dailyBtn: document.getElementById('daily').textContent, share: t.shareText(),
    dateRo: t.I18N.ro.dailyDate(G.daily.key), hits: L.hits, streak: G.streak
  };
  t.goIdle();
  return out;
})()`);
check('ziua: după trecut, o ratare nu pune „cel mai bine 100%”', dailyReplay.state === 'over' && dailyReplay.rec.cleared === true && dailyReplay.rec.pct === 97 && dailyReplay.sub === 'Nivelul zilei · ' + dailyReplay.dateRo + ' — ' + dailyReplay.streak + '/' + dailyReplay.hits + ' — cel mai bine 97% — apasă / atinge ca să reiei' && dailyReplay.dailyBtn === 'Ziua ✓' && dailyReplay.share.includes('TRECUT'), dailyReplay);

const col = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(1);
  const dis = document.getElementById('collectionBtn').disabled;
  document.getElementById('collectionBtn').click();
  const blocked = document.getElementById('collection').hidden;
  t.goIdle();
  const cbtn = document.getElementById('collectionBtn');
  cbtn.focus(); cbtn.click();
  const el = document.getElementById('collection');
  const open = !el.hidden;
  const rows = [...document.querySelectorAll('#colList .row')].map(r => ({ own: r.classList.contains('own'), p: r.children[0].textContent, n: r.children[1].textContent, s: r.children[2].textContent }));
  const head = document.getElementById('colHead').textContent, count = document.getElementById('colCount').textContent, close = document.getElementById('colClose').textContent;
  const panel = el.querySelector('.panel');
  const dlg = { role: panel.getAttribute('role'), modal: panel.getAttribute('aria-modal'), labelledby: panel.getAttribute('aria-labelledby'), focus: document.activeElement && document.activeElement.id };
  return { dis, blocked, open, rows, head, count, close, names: t.TITLES.map(x => x.p), dlg };
})()`);
await shot('12-collection');
const col2 = await evalJS(`(() => {
  const t = window.__test;
  t.setLang('en');
  const rowsEn = [...document.querySelectorAll('#colList .row.own')].map(r => r.children[1].textContent);
  const headEn = document.getElementById('colHead').textContent, closeEn = document.getElementById('colClose').textContent;
  t.setLang('ro');
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape' }));
  return { rowsEn, headEn, closeEn, closed: document.getElementById('collection').hidden, state: t.G.state, focusBack: document.activeElement && document.activeElement.id };
})()`);
const rowAt = (p) => col.rows.find(r => r.p === p + '%');
check('colecția: butonul e oprit în timpul jocului, nu se deschide', col.dis === true && col.blocked === true && col.open === true, col);
check('colecția: 10 titluri 90%–99%, cel deblocat are nume și bifă, restul ???', col.rows.length === 10 && col.names.join(',') === '90,91,92,93,94,95,96,97,98,99' && rowAt(97).own && rowAt(97).n === 'O clipă' && rowAt(97).s === '✓' && !rowAt(98).own && rowAt(98).n === '???' && rowAt(98).s === '' && rowAt(90).n === '???', col);
check('colecția: antet, număr, închidere', col.head === 'Colecția de „Aproape”' && col.count === '1/10' && col.close === 'Închide', col);
check('colecția: numele se traduc în engleză', col2.rowsEn.join(',') === 'A blink' && col2.headEn === 'The “Almost” collection' && col2.closeEn === 'Close', col2);
check('colecția: panoul e dialog, focusul intră pe Închide', col.dlg.role === 'dialog' && col.dlg.modal === 'true' && col.dlg.labelledby === 'colHead' && col.dlg.focus === 'colClose', col.dlg);
check('colecția: Escape o închide fără să pornească jocul', col2.closed === true && col2.state === 'idle' && col2.focusBack === 'collectionBtn', col2);

// 17c. Accesibilitate, sunet, input
const a11y = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.goIdle();
  const dots = [...document.querySelectorAll('#levels button.lv')];
  const firstN = dots[0].textContent;
  const ro = dots[0].getAttribute('aria-label');
  const pgRo = [...document.querySelectorAll('#levels button.pg')].map(b => b.getAttribute('aria-label'));
  t.setLang('en');
  const en = dots[0].getAttribute('aria-label');
  const pgEn = [...document.querySelectorAll('#levels button.pg')].map(b => b.getAttribute('aria-label'));
  t.setLang('ro');
  const sound = document.getElementById('sound');
  const s0 = { text: sound.textContent, pressed: sound.getAttribute('aria-pressed'), title: sound.title };
  sound.click();
  const s1 = { text: sound.textContent, pressed: sound.getAttribute('aria-pressed'), ls: localStorage.getItem('aproape_sound') };
  sound.click();
  const s2 = { text: sound.textContent, pressed: sound.getAttribute('aria-pressed'), ls: localStorage.getItem('aproape_sound') };
  document.getElementById('cv').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2 }));
  const afterRight = G.state;
  const viewport = document.querySelector('meta[name=viewport]').content;
  const toast = document.getElementById('toast');
  return { firstN, ro, en, pgRo, pgEn, s0, s1, s2, afterRight, viewport, toastRole: toast.getAttribute('role'), toastLive: toast.getAttribute('aria-live') };
})()`);
check('accesibilitate: aria-label la niveluri și pagini se traduce', a11y.ro === 'Nivelul ' + a11y.firstN && a11y.en === 'Level ' + a11y.firstN && a11y.pgRo[0] === 'Pagina anterioară' && a11y.pgRo[1] === 'Pagina următoare' && a11y.pgEn[0] === 'Previous page' && a11y.pgEn[1] === 'Next page', a11y);
check('sunet: butonul oprește și pornește sunetul, ține minte', a11y.s0.pressed === 'true' && a11y.s0.text === 'Sunet' && a11y.s1.pressed === 'false' && a11y.s1.text === 'Fără sunet' && a11y.s1.ls === '0' && a11y.s2.pressed === 'true' && a11y.s2.text === 'Sunet' && a11y.s2.ls === '1', a11y);
check('input: click-dreapta nu pornește jocul', a11y.afterRight === 'idle', a11y);
check('accesibilitate: zoom permis, toast anunțat de cititorul de ecran', !/user-scalable=no|maximum-scale=1/.test(a11y.viewport) && a11y.toastRole === 'status' && a11y.toastLive === 'polite', a11y);

await evalJS(`(() => { const t = window.__test; t.goIdle(); const b = [...document.querySelectorAll('#levels button.lv')].find(x => !x.disabled); b.focus(); window.__kbN = b.textContent; return 1; })()`);
const kbKey = { code: 'Enter', key: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
await send('Input.dispatchKeyEvent', { type: 'keyDown', ...kbKey });
await send('Input.dispatchKeyEvent', { type: 'keyUp', ...kbKey });
await sleep(120);
const kb = await readUI();
const kbActive = await evalJS(`(() => ({ n: window.__kbN, active: document.activeElement.tagName }))()`);
check('tastatură: Enter pe un buton de nivel pornește nivelul și iese din buton', kb.state === 'run' && kb.level === +kbActive.n && kbActive.active === 'BODY', { kb, kbActive });
await evalJS('window.__test.goIdle()');

// 17d. Robustețe: frâna în pauză, Fricos, Plictisit, data UTC
const brakePause = await evalJS(`(async () => {
  const t = window.__test, G = t.G;
  t.startLevel(2);
  t.useBrake();
  const before = G.brakeT;
  G.state = 'pause'; G.timer = 5;
  await new Promise(r => setTimeout(r, 300));
  const during = G.brakeT;
  G.state = 'run';
  await new Promise(r => setTimeout(r, 160));
  const after = G.brakeT;
  t.goIdle();
  return { before, during, after };
})()`);
check('frâna: cronometrul nu curge în pauză', brakePause.before > 0 && Math.abs(brakePause.during - brakePause.before) < 0.02 && brakePause.after < brakePause.before - 0.05, brakePause);

const shyClamp = await evalJS(`(async () => {
  const t = window.__test, G = t.G;
  t.startLevel(7);
  G.speed = 0;
  const w = G.width, lo = t.CFG.targetLo + w / 2, hi = t.CFG.targetHi - w / 2;
  const iv = setInterval(() => { G.pos = Math.max(0, Math.min(1, G.cx - 0.05)); }, 5);
  await new Promise(r => setTimeout(r, 700));
  clearInterval(iv);
  const out = { cx: G.cx, lo, hi };
  t.goIdle();
  return out;
})()`);
check('fricos: ținta rămâne în zona permisă', shyClamp.cx <= shyClamp.hi + 1e-6 && shyClamp.cx >= shyClamp.lo - 1e-6, shyClamp);

const boredPass = await evalJS(`(async () => {
  const t = window.__test, G = t.G;
  t.startLevel(9);
  G.speed = 2.6; G.dir = 1; G.pos = 0.45;
  G.width = 0.02; G.cx = 0.5; G.amp = 0; G.moving = false; G.phase = 0;
  t.placeTarget();
  const before = { x0: G.x0, x1: G.x1 };
  const until = performance.now() + 100;
  while (performance.now() < until) {}
  await new Promise(r => setTimeout(r, 50));
  const out = { before, cx: G.cx, phase: G.phase };
  t.goIdle();
  return out;
})()`);
check('plictisit: ținta pleacă și când bara sare peste ea într-un cadru', Math.abs(boredPass.cx - 0.5) > 1e-9 || boredPass.phase !== 0, boredPass);

const utcKey = await evalJS(`(() => { const t = window.__test; return { key: t.dailyDef().key, utc: new Date().toISOString().slice(0, 10) }; })()`);
check('ziua: cheia e data UTC (aceeași pentru toți)', utcKey.key === utcKey.utc, utcKey);

// 17e. Fără localStorage (mod privat / stocare blocată): jocul pornește
const blockedScript = await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `Object.defineProperty(Storage.prototype, 'getItem', { value: function () { throw new Error('blocat'); } });
           Object.defineProperty(Storage.prototype, 'setItem', { value: function () { throw new Error('blocat'); } });`
});
await send('Page.navigate', { url: PAGE });
await sleep(700);
const blockedUI = await readUI();
const blockedClick = await evalJS(`(() => { const d = document.getElementById('sound'); const before = d.textContent; d.click(); return { before, after: d.textContent }; })()`);
check('fără localStorage: jocul pornește și butoanele merg', blockedUI.state === 'idle' && /^(APROAPE|A PIXEL AWAY)$/.test(blockedUI.line1) && blockedClick.after !== blockedClick.before, { blockedUI, blockedClick });
await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: blockedScript.identifier });

// 17f. PWA: manifest, iconițe, service worker (service worker cere HTTPS sau localhost)
const pwaPage = await evalJS(`(() => { const link = document.querySelector('link[rel=manifest]'); return { link: link && link.getAttribute('href') }; })()`);
const manRes = await fetch(new URL('manifest.json', REAL));
const man = manRes.ok ? await manRes.json() : null;
const swRes = await fetch(new URL('sw.js', REAL));
const swText = swRes.ok ? await swRes.text() : '';
check('PWA: manifest, iconițe și service worker', manRes.ok && !!man && man.name === 'Aproape!' && man.display === 'standalone' && man.icons.some(i => i.sizes === '192x192' && i.src === 'icon-192.png') && man.icons.some(i => i.sizes === '512x512' && i.src === 'icon-512.png') && pwaPage.link === 'manifest.json' && swRes.ok && swText.includes("addEventListener('fetch'"), { pwaPage, man, swOk: swRes.ok });
const idxRes = await fetch(new URL('index.html', REAL));
const idxText = idxRes.ok ? await idxRes.text() : '';
check('PWA: actualizare automată (sw fără cache vechi, pagina verifică versiunea)', swText.includes("cache: 'no-store'") && swText.includes("cache: 'reload'") && idxText.includes("updateViaCache: 'none'") && idxText.includes("addEventListener('controllerchange'") && idxText.includes("fetch('index.html', { method: 'HEAD'"), { swOk: swRes.ok, idxOk: idxRes.ok });

await send('Page.navigate', { url: PAGE });
await sleep(700);
s = await readUI();
const keep = await evalJS(`(() => { const t = window.__test; return { rec: t.dailyToday(), titles: t.getTitles().slice(), ls: localStorage.getItem('aproape_titles') }; })()`);
check('ziua: după reload, rezultatul zilei și titlurile rămân', s.dailyBtn === 'Ziua ✓' && s.shareHidden === false && s.colBtn === 'Colecția 1/10' && !!keep.rec && keep.rec.cleared === true && keep.titles.join(',') === '97' && keep.ls === '[97]', { s, keep });

// 17g. Al doilea audit: stocare stricată, nivelul 999, ziua la miezul nopții, Plictisit + Sare
await evalJS(`localStorage.setItem('aproape_level','1500'); localStorage.setItem('aproape_best_run','abc'); localStorage.setItem('aproape_best_near','-7'); localStorage.setItem('aproape_daily','{strictat');`);
await send('Page.navigate', { url: PAGE });
await sleep(700);
const corrupt = await readUI();
const corruptExtra = await evalJS(`(() => { const t = window.__test; return { unlocked: t.getUnlocked(), daily: t.dailyToday(), hits: t.levelDef(999).hits }; })()`);
check('stocare stricată: nivelul se oprește la 999, recordurile pornesc de la 0', corrupt.state === 'idle' && corrupt.levelLab.startsWith('Nivelul 999 · ') && corrupt.best === 'cel mai aproape · record 0 la rând' && corrupt.near === '—' && corrupt.progress === '0/' + corruptExtra.hits && corruptExtra.unlocked === 999 && corruptExtra.daily === null, { corrupt, corruptExtra });

const corruptRec = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startLevel(2);
  G.pos = (G.x0 + G.x1) / 2; t.stopAndJudge();
  const afterHit = { best: document.getElementById('best').textContent, ls: localStorage.getItem('aproape_best_run') };
  t.nextRound();
  G.pos = G.x0 - G.width * 0.05; t.stopAndJudge();
  const afterMiss = { near: document.getElementById('nearBest').textContent, ls: localStorage.getItem('aproape_best_near') };
  t.goIdle();
  return { afterHit, afterMiss };
})()`);
check('stocare stricată: recordurile se pot salva din nou', corruptRec.afterHit.best === 'cel mai aproape · record 1 la rând' && corruptRec.afterHit.ls === '1' && corruptRec.afterMiss.near === '95%' && corruptRec.afterMiss.ls === '95', corruptRec);

const maxed = await evalJS(`(() => {
  const t = window.__test, G = t.G, L = t.levelDef(999);
  t.startLevel(999);
  G.streak = L.hits - 1;
  const c = (G.x0 + G.x1) / 2;
  G.pos = c - (L.slide ? G.dir * t.CFG.slide : 0);
  if (L.double) G.pos2 = c - (L.slide ? G.dir2 * t.CFG.slide : 0);
  t.stopAndJudge();
  return { state: G.state, l1: document.querySelector('#msg .line1').textContent, l2: document.querySelector('#msg .line2').textContent, sub: document.getElementById('sub').textContent, unlocked: t.getUnlocked(), lvl: G.level };
})()`);
check('nivelul 999: după trecere apare „AI TERMINAT” și nu se deblochează 1000', maxed.state === 'winAll' && maxed.l1 === 'AI TERMINAT' && maxed.l2 === 'toate cele 999 de niveluri' && maxed.unlocked === 999 && maxed.lvl === 999, maxed);

await sleep(250);
await key('Space', ' ', 32);
await sleep(80);
const maxAgain = await readUI();
check('nivelul 999: Space reia nivelul 999', maxAgain.state === 'run' && maxAgain.level === 999 && maxAgain.progress === '0/' + corruptExtra.hits, maxAgain);

const midnightRec = await evalJS(`(() => {
  const t = window.__test, G = t.G;
  t.startDaily();
  const started = G.daily.key;
  G.daily.key = '2000-01-01';
  G.pos = G.x0 - G.width * 0.5; t.stopAndJudge();
  const rec = JSON.parse(localStorage.getItem('aproape_daily') || 'null');
  const out = { started, saved: rec && rec.date, today: !!t.dailyToday(), state: G.state };
  t.goIdle();
  return out;
})()`);
check('ziua: rezultatul se salvează pe ziua în care ai început nivelul', midnightRec.started !== '2000-01-01' && midnightRec.saved === '2000-01-01' && midnightRec.today === false, midnightRec);

const boredJump = await evalJS(`(async () => {
  const t = window.__test, G = t.G, CFG = t.CFG;
  t.startLevel(17); // Sare cu plictisit
  G.speed = 2.6; G.dir = 1; G.brake = 0; G.brakeT = 0;
  G.width = 0.10; G.cx = 0.50; G.amp = 0; G.moving = false; G.phase = 0;
  t.placeTarget();
  G.jumped = false;
  G.roundT = CFG.jumpAt - 0.001;
  G.pos = G.x1 - 0.002;
  const orig = Math.random; let calls = 0;
  Math.random = () => { calls++; return 0.5; };
  await new Promise(r => setTimeout(r, 50));
  Math.random = orig;
  t.goIdle();
  return { calls };
})()`);
check('plictisit + sare: ținta sare o singură dată în cadrul cu săritura', boredJump.calls === 2, boredJump);

// 18. Mobil: fără scroll orizontal, butoanele în ecran, capturi
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await evalJS(`localStorage.setItem('aproape_level','27')`);
await send('Page.navigate', { url: PAGE });
await sleep(700);
const cvSync = await evalJS(`(() => {
  const cv = document.getElementById('cv'), r = cv.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2);
  return { dpr, cssH: r.height, bw: cv.width, bh: cv.height, expW: Math.round(r.width * dpr), expH: Math.round(r.height * dpr), labH: document.getElementById('levelLab').getBoundingClientRect().height, lab: document.getElementById('levelLab').textContent };
})()`);
check('mobil: canvas-ul urmează HUD-ul care se împarte pe două rânduri', cvSync.bw === cvSync.expW && Math.abs(cvSync.bh - cvSync.expH) <= 1 && cvSync.labH > 20 && cvSync.cssH > 100, cvSync);
const mob = await evalJS(`(() => {
  const r = document.getElementById('bottom').getBoundingClientRect();
  const lv = document.getElementById('levels').getBoundingClientRect();
  return { sw: document.documentElement.scrollWidth, iw: window.innerWidth, bottom: r.bottom, ih: window.innerHeight, lvL: lv.left, lvR: lv.right };
})()`);
check('mobil: fără overflow orizontal', mob.sw <= mob.iw, mob);
check('mobil: butoanele sunt în ecran', mob.bottom <= mob.ih && mob.lvL >= 0 && mob.lvR <= mob.iw, mob);
await shot('07-mobile-idle');
await evalJS(`(() => { const t = window.__test, G = t.G; t.startLevel(3); t.CFG.pauseNear = 5; G.pos = G.x0 - G.width * 0.02; t.stopAndJudge(); })()`);
await sleep(100);
await shot('08-mobile-near');

// 18b. Telefon culcat: mesajul nu trebuie să acopere ținta, bara sau butoanele
const landOut = [];
for (const [size, lw, lh] of [['844x390', 844, 390], ['568x320', 568, 320]]) {
  await send('Emulation.setDeviceMetricsOverride', { width: lw, height: lh, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: PAGE });
  await sleep(700);
  const land = await evalJS(`(async () => {
    const t = window.__test, G = t.G;
    t.CFG.pauseNear = 5;
    t.startLevel(3);
    G.pos = G.x0 - G.width * 0.035; t.stopAndJudge();
    await new Promise(r => setTimeout(r, 60));
    const cv = document.getElementById('cv').getBoundingClientRect();
    const trackY = cv.top + cv.height / 2;
    const k = Math.max(0.55, Math.min(1, cv.height / 420));
    const arrowTop = trackY - 54 * k;
    const bottoms = (sel) => [...document.querySelectorAll(sel)].filter(e => e.textContent.trim()).map(e => e.getBoundingClientRect().bottom);
    const nearBottom = Math.max(...bottoms('#msg > div'));
    const levelsTop = document.getElementById('levels').getBoundingClientRect().top;
    t.goIdle();
    await new Promise(r => setTimeout(r, 60));
    const idleBottom = Math.max(...bottoms('#msg > div'));
    return { trackY, arrowTop, nearBottom, levelsTop, idleBottom, stateIdle: G.state };
  })()`);
  landOut.push({ size, ...land });
}
check('culcat (844×390 și 568×320): mesajul nu acoperă ținta, bara sau butoanele', landOut.every(l => l.stateIdle === 'idle' && l.nearBottom <= l.arrowTop - 2 && l.nearBottom <= l.levelsTop - 2 && l.idleBottom <= l.arrowTop - 2), landOut);

// 19. Pagina reală (fără cârlig): pornire cu Space, oprire cu Space
serveHook = false;
await send('Fetch.disable');
await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: REAL });
await sleep(700);
await evalJS('localStorage.setItem("aproape_level","1"); localStorage.setItem("aproape_lang","ro")');
await send('Page.navigate', { url: REAL });
await sleep(700);
const realIdle = await readUI();
check('pagina reală: titlu APROAPE/A PIXEL AWAY, fără cârlig', /^(APROAPE|A PIXEL AWAY)$/.test(realIdle.line1) && realIdle.state === null, realIdle);
await key('Space', ' ', 32);
await sleep(120);
const realRun = await readUI();
check('pagina reală: Space pornește', /oprești bara|stop the bar/i.test(realRun.sub), realRun);
await sleep(350);
await key('Space', ' ', 32);
await sleep(100);
const realStop = await readUI();
check('pagina reală: Space oprește și arată rezultat', /BUN!|RATARE|APROAPE!|GOOD!|MISS|ALMOST!/i.test(realStop.line1), realStop);

// 20. Hub: cardul Aproape există și duce la adresa Tailscale
if (HUB) {
  await send('Page.navigate', { url: HUB });
  await sleep(1800);
  const hubCard = await evalJS(`(() => {
    const cards = [...document.querySelectorAll('a')].filter(a => /aproape/i.test(a.textContent) || /aproape/i.test(a.getAttribute('href') || ''));
    return { count: cards.length, href: cards[0] ? cards[0].href : null };
  })()`);
  check('hub: cardul Aproape există', hubCard.count > 0, hubCard);
  check('hub: linkul duce la portul Tailscale 8459', /:8459\/?$/.test(hubCard.href || ''), hubCard);
  await shot('09-hub');
}

// 21. LocalStorage: pune la loc ce era la început
await send('Page.navigate', { url: REAL });
await sleep(700);
const restoredLS = await evalJS(`(() => {
  const d = ${JSON.stringify(savedLS)};
  localStorage.clear();
  for (const k of Object.keys(d)) localStorage.setItem(k, d[k]);
  return Object.fromEntries(Object.entries(localStorage));
})()`);
const normLS = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
check('localStorage: pus la loc la final', normLS(restoredLS) === normLS(savedLS), { restoredLS, savedLS });

// erori
check('fără erori JS', errors.length === 0, errors);

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.ok ? '' : '  ' + r.detail));
console.log('\n' + results.length + ' verificări, ' + failed.length + ' eșuate');
if (errors.length) console.log('Erori JS:', errors);

ws.close();
if (chromeProc) {
  chromeProc.kill();
  await Promise.race([new Promise((res) => chromeProc.once('close', res)), sleep(1500)]);
  if (chromeProc.exitCode === null && chromeProc.signalCode === null) { try { chromeProc.kill('SIGKILL'); } catch {} }
}
if (profileDir) {
  for (let i = 0; i < 20; i++) {
    try { rmSync(profileDir, { recursive: true, force: true }); break; } catch { await sleep(150); }
  }
}
if (!KEEP) rmSync(SHOTS, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
