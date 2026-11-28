// The radar operator on the GPU (src/severe-gpuscan.js) against the operator on the CPU (src/severe-radar.js), in headless Chromium with SwiftShader's WebGL2 (the sandbox's and CI's software
// renderer): the same sweeps of the three fixture storms (tests/fixtures/severe: a 1 km box, a box with a 100 m nest, a box with a 500 m nest), gate for gate, at two tilts, folded and unfolded, with
// and without the clutter and the clear air. Both do the same arithmetic, the GPU in single precision, so a gate now and then lands on the next 0.5 step; a velocity can then also land on the other
// side of the fold. What is held: at least 99 % of the gates the same, the others one step off (or one fold), and as few gates with data on one side and none on the other as a threshold allows.
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url))), FIX = join(ROOT, 'tests/fixtures/severe');
let failed = 0, passed = 0; const failedNames = [], t0 = Date.now();
function check(name, cond) { if (cond) { passed++; console.log('ok   ' + name); } else { failed++; failedNames.push(name); console.log('FAIL ' + name); if (process.env.FAIL_FAST) process.exit(1); } }          // (FAIL_FAST: the mutant tool's, which needs only the first)

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await (await browser.newContext()).newPage(), errors = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.type() + ': ' + m.text()); }); page.on('pageerror', (e) => errors.push(String(e)));
await page.setContent('<!doctype html><title>gpuscan</title>');
for (const f of ['severe-geo.js', 'severe-radar.js', 'severe-pack.js', 'severe-worker.js', 'severe-gpuscan.js']) await page.addScriptTag({ path: join(ROOT, 'src', f) });

/* 1. The page has what the GPU operator needs */
const sup = await page.evaluate(() => HFSevereGPUScan.supported());
check('WebGL2 with a float render target is there (SwiftShader): ' + sup, sup === true);

