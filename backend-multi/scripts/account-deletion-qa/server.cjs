'use strict';
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { mkdtempSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const express = require('express');
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const sha = '64084922055e580cd704e39f9c45bc3e64ec2bc945080bae01aee53465aac0b8';
async function main() {
  assert.equal(process.env.RENDER_SERVICE_ID, 'srv-dc9pu0uk1f9s73fo8m60');
  assert.equal(hash(require.resolve('../../src/services/accountDeletionData')), sha);
  const cwd = mkdtempSync(join(tmpdir(), '5a-cart-'));
  const env = { PATH: process.env.PATH, HOME: cwd, FIRESTORE_EMULATOR_HOST: '127.0.0.1:18191' };
  const run = (cmd, args) => execFileSync(cmd, args, { cwd, env, timeout: 120000 });
  const download = (url, file, expected) => {
    run('curl', ['-fsSL', '--max-time', '90', '-o', file, url]);
    assert.equal(hash(join(cwd, file)), expected);
  };
  download('https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21.1%2B2/OpenJDK17U-jre_x64_linux_hotspot_17.0.21.1_2.tar.gz', 'jre.tgz', '5a092a0bc21de4c3d855480edd7945be9cfe157b38cdb84dac280511893bb009');
  run('tar', ['-xzf','jre.tgz','--strip-components=1']);
  download('https://storage.googleapis.com/firebase-preview-drop/emulator/cloud-firestore-emulator-v1.19.8.jar','firestore.jar','9d43599ed6151199e8d604dc87fac51218e49e5f3a48519b1ae560bbe5e3382d');
  const emulator = spawn(join(cwd,'bin/java'), ['-Xmx192m','-Duser.language=en','-Duser.country=US','-jar','firestore.jar','--host','127.0.0.1','--port','18191'], { cwd, env, stdio:['ignore','pipe','pipe'] });
  let result;
  try {
    await new Promise((resolve,reject) => {
      const timer = setTimeout(() => reject(Error('startup timeout')), 30000);
      emulator.on('error',reject);
      emulator.on('exit',() => reject(Error('emulator stopped')));
      let output = '';
      emulator.stderr.resume();
      emulator.stdout.on('data', data => {
        output += data.toString();
        if (output.includes('Dev App Server is now running')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    result = JSON.parse(run(process.execPath,[require.resolve('./cart-fence.cjs')]));
  } finally {
    emulator.kill();
  }
  const app = express();
  app.get('/healthz', (_,res)=>res.json({ok:true,environment:'5a-cart-qa',candidate:sha,commit:process.env.RENDER_GIT_COMMIT,integration:'passed',deletion:'off',support:'off',result}));
  app.listen(Number(process.env.PORT || 10000),'0.0.0.0');
}
main().catch(error => {console.error('QA failed',error.name);process.exitCode=1;});
