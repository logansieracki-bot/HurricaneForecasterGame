// End-to-end checks of the Severe radar page (dist/severe.html, built by `npm run build`) in headless Chromium, from file:// like the other pages, with the network refused: the page opens in Draw with
// no storm recorded in it, its radar is empty until there is a run, and a run (a saved file of the fixtures, tests/fixtures/severe, opened as a user opens one) is scanned on the GPU (src/severe-gpuscan.js) and drawn
// on the GPU; the page has to play and scrub it, switch products, tilts, units, themes and panes, probe and measure, move the radar, save the run and open it again, keep it over a reload, and lay itself out on a phone.
// WebGL2 comes from SwiftShader (the sandbox's and CI's software renderer); what the GPU draws is compared pixel by pixel with the CPU reference of src/severe-gl.js. A GL driver's performance note (the software
// renderer's, about a read-back, on some versions of Chromium) is not the page's and is not counted as a warning of the page.
import { chromium } from 'playwright';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url))), FILE = process.env.SEVERE_HTML || join(ROOT, 'dist/severe.html');
if (!existsSync(FILE)) { console.error('dist/severe.html is missing: run `npm run build` first'); process.exit(2); }
let failed = 0, passed = 0; const failedNames = [], t0 = Date.now();
function check(name, cond) { if (cond) { passed++; console.log('ok   ' + name); } else { failed++; failedNames.push(name); console.log('FAIL ' + name); } }

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--allow-file-access-from-files'] });      // (the last flag lets a page opened from disk read the recorded storm beside it)
async function open(w, h, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: opts.scheme || 'dark' }), page = await ctx.newPage(), log = { errors: [], requests: [] };
  page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/GL Driver Message \(OpenGL, Performance/.test(m.text())) log.errors.push(m.type() + ': ' + m.text()); }); page.on('pageerror', (e) => log.errors.push('pageerror: ' + e));
  await ctx.route('**/*', (route) => { const u = route.request().url(); if (/^(file|blob|data):/.test(u)) route.continue(); else { log.requests.push(u); route.abort(); } });
  // (a context of its own starts with empty storage; a reload keeps what the page saved. An init script that cleared the storage "once per tab", told by the session storage, cleared it again whenever the
  //  session storage was dropped by a reload under load, and CI run 166 lost the light theme that way)
  if (opts.init) await page.addInitScript(opts.init);
  const t = Date.now(); await page.goto(pathToFileURL(FILE).href + (opts.hash || ''));
  await page.waitForFunction('window.SEVERE && (window.SEVERE.error || (window.SEVERE.ready === true && window.SEVERE.restored === true))', null, { timeout: 120000 });
  const idle = await page.evaluate('window.SEVERE.whenIdle()');
  return { page, ctx, log, ms: Date.now() - t, idle };
}
const ev = (p, f, a) => p.evaluate(f, a);
const FIX = (f) => join(ROOT, 'tests/fixtures/severe', f);
/* a run opened as a user opens one: the file picker of the Runs menu (the page's own <input type=file>) */
async function openRun(p, f) { await p.setInputFiles('#run-file', FIX(f)); await p.waitForFunction((n) => window.SEVERE.pack && /Opened|could not/.test(document.getElementById('toast').textContent), f, { timeout: 120000 }); await p.evaluate('window.SEVERE.whenIdle()'); }
const idle = (p) => p.evaluate('window.SEVERE.whenIdle()');
/* the stamp of the dock's edge: on show, with nothing over it, on the screen, and touching no colour bar, title chip, button or zoom control */
const stampProbe = () => { const st = document.getElementById('stamp'), r = st.getBoundingClientRect(), cs = getComputedStyle(st);
  const hit = [...document.querySelectorAll('.bar, .ptitle, #zoom, .top-tools, #back, #brand')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0 && !(b.right <= r.left || b.left >= r.right || b.bottom <= r.top || b.top >= r.bottom); }).map((e) => e.className || e.id);
  const pe = st.style.pointerEvents; st.style.pointerEvents = 'auto'; const onTop = [0.2, 0.5, 0.8].every((f) => document.elementFromPoint(r.left + r.width * f, r.top + r.height / 2) === st); st.style.pointerEvents = pe;      // (nothing lies over it)
  return { text: st.textContent, shown: cs.display !== 'none' && cs.visibility !== 'hidden' && +cs.opacity > 0.5 && r.width > 100 && r.height > 8 && onTop, w: Math.round(r.width), inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, hit }; };
const stormXY = (p, pane = 0) => p.evaluate((i) => { const S = SEVERE, pn = S.panes[i], tr = S.pack.track[S.S.frame], ll = S.pack.boxLatLon(S.pack.times[S.S.frame], tr[0], tr[1]), G = HFSevereGeo, [x, y] = G.toScreen(pn.map.view, G.mercX(ll.lon), G.mercY(ll.lat)), r = pn.top.getBoundingClientRect(); return { x: r.left + x, y: r.top + y, lat: ll.lat, lon: ll.lon }; }, pane);

/* 1. The page starts, from file://, with no request and no complaint, in Draw and with no storm; its radar is empty until a run is opened, which is scanned on the GPU */
const A = await open(1440, 900), pg = A.page;
check('the page starts from file:// in ' + (A.ms / 1000).toFixed(1) + ' s with no console error or warning and not one request outside file:, blob: and data:', !(await ev(pg, 'window.SEVERE.error')) && A.log.errors.length === 0 && A.log.requests.length === 0 && A.idle);
const st0 = await ev(pg, () => ({ mode: document.getElementById('app').dataset.mode, run: document.getElementById('app').dataset.run, pack: !!SEVERE.pack, editor: !document.getElementById('editor').hidden, data: Object.keys(SEVERE_DATA).sort().join(','), storms: !!document.getElementById('b-storms'), packs: [...document.scripts].some((s) => /severe-packs|wk82/.test(s.textContent.slice(0, 200000))) }));
check('it opens in Draw (' + st0.mode + ', the editor on show: ' + st0.editor + ') with no storm in it: no pack (' + st0.pack + '), nothing recorded in its data (' + st0.data + '), no Storms button', st0.mode === 'draw' && st0.editor && st0.run === 'none' && !st0.pack && st0.data === 'geo,pal' && !st0.storms);
await pg.click('#m-radar'); await pg.waitForTimeout(300);
const em = await ev(pg, () => { const e = document.getElementById('empty'), r = e.getBoundingClientRect(), vis = (id) => { const x = document.getElementById(id); return !!x && getComputedStyle(x).display !== 'none'; }; return { shown: !e.hidden && getComputedStyle(e).display !== 'none', text: e.innerText.replace(/\n+/g, ' '), inside: r.left >= 0 && r.right <= innerWidth, dock: vis('dock'), title: [...document.querySelectorAll('.ptitle, .bar')].some((x) => getComputedStyle(x).display !== 'none'), hash: location.hash }; });
check('the radar with no run says so ("' + em.text.slice(0, 80) + '…") with a way to Draw and a way to open a saved run, and shows no dock, title chip or colour bar (' + em.hash + ')', em.shown && em.inside && /No storm on the radar yet/i.test(em.text) && /Draw a day/.test(em.text) && /Open a saved run/.test(em.text) && !em.dock && !em.title && em.hash === '#radar');
await pg.click('#empty-draw'); const backDraw = await ev(pg, "document.getElementById('app').dataset.mode"); await pg.click('#m-radar');
await openRun(pg, 'wk82-1km-5min.hfp');
check('Draw a day goes back to Draw (' + backDraw + '); a run opened from a file (the Runs menu\'s picker) is on the radar (' + await ev(pg, "document.getElementById('app').dataset.run") + ', the card gone), scanned on the GPU (' + await ev(pg, 'SEVERE.scanner.mode()') + '), and the first sweep is the 0.5 degree reflectivity of the 4:00 PM frame (frame ' + await ev(pg, 'SEVERE.S.frame') + ')',
  backDraw === 'draw' && await ev(pg, "document.getElementById('app').dataset.run") === 'run' && await ev(pg, "document.getElementById('empty').hidden") === true && await ev(pg, 'SEVERE.scanner.mode()') === 'gpu' && await ev(pg, 'SEVERE.S.frame') === 12 && await ev(pg, 'SEVERE.panes[0].sweep.meta.elev') === 0.5 && await ev(pg, 'SEVERE.panes[0].product') === 'dbz' && await ev(pg, "document.getElementById('clk').textContent") === '4:00 PM');