/* 2. The three storms, gate for gate */
const body = (name) => { const raw = readFileSync(join(FIX, name)); return gunzipSync(raw.subarray(4)).toString('base64'); };
const CASES = [
  { file: 'wk82-1km-5min.hfp', frame: 12, at: [-40000, -35000], tilts: [0.5, 3.1] },
  { file: 'wk82-100m-nest.hfp', frame: 10, at: [-30000, -30000], tilts: [0.5] },
  { file: 'outbreak-500m.hfp', frame: 10, at: [35000, -30000], tilts: [0.5, 1.3] },
];
let gpuMs = 0, cpuMs = 0, scans = 0;
for (const C of CASES) {
  const res = await page.evaluate(async ({ b64, frame, at, tilts }) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), P = HFSeverePack.fromBody(bytes), vol = P.volume(frame), t = P.track[frame];
    const gs = HFSevereGPUScan.create(); gs.setVolume(vol);
    const out = [];
    const variants = [];
    for (const elev of tilts) variants.push({ elev, dealias: false, clutter: { ground: 1, clearAir: 0.4 } });
    variants.push({ elev: tilts[0], dealias: true, clutter: { ground: 0, clearAir: 0 } });
    for (const v of variants) {
      const o = { x: t[0] - at[0], y: t[1] - at[1], elev: v.elev, dAz: 0.5, gate: 250, nGates: 920, r0: 2125, seed: 1 + frame * 131, n: 16, edge: 10000, clutter: v.clutter, velocity: { dealias: v.dealias } };
      let q = performance.now(); const c = HFSevereRadar.scan(vol, o); const cms = performance.now() - q;
      q = performance.now(); const g = await gs.scan(o); const gms = performance.now() - q;
      const N = c.dbz.length, nyq2 = 2 * c.nyquist; let same = { dbz: 0, vel: 0, sw: 0 }, near = { dbz: 0, vel: 0, sw: 0 }, onlyOne = { dbz: 0, vel: 0, sw: 0 }, both = { dbz: 0, vel: 0, sw: 0 }, worst = { dbz: 0, vel: 0, sw: 0 }, data = 0, far = 0, farClose = 0;
      for (const k of ['dbz', 'vel', 'sw']) for (let i = 0; i < N; i++) {
        const a = c[k][i], b = g[k][i], an = a !== a, bn = b !== b;
        if (an && bn) { same[k]++; continue; }
        if (an !== bn) { onlyOne[k]++; continue; }
        both[k]++; if (k === 'dbz') data++;
        let d = Math.abs(a - b); if (k === 'vel' && !v.dealias) d = Math.min(d, Math.abs(d - nyq2));
        if (d < 1e-6) same[k]++; else if (d <= 0.5 + 1e-6) near[k]++; else if (k === 'dbz') { far++; if ((c.r0 + (i % c.nGates) * c.gate) < 50000) farClose++; }
        worst[k] = Math.max(worst[k], d);
      }
      out.push({ v, N, same, near, onlyOne, both, worst, data, far, farClose, cms, gms, sizes: [c.nRad, c.nGates, g.nRad, g.nGates], cpuKeys: Object.keys(c).sort().join(','), gpuKeys: Object.keys(g).sort().join(',') });
    }
    gs.dispose();
    return { out, nests: (vol.nests || []).length, frame };
  }, { b64: body(C.file), frame: C.frame, at: C.at, tilts: C.tilts });
  for (const r of res.out) {
    gpuMs += r.gms; cpuMs += r.cms; scans++;
    const tag = C.file + ' (' + (res.nests ? 'a nest' : 'no nest') + ') frame ' + res.frame + ', ' + r.v.elev + ' deg' + (r.v.dealias ? ', unfolded, no clutter or clear air' : ', folded, clutter and clear air');
    const pct = (k) => ((r.same[k] + r.near[k]) / r.N * 100).toFixed(2), eq = (k) => (r.same[k] / r.N * 100).toFixed(2);
    check(tag + ': the same sweep (' + r.sizes.join(' x ') + ', the same fields: ' + r.gpuKeys + ')', r.sizes[0] === r.sizes[2] && r.sizes[1] === r.sizes[3] && r.cpuKeys === r.gpuKeys);
    check(tag + ': reflectivity on ' + eq('dbz') + ' % of the gates the same and on ' + pct('dbz') + ' % within 0.5 dB (' + r.data + ' gates with data; data on one side only: ' + r.onlyOne.dbz + '; further off: ' + r.far + ', ' + r.farClose + ' of them within 50 km, where the clutter is drawn)',
      r.data > 1000 && r.same.dbz >= 0.99 * r.N && r.far <= 0.0005 * r.N && r.onlyOne.dbz <= 0.002 * r.N);
    check(tag + ': velocity on ' + eq('vel') + ' % the same, ' + pct('vel') + ' % within 0.5 m/s or a fold (data on one side only: ' + r.onlyOne.vel + ', the worst ' + r.worst.vel.toFixed(2) + ')',
      r.same.vel >= 0.99 * r.N && r.onlyOne.vel <= 0.002 * r.N && r.same.vel + r.near.vel + r.onlyOne.vel >= 0.999 * r.N);
    check(tag + ': spectrum width on ' + eq('sw') + ' % the same, ' + pct('sw') + ' % within 0.5 m/s (data on one side only: ' + r.onlyOne.sw + ')',
      r.same.sw >= 0.99 * r.N && r.onlyOne.sw <= 0.002 * r.N && r.same.sw + r.near.sw + r.onlyOne.sw >= 0.999 * r.N);
  }
}

