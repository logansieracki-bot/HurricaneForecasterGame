/* Severe: a recorded storm for the radar page (docs/severe-plan.md 7.4; written by tools/severe_research/make_pack.mjs).
 *
 * `fromBody(bytes)` reads what is inside the gzip stream of a pack: a 32-bit header length, the header (JSON) and then, frame by frame, five byte arrays of nz*ny*nx cells: reflectivity
 * (Int8, dBZ, `floor` for none), the fall speed of the precipitation (Uint8, 0.25 m/s), and the winds u, v, w of the model (Int8, 0.5 m/s). `gunzip(bytes)` (the page) takes the whole file,
 * checks "HFP1" and inflates with the browser's DecompressionStream; Node tests inflate with zlib and call `fromBody`.
 *
 * What a pack knows about the ground: the box of the model moves over the ground with `motion` (the frame in which the storm stays in the box), its south-west corner at the first frame is
 * at scenario.origin (metres east and north of (lat0, lon0) in the azimuthal equidistant plane of HFSevereGeo), so a radar on the ground has a position in the box that changes with time:
 * `radarBox(t, lat, lon)`. A recording whose box follows its storm in whole cells (the Lab's: src/severe-lab.js) has a header `drift`, for each frame the metres east and north that the box's corner is from where
 * `motion` alone puts it; `corner(t)` adds the drift of the latest frame at or before t. `path()` (`stormPath(header)` of a bare header) says where the storm was over the ground, frame by frame, and the middle of its mature part, where a radar is to look. `volume(i)` is a frame as the radar operator takes it (winds in the ground's frame: the model's plus the motion), `sample(i, x, y, z)` the model's own values at a
 * point (the page's probe shows them beside the radar's). `frameBytes(i)` is the five arrays of a frame as one block of bytes: what the page hands a scanning worker, which makes the
 * volume with `volumeFromFrame` (so that a worker never holds the whole recording).
 * A pack of version 2 (header `v: 2`) may also carry NESTS, finer volumes of a storm that a finer run (src/severe-nest.js) made inside the box, for the frames in which it has them: the header's `nests` lists
 * their grids ({ nx, ny, nz, dx, dz, scale: { wind, vz }, frame: { u, v } the nest's motion over the box }), `fn[i]` the nests of frame i as [k, x, y] (nest k, its south-west corner in the box in metres), and
 * `offsets` the byte offsets of the frames' blocks (a block is the box's five arrays and then the five arrays of each of its nests, in the order of `fn[i]`). `volume(i)` then has `nests: [{ x, y, vol }]`,
 * which the radar operator reads (a point inside a nest is the nest's, the rest the box's). A pack of version 1 has none of this and reads as before.
 * `assemble(header, blocks)` makes the same object from a header and the frames' blocks (what the Lab of src/severe-lab.js records, with the nest of its detail option: a block as long as the box's five arrays and those of the nests `fn` lists).
 * `live(header)` is a pack made as its frames come, for a run that the page plays while the model is still at it: `append(rec, block)` adds a frame (rec = { t, track, drift, fn } as the Lab's frames are), `n`, `times`, `track` and the
 * header's `drift` and `fn` grow with it, and the rest (`volume`, `frameBytes`, `corner`, `radarBox`, `path`, `clock`) works on the frames there are.
 * A classic script that sets `globalThis.HFSeverePack`; it needs HFSevereGeo.
 */