check('the page is dark by default, wears its stamp, and links back to the menu\'s discipline screen', await ev(pg, 'document.documentElement.dataset.theme') === 'dark' && /HYPOTHETICAL/.test(await ev(pg, "document.getElementById('stamp').textContent")) && /Isobar Severe Simulator/.test(await ev(pg, "document.getElementById('stamp').textContent")) && await ev(pg, "document.getElementById('back').getAttribute('href')") === '../index.html#disc');

/* 2. The GPU draws what the CPU reference says */
const gpu = await ev(pg, () => {
  const p = SEVERE.panes[0], g = p.gl, sw = p.sweep, G = HFSevereGeo, lut = p.gl.lut, v = Object.assign({}, p.map.view), r = SEVERE.S.radar, w = p.glc.width, h = p.glc.height, dpr = w / v.w;
  g.ss = false; const view = { cx: v.cx, cy: v.cy, mpp: v.mpp, w: v.w, h: v.h }; g.draw(view, sw.radar); const px = g.read(), full = Object.assign({}, view, { w, h, mpp: v.mpp / dpr });
  const ref = HFSevereGL.reference(sw.meta, sw.dbz, lut, full, sw.radar, 1); let same = 0, drawn = 0, core = 0;
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) {
    const o = 4 * (y * w + x), og = 4 * ((h - 1 - y) * w + x), a = px[og + 3], ra = ref[o + 3]; if (a === 0 && ra === 0) continue; drawn++;
    const un = (c) => (a > 0 ? Math.min(255, Math.round(c * 255 / a)) : 0);
    if (Math.abs(a - ra) <= 3 && Math.abs(un(px[og]) - ref[o]) <= 3 && Math.abs(un(px[og + 1]) - ref[o + 1]) <= 3 && Math.abs(un(px[og + 2]) - ref[o + 2]) <= 3) same++;
  }
  g.ss = 'auto'; g.draw(view, sw.radar); return { drawn, same, w, h };
});
check('what the GPU draws is what the CPU reference draws: ' + gpu.same + ' of ' + gpu.drawn + ' sampled pixels of the ' + gpu.w + 'x' + gpu.h + ' sweep are the same colour (block edges aside)', gpu.drawn > 50000 && gpu.same / gpu.drawn > 0.975);
const core = await ev(pg, async () => { const p = SEVERE.panes[0], S = SEVERE; p.gl.draw(p.map.view, p.sweep.radar); const tr = S.pack.track[S.S.frame], ll = S.pack.boxLatLon(S.pack.times[S.S.frame], tr[0], tr[1]), G = HFSevereGeo, v = p.map.view, [x, y] = G.toScreen(v, G.mercX(ll.lon), G.mercY(ll.lat)), px = p.gl.read(), w = p.glc.width, h = p.glc.height, dpr = w / v.w;
  let best = 0; for (let dy = -40; dy <= 40; dy += 4) for (let dx = -40; dx <= 40; dx += 4) { const X = Math.round(x * dpr + dx), Y = h - 1 - Math.round(y * dpr + dy), o = 4 * (Y * w + X); best = Math.max(best, px[o] > 150 && px[o + 1] < 120 ? 1 : 0); } return best; });
check('the storm\'s core shows as the red and magenta of 50 dBZ and more on the map', core === 1);

/* 3. Products, tilts, units, colour bar */
await ev(pg, "SEVERE.setProduct(SEVERE.panes[0], 'vel')"); await idle(pg);
const bv = await ev(pg, () => { const p = SEVERE.panes[0]; return { name: document.getElementById('prod-nm').textContent, unit: p.barEl.querySelector('.bu').textContent, labels: [...p.barEl.querySelectorAll('.bt span')].map((s) => s.textContent).join(','), title: p.titleEl.textContent }; });
check('Base Velocity: the dock and the pane\'s chip say so, the colour bar reads in mph, -100 to 100 labelled, as the table (' + bv.labels + ')', bv.name === 'Base Velocity' && bv.unit === 'mph' && bv.labels === '-100,-80,-60,-40,-20,0,20,40,60,80,100' && /Base Velocity · 0\.5° · 4:00 PM/.test(bv.title));
await ev(pg, "SEVERE.setProduct(SEVERE.panes[0], 'sw')"); const sw1 = await ev(pg, () => document.querySelector('#panes .bar .bu').textContent); await ev(pg, "SEVERE.setProduct(SEVERE.panes[0], 'dbz')");
check('Spectrum Width reads in mph too (' + sw1 + '), and Base Reflectivity in dBZ again', sw1 === 'mph' && await ev(pg, "document.querySelector('#panes .bar .bu').textContent") === 'dBZ');
await ev(pg, "SEVERE.S.units = 'metric'; SEVERE.panes.forEach((p) => SEVERE.setProduct(p, 'vel'))"); const mu = await ev(pg, "document.querySelector('#panes .bar .bu').textContent + ' ' + [...document.querySelectorAll('#panes .bar .bt span')].map((s) => s.textContent).join(',')");
check('in metric units the velocity bar reads in m/s (' + mu + ')', /^m\/s /.test(mu) && /-50/.test(mu)); await ev(pg, "SEVERE.S.units = 'imperial'; SEVERE.panes.forEach((p) => SEVERE.setProduct(p, 'dbz'))");
await pg.click('#tilt-up'); await idle(pg);
check('the tilt stepper: + goes to 0.9 degrees, the next sweep is scanned at that elevation, - is disabled at 0.5', await ev(pg, "document.getElementById('tilt-v').textContent") === '0.9°' && await ev(pg, 'SEVERE.panes[0].sweep.meta.elev') === 0.9 && await ev(pg, "document.getElementById('tilt-dn').disabled") === false);
await pg.click('#tilt-dn'); await idle(pg);
check('and back: 0.5 degrees, the lower arrow disabled', await ev(pg, "document.getElementById('tilt-v').textContent") === '0.5°' && await ev(pg, "document.getElementById('tilt-dn').disabled") === true);

