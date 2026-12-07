import { readFileSync } from 'node:fs';
import { sanitizeMask } from './features.js';

interface LayerJson { in: number; out: number; w: string; b: string; }
export interface PolicyJson {
  format: string;
  obsSize: number;
  actionTable: number[];
  activation: string;
  layers: LayerJson[];
}

function decodeF32(b64: string, expected: number): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  const out = new Float32Array(expected);
  for (let i = 0; i < expected; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

export class WdbPolicy {
  public readonly obsSize: number;
  public readonly actionTable: number[];
  private readonly layers: Array<{ inSize: number; outSize: number; w: Float32Array; b: Float32Array }>;

  constructor(json: PolicyJson) {
    if (json.format !== 'wdb-rl-policy/1') throw new Error(`Bad format: ${json.format}`);
    if (!json.layers?.length) throw new Error('Policy has no layers');
    const firstIn = json.layers[0]!.in;
    const lastOut = json.layers[json.layers.length - 1]!.out;
    // Per-model obsSize validation (never compare against a global constant).
    this.obsSize = Number(json.obsSize ?? firstIn);
    if (this.obsSize !== firstIn) {
      throw new Error(`Policy obsSize (${this.obsSize}) !== layers[0].in (${firstIn})`);
    }
    this.actionTable = Array.isArray(json.actionTable) ? json.actionTable.slice() : [];
    if (this.actionTable.length !== lastOut) {
      throw new Error(`actionTable length (${this.actionTable.length}) !== output logits (${lastOut})`);
    }
    this.layers = json.layers.map((l) => ({
      inSize: l.in,
      outSize: l.out,
      w: decodeF32(l.w, l.in * l.out),
      b: decodeF32(l.b, l.out),
    }));
  }

  static fromFile(path: string): WdbPolicy {
    return new WdbPolicy(JSON.parse(readFileSync(path, 'utf8')) as PolicyJson);
  }

  act(obs: ArrayLike<number>): number {
    if (obs.length !== this.obsSize) {
      throw new Error(`Expected obs length ${this.obsSize}, got ${obs.length}`);
    }
    let x: ArrayLike<number> = obs;
    for (let li = 0; li < this.layers.length; li++) {
      const { inSize, outSize, w, b } = this.layers[li]!;
      const y = new Float64Array(outSize);
      for (let o = 0; o < outSize; o++) {
        let sum = b[o]!;
        const row = o * inSize;
        for (let i = 0; i < inSize; i++) sum += w[row + i]! * x[i]!;
        y[o] = li < this.layers.length - 1 ? Math.tanh(sum) : sum;
      }
      x = y;
    }
    let best = 0;
    for (let i = 1; i < x.length; i++) if (x[i]! > x[best]!) best = i;
    return best;
  }

  actRawMask(obs: ArrayLike<number>): number {
    return this.actionTable[this.act(obs)] ?? 0;
  }

  actExecMask(obs: ArrayLike<number>): number {
    return sanitizeMask(this.actRawMask(obs));
  }
}