/* 2b. A volume filled with echo to its edges and given no fade (edge 0): what the operator does in the last half cell of each side (where it holds the value of the edge) is done the same; and a nest in it that is filled too */
const full = await page.evaluate(async () => {
  const mk = (nx, ny, nz, dx, dz, f) => { const N = nx * ny * nz, v = { nx, ny, nz, dx, dy: dx, dz, floor: -30, dbz: new Float32Array(N), u: new Float32Array(N), v: new Float32Array(N), w: new Float32Array(N), vz: new Float32Array(N), base: { z: [0, 20000], u: [5, 25], v: [0, 10] } };
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const o = (k * ny + j) * nx + i, q = f(i, j, k); v.dbz[o] = q[0]; v.u[o] = q[1]; v.v[o] = q[2]; v.w[o] = q[3]; v.vz[o] = q[4]; } return v; };
  const box = mk(24, 20, 12, 2000, 500, (i, j, k) => [i < 5 && j < 5 ? -28.5 : 20 + 1.5 * i + 1.2 * j - 1.5 * k, -40 + 3.5 * i + 0.8 * j, 30 - 3 * j + 0.5 * i, k % 3, 3 + 0.2 * k]);       // (winds of up to 45 m/s, past the Nyquist velocity, sheared both ways; a corner of echo just over the floor)
  box.nests = [{ x: 30000, y: 16000, vol: mk(30, 30, 12, 400, 500, (i, j, k) => [30 + 0.7 * i - 0.4 * j, 12 - 0.6 * j, -8 + 0.5 * i, 1, 5]) }];
  const gs = HFSevereGPUScan.create(); gs.setVolume(box); const out = [];
  for (const [x, y, elev, dealias] of [[24000, 20000, 0.5, true], [24000, 20000, 0.5, false], [-20000, 10000, 1.3, true], [60000, 45000, 0.9, false], [3000, 3000, 0.5, true]]) {
    const o = { x, y, elev, dAz: 0.5, gate: 250, nGates: 600, r0: 2125, seed: 5, n: 16, edge: 0, clutter: { ground: 0, clearAir: 0 }, velocity: { dealias } };
    const c = HFSevereRadar.scan(box, o), g = await gs.scan(o); let n = 0, same = 0, near = 0, vs = 0, vnear = 0, ss = 0, past = 0;
    for (let i = 0; i < c.dbz.length; i++) {
      const a = c.dbz[i], b = g.dbz[i]; if (a !== a && b !== b) continue; n++; if (Math.abs(a - b) < 1e-6) same++; else if (Math.abs(a - b) <= 0.5 + 1e-6) near++;
      const u = c.vel[i], w = g.vel[i]; if ((u !== u && w !== w) || Math.abs(u - w) < 1e-6) vs++; if ((u !== u && w !== w) || Math.min(Math.abs(u - w), dealias ? 99 : Math.abs(Math.abs(u - w) - 56)) <= 0.5 + 1e-6) vnear++; if (Math.abs(u) > 28) past++;
      const q = c.sw[i], r = g.sw[i]; if ((q !== q && r !== r) || Math.abs(q - r) < 1e-6) ss++;
    }
    out.push({ n, same: same / n, near: (same + near) / n, vs: vs / n, vnear: vnear / n, ss: ss / n, past, dealias });
  }
  gs.dispose(); return out;
});
check('a volume and a nest filled with echo to their edges (steep: 1.5 dB a cell), with no fade, winds past the Nyquist velocity (unfolded: ' + full.filter((r) => r.dealias).map((r) => r.past).join(', ') + ' gates over 28 m/s) and a corner of echo just over the floor: the gates that see them (' + full.map((r) => r.n).join(', ') + ') the same on both (' + full.map((r) => (r.same * 100).toFixed(2) + ' %').join(', ') + '; within 0.5 dB ' + full.map((r) => (r.near * 100).toFixed(2) + ' %').join(', ') + '; velocity ' + full.map((r) => (r.vs * 100).toFixed(2) + ' %').join(', ') + ', within 0.5 m/s ' + full.map((r) => (r.vnear * 100).toFixed(2) + ' %').join(', ') + '; width ' + full.map((r) => (r.ss * 100).toFixed(2) + ' %').join(', ') + ')',
  full.every((r) => r.n > 5000 && r.same >= 0.98 && r.near >= 0.999 && r.vs >= 0.98 && r.vnear >= 0.998 && r.ss >= 0.99 && (!r.dealias || r.past > 1000) && (r.dealias || r.past === 0)));          // (a volume this steep, 1.5 dB a cell, tips more gates to the next 0.5 step than a storm does)

