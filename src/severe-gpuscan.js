/* Severe: the radar operator on the GPU (the plan of 28 Nov 2026, phase 1b).
 *
 * `HFSevereRadar.scan` (src/severe-radar.js) is about a second of arithmetic for one tilt of 720 radials and 920 gates, so a page that scanned each frame as it was shown waited on its scans. This
 * is the same operator as a WebGL2 fragment shader: one fragment is one gate of one tilt, and it does what the CPU does for that gate, step for step (the 4/3-earth beam, three positions across
 * the beam and the nine nodes up it, the trilinear sampling of the volume and of its nest with the fade at the box's edge, the noise, the receiver's threshold, the clear air, the clutter, the odd
 * target, the speckle, the power-weighted Doppler velocity with the pulse-pair error, the spectrum width, the folding and the 0.5 steps of the data). The random numbers are the operator's own
 * hash of integers (Math.imul there, uint arithmetic here), so the speckle is the same; the arithmetic is in single precision, so a gate now and then lands on the next 0.5 step
 * (tests/severe_gpuscan.mjs holds it to the CPU). Nothing is painted: what the shader reads is the model's volume and nothing else.
 *
 *   const gs = HFSevereGPUScan.create();          // a WebGL2 context of its own (an OffscreenCanvas, else a canvas); throws if there is no WebGL2 or no float render target
 *   gs.setVolume(vol);                            // a volume as HFSeverePack.volume gives it (dbz, u, v, w, vz, base, at most one nest), uploaded as 3-D textures
 *   await gs.scan(opts)                           // what HFSevereRadar.scan(vol, opts) returns: { dbz, vel, sw (Float32Arrays, NaN for none), nRad, nGates, dAz, gate, r0, elev, antenna, x, y, nyquist }; read back
 *                                                 // through a pixel buffer and a fence, so that the page never waits on the GPU
 *   HFSevereGPUScan.make(pack)                    // a scanner of a pack's frames as HFSevereScanner (src/severe-worker.js) is: await scan(frame, opts) -> { meta, dbz, vel, sw } in Int16 half units
 *
 * A classic script that sets `globalThis.HFSevereGPUScan`; it needs HFSevereRadar (its constants) and, for `make`, HFSevereScanner.
 */