/* 4. Time: stepping, the interval chips, the slider, playing */
const f0 = await ev(pg, 'SEVERE.S.frame'); await pg.click('#t-next'); await idle(pg);
check('next frame: 4:05 PM, the slider moves on, the sweep is that frame\'s', await ev(pg, 'SEVERE.S.frame') === f0 + 1 && await ev(pg, "document.getElementById('clk').textContent") === '4:05 PM' && await ev(pg, 'SEVERE.panes[0].sweep.frame') === f0 + 1 && +(await ev(pg, "document.getElementById('slider').value")) > 650);
await pg.click('#t-prev'); await pg.click('#t-first'); await idle(pg);
check('first frame: 3:00 PM, no echo of the storm yet, last frame: 4:30 PM', await ev(pg, "document.getElementById('clk').textContent") === '3:00 PM' && await ev(pg, "document.getElementById('slider').value") === '0' && (await pg.click('#t-last'), await idle(pg), await ev(pg, "document.getElementById('clk').textContent")) === '4:30 PM');
const chips = await ev(pg, () => [...document.querySelectorAll('#int button')].map((b) => b.textContent + ':' + b.disabled + ':' + b.getAttribute('aria-pressed')).join(' '));
check('the frame interval chips: 1 and 3 minutes are off (this recording has a frame every 5), 5 is on (' + chips + ')', chips === '1:true:false 3:true:false 5:false:true 10:false:false');
await pg.click('#int button[data-i="10"]'); await pg.click('#t-first'); await pg.click('#t-next'); await idle(pg);
check('at 10 minutes between frames the next frame after 3:00 PM is 3:10 PM, and the slider has ten ticks', await ev(pg, "document.getElementById('clk').textContent") === '3:10 PM' && await ev(pg, "document.querySelectorAll('#ticks span').length") === 10);
await pg.click('#int button[data-i="5"]'); await ev(pg, 'SEVERE.setT(60)'); await idle(pg);
await ev(pg, 'SEVERE.S.speed = 4'); const fs = await ev(pg, 'SEVERE.S.frame'); await pg.click('#t-play'); await pg.waitForTimeout(5000); const fp = await ev(pg, 'SEVERE.S.frame');
check('playing at 20 game minutes a second moves the frames on and the button shows pause (frame ' + fs + ' to ' + fp + ')', fp !== fs && await ev(pg, "document.getElementById('ic-pause').hidden") === false);
await pg.click('#t-play'); const fq = await ev(pg, 'SEVERE.S.frame'); await pg.waitForTimeout(800);
check('pausing stops it', await ev(pg, 'SEVERE.S.frame') === fq && await ev(pg, "document.getElementById('ic-play').hidden") === false);
await ev(pg, 'SEVERE.setT(60)'); await idle(pg);
await pg.fill('#slider', '500'); await idle(pg);
check('dragging the slider to the middle shows the 3:45 PM frame (45 minutes of 90)', await ev(pg, "document.getElementById('clk').textContent") === '3:45 PM');
await ev(pg, 'SEVERE.setT(60)'); await idle(pg);
/* the slider follows a drag that wanders off its track, and the drag, a double click on the clock and a drag over the dock's text highlight nothing (an app, not a document: the user reported a slider that stopped working because the text beside it was selected) */
{
  const sb = await ev(pg, "(() => { const r = document.getElementById('slider').getBoundingClientRect(), c = document.getElementById('clk').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, cx: c.left + c.width / 2, cy: c.top + c.height / 2, cl: c.left }; })()"), y = sb.y + sb.h / 2;
  await ev(pg, 'SEVERE.setT(0)'); await idle(pg);
  await pg.mouse.move(sb.x + 9, y); await pg.mouse.down(); await pg.mouse.move(sb.x + sb.w * 0.5, y + 5, { steps: 6 }); await pg.mouse.move(sb.x + sb.w * 0.7, y + 80, { steps: 8 }); await pg.mouse.move(sb.x + sb.w * 0.9, y - 140, { steps: 8 });
  const during = await ev(pg, "+document.getElementById('slider').value"); await pg.mouse.up();
  const v = await ev(pg, "+document.getElementById('slider').value"), sel1 = await ev(pg, 'String(getSelection())');
  await pg.mouse.dblclick(sb.cx, sb.cy); const sel2 = await ev(pg, 'String(getSelection())');
  await pg.mouse.move(sb.cl - 120, sb.cy); await pg.mouse.down(); await pg.mouse.move(sb.cl + 80, sb.cy + 2, { steps: 8 }); await pg.mouse.up(); const sel3 = await ev(pg, 'String(getSelection())');
  const css = await ev(pg, "(() => { const i = document.createElement('input'); i.type = 'text'; document.body.appendChild(i); const u = getComputedStyle(i).userSelect; i.remove(); return { body: getComputedStyle(document.body).userSelect, input: u, slider: getComputedStyle(document.getElementById('slider')).touchAction, h: Math.round(document.getElementById('slider').getBoundingClientRect().height) }; })()");
  check('a drag on the slider that leaves its track still moves it (' + during + ' while dragging, ' + v + ' of 1000 after), and nothing on the page is highlighted by it, by a double click on the clock or by a drag over the dock (selected: "' + sel1 + '", "' + sel2 + '", "' + sel3 + '"); the page does not allow selecting text (' + css.body + ') except in a field that is typed into (' + css.input + '), the slider is as high as its row (' + css.h + ' px) and takes no touch gestures (' + css.slider + ')',
    during >= 800 && v >= 800 && sel1 === '' && sel2 === '' && sel3 === '' && css.body === 'none' && css.input === 'text' && css.h >= 24 && css.slider === 'none');
  await ev(pg, 'SEVERE.setT(60)'); await idle(pg);
}

/* 5. The keyboard */
await pg.keyboard.press('ArrowRight'); await idle(pg); const kf = await ev(pg, 'SEVERE.S.frame'); await pg.keyboard.press('ArrowLeft'); await idle(pg); await pg.keyboard.press('ArrowUp'); await idle(pg);
check('the arrow keys step the frame (right: ' + kf + ', left: ' + await ev(pg, 'SEVERE.S.frame') + ') and the tilt (up: ' + await ev(pg, "document.getElementById('tilt-v').textContent") + ')', kf === 13 && await ev(pg, 'SEVERE.S.frame') === 12 && await ev(pg, "document.getElementById('tilt-v').textContent") === '0.9°');
await pg.keyboard.press('ArrowDown'); await pg.keyboard.press('2'); await pg.keyboard.press(' '); await pg.waitForTimeout(150); const pl = await ev(pg, 'SEVERE.S.playing'); await pg.keyboard.press(' ');
check('2 is velocity and space plays and pauses', await ev(pg, 'SEVERE.panes[0].product') === 'vel' && pl === true && await ev(pg, 'SEVERE.S.playing') === false); await pg.keyboard.press('1'); await idle(pg);

