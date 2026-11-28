// Mutation testing of the radar operator on the GPU (src/severe-gpuscan.js): each mutant changes one expression of its shader or of its JavaScript, and tests/severe_gpuscan.mjs (which holds it to the CPU
// operator of src/severe-radar.js, gate for gate) runs against the changed copy. A mutant that the test lets through ("survived") is a place where it does not look.
//   node tools/severe_gpuscan_mutants.mjs [name-filter] [jobs=2]          (a mutant's test stops at its first failure: FAIL_FAST)
// Each copy goes to a temporary directory of its own with the sources and the test, and the fixtures linked in, so nothing in the repository is touched. The test runs a browser with a software GPU, so
// two at a time is about what a machine of four cores takes.
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, copyFileSync, rmSync, symlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(join(root, 'src/severe-gpuscan.js'), 'utf8');
// [name, the text to find (once), its replacement]
const M = [
  // the random numbers: the operator's own hash, so that the speckle is the same
  ['hash-constant', '(uint(a) + 0x7f4a7c15u)', '(uint(a) + 0x7f4a7c16u)'],
  ['hash-mix-shift', 'h ^= h >> 16u; h *= 0x85ebca6bu; h ^= h >> 13u;', 'h ^= h >> 15u; h *= 0x85ebca6bu; h ^= h >> 13u;'],
  ['gamma-index', 'hash(seed, a, b, 1000 + k)', 'hash(seed, a, b, 1001 + k)'],
  ['gauss-cos-index', 'cos(2.0 * PI * hash(seed, a, b, 2001 + 2 * k))', 'cos(2.0 * PI * hash(seed, a, b, 2000 + 2 * k))'],
  ['vnoise-lattice-c', 'float a = hash(seed, i, j, 7), b = hash(seed, i + 1, j, 7)', 'float a = hash(seed, i, j, 8), b = hash(seed, i + 1, j, 7)'],
  // the volume: cells, trilinear weights, the nest, the edge
  ['clamp-high-weight', 'else if (i >= n.x - 1) { i = n.x - 2; tx = 1.0; }', 'else if (i >= n.x - 1) { i = n.x - 2; tx = 0.0; }'],
  ['cell-half-shift', 'float fx = p.x / d.x - 0.5, fy = p.y / d.y - 0.5, fz = p.z / d.z - 0.5;', 'float fx = p.x / d.x, fy = p.y / d.y - 0.5, fz = p.z / d.z - 0.5;'],
  ['below-ground-counts', '|| p.z < 0.0 ||', '|| p.z < -1e9 ||'],
  ['tri1-x-weight', 'float x0 = c000 + (c100 - c000) * t.x, x1 = c010 + (c110 - c010) * t.x, x2 = c001 + (c101 - c001) * t.x, x3 = c011 + (c111 - c011) * t.x;', 'float x0 = c000 + (c100 - c000) * t.y, x1 = c010 + (c110 - c010) * t.x, x2 = c001 + (c101 - c001) * t.x, x3 = c011 + (c111 - c011) * t.x;'],
  ['tri4-z-weight', 'vec4 y0 = x0 + (x1 - x0) * t.y, y1 = x2 + (x3 - x2) * t.y;\n    return y0 + (y1 - y0) * t.z;', 'vec4 y0 = x0 + (x1 - x0) * t.y, y1 = x2 + (x3 - x2) * t.y;\n    return y0;'],
  ['nest-never-holds', 'return lx >= 0.0 && ly >= 0.0 && lx <= u_nbox.z && ly <= u_nbox.w;', 'return false;'],
  ['nest-offset-x-lost', 'if (u_hasNest == 1 && inNest(x, y)) { if (!cellOf(vec3(x - u_nbox.x, y - u_nbox.y, z)', 'if (u_hasNest == 1 && inNest(x, y)) { if (!cellOf(vec3(x, y - u_nbox.y, z)'],
  ['nest-winds-from-box', 'if (u_hasNW == 1 && inNest(x, y))', 'if (false && inNest(x, y))'],
  ['edge-fade-off', 'if (u_edge > 0.0 && d > u_floor) {', 'if (false && d > u_floor) {'],
  ['edge-seed', 'w = u_edge * (0.5 + vnoise(u_edgeSeed + 21, x / 8000.0, y / 8000.0));', 'w = u_edge * (0.5 + vnoise(u_edgeSeed + 22, x / 8000.0, y / 8000.0));'],
  ['echo-floor-margin', 'if (d > u_floor + 0.5) {', 'if (d > u_floor + 5.0) {'],
  // the beam
  ['beam-height-factor', 'float hb = (r * r + 2.0 * r * RE * sinE) /', 'float hb = (r * r + r * RE * sinE) /'],
  ['ground-range-flat', 's = RE * asin(r * cosE / (RE + hb));', 's = r;'],
  ['beam-across-weight', "float wa = ia == 0 ? 1.0 : 0.6065", "float wa = ia == 0 ? 1.0 : 0.3"],
  ['beam-up-spacing', 'float tn = -2.0 + 0.5 * float(iv)', 'float tn = -2.0 + 0.4 * float(iv)'],
  ['footprint-tight', 'px > -3.0 * SIG * r && px < lx + 3.0 * SIG * r', 'px > 0.0 && px < lx + 3.0 * SIG * r'],
  // what is not the storm, and the measurement
  ['noise-range-law', 'float zn = p10(u_noise.x + 20.0 * LG * log(km) + u_noise.y * km);', 'float zn = p10(u_noise.x + 10.0 * LG * log(km) + u_noise.y * km);'],
  ['clear-patch-spread', '(vnoise(seed + 11, px / u_clear2.z, py / u_clear2.z) - 0.5) * u_clear2.x / 0.21', '(vnoise(seed + 11, px / u_clear2.z, py / u_clear2.z) - 0.5) * u_clear2.x / 0.42'],
  ['clear-layer-top', 'float inLayer = 1.0 / (1.0 + exp(min(80.0, (h - u_clear.z) / u_clear.w)));', 'float inLayer = 1.0 / (1.0 + exp(min(80.0, (h - 2.0 * u_clear.z) / u_clear.w)));'],
  ['clear-wind-edge-off', 'if (u_edge > 0.0) {\n              float de', 'if (false) {\n              float de'],
  ['clutter-range', 'if (u_clut.x > 0.0 && km < 50.0) {', 'if (u_clut.x > 0.0 && km < 5.0) {'],
  ['targets-off', 'if (u_noise.w > 0.0 && hash(seed + 41, a, g, 9) < u_noise.w)', 'if (false && hash(seed + 41, a, g, 9) < u_noise.w)'],
  ['noise-seed', 'zn * gammaUnit(seed ^ 0x5bd1e995, a, g, u_nN)', 'zn * gammaUnit(seed ^ 0x5bd1e996, a, g, u_nN)'],
  ['threshold-off', 'if (!(sig > 0.0) || !(net >= u_noise.z * zn)) return;', 'if (!(sig > 0.0) || !(net >= 0.0)) return;'],
  ['dbz-rounding', 'if (u_k.w > 0.0) d = floor(d / u_k.w + 0.5) * u_k.w;', 'if (u_k.w > 0.0) d = floor(d / u_k.w) * u_k.w;'],
  // the Doppler velocity and the width
  ['vel-fall-sign', 'vr = wv.x * ue + wv.y * ve + (wv.z - wv.w) * sinE;', 'vr = wv.x * ue + wv.y * ve + (wv.z + wv.w) * sinE;'],
  ['vel-axes-swapped', 'ue = cosE * sa, ve = cosE * ca;', 'ue = cosE * ca, ve = cosE * sa;'],
  ['vel-threshold', 'if (!vel || !(pw >= u_v2.x * zn)) return;', 'if (!vel || !(pw >= zn)) return;'],
  ['fold-inverted', 'if (u_dealias == 0) { v += nyq;', 'if (u_dealias == 1) { v += nyq;'],
  ['vel-error-seed', 'float v = vb + u_v2.y * sqrt(sd * sd + f2) * gauss(seed ^ 0x2545f491, a, g, 0);', 'float v = vb + u_v2.y * sqrt(sd * sd + f2) * gauss(seed ^ 0x2545f492, a, g, 0);'],
  ['sw-noise-growth', 'sqrt(1.0 + 4.0 * lo) * gauss(seed ^ 0x2545f491, a, g, 1)', 'sqrt(1.0 + 2.0 * lo) * gauss(seed ^ 0x2545f491, a, g, 1)'],
  ['sw-lateral-variance', 'qst = (vv / u_k.y + vl / u_k.z) / ZW;', 'qst = (vv / u_k.y + vl) / ZW;'],
  // the JavaScript round the shader
  ['js-none-cut', 'dbz[i] = px[q] > cut ? px[q] : NaN;', 'dbz[i] = px[q] > 0 ? px[q] : NaN;'],
  ['js-env-uniform-swapped', "if (e && typeof e.u === 'number') return [[0, e.u, e.v || 0]];", "if (e && typeof e.u === 'number') return [[0, e.v || 0, e.u]];"],
  ['js-env-none', 'const nest = V.nest, bs = baseOf(o.env || (vol && vol.base))', 'const nest = V.nest, bs = baseOf(null)'],
  ['js-nest-wind-off', 'wind: !!(v.u && v.v && v.w) };', 'wind: false };'],
  ['js-box-wind-off', "i1('u_hasBW', V.hasVol && V.hasBW ? 1 : 0);", "i1('u_hasBW', 0);"],
  ['js-edge-ignored', "f1('u_edge', o.edge > 0 ? o.edge : 0);", "f1('u_edge', 0);"],
  ['js-seed-ignored', "i1('u_seed', seed);", "i1('u_seed', 1);"],
  ['js-samples', "i1('u_nS', nS);", "i1('u_nS', 2);"],
  ['js-dealias-ignored', "i1('u_dealias', vel && vel.dealias ? 1 : 0);", "i1('u_dealias', 0);"],
  ['js-clutter-ignored', "f2('u_clut', cl.ground, cl.clearAir);", "f2('u_clut', 1, 1);"],
  ['js-frame-kept', 'if (frame !== at) { gs.setVolume(pack.volume(frame)); at = frame; }', 'if (at < 0) { gs.setVolume(pack.volume(frame)); at = frame; }'],
  ['js-meta-gate', 'meta: { nRad: s.nRad, nGates: s.nGates, dAz: s.dAz, gate: s.gate,', 'meta: { nRad: s.nRad, nGates: s.nGates, dAz: s.dAz, gate: 250,'],
];