(function () {
  const G = globalThis.HFSevereGeo;

  async function gunzip(bytes) {                                // the whole file -> the bytes of the body (browser)
    if (!(bytes[0] === 0x48 && bytes[1] === 0x46 && bytes[2] === 0x50 && (bytes[3] === 0x31 || bytes[3] === 0x32))) throw new Error('not a storm pack (no HFP1 or HFP2)');
    const rs = new Response(new Blob([bytes.subarray(4)]).stream().pipeThrough(new DecompressionStream('gzip')));
    return new Uint8Array(await rs.arrayBuffer());
  }

  /* a frame as the radar operator takes it, from the bytes of its block (the five arrays of the box and, in a pack of version 2, those of the nests the header lists for frame i) and the header: the winds in the
     ground's frame (the model's plus the motion of the box, and the nest's own motion over the box) */
  function volumeFromFrame(h, f5, i) {
    const nx = h.nx, ny = h.ny, nz = h.nz, per = nx * ny * nz, W = h.scale.wind, VZ = h.scale.vz, mo = h.motion || { u: 0, v: 0 }, b = f5.buffer, o = f5.byteOffset;
    const dbz = new Int8Array(b, o, per), vzb = new Uint8Array(b, o + per, per), ub = new Int8Array(b, o + 2 * per, per), vb = new Int8Array(b, o + 3 * per, per), wb = new Int8Array(b, o + 4 * per, per);
    const u = new Float32Array(per), v = new Float32Array(per), w = new Float32Array(per), vz = new Float32Array(per);
    for (let k = 0; k < per; k++) { u[k] = ub[k] * W + mo.u; v[k] = vb[k] * W + mo.v; w[k] = wb[k] * W; vz[k] = vzb[k] * VZ; }
    const vol = { nx, ny, nz, dx: h.dx, dy: h.dx, dz: h.dz, floor: h.floor, dbz, u, v, w, vz, base: h.base };
    const here = h.nests && h.fn && i !== undefined ? h.fn[i] : null;
    if (here && here.length) {
      vol.nests = []; let at = 5 * per;
      for (const [k, x, y] of here) {
        const nh = h.nests[k], np = nh.nx * nh.ny * nh.nz, NW = nh.scale.wind, NV = nh.scale.vz, fr = nh.frame || { u: 0, v: 0 }, q = o + at;
        const nb = new Int8Array(b, q, np), nvz = new Uint8Array(b, q + np, np), nu = new Int8Array(b, q + 2 * np, np), nv = new Int8Array(b, q + 3 * np, np), nw = new Int8Array(b, q + 4 * np, np);
        const U = new Float32Array(np), V = new Float32Array(np), Wn = new Float32Array(np), VZn = new Float32Array(np);
        for (let c = 0; c < np; c++) { U[c] = nu[c] * NW + mo.u + fr.u; V[c] = nv[c] * NW + mo.v + fr.v; Wn[c] = nw[c] * NW; VZn[c] = nvz[c] * NV; }
        vol.nests.push({ x, y, vol: { nx: nh.nx, ny: nh.ny, nz: nh.nz, dx: nh.dx, dy: nh.dx, dz: nh.dz, floor: h.floor, dbz: nb, u: U, v: V, w: Wn, vz: VZn, base: h.base } });
        at += 5 * np;
      }
    }
    return vol;
  }

  /* where the storm was over the ground at each frame, in metres east and north of where it started (the middle of the box at the first frame): the box's motion for the time, the drift of its corner (a box that follows its
     storm) and the strongest updraft's place in the box less the box's middle (where the updraft is under 5 m/s there is no storm yet and its place means nothing: the box's middle, where the bubble is, is taken); and `mid`,
     the middle of its mature part, which is where a radar is to look: the frames from 20 to 70 minutes whose updraft is 15 m/s or more (else all the frames with such an updraft, else all of them). A header with no
     track gives the path of the uniform motion. */
  function stormPath(h) {
    const mo = h.motion || { u: 0, v: 0 }, half = h.nx * h.dx / 2, kept = h.lab && h.lab.steer && h.lab.steer.at, hx = kept ? kept[0] : half, hy = kept ? kept[1] : half, tr = h.track || [], dr = h.drift || null;      // (a steered box starts and keeps its storm at `lab.steer.at`, not in its middle: the path is from there)
    const pts = h.times.map((t, i) => { const q = tr[i], d = dr ? dr[i] : [0, 0], at = q && q[2] >= 5 ? q : [hx, hy, q ? q[2] : 0]; return { t, x: mo.u * 60 * t + d[0] + at[0] - hx, y: mo.v * 60 * t + d[1] + at[1] - hy, w: at[2] }; });
    let use = pts.filter((p) => p.t >= 20 && p.t <= 70 && p.w >= 15); if (!use.length) use = pts.filter((p) => p.w >= 15); if (!use.length) use = pts;
    const n = use.length;
    return { pts, mid: { x: n ? use.reduce((a, p) => a + p.x, 0) / n : 0, y: n ? use.reduce((a, p) => a + p.y, 0) / n : 0, n } };
  }

  /* what a pack does, made from its header and a way to the bytes of a frame's block (`blockOf(i)`: the five arrays of the box and those of its nests): the frame's arrays, its volume, where the box is on the ground, the model's
     values at a point, the clock. The number of frames and the times are read from the header when they are used, so a pack that is still being made (`live`) works as one that is whole */
  function pack(h, blockOf) {
    const nx = h.nx, ny = h.ny, nz = h.nz, per = nx * ny * nz, W = h.scale.wind, VZ = h.scale.vz, mo = h.motion || { u: 0, v: 0 }, sc = h.scenario;
    const P = { h, per, nx, ny, nz, dx: h.dx, dz: h.dz, times: h.times, floor: h.floor, scenario: sc, motion: mo, track: h.track, name: h.name, nests: h.nests || [] };
    Object.defineProperty(P, 'n', { get: () => h.times.length, enumerable: true });
    const view = (i, c, Cls) => { const bl = blockOf(i); return new Cls(bl.buffer, bl.byteOffset + c * per, per); };
    P.frame = (i) => ({ dbz: view(i, 0, Int8Array), vz: view(i, 1, Uint8Array), u: view(i, 2, Int8Array), v: view(i, 3, Int8Array), w: view(i, 4, Int8Array) });
    P.frameBytes = (i) => blockOf(i);
    P.volume = (i) => volumeFromFrame(h, P.frameBytes(i), i);
    /* where the box is on the ground at model minute t: the south-west corner, metres east and north of the scenario's point */
    const drift = h.drift || null;                                                  // a recording whose box follows its storm (the Lab's) says, for each frame, how far the box's corner is from where the uniform motion puts it: it holds from that frame to the next
    P.corner = (t) => { let d = [0, 0]; if (drift) { let k = 0; for (let q = 0; q < h.times.length; q++) if (h.times[q] <= t + 1e-6) k = q; d = drift[k] || d; } return [sc.origin[0] + mo.u * 60 * t + d[0], sc.origin[1] + mo.v * 60 * t + d[1]]; };
    P.radarBox = (t, lat, lon) => { const l = G.local(sc.lat0, sc.lon0, lat, lon), c = P.corner(t); return { x: l.x - c[0], y: l.y - c[1] }; };
    P.boxLatLon = (t, bx, by) => { const c = P.corner(t); return G.fromLocal(sc.lat0, sc.lon0, c[0] + bx, c[1] + by); };
    P.path = () => stormPath(h);                                                    // where the storm was over the ground (stormPath)
    /* the model's values at a point of the box (x, y, z metres from the south-west corner and the ground), or null outside it: dBZ, u, v, w (ground frame), the fall speed */
    P.sample = (i, x, y, z) => {
      const ix = Math.floor(x / h.dx), iy = Math.floor(y / h.dx), iz = Math.floor(z / h.dz);
      if (ix < 0 || iy < 0 || iz < 0 || ix >= nx || iy >= ny || iz >= nz) return null;
      const f = P.frame(i), k = (iz * ny + iy) * nx + ix;
      return { dbz: f.dbz[k], u: f.u[k] * W + mo.u, v: f.v[k] * W + mo.v, w: f.w[k] * W, vz: f.vz[k] * VZ };
    };
    /* the clock: the scenario's local time at the first frame plus the model minutes, as { h, m } and as "3:35 PM" */
    const [h0, m0] = (sc.clock || '15:00').split(':').map(Number);
    P.clock = (t) => { const tot = Math.round(h0 * 60 + m0 + t), hh = ((Math.floor(tot / 60) % 24) + 24) % 24, mm = ((tot % 60) + 60) % 60; return { h: hh, m: mm, text: ((hh + 11) % 12 + 1) + ':' + String(mm).padStart(2, '0') + ' ' + (hh < 12 ? 'AM' : 'PM') }; };
    return P;
  }

  function fromBody(u8) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), hl = dv.getUint32(0, true), h = JSON.parse(new TextDecoder().decode(u8.subarray(4, 4 + hl))), base = 4 + hl;
    const per = h.nx * h.ny * h.nz, n = h.times.length, off = h.offsets || null, at = (i) => (off ? off[i] : i * 5 * per);          // where frame i's block starts in the body (a pack of version 1: five arrays of the box, frame after frame)
    if (u8.length < base + at(n)) throw new Error('storm pack is truncated');
    return pack(h, (i) => new Uint8Array(u8.buffer, u8.byteOffset + base + at(i), at(i + 1) - at(i)));
  }

  /* a pack that is made as its frames come (the Lab's run, as the page plays it while it runs): `live(header)` takes a header with the grid, the scale, the motion, the base state and (for a run with a nest) the nests'
     grids, and no frames; `append(rec, block)` adds a frame: rec is { t (minutes), track, drift, fn } as the Lab's frames are and block the bytes of the frame (the five arrays of the box and of the nests `fn` lists). The
     header's `times`, `track`, `drift` and `fn` grow with it and `n` is how many there are; everything else works as on a whole pack. */
  function live(header) {
    const h = Object.assign({}, header, { times: [], track: [], drift: [] }), blocks = [], nests = h.nests || null; if (nests) h.fn = []; else delete h.fn;
    const P = pack(h, (i) => blocks[i]);
    P.live = true;
    P.append = (rec, block) => {
      const i = blocks.length; let want = 5 * P.per; if (nests) for (const [k] of rec.fn || []) want += 5 * nests[k].nx * nests[k].ny * nests[k].nz;
      if (block.length !== want) throw new Error('storm pack: frame ' + i + ' has ' + block.length + ' bytes, not ' + want);
      if (i && !(rec.t > h.times[i - 1])) throw new Error('storm pack: frame ' + i + ' is at minute ' + rec.t + ', not after minute ' + h.times[i - 1]);
      blocks.push(block); h.times.push(rec.t); h.track.push(rec.track); h.drift.push(rec.drift || [0, 0]); if (nests) h.fn.push(rec.fn || []);
      return i;
    };
    return P;
  }

  /* a pack from what a run made (src/severe-lab.js): the header and the blocks of the frames; the same object `fromBody` makes of a file. A frame's block is the five arrays of the box (nz*ny*nx bytes each) and, if the header has
     `nests` and `fn`, the five arrays of each nest that `fn[i]` lists for the frame, so the blocks of a run with a nest are not all as long: the header's `offsets` are made here from what the blocks measure (a version 1 pack does not have them) */
  function assemble(header, blocks) { return fromBody(bodyOf(header, blocks)); }
  function bodyOf(header, blocks) {                             // the body of a pack file (what `gunzip` gives back): the header with the offsets of the frames, and the blocks
    const per = header.nx * header.ny * header.nz, nests = header.nests || null, h = Object.assign({}, header), offsets = []; delete h.offsets;
    const want = (i) => { let n = 5 * per; if (nests && h.fn) for (const [k] of h.fn[i] || []) n += 5 * nests[k].nx * nests[k].ny * nests[k].nz; return n; };
    let at = 0;
    blocks.forEach((b, i) => { if (b.length !== want(i)) throw new Error('storm pack: frame ' + i + ' has ' + b.length + ' bytes, not ' + want(i)); offsets.push(at); at += b.length; });
    offsets.push(at); if (nests) h.offsets = offsets;
    const head = new TextEncoder().encode(JSON.stringify(h)), body = new Uint8Array(4 + head.length + at);
    new DataView(body.buffer).setUint32(0, head.length, true); body.set(head, 4);
    blocks.forEach((b, i) => body.set(b, 4 + head.length + offsets[i]));
    return body;
  }
  /* a pack as a file (HFP2 with nests, HFP1 without, then the body gzipped: what tools/severe_research/plan_run.mjs writes and `gunzip` reads), for a run to be saved and opened again; a pack that is still
     being made gives the frames it has */
  async function fileOf(P) {
    const n = P.n, h = P.h;                                     // (a pack's frame count is its header's: a pack that is still being made has the frames it has)
    const body = bodyOf(h, Array.from({ length: n }, (_, i) => P.frameBytes(i))), gz = new Uint8Array(await new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    const out = new Uint8Array(4 + gz.length); out.set([0x48, 0x46, 0x50, h.nests && h.fn ? 0x32 : 0x31]); out.set(gz, 4); return out;
  }

  globalThis.HFSeverePack = { gunzip, fromBody, volumeFromFrame, assemble, bodyOf, fileOf, live, stormPath };
})();