/* 6. Probe and measure */
await pg.click('#b-probe'); const sp = await stormXY(pg); await pg.mouse.click(sp.x - 10, sp.y + 8); await pg.waitForTimeout(300);
const pr = await ev(pg, () => ({ text: document.getElementById('pop').innerText.replace(/\n+/g, ' | '), p: SEVERE.S.probe }));
const exp = await ev(pg, () => { const p = SEVERE.panes[0], sw = p.sweep, G = HFSevereGeo, ll = SEVERE.S.probe, R0 = SEVERE.S.radar, loc = G.local(R0.lat, R0.lon, ll.lat, ll.lon), m = sw.meta, slant = Math.hypot(loc.x, loc.y) / Math.cos(m.elev * Math.PI / 180), gi = Math.floor((slant - (m.r0 - m.gate / 2)) / m.gate), az = (Math.atan2(loc.x, loc.y) * 180 / Math.PI + 360) % 360, ai = Math.min(m.nRad - 1, Math.floor(az / m.dAz)); return { v: sw.dbz[ai * m.nGates + gi] / 2, km: Math.hypot(loc.x, loc.y) / 1609.344 }; });
check('the probe reads the gate under the finger: ' + exp.v.toFixed(1) + ' dBZ at ' + exp.km.toFixed(1) + ' mi (the popover: "' + pr.text.slice(0, 120) + '")', pr.text.includes(exp.v.toFixed(1)) && pr.text.includes(exp.km.toFixed(1) + ' mi') && /Bearing/.test(pr.text) && /Beam height/.test(pr.text) && /THE MODEL, AT THE BEAM/i.test(pr.text) && /Vertical wind/.test(pr.text) && /Near/.test(pr.text));
await pg.keyboard.press('Escape'); await pg.keyboard.press('Escape'); check('Escape closes the readout and, pressed again, puts the probe away', await ev(pg, "document.getElementById('b-probe').getAttribute('aria-pressed')") === 'false' && await ev(pg, "document.getElementById('pop').hidden") === true && await ev(pg, 'SEVERE.S.probe') === null);
await pg.click('#b-measure'); await pg.mouse.click(600, 400); await pg.mouse.click(760, 330); const m2 = await ev(pg, 'SEVERE.S.measure.length'); await pg.mouse.click(500, 300); const m3 = await ev(pg, 'SEVERE.S.measure.length');
const md = await ev(pg, () => { const a = SEVERE.S.measure; return a.length ? a[0].lat : null; });
check('the measuring tool takes two points and starts again on the third (' + m2 + ' then ' + m3 + ')', m2 === 2 && m3 === 1 && md !== null); await pg.keyboard.press('Escape');

/* 7. Moving the radar and choosing another */
const before = await ev(pg, () => ({ lat: SEVERE.S.radar.lat, lon: SEVERE.S.radar.lon })), pill = await ev(pg, () => { const p = SEVERE.panes[0], G = HFSevereGeo, r = SEVERE.S.radar, [x, y] = G.toScreen(p.map.view, G.mercX(r.lon), G.mercY(r.lat)), b = p.top.getBoundingClientRect(); return { x: b.left + x, y: b.top + y }; });
await pg.mouse.move(pill.x, pill.y); await pg.mouse.down(); const during = []; for (let i = 1; i <= 8; i++) { await pg.mouse.move(pill.x + 20 * i, pill.y + 6 * i); await pg.waitForTimeout(120); during.push(await ev(pg, () => { const sw = SEVERE.panes[0].sweep; return sw ? { n: sw.meta.nRad, quick: sw.quick, lat: sw.radar.lat } : null; })); }
const mid = await ev(pg, 'SEVERE.S.dragging'); await pg.mouse.up(); await idle(pg); const moved = during.filter((d) => d && d.lat !== during[0].lat).length;
const aft = await ev(pg, () => { const p = SEVERE.panes[0], G = HFSevereGeo, r = SEVERE.S.radar, [x, y] = G.toScreen(p.map.view, G.mercX(r.lon), G.mercY(r.lat)), b = p.top.getBoundingClientRect(); return { custom: r.custom, id: r.id, x: b.left + x, y: b.top + y, key: p.key, sr: p.sweep.radar, nRad: p.sweep.meta.nRad, lat: r.lat, lon: r.lon, quick: p.sweep.quick }; });
check('dragging the radar\'s pill moves the radar to where it is dropped (within 2 px of ' + (pill.x + 160) + ', ' + (pill.y + 48) + ': ' + aft.x.toFixed(1) + ', ' + aft.y.toFixed(1) + '), the sweep follows it while it moves at full resolution on the GPU (' + moved + ' new sweeps of ' + during.length + ' looks, ' + during.filter((d) => d && d.n === 720 && d.quick === false).length + ' of them of 720 radials), and the sweep is centred on the new place',
  mid === true && aft.custom === true && aft.id === null && Math.abs(aft.x - (pill.x + 160)) < 2 && Math.abs(aft.y - (pill.y + 48)) < 2 && aft.nRad === 720 && aft.quick === false && Math.abs(aft.sr.lat - aft.lat) < 1e-9 && Math.abs(aft.sr.lon - aft.lon) < 1e-9 && (aft.lat !== before.lat) && moved >= 2 && during.every((d) => !d || (d.n === 720 && d.quick === false)));
await pg.click('#site'); await pg.waitForTimeout(150); const rows = await ev(pg, "[...document.querySelectorAll('#pop .row')].map((r) => r.textContent).slice(0, 4).join(' | ')");
await pg.click('#pop .row[data-id="s:KTLX"]'); await idle(pg);
const kt = await ev(pg, () => ({ id: SEVERE.S.radar.id, name: document.getElementById('site-nm').textContent, sid: document.getElementById('site-id').textContent, sr: SEVERE.panes[0].sweep.radar, s: SEVERE.siteInfo(SEVERE.geo.points.site.names.indexOf('KTLX')), custom: SEVERE.S.radar.custom }));
check('the site list names the radars near the map (' + rows.slice(0, 90) + '), and picking KTLX puts the radar there: the dock says KTLX, Oklahoma City, OK and the sweep is scanned from its position', kt.id === 'KTLX' && kt.sid === 'KTLX' && kt.name === 'Oklahoma City, OK' && kt.custom === false && Math.abs(kt.sr.lat - kt.s.lat) < 1e-9 && /KVNX|KICT|KDDC|KTLX/.test(rows));
await ev(pg, "SEVERE.setRadar({ id: 'KVNX', custom: false, name: 'Enid, OK', lat: SEVERE.siteInfo(SEVERE.geo.points.site.names.indexOf('KVNX')).lat, lon: SEVERE.siteInfo(SEVERE.geo.points.site.names.indexOf('KVNX')).lon })"); await idle(pg);