/* 3. No volume at all: the clear air, the clutter and the noise only, the same on both */
const empty = await page.evaluate(async () => {
  const gs = HFSevereGPUScan.create(); gs.setVolume(null);
  const o = { x: 0, y: 0, elev: 0.5, seed: 7, n: 16, clutter: { ground: 1, clearAir: 1 }, velocity: true, env: { u: 10, v: 5 } };
  const c = HFSevereRadar.scan(null, o), g = await gs.scan(o); let same = 0, n = 0, vsame = 0, vn = 0;
  for (let i = 0; i < c.dbz.length; i++) { const a = c.dbz[i], b = g.dbz[i]; if ((a !== a && b !== b) || Math.abs(a - b) < 1e-6) same++; if (a === a) n++; const u = c.vel[i], w = g.vel[i]; if ((u !== u && w !== w) || Math.abs(u - w) < 1e-6) vsame++; if (u === u) vn++; }
  gs.dispose(); return { same, N: c.dbz.length, n, vsame, vn };
});
check('with no volume the clear air and the clutter are the same on both: ' + (empty.same / empty.N * 100).toFixed(2) + ' % of the gates the same (' + empty.n + ' with data), and their velocity, the wind outside the box, ' + (empty.vsame / empty.N * 100).toFixed(2) + ' % (' + empty.vn + ' with data)', empty.n > 10000 && empty.same >= 0.99 * empty.N && empty.vn > 10000 && empty.vsame >= 0.99 * empty.N);

/* 4. The pack scanner (the interface of HFSevereScanner) gives the page's Int16 sweep */
const pk = await page.evaluate(async (b64) => {
  const P = HFSeverePack.fromBody(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))), cpu = HFSevereScanner.make(P), gpu = HFSevereGPUScan.make(P), t = P.track[6];
  const o = { x: t[0] + 30000, y: t[1] - 30000, elev: 0.5, dAz: 0.5, gate: 500, nGates: 460, r0: 2250, seed: 7, n: 16, edge: 10000, clutter: { ground: 1, clearAir: 0.4 } };       // (gates of 500 m, as the page's do not have, so that the sweep's geometry is read from the options)
  const a = cpu.scan(6, o), b = await gpu.scan(6, o); let same = 0; for (let i = 0; i < a.dbz.length; i++) if (a.dbz[i] === b.dbz[i]) same++;
  const meta = JSON.stringify(a.meta) === JSON.stringify(b.meta), types = [b.dbz, b.vel, b.sw].every((x) => x instanceof Int16Array);
  let q = performance.now(); let last = null; for (const f of [7, 8, 9]) last = await gpu.scan(f, o); const ms = (performance.now() - q) / 3; gpu.dispose();
  const c9 = cpu.scan(9, o); let same9 = 0; for (let i = 0; i < c9.dbz.length; i++) if (c9.dbz[i] === last.dbz[i]) same9++;
  return { same: same / a.dbz.length, same9: same9 / c9.dbz.length, meta, types, ms };
}, body('wk82-1km-5min.hfp'));
check('HFSevereGPUScan.make(pack).scan(frame, opts) answers as the Workers do (the same meta, Int16 arrays, ' + (pk.same * 100).toFixed(2) + ' % of the reflectivity the same; after three other frames ' + (pk.same9 * 100).toFixed(2) + ' %) in ' + pk.ms.toFixed(0) + ' ms a frame here (a new frame each, with its volume uploaded)',
  pk.meta && pk.types && pk.same >= 0.99 && pk.same9 >= 0.99);

check('no error or warning in the page, not even the driver\'s about a read-back that stalls the GPU (' + errors.slice(0, 3).join(' | ') + ')', errors.length === 0);
console.log('a sweep: ' + (cpuMs / scans).toFixed(0) + ' ms on the CPU, ' + (gpuMs / scans).toFixed(0) + ' ms on SwiftShader (software: a real graphics card is far faster)');
await browser.close();
console.log('\n' + passed + ' passed, ' + failed + ' failed (' + ((Date.now() - t0) / 1000).toFixed(1) + ' s)' + (failed ? '\nfailed: ' + failedNames.join('; ') : ''));
process.exit(failed ? 1 : 0);