(function () {
  'use strict';
  const NONE = -1e30, MAX_BASE = 64;

  const VS = `#version 300 es
  void main() { vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0); gl_Position = vec4(p, 0.0, 1.0); }`;

  const FS = `#version 300 es
  precision highp float; precision highp int; precision highp sampler3D;
  uniform sampler3D u_bz, u_bw, u_nz, u_nw;
  uniform ivec3 u_bn, u_nn;
  uniform vec3 u_bd, u_nd;
  uniform vec4 u_nbox;                 // the nest: its south-west corner in the box (m), its width and height (m)
  uniform int u_hasVol, u_hasBW, u_hasNest, u_hasNW, u_edgeSeed, u_nBase;
  uniform float u_floor, u_nfloor, u_edge;
  uniform vec4 u_base[${MAX_BASE}];    // the wind outside the box: z, u, v
  uniform vec4 u_beam;                 // sin(elev), cos(elev), dAz (deg), antenna (m)
  uniform vec4 u_range;                // r0, gate, the radar's x and y in the box (m)
  uniform int u_seed, u_nS, u_nN, u_vel, u_dealias;
  uniform vec4 u_noise;                // z1, atten, snr threshold (linear), sparse
  uniform vec2 u_clut;                 // ground, clear air
  uniform vec4 u_clear, u_clear2;      // mean, fall, top, soft; std0, std1, scale0, scale1
  uniform vec4 u_clutter;              // low, span, prob, scale
  uniform vec4 u_v1, u_v2, u_v3;       // nyquist, quant, pulses, snrLoss; thr (linear), noise, shear, swBias; swNoise, fine.storm, fine.clear, fine.clutter
  uniform vec3 u_v4;                   // width.storm, width.clear, width.clutter
  uniform vec4 u_k;                    // sigma (rad), vertical variance, lateral variance, quant (dBZ)
  out vec4 o;
  const float RE = ${(6371000 * 4 / 3).toFixed(6)}, LG = 0.4342944819032518, PI = 3.141592653589793;

  uint hashU(int seed, int a, int b, int c) {
    uint h = ((uint(seed) ^ 0x9e3779b9u) * 0x85ebca6bu) ^ ((uint(a) + 0x7f4a7c15u) * 0xc2b2ae35u) ^ ((uint(b) + 0x165667b1u) * 0x27d4eb2fu) ^ ((uint(c) + 0x1b873593u) * 0x9e3779b1u);
    h ^= h >> 16u; h *= 0x85ebca6bu; h ^= h >> 13u; h *= 0xc2b2ae35u; h ^= h >> 16u;
    return h;
  }
  float hash(int seed, int a, int b, int c) { return float(hashU(seed, a, b, c) >> 8u) * (1.0 / 16777216.0); }
  float gammaUnit(int seed, int a, int b, int n) { float s = 0.0; for (int k = 0; k < n; k++) s -= log(1.0 - hash(seed, a, b, 1000 + k)); return s / float(n); }
  float gauss(int seed, int a, int b, int k) { return sqrt(-2.0 * log(1.0 - hash(seed, a, b, 2000 + 2 * k))) * cos(2.0 * PI * hash(seed, a, b, 2001 + 2 * k)); }
  float vnoise(int seed, float x, float y) {
    float fi = floor(x), fj = floor(y); int i = int(fi), j = int(fj);
    float fx = x - fi, fy = y - fj, sx = fx * fx * (3.0 - 2.0 * fx), sy = fy * fy * (3.0 - 2.0 * fy);
    float a = hash(seed, i, j, 7), b = hash(seed, i + 1, j, 7), c = hash(seed, i, j + 1, 7), d = hash(seed, i + 1, j + 1, 7);
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  }
  float p10(float d) { return exp(0.23025850929940458 * d); }          // 10^(d / 10)

  /* the cell of a point and where it is in it, as volumeSampler and windSampler find them (false outside the volume) */
  bool cellOf(vec3 p, ivec3 n, vec3 d, out ivec3 c, out vec3 t) {
    float fx = p.x / d.x - 0.5, fy = p.y / d.y - 0.5, fz = p.z / d.z - 0.5;
    c = ivec3(0); t = vec3(0.0);
    if (fx < -0.5 || fy < -0.5 || fx > float(n.x) - 0.5 || fy > float(n.y) - 0.5 || p.z < 0.0 || fz > float(n.z) - 0.5) return false;
    float ffx = floor(fx), ffy = floor(fy), ffz = floor(fz);
    int i = int(ffx), j = int(ffy), k = int(ffz); float tx = fx - ffx, ty = fy - ffy, tz = fz - ffz;
    if (i < 0) { i = 0; tx = 0.0; } else if (i >= n.x - 1) { i = n.x - 2; tx = 1.0; }
    if (j < 0) { j = 0; ty = 0.0; } else if (j >= n.y - 1) { j = n.y - 2; ty = 1.0; }
    if (k < 0) { k = 0; tz = 0.0; } else if (k >= n.z - 1) { k = n.z - 2; tz = 1.0; }
    c = ivec3(i, j, k); t = vec3(tx, ty, tz); return true;
  }
  float tri1(sampler3D s, ivec3 c, vec3 t) {
    float c000 = texelFetch(s, c, 0).r, c100 = texelFetch(s, c + ivec3(1, 0, 0), 0).r, c010 = texelFetch(s, c + ivec3(0, 1, 0), 0).r, c110 = texelFetch(s, c + ivec3(1, 1, 0), 0).r;
    float c001 = texelFetch(s, c + ivec3(0, 0, 1), 0).r, c101 = texelFetch(s, c + ivec3(1, 0, 1), 0).r, c011 = texelFetch(s, c + ivec3(0, 1, 1), 0).r, c111 = texelFetch(s, c + ivec3(1, 1, 1), 0).r;
    float x0 = c000 + (c100 - c000) * t.x, x1 = c010 + (c110 - c010) * t.x, x2 = c001 + (c101 - c001) * t.x, x3 = c011 + (c111 - c011) * t.x;
    float y0 = x0 + (x1 - x0) * t.y, y1 = x2 + (x3 - x2) * t.y;
    return y0 + (y1 - y0) * t.z;
  }
  vec4 tri4(sampler3D s, ivec3 c, vec3 t) {
    vec4 c000 = texelFetch(s, c, 0), c100 = texelFetch(s, c + ivec3(1, 0, 0), 0), c010 = texelFetch(s, c + ivec3(0, 1, 0), 0), c110 = texelFetch(s, c + ivec3(1, 1, 0), 0);
    vec4 c001 = texelFetch(s, c + ivec3(0, 0, 1), 0), c101 = texelFetch(s, c + ivec3(1, 0, 1), 0), c011 = texelFetch(s, c + ivec3(0, 1, 1), 0), c111 = texelFetch(s, c + ivec3(1, 1, 1), 0);
    vec4 x0 = c000 + (c100 - c000) * t.x, x1 = c010 + (c110 - c010) * t.x, x2 = c001 + (c101 - c001) * t.x, x3 = c011 + (c111 - c011) * t.x;
    vec4 y0 = x0 + (x1 - x0) * t.y, y1 = x2 + (x3 - x2) * t.y;
    return y0 + (y1 - y0) * t.z;
  }
  bool inNest(float x, float y) { float lx = x - u_nbox.x, ly = y - u_nbox.y; return lx >= 0.0 && ly >= 0.0 && lx <= u_nbox.z && ly <= u_nbox.w; }
  /* dBZ at a point of the box's frame: the nest where it holds the point, else the box with its edge faded (volumeSampler and withNests of the operator) */
  float sampleDbz(float x, float y, float z) {
    ivec3 c; vec3 t;
    if (u_hasNest == 1 && inNest(x, y)) { if (!cellOf(vec3(x - u_nbox.x, y - u_nbox.y, z), u_nn, u_nd, c, t)) return u_nfloor; return tri1(u_nz, c, t); }
    if (!cellOf(vec3(x, y, z), u_bn, u_bd, c, t)) return u_floor;
    float d = tri1(u_bz, c, t);
    if (u_edge > 0.0 && d > u_floor) {
      float lx = float(u_bn.x) * u_bd.x, ly = float(u_bn.y) * u_bd.y, de = min(min(x, lx - x), min(y, ly - y)), w = u_edge * (0.5 + vnoise(u_edgeSeed + 21, x / 8000.0, y / 8000.0));
      if (de < w) { float tt = de > 0.0 ? de / w : 0.0, cc = 0.5 - 0.5 * cos(PI * tt), f = d + 20.0 * LG * log(max(cc, 1e-9)); return f > u_floor ? f : u_floor; }
    }
    return d;
  }
  /* u, v, w and the fall speed at a point (false outside the box) */
  bool sampleWind(float x, float y, float z, out vec4 w) {
    ivec3 c; vec3 t; w = vec4(0.0);
    if (u_hasNW == 1 && inNest(x, y)) { if (!cellOf(vec3(x - u_nbox.x, y - u_nbox.y, z), u_nn, u_nd, c, t)) return false; w = tri4(u_nw, c, t); return true; }
    if (!cellOf(vec3(x, y, z), u_bn, u_bd, c, t)) return false;
    w = tri4(u_bw, c, t); return true;
  }
  vec2 envWind(float z) {
    if (u_nBase <= 0) return vec2(0.0);
    if (u_nBase == 1 || z <= u_base[0].x) return u_base[0].yz;
    if (z >= u_base[u_nBase - 1].x) return u_base[u_nBase - 1].yz;
    for (int k = 0; k < ${MAX_BASE - 1}; k++) {
      if (k >= u_nBase - 1) break;
      if (z < u_base[k + 1].x) { float t = (z - u_base[k].x) / (u_base[k + 1].x - u_base[k].x); return u_base[k].yz + (u_base[k + 1].yz - u_base[k].yz) * t; }
    }
    return u_base[u_nBase - 1].yz;
  }

  void main() {
    int g = int(gl_FragCoord.x), a = int(gl_FragCoord.y), seed = u_seed;
    float sinE = u_beam.x, cosE = u_beam.y, ant = u_beam.w, SIG = u_k.x;
    float r = u_range.x + float(g) * u_range.y, km = r / 1000.0;
    float az = (float(a) + 0.5) * u_beam.z * 0.017453292519943295, sa = sin(az), ca = cos(az), ue = cosE * sa, ve = cosE * ca;
    float hb = (r * r + 2.0 * r * RE * sinE) / (sqrt(r * r + RE * RE + 2.0 * r * RE * sinE) + RE);     // the beam's height over the ground under the radar, without the antenna (the same number as the operator's, written so that single precision keeps it)
    float h = hb + ant, s = RE * asin(r * cosE / (RE + hb));
    float zn = p10(u_noise.x + 20.0 * LG * log(km) + u_noise.y * km);
    float zs = 0.0, zst = 0.0, vst = 0.0, qst = 0.0, zcl = 0.0, vcl = 0.0, zgr = 0.0, ztg = 0.0, vtg = 0.0;
    float px = u_range.z + s * sa, py = u_range.w + s * ca, lx = float(u_bn.x) * u_bd.x, ly = float(u_bn.y) * u_bd.y;
    bool vel = u_vel == 1;
    // -- the storm
    if (u_hasVol == 1 && px > -3.0 * SIG * r && px < lx + 3.0 * SIG * r && py > -3.0 * SIG * r && py < ly + 3.0 * SIG * r) {
      float sv = SIG * r, acc = 0.0, wsum = 0.0; vec3 zA = vec3(0.0), vA = vec3(0.0), wA = vec3(0.0);
      for (int ia = -1; ia <= 1; ia++) {
        float wa = ia == 0 ? 1.0 : 0.6065, qx = px + float(ia) * sv * ca, qy = py - float(ia) * sv * sa;
        for (int iv = 0; iv < 9; iv++) {
          float tn = -2.0 + 0.5 * float(iv), z = h + tn * sv * cosE, w = wa * exp(-0.5 * tn * tn);
          wsum += w;
          float d = sampleDbz(qx, qy, z);
          if (d > u_floor + 0.5) {
            float wz = w * p10(d);
            acc += wz;
            if (vel) {
              float vr = 0.0; vec4 wv;
              if (u_hasBW == 1 && sampleWind(qx, qy, z, wv)) vr = wv.x * ue + wv.y * ve + (wv.z - wv.w) * sinE;
              if (ia < 0) { zA.x += wz; vA.x += wz * vr; wA.x += wz * vr * vr; } else if (ia == 0) { zA.y += wz; vA.y += wz * vr; wA.y += wz * vr * vr; } else { zA.z += wz; vA.z += wz * vr; wA.z += wz * vr * vr; }
            }
          }
        }
      }
      zs += acc / wsum;
      if (vel) {
        float ZW = zA.x + zA.y + zA.z;
        if (ZW > 0.0) {
          vst = (vA.x + vA.y + vA.z) / ZW; zst = acc / wsum;
          float vv = 0.0, vl = 0.0, m;
          if (zA.x > 0.0) { m = vA.x / zA.x; vv += max(0.0, wA.x - zA.x * m * m); vl += zA.x * (m - vst) * (m - vst); }
          if (zA.y > 0.0) { m = vA.y / zA.y; vv += max(0.0, wA.y - zA.y * m * m); vl += zA.y * (m - vst) * (m - vst); }
          if (zA.z > 0.0) { m = vA.z / zA.z; vv += max(0.0, wA.z - zA.z * m * m); vl += zA.z * (m - vst) * (m - vst); }
          qst = (vv / u_k.y + vl / u_k.z) / ZW;
        }
      }
    }
    // -- the clear air, the clutter and the odd target
    if (u_clut.y > 0.0) {
      float inLayer = 1.0 / (1.0 + exp(min(80.0, (h - u_clear.z) / u_clear.w)));
      if (inLayer > 0.01) {
        float pch = (vnoise(seed + 11, px / u_clear2.z, py / u_clear2.z) - 0.5) * u_clear2.x / 0.21 + (vnoise(seed + 12, px / u_clear2.w, py / u_clear2.w) - 0.5) * u_clear2.y / 0.21;
        zcl = u_clut.y * inLayer * p10(u_clear.x - u_clear.y * max(h - ant, 0.0) / 1000.0 + pch);
        zs += zcl;
        if (vel) {
          vec4 wv;
          if (u_hasBW == 1 && sampleWind(px, py, h, wv)) {
            float wu = wv.x, wn = wv.y;
            if (u_edge > 0.0) {
              float de = min(min(px, lx - px), min(py, ly - py)), wd = u_edge * (0.5 + vnoise(u_edgeSeed + 21, px / 8000.0, py / 8000.0));
              if (de < wd) { vec2 we = envWind(h); float c = de > 0.0 ? 0.5 - 0.5 * cos(PI * de / wd) : 0.0; wu = we.x + (wu - we.x) * c; wn = we.y + (wn - we.y) * c; }
            }
            vcl = wu * ue + wn * ve;
          } else { vec2 we = envWind(h); vcl = we.x * ue + we.y * ve; }
        }
      }
    }
    if (u_clut.x > 0.0 && km < 50.0) {
      float share = u_clutter.z * exp(-km / u_clutter.w) * (0.4 + 1.2 * vnoise(seed + 23, px / 2500.0, py / 2500.0));
      if (hash(seed + 31, a, g, 5) < share) { zgr = u_clut.x * p10(u_clutter.x + u_clutter.y * pow(hash(seed + 37, a, g, 6), 1.6)); zs += zgr; }
    }
    if (u_noise.w > 0.0 && hash(seed + 41, a, g, 9) < u_noise.w) { ztg = zn * p10(6.0 + 8.0 * hash(seed + 43, a, g, 10)); zs += ztg; vtg = 24.0 * (hash(seed + 47, a, g, 11) - 0.5); }
    // -- the measurement
    float sig = zs * gammaUnit(seed, a, g, u_nS), pw = sig + zn * gammaUnit(seed ^ 0x5bd1e995, a, g, u_nN), net = pw - zn;
    o = vec4(${NONE.toExponential()}, ${NONE.toExponential()}, ${NONE.toExponential()}, 1.0);
    if (!(sig > 0.0) || !(net >= u_noise.z * zn)) return;
    float d = 10.0 * LG * log(net);
    if (u_k.w > 0.0) d = floor(d / u_k.w + 0.5) * u_k.w;
    o.x = d;
    if (!vel || !(pw >= u_v2.x * zn)) return;
    float zv = zst + zcl + ztg + zgr, vb = (zst * vst + zcl * vcl + ztg * vtg) / zv;
    float between = (zst * (qst + (vst - vb) * (vst - vb)) + zcl * (vcl - vb) * (vcl - vb) + ztg * (vtg - vb) * (vtg - vb) + zgr * vb * vb) / zv;
    float sbeam = u_v2.z * SIG * r, w2 = (zst * (u_v4.x * u_v4.x + sbeam * sbeam) + (zcl + ztg) * u_v4.y * u_v4.y + zgr * u_v4.z * u_v4.z) / zv, sw = sqrt(between + w2);
    float f2 = (zst * u_v3.y * u_v3.y + (zcl + ztg) * u_v3.z * u_v3.z + zgr * u_v3.w * u_v3.w) / zv;
    float snr = sig / zn, snrE = snr / p10(u_v1.w), nyq = u_v1.x, rho = exp(-PI * PI * sw * sw / (2.0 * nyq * nyq));
    float sd = min(nyq, nyq / PI * sqrt(max(0.0, ((1.0 + 1.0 / snrE) * (1.0 + 1.0 / snrE) - rho * rho) / (2.0 * u_v1.z * rho * rho))));
    float v = vb + u_v2.y * sqrt(sd * sd + f2) * gauss(seed ^ 0x2545f491, a, g, 0);
    if (u_dealias == 0) { v += nyq; v -= 2.0 * nyq * floor(v / (2.0 * nyq)); v -= nyq; }
    if (u_v1.y > 0.0) v = floor(v / u_v1.y + 0.5) * u_v1.y;
    float lo = 1.0 / snr, swm = sw * (1.0 + u_v2.w * lo) + u_v2.y * u_v3.x * sqrt(1.0 + 4.0 * lo) * gauss(seed ^ 0x2545f491, a, g, 1);
    o.y = v; o.z = max(0.0, u_v1.y > 0.0 ? floor(min(20.0, swm) / u_v1.y + 0.5) * u_v1.y : min(20.0, swm));
  }`;

  function supported() {
    try { const gl = makeContext(); if (!gl) return false; const ok = !!gl.getExtension('EXT_color_buffer_float'); const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext(); return ok; } catch (e) { return false; }
  }
  function makeContext(canvas) {
    const cv = canvas || (typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1) : (typeof document !== 'undefined' ? document.createElement('canvas') : null));
    return cv ? cv.getContext('webgl2', { antialias: false, depth: false, stencil: false, alpha: true, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' }) : null;
  }

  function create(canvas) {
    const R = globalThis.HFSevereRadar, P = R.PARAMS, gl = makeContext(canvas);
    if (!gl) throw new Error('severe-gpuscan: no WebGL2');
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('severe-gpuscan: no float render target');
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('severe-gpuscan: ' + gl.getShaderInfoLog(s)); return s; };
    const prog = gl.createProgram(); gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('severe-gpuscan: ' + gl.getProgramInfoLog(prog));
    const U = {}, n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(prog, i), name = info.name.replace(/\[0\]$/, ''); U[name] = gl.getUniformLocation(prog, info.name); }
    const vao = gl.createVertexArray(), max3 = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE), maxT = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    let lost = false; if (gl.canvas && gl.canvas.addEventListener) gl.canvas.addEventListener('webglcontextlost', (e) => { lost = true; e.preventDefault(); });
    const tex3 = () => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_3D, t); for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, p, gl.NEAREST); for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE); return t; };
    const T = { bz: tex3(), bw: tex3(), nz: tex3(), nw: tex3() }, unit = { bz: 0, bw: 1, nz: 2, nw: 3 };
    const zero4 = new Float32Array(4 * 8), zero1 = new Float32Array(8);
    function put(name, nx, ny, nz, data, four) {
      gl.activeTexture(gl.TEXTURE0 + unit[name]); gl.bindTexture(gl.TEXTURE_3D, T[name]); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage3D(gl.TEXTURE_3D, 0, four ? gl.RGBA32F : gl.R32F, nx, ny, nz, 0, four ? gl.RGBA : gl.RED, gl.FLOAT, data);
    }
    const f32 = (a) => (a instanceof Float32Array ? a : Float32Array.from(a));
    function winds(v) { const N = v.nx * v.ny * v.nz, out = new Float32Array(4 * N); for (let i = 0; i < N; i++) { out[4 * i] = v.u[i]; out[4 * i + 1] = v.v[i]; out[4 * i + 2] = v.w[i]; out[4 * i + 3] = v.vz ? v.vz[i] : 0; } return out; }
    let V = null;
    function setVolume(vol) {
      if (lost) throw new Error('severe-gpuscan: the context was lost');
      const st = { vol, hasVol: !!(vol && vol.dbz), hasBW: !!(vol && vol.u && vol.v && vol.w), nest: null, base: [] };
      if (st.hasVol) {
        const nests = (vol.nests || []).filter((q) => q && q.vol && q.vol.dbz);
        if (nests.length > 1) throw new Error('severe-gpuscan: more than one nest');
        for (const v of [vol].concat(nests.map((q) => q.vol))) if (Math.max(v.nx, v.ny, v.nz) > max3 || v.nx < 2 || v.ny < 2 || v.nz < 2) throw new Error('severe-gpuscan: a volume of ' + v.nx + ' x ' + v.ny + ' x ' + v.nz + ' cells');
        put('bz', vol.nx, vol.ny, vol.nz, f32(vol.dbz)); put('bw', st.hasBW ? vol.nx : 2, st.hasBW ? vol.ny : 2, st.hasBW ? vol.nz : 2, st.hasBW ? winds(vol) : zero4, true);
        if (nests.length) { const q = nests[0], v = q.vol; st.nest = { x: q.x, y: q.y, w: v.nx * v.dx, h: v.ny * v.dy, vol: v, wind: !!(v.u && v.v && v.w) }; put('nz', v.nx, v.ny, v.nz, f32(v.dbz)); put('nw', st.nest.wind ? v.nx : 2, st.nest.wind ? v.ny : 2, st.nest.wind ? v.nz : 2, st.nest.wind ? winds(v) : zero4, true); }
        else { put('nz', 2, 2, 2, zero1); put('nw', 2, 2, 2, zero4, true); }
      } else { put('bz', 2, 2, 2, zero1); put('bw', 2, 2, 2, zero4, true); put('nz', 2, 2, 2, zero1); put('nw', 2, 2, 2, zero4, true); }
      V = st;
    }
    function baseOf(e) {                                        // the wind outside the box as the operator's envWind takes it: { z, u, v } arrays (at most 64 levels, else every k-th), { u, v }, or none
      if (e && e.z && e.u && e.v) { const n = e.z.length, k = Math.max(1, Math.ceil(n / MAX_BASE)), out = []; for (let i = 0; i < n; i += k) out.push([e.z[i], e.u[i], e.v[i]]); if ((n - 1) % k) out.push([e.z[n - 1], e.u[n - 1], e.v[n - 1]]); return out.slice(-MAX_BASE); }
      if (e && typeof e.u === 'number') return [[0, e.u, e.v || 0]];
      return [];
    }
    let fbo = null, out = null, ow = 0, oh = 0;
    function scan(o) {
      if (lost) throw new Error('severe-gpuscan: the context was lost');
      if (!V) setVolume(null);
      o = o || {};
      const elev = o.elev !== undefined ? o.elev : 0.5, dAz = o.dAz || 0.5, gate = o.gate || 250, r0 = o.r0 !== undefined ? o.r0 : 2125, nG = o.nGates || 920, antenna = o.antenna !== undefined ? o.antenna : 30;
      const seed = (o.seed === undefined ? 1 : o.seed) | 0, nS = Math.max(1, o.n || 2), nRad = Math.round(360 / dAz), quant = o.quant === undefined ? 0.5 : o.quant;
      const noise = Object.assign({}, P.NOISE, o.noise), cl = Object.assign({ ground: 1, clearAir: 1 }, o.clutter), cla = Object.assign({}, P.CLEAR, o.clear);
      const vel = o.velocity ? Object.assign({}, P.VEL, o.velocity === true ? {} : o.velocity) : null;
      if (vel) { vel.fine = Object.assign({}, P.VEL.fine, vel.fine); vel.width = Object.assign({}, P.VEL.width, vel.width); }
      if (nG > maxT || nRad > maxT) throw new Error('severe-gpuscan: a sweep of ' + nRad + ' x ' + nG);
      const DEG = Math.PI / 180, vol = V.vol;
      if (!fbo || ow !== nG || oh !== nRad) {
        if (out) gl.deleteTexture(out); if (fbo) gl.deleteFramebuffer(fbo);
        out = gl.createTexture(); gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, out); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, nG, nRad, 0, gl.RGBA, gl.FLOAT, null);
        fbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, out, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('severe-gpuscan: the float target is not complete');
        ow = nG; oh = nRad;
      }
      gl.useProgram(prog); gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); gl.viewport(0, 0, nG, nRad); gl.disable(gl.BLEND);
      for (const k of Object.keys(unit)) { gl.activeTexture(gl.TEXTURE0 + unit[k]); gl.bindTexture(gl.TEXTURE_3D, T[k]); gl.uniform1i(U['u_' + k], unit[k]); }
      const has = (k) => U[k] !== null && U[k] !== undefined, i1 = (k, v) => has(k) && gl.uniform1i(U[k], v), f1 = (k, v) => has(k) && gl.uniform1f(U[k], v), f2 = (k, a, b) => has(k) && gl.uniform2f(U[k], a, b);
      const f3 = (k, a, b, c) => has(k) && gl.uniform3f(U[k], a, b, c), f4 = (k, a, b, c, d) => has(k) && gl.uniform4f(U[k], a, b, c, d), i3 = (k, a, b, c) => has(k) && gl.uniform3i(U[k], a, b, c);
      const nest = V.nest, bs = baseOf(o.env || (vol && vol.base)), bu = new Float32Array(4 * MAX_BASE); bs.forEach((q, i) => { bu[4 * i] = q[0]; bu[4 * i + 1] = q[1]; bu[4 * i + 2] = q[2]; });
      i1('u_hasVol', V.hasVol ? 1 : 0); i1('u_hasBW', V.hasVol && V.hasBW ? 1 : 0); i1('u_hasNest', nest ? 1 : 0); i1('u_hasNW', nest && nest.wind ? 1 : 0);
      i3('u_bn', vol ? vol.nx : 2, vol ? vol.ny : 2, vol ? vol.nz : 2); f3('u_bd', vol ? vol.dx : 1, vol ? vol.dy || vol.dx : 1, vol ? vol.dz : 1);
      i3('u_nn', nest ? nest.vol.nx : 2, nest ? nest.vol.ny : 2, nest ? nest.vol.nz : 2); f3('u_nd', nest ? nest.vol.dx : 1, nest ? nest.vol.dy || nest.vol.dx : 1, nest ? nest.vol.dz : 1);
      f4('u_nbox', nest ? nest.x : 0, nest ? nest.y : 0, nest ? nest.w : 0, nest ? nest.h : 0);
      f1('u_floor', vol && vol.floor !== undefined ? vol.floor : -30); f1('u_nfloor', nest && nest.vol.floor !== undefined ? nest.vol.floor : -30); f1('u_edge', o.edge > 0 ? o.edge : 0); i1('u_edgeSeed', (o.edgeSeed || 0) | 0);
      i1('u_nBase', bs.length); if (has('u_base')) gl.uniform4fv(U.u_base, bu);
      f4('u_beam', Math.sin(elev * DEG), Math.cos(elev * DEG), dAz, antenna); f4('u_range', r0, gate, o.x || 0, o.y || 0);
      i1('u_seed', seed); i1('u_nS', nS); i1('u_nN', Math.max(1, noise.n | 0)); i1('u_vel', vel ? 1 : 0); i1('u_dealias', vel && vel.dealias ? 1 : 0);
      f4('u_noise', noise.z1, noise.atten, Math.pow(10, 0.1 * noise.thr) - 1, noise.sparse); f2('u_clut', cl.ground, cl.clearAir);
      f4('u_clear', cla.mean, cla.fall, cla.top, cla.soft); f4('u_clear2', cla.std[0], cla.std[1], cla.scale[0], cla.scale[1]); f4('u_clutter', P.CLUTTER.low, P.CLUTTER.span, P.CLUTTER.prob, P.CLUTTER.scale);
      if (vel) {
        f4('u_v1', vel.nyquist, vel.quant, vel.pulses, vel.snrLoss); f4('u_v2', Math.pow(10, 0.1 * vel.thr), vel.noise, vel.shear, vel.swBias);
        f4('u_v3', vel.swNoise, vel.fine.storm, vel.fine.clear, vel.fine.clutter); f3('u_v4', vel.width.storm, vel.width.clear, vel.width.clutter);
      }
      f4('u_k', P.SIGMA, P.VERT_VAR, P.LAT_VAR, quant);
      gl.bindVertexArray(vao); gl.drawArrays(gl.TRIANGLES, 0, 3);
      // the sweep read back without stopping the page: into a pixel buffer, then a fence, then the bytes once the GPU is done (a plain readPixels waits for the GPU there and then)
      const pbo = gl.createBuffer(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo); gl.bufferData(gl.PIXEL_PACK_BUFFER, 16 * nG * nRad, gl.STREAM_READ);          // (a buffer of its own for each sweep: one written again after its fence makes the browser throw its fast copy away)
      gl.readPixels(0, 0, nG, nRad, gl.RGBA, gl.FLOAT, 0); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush();
      return new Promise((resolve, reject) => {
        const poll = () => {
          if (lost) { gl.deleteSync(fence); gl.deleteBuffer(pbo); reject(new Error('severe-gpuscan: the context was lost')); return; }
          const st = gl.clientWaitSync(fence, 0, 0);
          if (st === gl.TIMEOUT_EXPIRED) { setTimeout(poll, 1); return; }
          gl.deleteSync(fence); if (st === gl.WAIT_FAILED) { gl.deleteBuffer(pbo); reject(new Error('severe-gpuscan: the GPU did not finish the sweep')); return; }
          const px = new Float32Array(4 * nG * nRad); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, px); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); gl.deleteBuffer(pbo);
          resolve(unpack(px, nG, nRad, vel, { dAz, gate, r0, elev, antenna, x: o.x || 0, y: o.y || 0 }));
        };
        setTimeout(poll, 0);                                    // (a fence is looked at in a later task than the one that set it, as WebGL wants)
      });
    }
    function unpack(px, nG, nRad, vel, m) {
      const N = nG * nRad, dbz = new Float32Array(N), ve = vel ? new Float32Array(N) : null, sw = vel ? new Float32Array(N) : null, cut = NONE / 2;
      for (let i = 0; i < N; i++) { const q = 4 * i; dbz[i] = px[q] > cut ? px[q] : NaN; if (vel) { ve[i] = px[q + 1] > cut ? px[q + 1] : NaN; sw[i] = px[q + 2] > cut ? px[q + 2] : NaN; } }
      const res = Object.assign({ dbz, nRad, nGates: nG }, m);
      if (vel) { res.vel = ve; res.sw = sw; res.nyquist = vel.nyquist; }
      return res;
    }
    function dispose() { for (const k of Object.keys(T)) gl.deleteTexture(T[k]); if (out) gl.deleteTexture(out); if (fbo) gl.deleteFramebuffer(fbo); gl.deleteProgram(prog); const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext(); }
    return { gl, setVolume, scan, dispose, get lost() { return lost; }, get volume() { return V && V.vol; } };
  }

  /* a scanner of a pack's frames, as HFSevereScanner of src/severe-worker.js is: the frame's volume uploaded when a scan asks for another frame, the sweep in the Int16 half units the page keeps */
  function make(pack, canvas) {
    const gs = create(canvas), SC = globalThis.HFSevereScanner; let at = -1;
    return {
      gpu: gs,
      async scan(frame, opts) {
        if (frame !== at) { gs.setVolume(pack.volume(frame)); at = frame; }
        const s = await gs.scan(Object.assign({ velocity: true }, opts));
        return { meta: { nRad: s.nRad, nGates: s.nGates, dAz: s.dAz, gate: s.gate, r0: s.r0, elev: s.elev, antenna: s.antenna, nyquist: s.nyquist }, dbz: SC.quant(s.dbz), vel: SC.quant(s.vel), sw: SC.quant(s.sw) };
      },
      forget() { at = -1; },                                    // (a frame that is still being written, or a pack that changed: upload it again)
      dispose() { gs.dispose(); },
      get lost() { return gs.lost; },
    };
  }

  globalThis.HFSevereGPUScan = { create, make, supported, NONE };
})();