/* 8. Two panes, linked */
await pg.click('#b-panes'); await pg.waitForTimeout(400); await idle(pg);
const two = await ev(pg, () => { const a = SEVERE.panes[0], b = SEVERE.panes[1]; a.map.setView({ cx: a.map.view.cx + 20000, cy: a.map.view.cy - 15000, mpp: a.map.view.mpp * 0.8 }); return { n: document.querySelectorAll('.pane').length, cls: document.getElementById('panes').className, same: Math.abs(a.map.view.cx - b.map.view.cx) < 1e-6 && Math.abs(a.map.view.mpp - b.map.view.mpp) < 1e-9, t: [...document.querySelectorAll('.ptitle')].map((t) => t.textContent).join(' || '), w: [...document.querySelectorAll('.pane')].map((p) => Math.round(p.getBoundingClientRect().width)) }; });
check('two panes side by side, reflectivity and velocity, with the view linked (' + two.t.slice(0, 110) + ')', two.n === 2 && two.cls === 'two' && two.same && /Base Reflectivity/.test(two.t) && /Base Velocity/.test(two.t) && Math.abs(two.w[0] - two.w[1]) <= 2);
await idle(pg); const px2 = await ev(pg, () => SEVERE.panes.map((p) => { p.gl.draw(p.map.view, p.sweep.radar); const g = p.gl.read(); let n = 0; for (let i = 3; i < g.length; i += 64) if (g[i] > 0) n++; return n; }));
check('both panes have a picture of their own on the GPU (' + px2.join(' and ') + ' sampled pixels drawn)', px2[0] > 2000 && px2[1] > 2000);
const sp2 = await ev(pg, stampProbe);
check('with two panes the stamp ("' + sp2.text + '") is on show, on the screen, and touches no colour bar, title chip or button' + (sp2.hit.length ? ' (it touches ' + sp2.hit.join(', ') + ')' : ''), sp2.shown && sp2.inside && sp2.hit.length === 0 && /HYPOTHETICAL/.test(sp2.text) && /Isobar Severe Simulator/.test(sp2.text));
await pg.click('#b-panes'); await pg.waitForTimeout(300);
check('and back to one pane', await ev(pg, "document.querySelectorAll('.pane').length") === 1);

/* 9. Themes, layers, settings, memory */
await pg.click('#b-theme'); await idle(pg); await pg.waitForTimeout(200);
const lt = await ev(pg, () => { const c = SEVERE.panes[0].base.getContext('2d'), d = c.getImageData(4, 4, 1, 1).data; return { theme: document.documentElement.dataset.theme, lum: 0.3 * d[0] + 0.6 * d[1] + 0.1 * d[2], bg: getComputedStyle(document.body).backgroundColor, saved: localStorage.getItem('hf-severe-v1') }; });
check('the light theme: the map turns light (luminance ' + lt.lum.toFixed(0) + '), the page ' + lt.bg + ', and the choice is kept in localStorage', lt.theme === 'light' && lt.lum > 150 && /^rgb\((2\d\d|1[89]\d)/.test(lt.bg) && /"theme":"light"/.test(lt.saved));
await pg.reload(); await pg.waitForFunction('window.SEVERE && window.SEVERE.ready === true && window.SEVERE.restored === true', null, { timeout: 120000 }); await idle(pg);
const rl = await ev(pg, () => ({ n: SEVERE.pack && SEVERE.pack.n, name: SEVERE.pack && SEVERE.pack.name, mode: document.getElementById('app').dataset.mode, sweep: !!SEVERE.panes[0].sweep }));
check('after a reload it is still light, and the run is back on the radar from this browser\'s storage (' + rl.n + ' frames, on show: ' + rl.mode + ', a sweep: ' + rl.sweep + ')', await ev(pg, 'document.documentElement.dataset.theme') === 'light' && rl.n === 19 && rl.mode === 'radar' && rl.sweep);
await pg.keyboard.press('t'); await idle(pg);
await pg.click('#b-layers'); await pg.click('#pop .row[data-id="road"]'); const roadOff = await ev(pg, 'SEVERE.S.layers.road'); await pg.keyboard.press('Escape'); await pg.click('#b-settings'); await pg.click('#pop [data-seg="units"] button[data-v="metric"]'); await pg.keyboard.press('Escape');
check('the layers list turns the roads off, the settings list turns the units to km and m/s, and t brings the dark theme back', roadOff === false && await ev(pg, 'SEVERE.S.units') === 'metric' && await ev(pg, 'document.documentElement.dataset.theme') === 'dark' && /"units":"metric"/.test(await ev(pg, "localStorage.getItem('hf-severe-v1')")));
await ev(pg, "SEVERE.S.units = 'imperial'");
await A.ctx.close();

/* 10. A damaged memory does not stop it; a phone; a big screen */
const B = await open(1280, 800, { init: () => { try { localStorage.setItem('hf-severe-v1', '{not json'); } catch (e) { /* none */ } } });
check('a damaged localStorage entry is ignored: the page still starts, dark, with no error', !(await ev(B.page, 'window.SEVERE.error')) && B.log.errors.length === 0 && await ev(B.page, 'document.documentElement.dataset.theme') === 'dark'); await B.ctx.close();
const C = await open(390, 844, { hash: '#radar' }); await openRun(C.page, 'wk82-1km-5min.hfp'); await ev(C.page, 'SEVERE.setPaneCount(2)'); await C.page.waitForTimeout(500); await idle(C.page);
const sph = await ev(C.page, stampProbe);
const ph = await ev(C.page, () => { const d = document.getElementById('dock').getBoundingClientRect(), ps = [...document.querySelectorAll('.pane')].map((p) => p.getBoundingClientRect()); return { sw: document.documentElement.scrollWidth, iw: innerWidth, dl: d.left, dr: d.right, dt: d.top, db: d.bottom, ih: innerHeight, pb: Math.max(...ps.map((p) => p.bottom)), ph: ps.map((p) => Math.round(p.height)), n: ps.length }; });
check('on a phone (390 x 844) nothing scrolls sideways, the dock lies inside the screen (' + Math.round(ph.dl) + ' to ' + Math.round(ph.dr) + ' of ' + ph.iw + '), the two panes are stacked above it (heights ' + ph.ph.join(' and ') + ') and do not run under it, and the stamp is still there (' + sph.w + ' px wide, ' + (sph.hit.length ? 'touching ' + sph.hit.join(', ') : 'clear of everything') + ')',
  ph.sw <= ph.iw && ph.dl >= -1 && ph.dr <= ph.iw + 1 && ph.db <= ph.ih + 1 && ph.n === 2 && ph.pb <= ph.dt + 20 && ph.ph[0] > 150 && ph.ph[1] > 150 && C.log.errors.length === 0 && sph.shown && sph.inside && sph.hit.length === 0);
await C.page.screenshot({ path: process.env.SEVERE_SHOT ? process.env.SEVERE_SHOT + '-phone.png' : '/dev/null' }).catch(() => {}); await C.ctx.close();
const D = await open(1920, 1080, { hash: '#radar' }); await openRun(D.page, 'wk82-1km-5min.hfp'); const big = await ev(D.page, () => ({ dw: document.getElementById('dock').getBoundingClientRect().width, p: SEVERE.panes[0].sweep !== null })); check('a 1920 x 1080 screen: the dock stays at most 1260 px wide and the sweep is up (' + Math.round(big.dw) + ' px)', big.dw <= 1262 && big.p && D.log.errors.length === 0);
await D.page.screenshot({ path: process.env.SEVERE_SHOT ? process.env.SEVERE_SHOT + '-desktop.png' : '/dev/null' }).catch(() => {}); await D.ctx.close();

/* 11. Runs: the Runs menu, a run saved to a file (a download whose header carries the stamp) and the same bytes again, a file that is not a run, a run with a nest of 100 m and the couplet that the nest gives the radar */
const H = await open(1440, 900, { hash: '#radar' }), hp = H.page;
await hp.click('#b-runs'); const r0 = await ev(hp, "[...document.querySelectorAll('#pop .row')].map((r) => r.dataset.id).join(',')"); await hp.keyboard.press('Escape');
await openRun(hp, 'wk82-100m-nest.hfp');
await hp.click('#b-runs'); const r1 = await ev(hp, () => ({ ids: [...document.querySelectorAll('#pop .row')].map((r) => r.dataset.id).join(','), text: document.getElementById('pop').innerText.replace(/\n+/g, ' ') }));
check('the Runs menu offers to open a saved run when there is none on show (' + r0 + ') and to save the one on show as well when there is one (' + r1.ids + ': "' + r1.text.slice(0, 110) + '")', r0 === 'open' && r1.ids === 'save,open' && /Save this run/.test(r1.text) && /15 frames over 14 minutes/.test(r1.text));
const [dl] = await Promise.all([hp.waitForEvent('download', { timeout: 60000 }), hp.click('#pop .row[data-id="save"]')]);
const dlPath = await dl.path(), dlBytes = dlPath ? readFileSync(dlPath) : Buffer.alloc(0), dlName = dl.suggestedFilename();
const rt = await ev(hp, async (b64) => { const u = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), Q = HFSeverePack.fromBody(await HFSeverePack.gunzip(u)), P = SEVERE.pack; let same = Q.n === P.n; for (let i = 0; i < P.n && same; i++) { const a = P.frameBytes(i), b = Q.frameBytes(i); same = a.length === b.length && a.every((x, k) => x === b[k]); } return { same, n: Q.n, stamp: Q.h.stamp, magic: String.fromCharCode(...u.subarray(0, 4)), nests: (Q.h.nests || []).length, scen: JSON.stringify(Q.scenario) === JSON.stringify(P.scenario) }; }, dlBytes.toString('base64'));
check('Save this run downloads it (' + dlName + ', ' + (dlBytes.length / 1e6).toFixed(1) + ' MB, ' + rt.magic + '): the same ' + rt.n + ' frames byte for byte with their nest and their place on the map, and its header carries the stamp ("' + rt.stamp + '")', /^isobar-severe-hypothetical-.+\.hfp$/.test(dlName) && rt.same && rt.n === 15 && rt.magic === 'HFP2' && rt.nests === 1 && rt.scen && rt.stamp === 'HYPOTHETICAL from Isobar Severe Simulator');
await hp.setInputFiles('#run-file', { name: 'not-a-run.hfp', mimeType: 'application/octet-stream', buffer: Buffer.from('this is not a storm, only some words') });
await hp.waitForFunction(() => /could not be opened/.test(document.getElementById('toast').textContent), null, { timeout: 20000 });
check('a file that is not a run is refused with a word ("' + (await ev(hp, "document.getElementById('toast').textContent")).slice(0, 80) + '") and the run on show stays (' + await ev(hp, 'SEVERE.pack.n') + ' frames)', await ev(hp, 'SEVERE.pack.n') === 15 && !(await ev(hp, 'SEVERE.error')));
await ev(hp, 'SEVERE.setPaneCount(2)'); await idle(hp);
const sn = await ev(hp, () => { const P = SEVERE.pack, v = P.volume(SEVERE.S.frame); return { n: P.n, t0: P.times[0], t1: P.times[P.n - 1], nests: v.nests.length, dx: v.nests[0].vol.dx, nx: P.nx, ny: P.ny, products: SEVERE.panes.map((q) => q.product + '/' + q.tilt), interval: SEVERE.S.interval, clock: document.getElementById('clk').textContent, name: P.name, ticks: document.querySelectorAll('#ticks span').length }; });
check('the run with a 100 m nest is shown: ' + sn.n + ' frames from minute ' + sn.t0 + ' to ' + sn.t1 + ' with a nest of ' + sn.dx + ' m in each, in a box of ' + sn.nx + ' x ' + sn.ny + ' cells, open at ' + sn.clock + ' (its first frame), played a frame every ' + sn.interval + ' minute (its finest) with ' + sn.ticks + ' ticks, in two panes (' + sn.products.join(', ') + ')',
  sn.n === 15 && sn.t0 === 71 && sn.t1 === 85 && sn.nests === 1 && sn.dx === 100 && sn.clock === '4:11 PM' && sn.products.join() === 'dbz/0,vel/0' && sn.interval === 1 && sn.ticks === 15 && /100 m nest/.test(sn.name));
