import assert from 'node:assert/strict';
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
async function run() {
  const K = 64, recBytes = 444 * 4 + 12;
  const proc = spawn('node', ['train/turbo_bridge.mjs', String(K)], { stdio: ['pipe', 'pipe', 'inherit'] });
  const timer = setTimeout(() => { proc.kill(); console.error('TIMEOUT in test_defense_symmetry'); process.exit(1); }, 30000);
  timer.unref();
  try {
    const rd = new BufReader(proc.stdout);
    const r1 = Buffer.alloc(6); r1[0] = 1; r1[1] = 12; r1.writeUInt32LE(42, 2);
    proc.stdin.write(r1);
    await rd.read(K * recBytes);
    proc.stdin.write(Buffer.from([7]));
    const hdr = await rd.read(4);
    const msg = JSON.parse((await rd.read(hdr.readUInt32LE(0))).toString('utf8'));
    proc.stdin.write(Buffer.from([5]));
    const b = msg.telemetry.defense_blue_resets, r = msg.telemetry.defense_red_resets;
    assert.equal(b + r, K, `Expected ${K} defense resets, got ${b}+${r}`);
    assert.ok(b >= 15 && r >= 15, `Defense curriculum must be side-balanced, got blue=${b}, red=${r}`);
    console.log(`DEFENSE SYMMETRY OK! blue=${b}, red=${r} (n=${K})`);
  } finally {
    clearTimeout(timer);
    proc.kill();
  }
  process.exit(0);
}
run().catch((e) => { console.error(e); process.exit(1); });
