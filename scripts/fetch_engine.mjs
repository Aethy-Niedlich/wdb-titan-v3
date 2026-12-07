import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE_PIN = fs.readFileSync(path.join(ROOT, 'ENGINE_PIN'), 'utf8').trim();
const ASSETS_PIN = fs.readFileSync(path.join(ROOT, 'ENGINE_ASSETS_PIN'), 'utf8').trim();
const SIM_DIR = path.join(ROOT, 'third_party', 'Bonk.io-Simulator');
const VENDOR_DIR = path.join(ROOT, 'engine', 'vendor');
const EVAL_DIR = path.join(ROOT, 'eval_pool');

const SIM_URL = 'https://github.com/Aethy-Niedlich/Bonk.io-Simulator.git';
const ASSETS_BASE = `https://raw.githubusercontent.com/Aethy-Niedlich/wdb-bonk-bot/${ASSETS_PIN}`;

const ENGINE_FILES = [
  { src: 'sim/bonk/bonk-core.mjs',       dst: 'bonk-core.mjs',       sha: '8b74e9d1b2d6743384e877112bb003d678a6f11323446e5a47c9be01b1bf44d2', bytes: 909289 },
  { src: 'sim/bonk/Box2DModuleGlMod.js', dst: 'Box2DModuleGlMod.js', sha: '0f7645c88f53b51b731819c2f8ee3d9af5040c3c741371f8b1ff82c2074f3a83', bytes: 432463 },
  { src: 'sim/bonk/SafeTrig.js',         dst: 'SafeTrig.js',         sha: 'd1d09e414ba4c16bfb9ce8492f135bbc87b581c364a3b91019c4f93a18557b08', bytes: 989 },
  { src: 'sim/bonk/WDB_live_map.json',   dst: 'WDB_live_map.json',   sha: '0a03de57f8dc0b811cdc16ac03a33335268d99907a39b06f4155f09b4adb959b', bytes: 8047 },
];

const ANCHOR_FILES = [
  { src: 'models/selfplay_pool/boss_v1.json',      dst: 'boss_v1.json' },
  { src: 'models/selfplay_pool/boss_v2_run4.json', dst: 'boss_v2_run4.json' },
  { src: 'models/wdb.policy.json',                 dst: 'boss_v3_run5.json' },
];

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

function ensurePinnedSimulator() {
  fs.mkdirSync(path.dirname(SIM_DIR), { recursive: true });
  if (!fs.existsSync(path.join(SIM_DIR, '.git'))) {
    console.log(`Cloning Bonk.io-Simulator at pinned SHA ${ENGINE_PIN}...`);
    execFileSync('git', ['clone', '--depth', '1', SIM_URL, SIM_DIR], { stdio: 'inherit' });
  }
  let head = execFileSync('git', ['-C', SIM_DIR, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (head !== ENGINE_PIN) {
    execFileSync('git', ['-C', SIM_DIR, 'fetch', '--depth', '1', 'origin', ENGINE_PIN], { stdio: 'inherit' });
    execFileSync('git', ['-C', SIM_DIR, 'checkout', 'FETCH_HEAD'], { stdio: 'inherit' });
    head = execFileSync('git', ['-C', SIM_DIR, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  }
  if (head !== ENGINE_PIN) throw new Error(`ENGINE_PIN mismatch: expected ${ENGINE_PIN}, got ${head}`);
  console.log(`ENGINE_PIN verified: ${head}`);
}

function checkNoVendoredEngineInGit() {
  try {
    const tracked = execFileSync('git', ['-C', ROOT, 'ls-files'], { encoding: 'utf8' }).split('\n');
    const bad = tracked.filter((f) =>
      f.endsWith('bonk-core.mjs') || f.endsWith('bonk-core.js') ||
      f.includes('Box2DModule') || f.endsWith('SafeTrig.js') || f.startsWith('engine/vendor/')
    );
    if (bad.length) throw new Error(`Vendored engine files tracked in git: ${bad.join(', ')}`);
  } catch (e) {
    if (e.message.startsWith('Vendored')) throw e;
  }
}

async function main() {
  checkNoVendoredEngineInGit();
  ensurePinnedSimulator();
  if (process.argv.includes('--assert-pin')) return;

  fs.mkdirSync(VENDOR_DIR, { recursive: true });
  fs.copyFileSync(path.join(SIM_DIR, 'engine', 'maps', 'weird_death_ball.json'), path.join(VENDOR_DIR, 'weird_death_ball.json'));

  for (const f of ENGINE_FILES) {
    const out = path.join(VENDOR_DIR, f.dst);
    if (fs.existsSync(out) && sha256(fs.readFileSync(out)) === f.sha) {
      console.log(`= cached ${f.dst} (${f.sha.slice(0, 12)})`);
      continue;
    }
    const buf = await download(`${ASSETS_BASE}/${f.src}`);
    const got = sha256(buf);
    if (got !== f.sha || buf.length !== f.bytes) {
      throw new Error(`Hash/size mismatch for ${f.dst}: got ${got} (${buf.length}b)`);
    }
    fs.writeFileSync(out, buf);
    console.log(`+ fetched ${f.dst} (${buf.length} bytes, sha256 verified)`);
  }

  fs.mkdirSync(EVAL_DIR, { recursive: true });
  const manifest = [];
  for (const a of ANCHOR_FILES) {
    const out = path.join(EVAL_DIR, a.dst);
    const buf = fs.existsSync(out) ? fs.readFileSync(out) : await download(`${ASSETS_BASE}/${a.src}`);
    if (!fs.existsSync(out)) {
      fs.writeFileSync(out, buf);
      console.log(`+ fetched eval_pool/${a.dst} (${buf.length} bytes)`);
    }
    manifest.push({ file: a.dst, bytes: buf.length, sha256: sha256(buf) });
  }
  fs.writeFileSync(path.join(EVAL_DIR, 'MANIFEST.json'), JSON.stringify({ assetsPin: ASSETS_PIN, anchors: manifest }, null, 2) + '\n');
}

main().catch((err) => { console.error(err); process.exit(1); });