const stGpu = await ev(hp, () => SEVERE.panes.map((p) => { p.gl.draw(p.map.view, p.sweep.radar); const g = p.gl.read(); let n = 0; for (let i = 3; i < g.length; i += 64) if (g[i] > 0) n++; return n; }));
check('both panes draw the storm on the GPU (' + stGpu.join(' and ') + ' sampled pixels)', stGpu[0] > 2000 && stGpu[1] > 2000);
const shear = async (frame) => { await ev(hp, (f) => { SEVERE.setPlaying(false); SEVERE.setT(SEVERE.pack.times[f]); }, frame); await hp.waitForFunction((f) => SEVERE.panes.every((p) => p.sweep && p.sweep.frame === f), frame, { timeout: 60000 }); await idle(hp);
  return ev(hp, () => { const sw = SEVERE.panes[1].sweep, m = sw.meta, v = sw.vel; let mx = 0; for (let a = 0; a < m.nRad; a++) for (let g = 0; g < m.nGates; g++) { const x = v[a * m.nGates + g], y = v[((a + 1) % m.nRad) * m.nGates + g]; if (x === -32768 || y === -32768) continue; mx = Math.max(mx, Math.abs(x - y) / 2); } return mx; }); };
const sh0 = await shear(0), sh8 = await shear(8);
const sh8box = await ev(hp, () => { const P = SEVERE.pack, f = SEVERE.S.frame, vol = P.volume(f); delete vol.nests; const r = SEVERE.S.radar, rb = P.radarBox(P.times[f], r.lat, r.lon);
  const sw = HFSevereRadar.scan(vol, { x: rb.x, y: rb.y, elev: 0.5, dAz: 0.5, gate: 250, nGates: 920, r0: 2125, seed: 1 + f * 131, clutter: { ground: 1, clearAir: 1 }, velocity: { nyquist: 28, dealias: false, noise: 1 } });
  let mx = 0; for (let a = 0; a < sw.nRad; a++) for (let g = 0; g < sw.nGates; g++) { const x = sw.vel[a * sw.nGates + g], y = sw.vel[((a + 1) % sw.nRad) * sw.nGates + g]; if (!(x > -1e5) || !(y > -1e5)) continue; mx = Math.max(mx, Math.abs(x - y)); } return mx; });      // (the operator's own sweep: m/s, NaN for none)
