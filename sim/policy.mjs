import fs from 'node:fs';
import { ACTION_TABLE_V1, sanitizeMask } from './features.mjs';

export class WdbPolicy {
  constructor(json) {
    if (json.format !== 'wdb-rl-policy/1') throw new Error(`Bad format: ${json.format}`);
    if (!json.layers?.length) throw new Error('Policy has no layers');
    const firstIn = json.layers[0].in;
    const lastOut = json.layers[json.layers.length - 1].out;
    this.obsSize = Number(json.obsSize ?? firstIn);
    if (this.obsSize !== firstIn) throw new Error(`obsSize (${this.obsSize}) !== layers[0].in (${firstIn})`);
    this.actionTable = Array.isArray(json.actionTable) ? json.actionTable.slice() : ACTION_TABLE_V1;
    if (this.actionTable.length !== lastOut) throw new Error(`actionTable (${this.actionTable.length}) !== out (${lastOut})`);
    this.layers = json.layers.map((l) => {
      const wb = Buffer.from(l.w, 'base64'), bb = Buffer.from(l.b, 'base64');
      const w = new Float32Array(l.in * l.out), b = new Float32Array(l.out);
      for (let i = 0; i < w.length; i++) w[i] = wb.readFloatLE(i * 4);
      for (let i = 0; i < b.length; i++) b[i] = bb.readFloatLE(i * 4);
      return { inSize: l.in, outSize: l.out, w, b };
    });
  }

  static fromFile(fp) {
    return new WdbPolicy(JSON.parse(fs.readFileSync(fp, 'utf8')));
  }

  logits(obs) {
    if (obs.length !== this.obsSize) throw new Error(`Expected obs length ${this.obsSize}, got ${obs.length}`);
    let x = obs;
    for (let li = 0; li < this.layers.length; li++) {
      const { inSize, outSize, w, b } = this.layers[li];
      const y = new Float32Array(outSize), isLast = li === this.layers.length - 1;
      for (let o = 0; o < outSize; o++) {
        let sum = b[o]; const row = o * inSize;
        for (let i = 0; i < inSize; i++) sum += w[row + i] * x[i];
        y[o] = isLast ? sum : Math.tanh(sum);
      }
      x = y;
    }
    return x;
  }

  actRawBits(obs, temp = 0.0, rng = Math.random) {
    const x = this.logits(obs);
    if (temp <= 0) {
      let bi = 0, bv = -1e9;
      for (let i = 0; i < x.length; i++) if (x[i] > bv) { bv = x[i]; bi = i; }
      return this.actionTable[bi] ?? 0;
    }
    let mv = -1e9; for (let i = 0; i < x.length; i++) if (x[i] > mv) mv = x[i];
    let se = 0; const pr = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) { pr[i] = Math.exp((x[i] - mv) / temp); se += pr[i]; }
    let r = rng() * se;
    for (let i = 0; i < pr.length; i++) { r -= pr[i]; if (r <= 0) return this.actionTable[i] ?? 0; }
    return this.actionTable[0] ?? 0;
  }

  actExecBits(obs, temp = 0.0) {
    return sanitizeMask(this.actRawBits(obs, temp));
  }
}
