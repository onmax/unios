import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { observePanel } from '../latency/observe.mjs';

const { values, positionals } = parseArgs({ options: { 'gate-ms': { type: 'string' } }, allowPositionals: true });
const [url, profile, directory, proof] = positionals;
if (positionals.length !== 4) {
  throw new Error('Usage: node check-firmware.mjs HTTPS_URL NEW_PROFILE DISK_FOLDER PRIVATE_REFERENCE_DIR [--gate-ms MS]');
}
const threshold = values['gate-ms'] ?? process.env.GATE_MS;
const gateMs = threshold === undefined ? undefined : Number(threshold);
if (gateMs !== undefined && (!Number.isFinite(gateMs) || gateMs <= 0)) throw new Error('Expected a positive gate threshold');
const target = new URL(url);
if (target.protocol !== 'https:' || !['unios.test','localhost','127.0.0.1'].includes(target.hostname)) {
  throw new Error('Use an isolated loopback HTTPS test origin.');
}
const flags = ['--no-proxy-server', '--host-resolver-rules=MAP unios.test 127.0.0.1'];
if (process.env.TEST_CERT_SPKI) flags.push('--ignore-certificate-errors-spki-list='+process.env.TEST_CERT_SPKI);
const reference = {};
for (const name of ['home','settings','general']) {
  reference[name] = (await readFile(join(proof,name+'.png'))).toString('base64');
}
await mkdir(profile, {mode:0o700});
const context = await chromium.launchPersistentContext(profile, {
  executablePath:process.env.CHROMIUM || undefined, args: flags, hasTouch:true, headless:true,
  viewport:{width:1100,height:1000},
});
const record = (event,data) => console.log(JSON.stringify({event,...data}));
try {
  const page = context.pages()[0];
  const cdp = await context.newCDPSession(page);
  page.on('pageerror', e => record('error',{message:e.message}));
  const start = performance.now();
  await page.goto(url);
  await page.waitForFunction(()=>document.querySelector('#notice').textContent.includes('Choose a disk'));
  if (!await page.evaluate(()=>crossOriginIsolated)) throw new Error('Isolation headers missing');
  const box = await page.locator('#picker').boundingBox();
  for (const type of ['dragEnter','dragOver','drop']) {
    await cdp.send('Input.dispatchDragEvent',{type,x:box.x+30,y:box.y+30,
      data:{files:[resolve(directory)],items:[],dragOperationsMask:1}});
  }
  await page.waitForFunction(()=>!document.querySelector('#device').hidden, null, {timeout:90000});
  await page.evaluate(observePanel, reference);
  await page.waitForFunction(()=>window.latencyProbe.last?.screen==='home',null,{timeout:600000});
  record('visible-home',{ms:performance.now()-start});
  await page.waitForFunction(()=>document.querySelector('#progress').textContent.startsWith('Home ready'),null,{timeout:90000});
  record('home-flushed',{ms:performance.now()-start});
  async function tap(x,y,destination) {
    await page.locator('canvas').scrollIntoViewIfNeeded();
    const rect = await page.locator('canvas').boundingBox();
    const source = await page.evaluate(()=>{
      const p=window.latencyProbe;p.frames=[];p.input=[];p.recording=true;
      return p.last.screen;
    });
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:rect.x+x*rect.width,y:rect.y+y*rect.height,force:1,radiusX:2,radiusY:2}]});
    await page.waitForTimeout(120);
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await page.waitForFunction(dest=>window.latencyProbe.last?.screen===dest,destination,{timeout:60000});
    await page.waitForTimeout(250);
    const result = await page.evaluate(({source,destination})=>{
      const p=window.latencyProbe, down=p.input.find(e=>e.type==='pointerdown'), up=p.input.find(e=>e.type==='pointerup');
      p.recording=false;
      if(!down?.trusted || !up?.trusted) throw new Error('Missing trusted touch pair');
      const frame=p.frames.find(f=>f.screen===destination && f.at>=up.at);
      if (!frame || p.last.screen!==destination) throw new Error('Destination did not stay visible');
      const first=p.frames.find(f=>f.screen!==source && f.at>=up.at);
      return {ms:frame.at-down.at,releaseToFrameMs:frame.at-up.at,firstResponseMs:first.at-up.at,frames:p.frames.length};
    },{source,destination});
    record('tap',{destination,...result});
    if (gateMs !== undefined && result.ms > gateMs) {
      record('gate-failed',{destination,gateMs,ms:result.ms});
      process.exitCode = 1;
    }
  }
  await tap(.616,.695,'settings');
  await page.selectOption('#speed','1');
  await page.waitForFunction(()=>!document.querySelector('#speed').disabled);
  await tap(.45,.67,'general');
  await tap(.09,.084,'settings');
} finally { await context.close(); }