check('the radar sees the nest: at the run\'s first frame the largest velocity step between neighbouring radials is ' + sh0.toFixed(1) + ' m/s, at 4:19 PM it is ' + sh8.toFixed(1) + ' (a couplet, folded at the Nyquist velocity of 28 m/s) and the same frame scanned without its nest, the 500 m box alone, gives ' + sh8box.toFixed(1), sh0 < 35 && sh8 >= 40 && sh8box < 30);
/* 12. A Fine run of the outbreak day (a box of 1 km steered on the storm's rotating updraft with a nest of 500 m on it, a frame a minute from minute 62 to 96), opened from its file; the clear air; the Workers when the GPU cannot scan */
await openRun(hp, 'outbreak-500m.hfp');
const ob = await ev(hp, () => { const P = SEVERE.pack; return { n: P.n, t0: P.times[0], t1: P.times[P.n - 1], dx: P.dx, nx: P.nx, ny: P.ny, nz: P.nz, nests: P.nests.length, products: SEVERE.panes.map((q) => q.product + '/' + q.tilt), interval: SEVERE.S.interval, clock: document.getElementById('clk').textContent, name: P.name, ticks: document.querySelectorAll('#ticks span').length, radar: SEVERE.S.radar.id }; });
check('the outbreak day\'s run is shown: ' + ob.n + ' frames from minute ' + ob.t0 + ' to ' + ob.t1 + ' of cells of ' + ob.dx + ' m in a box of ' + ob.nx + ' x ' + ob.ny + ' x ' + ob.nz + ' with ' + ob.nests + ' nest, open at ' + ob.clock + ' in two panes (' + ob.products.join(', ') + '), a frame every minute, ' + ob.ticks + ' ticks, the radar ' + ob.radar,
  ob.n === 35 && ob.t0 === 62 && ob.t1 === 96 && ob.dx === 1000 && ob.nests === 1 && ob.clock === '4:02 PM' && ob.products.join() === 'dbz/0,vel/0' && ob.interval === 1 && ob.ticks === 35 && /outbreak/i.test(ob.name));
const obGpu = await ev(hp, () => SEVERE.panes.map((p) => { p.gl.draw(p.map.view, p.sweep.radar); const g = p.gl.read(); let n = 0; for (let i = 3; i < g.length; i += 64) if (g[i] > 0) n++; return n; }));
check('both panes draw the storm on the GPU (' + obGpu.join(' and ') + ' sampled pixels)', obGpu[0] > 2000 && obGpu[1] > 2000);
const clearOf = await ev(hp, () => { const r = SEVERE.S.radar, on = SEVERE.optsOf(SEVERE.S.frame, 0, r, false).clutter, was = SEVERE.S.clutter; SEVERE.S.clutter = false; const off = SEVERE.optsOf(SEVERE.S.frame, 0, r, false).clutter; SEVERE.S.clutter = was; return { on, off, k: SEVERE.CLEAR_AIR }; });
check('the radar asks for the clear air of a dull day, 0.4 of the operator\'s own return (4 dB under it: ' + JSON.stringify(clearOf.on) + '), and for none when it is hidden (' + JSON.stringify(clearOf.off) + ')', clearOf.k === 0.4 && clearOf.on.clearAir === 0.4 && clearOf.on.ground === 1 && clearOf.off.clearAir === 0 && clearOf.off.ground === 0);
const unf = await ev(hp, () => { const o = SEVERE.optsOf(SEVERE.S.frame, 0, SEVERE.S.radar, false), was = SEVERE.S.dealias; SEVERE.S.dealias = true; const u = SEVERE.optsOf(SEVERE.S.frame, 0, SEVERE.S.radar, false); SEVERE.S.dealias = was; return { folded: JSON.stringify(o.velocity), unfolded: JSON.stringify(u.velocity) }; });
check('the Unfolded setting reaches the operator (folded: ' + unf.folded + ', unfolded: ' + unf.unfolded + ')', unf.folded === '{"dealias":false}' && unf.unfolded === '{"dealias":true}');
const gk = await ev(hp, () => { const p = SEVERE.panes[0]; return { key: p.sweep.key, dbz: Array.from(p.sweep.dbz) }; });
await ev(hp, async () => { SEVERE.S.noGpu = true; await SEVERE.setPack(SEVERE.pack, { id: 'run', t: SEVERE.S.t }); }); await hp.waitForFunction(() => SEVERE.panes.every((p) => p.sweep), null, { timeout: 120000 }); await idle(hp);
const wk = await ev(hp, (k) => { const p = SEVERE.panes[0], sw = p.sweep; let same = 0; for (let i = 0; i < sw.dbz.length; i++) if (sw.dbz[i] === k.dbz[i]) same++; return { mode: SEVERE.scanner.mode(), key: sw.key, same: same / sw.dbz.length }; }, gk);
check('where the GPU cannot scan the radar scans in Workers (' + wk.mode + '), and the same sweep comes out (' + (wk.same * 100).toFixed(2) + ' % of the gates the same as the GPU\'s)', /^workers:[1-3]$/.test(wk.mode) && wk.key === gk.key && wk.same >= 0.99);
/* 13. A run that is still being made (the Lab's, as the editor hands it over): a pack that grows frame by frame, the slider that is the whole run with its loaded part lit, the radar that goes on to each new frame while it is on the newest,
       the interval that follows the frames, a line that says how far the model is and a Stop. Made from the recorded 1 km storm's own frames, so that it is deterministic and quick. */
const LV = await open(1280, 800, { hash: '#radar' }), lp = LV.page;
await ev(lp, async (b64) => {
  const src = HFSeverePack.fromBody(await HFSeverePack.gunzip(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))), lv = HFSeverePack.live(Object.assign({}, src.h, { name: 'A run', scenario: src.scenario })), t = { stops: 0 };
  window.LVT = { src, lv, t, add: (i, tm) => lv.append({ t: tm === undefined ? src.times[i] : tm, track: src.track[i], drift: [0, 0], fn: [] }, src.frameBytes(i).slice()) };
}, readFileSync(FIX('wk82-1km-5min.hfp')).toString('base64'));
await ev(lp, async () => { LVT.add(0); await SEVERE.live.begin(LVT.lv, { of: 90, stop: () => { LVT.t.stops++; } }); });
await idle(lp);
const lvs = () => ev(lp, () => { const S = SEVERE, sl = document.getElementById('slider'), f = S.frames(), last = f[f.length - 1]; return { n: S.pack.n, live: S.pack.live === true, storm: S.S.storm, frame: S.S.frame, last, t: S.S.t, follow: S.S.follow, range: S.tRange(), l: parseFloat(sl.style.getPropertyValue('--l')), p: parseFloat(sl.style.getPropertyValue('--p')), value: +sl.value, ticks: document.querySelectorAll('#ticks span').length, pill: !document.getElementById('live').hidden, text: document.getElementById('live-t').textContent, stop: document.getElementById('live-stop').textContent, stopOff: document.getElementById('live-stop').disabled, interval: S.S.interval, chips: [...document.querySelectorAll('#int button')].map((b) => b.disabled ? 0 : 1).join(''), stops: LVT.t.stops, sweep: !!S.panes[0].sweep, sub: document.getElementById('clk-sub').textContent, clk: document.getElementById('clk').textContent }; });
const l0 = await lvs();
check('a run opens with its first frame: the page has a pack that is still being made (' + l0.live + ', ' + l0.n + ' frame), the slider is the whole run (' + JSON.stringify(l0.range) + ') with one tick and nothing loaded beyond it (' + l0.ticks + ', ' + l0.l.toFixed(1) + ' %), a line says how far the model is ("' + l0.text + '") with a Stop (' + l0.stop + '), and the storm is the run (' + l0.storm + ')',
  l0.live && l0.n === 1 && l0.range[0] === 0 && l0.range[1] === 90 && l0.ticks === 1 && l0.l === 0 && l0.p === 0 && l0.pill && l0.text === 'The model is running: 0 of 90 minutes made' && l0.stop === 'Stop' && !l0.stopOff && l0.storm === 'run' && l0.follow === true);
