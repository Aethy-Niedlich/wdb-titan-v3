import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
class BufReader {
  constructor(stream) {
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.err = null;
    stream.on('data', (c) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, c]) : c;
      this._flush();
    });
    stream.once('end', () => { this.err = new Error('bridge closed early'); this._flush(); });
    stream.once('error', (e) => { this.err = e; this._flush(); });
  }
  _flush() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (this.buf.length >= w.n) {
        this.waiters.shift();
        const out = this.buf.subarray(0, w.n);
        this.buf = this.buf.subarray(w.n);
        w.resolve(out);
      } else if (this.err) {
        this.waiters.shift();
        w.reject(this.err);
      } else {
        break;
      }
    }
  }
  read(n) {
    return new Promise((resolve, reject) => { this.waiters.push({ n, resolve, reject }); this._flush(); });
  }
}
const jdoc = JSON.parse(fs.readFileSync('contracts/jitter_v1.json', 'utf8'));
assert.equal(jdoc.stages['0'].pre_extract_ball_pos_px, 0);
assert.equal(jdoc.stages['1'].jitter_tape_kickoffs, false);
assert.ok(jdoc.stages['1'].pre_extract_ball_pos_px < 3.0 && jdoc.stages['1'].reset_disc_x_px < 8.0);

async function sample(stage, seed) {
  const K = 8, recBytes = 444 * 4 + 12;
  const proc = spawn('node', ['train/turbo_bridge.mjs', String(K), '--jitter-stage', String(stage)], { stdio: ['pipe', 'pipe', 'inherit'] });
  const timer = setTimeout(() => { proc.kill(); console.error('TIMEOUT in test_jitter_v1'); process.exit(1); }, 30000);
  timer.unref();
  try {
    const rd = new BufReader(proc.stdout);
    const r1 = Buffer.alloc(6); r1[0] = 1; r1[1] = 3; r1.writeUInt32LE(seed, 2);
    proc.stdin.write(r1);
    const b0 = await rd.read(K * recBytes);
    const act = Buffer.alloc(1 + K); act[0] = 4; act.fill(2, 1);
    proc.stdin.write(act);
    const b1 = await rd.read(K * recBytes);
    proc.stdin.write(Buffer.from([5]));
    return Buffer.concat([b0, b1]);
  } finally {
    clearTimeout(timer);
    proc.kill();
  }
}

async function run() {
  const s1a = await sample(1, 777), s1b = await sample(1, 777), s0 = await sample(0, 777);
  assert.ok(s1a.equals(s1b), 'Stage-1 jitter must be deterministically reproducible for identical seed');
  assert.ok(!s1a.equals(s0), 'Stage-1 jitter must differ from zero-noise stage 0');
  const recBytes = 444 * 4 + 12;
  const discSlots = [6, 7, 8, 22, 23, 28, 31, 32, 33, 35, 36, 39, 42, 43];
  for (let e = 0; e < 8; e++) for (const s of discSlots) {
    const v = s1a.readFloatLE(e * recBytes + s * 4);
    assert.ok(v === 0 || v === 1, `Discrete slot ${s} must stay exact {0,1}, got ${v}`);
  }
  console.log('JITTER V1 OK! Seeded determinism, stage1!=stage0, and exact {0,1} discrete bits verified.');
  process.exit(0);
}
run().catch((e) => { console.error(e); process.exit(1); });