const filter = process.argv[2] && !/^\d+$/.test(process.argv[2]) ? process.argv[2] : '', jobs = +(process.argv.find((a) => /^\d+$/.test(a)) || 2);
const todo = M.filter((m) => !filter || m[0].includes(filter));
for (const [name, from] of todo) if (SRC.split(from).length !== 2) { console.error('mutant ' + name + ': the text is not found once in src/severe-gpuscan.js'); process.exit(2); }
const FILES = ['severe-geo.js', 'severe-radar.js', 'severe-pack.js', 'severe-worker.js'];
function run(name, src) {
  const d = mkdtempSync(join(tmpdir(), 'gpuscan-mut-'));
  for (const x of ['src', 'tests/fixtures']) mkdirSync(join(d, x), { recursive: true });
  for (const f of FILES) copyFileSync(join(root, 'src', f), join(d, 'src', f));
  writeFileSync(join(d, 'src/severe-gpuscan.js'), src); copyFileSync(join(root, 'tests/severe_gpuscan.mjs'), join(d, 'tests/severe_gpuscan.mjs'));
  symlinkSync(join(root, 'tests/fixtures/severe'), join(d, 'tests/fixtures/severe')); symlinkSync(join(root, 'node_modules'), join(d, 'node_modules'));
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(d, 'tests/severe_gpuscan.mjs')], { cwd: d, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, name === '(none)' ? {} : { FAIL_FAST: '1' }) }); let out = '';
    const tm = setTimeout(() => p.kill('SIGKILL'), 600000);
    p.stdout.on('data', (b) => { out += b; }); p.stderr.on('data', (b) => { out += b; });
    p.on('close', (code) => { clearTimeout(tm); rmSync(d, { recursive: true, force: true }); resolve({ name, code, out }); });
  });
}
const t0 = Date.now(), base = await run('(none)', SRC);
if (base.code !== 0) { console.error('the test fails on the source itself:\n' + base.out.slice(-3000)); process.exit(2); }
console.log('the source passes; ' + todo.length + ' mutants, ' + jobs + ' at a time');
const res = []; let next = 0;
await Promise.all(Array.from({ length: jobs }, async () => { while (next < todo.length) { const [name, from, to] = todo[next++]; const r = await run(name, SRC.replace(from, () => to)); res.push(r); console.log((r.code === 0 ? 'SURVIVED ' : 'killed   ') + name + (r.code === 0 ? '' : '  (' + ((/FAIL ([^\n]{0,110})/.exec(r.out) || /(Error[^\n]{0,110})/.exec(r.out) || [, 'exit ' + r.code])[1]) + ')')); } }));
const surv = res.filter((r) => r.code === 0).map((r) => r.name);
console.log('\n' + (res.length - surv.length) + ' of ' + res.length + ' killed' + (surv.length ? '; survived: ' + surv.join(', ') : '') + ' (' + ((Date.now() - t0) / 60000).toFixed(1) + ' min)');
process.exit(surv.length ? 1 : 0);