await ev(lp, () => { for (const i of [1, 2, 3]) { LVT.add(i); SEVERE.live.frame(); } }); await idle(lp); const l1 = await lvs();
check('the frames that come are added to it: ' + l1.n + ' frames and ticks, the track lit to the newest at ' + l1.t + ' of 90 minutes (' + l1.l.toFixed(1) + ' %), and the radar went on to each (frame ' + l1.frame + ', the newest ' + l1.last + ', following ' + l1.follow + ') and shows its sweep (' + l1.sweep + ', clock ' + l1.clk + ')',
  l1.n === 4 && l1.ticks === 4 && Math.abs(l1.l - 15 / 90 * 100) < 0.2 && l1.frame === 3 && l1.last === 3 && l1.follow && l1.t === 15 && l1.sweep && Math.abs(l1.p - l1.l) < 0.2 && /of 90 minutes made/.test(l1.text) && l1.text.startsWith('The model is running: 15 of'));
await ev(lp, () => SEVERE.setT(0)); await idle(lp); const l2 = await lvs();
await ev(lp, () => { LVT.add(4); SEVERE.live.frame(); }); await idle(lp); const l3 = await lvs();
check('put back on the first frame it stays there when another comes (following ' + l2.follow + ', frame ' + l3.frame + ' of ' + l3.n + ', the thumb at ' + l3.value + ', the track lit to it and then dimmer to the newest: ' + l3.p.toFixed(1) + ' and ' + l3.l.toFixed(1) + ' %)', l2.follow === false && l3.n === 5 && l3.frame === 0 && l3.t === 0 && l3.value === 0 && l3.p === 0 && Math.abs(l3.l - 20 / 90 * 100) < 0.2 && l3.ticks === 5);
await ev(lp, () => document.getElementById('t-last').click()); await idle(lp); const l4 = await lvs();
check('the last-frame button goes to the newest and the page follows again (frame ' + l4.frame + ', ' + l4.follow + ')', l4.frame === 4 && l4.follow === true && l4.t === 20);
await ev(lp, () => SEVERE.setT(0)); await lp.fill('#slider', '1000'); await idle(lp); const l5 = await lvs();
check('a thumb pushed to the end of the slider stops at the newest frame, not at the end of the run (' + l5.t + ' of ' + l5.range[1] + ' minutes, following ' + l5.follow + ')', l5.t === 20 && l5.follow === true && l5.frame === 4 && l5.value === Math.round(20 / 90 * 1000));
await ev(lp, () => SEVERE.live.progress(27.4, 130)); const l6 = await lvs();
check('the line says how far the model is and how long it has to go ("' + l6.text + '")', l6.text === 'The model is running: 27 of 90 minutes made, about 2 min to go');
await ev(lp, () => SEVERE.live.progress(60, 40)); const l6b = await lvs();
check('under a minute and a half to go it counts in seconds, to five ("' + l6b.text + '")', l6b.text === 'The model is running: 60 of 90 minutes made, about 40 s to go');
await lp.click('#live-stop'); await lp.click('#live-stop', { force: true }); const l7 = await lvs();                 // (a second press while it says Stopping…: the button is off, the click does nothing)
check('Stop asks the model to stop once and says so (' + l7.stops + ' ask, "' + l7.stop + '", off ' + l7.stopOff + ')', l7.stops === 1 && l7.stop === 'Stopping…' && l7.stopOff === true);
await ev(lp, () => SEVERE.live.end({ stopped: true, reason: 'stopped early' })); const l8 = await lvs();
check('when it is over the line goes, the slider is the frames there are (' + JSON.stringify(l8.range) + ') and no band is left lit beyond the thumb (' + l8.l.toFixed(1) + ' and ' + l8.p.toFixed(1) + ' %)', !l8.pill && l8.range[1] === 20 && Math.abs(l8.l - l8.p) < 0.2 && l8.p === 100);
/* the interval: a run played at the finest interval its frames allow until a chip is chosen */
await ev(lp, async () => {
  const src = SEVERE.pack, base = LVT.src;
  LVT.lv = HFSeverePack.live(Object.assign({}, base.h, { name: 'A second run', scenario: base.scenario })); LVT.add = (i, tm) => LVT.lv.append({ t: tm, track: base.track[i], drift: [0, 0], fn: [] }, base.frameBytes(i).slice());
  LVT.add(0, 0); await SEVERE.live.begin(LVT.lv, { of: 60, stop: () => {} }); for (const [i, tm] of [[1, 5], [2, 10]]) { LVT.add(i, tm); SEVERE.live.frame(); }
});
await idle(lp); const q1 = await lvs();
await ev(lp, () => { for (const [i, tm] of [[3, 11], [4, 12]]) { LVT.add(i, tm); SEVERE.live.frame(); } }); await idle(lp); const q2 = await lvs();
await lp.click('#int [data-i="5"]'); await ev(lp, () => { LVT.add(5, 13); SEVERE.live.frame(); }); await idle(lp); const q3 = await lvs();
check('a run is played at the finest interval its frames allow (5 minutes at first: ' + q1.interval + ', chips ' + q1.chips + '; with frames a minute apart: ' + q2.interval + ', chips ' + q2.chips + ') until a chip is chosen, and then at that (' + q3.interval + ')', q1.interval === 5 && q1.chips === '0011' && q2.interval === 1 && q2.chips === '1111' && q2.last === 4 && q3.interval === 5 && q3.n === 6);
check('the page did not complain (' + LV.log.errors.length + ' errors, ' + LV.log.requests.length + ' requests)', LV.log.errors.length === 0 && LV.log.requests.length === 0);
await lp.waitForFunction(async () => { const p = await SEVERE.lastRun(); return !!p && p.n === 5; }, null, { timeout: 60000, polling: 500 }).catch(() => {});
await lp.reload(); await lp.waitForFunction('window.SEVERE && SEVERE.ready === true && SEVERE.restored === true', null, { timeout: 120000 }); await idle(lp);
const kept = await ev(lp, () => ({ n: SEVERE.pack && SEVERE.pack.n, times: SEVERE.pack && SEVERE.pack.times.join(','), name: SEVERE.pack && SEVERE.pack.name, live: !!(SEVERE.pack && SEVERE.pack.live), sweep: !!SEVERE.panes[0].sweep }));
check('a run that has ended is kept in this browser: after a reload the radar has it again (' + kept.n + ' frames at minutes ' + kept.times + ', "' + kept.name + '", a whole run now: ' + !kept.live + ', a sweep up: ' + kept.sweep + ')', kept.n === 5 && kept.times === '0,5,10,15,20' && kept.name === 'A run' && !kept.live && kept.sweep);
await LV.ctx.close();

await H.ctx.close();
await browser.close();

console.log(`\n${passed} passed, ${failed} failed (${((Date.now() - t0) / 1000).toFixed(0)} s)` + (failed ? '\nfailed: ' + failedNames.join(' | ') : ''));
process.exit(failed ? 1 : 0);
