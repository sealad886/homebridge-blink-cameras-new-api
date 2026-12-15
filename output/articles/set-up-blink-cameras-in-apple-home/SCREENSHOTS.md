# Screenshot provenance and reproduction

These images use the production settings UI with synthetic cameras. Verify
recording and playback separately on your own Home setup.

Captured on 14 December 2026 from the source at
`2f4e790d3fb7f9b9eb695df472bc5d252f559ae2` (`2.0.2-beta.2`) using the
synthetic preview harness and compiled settings validator in an isolated
build snapshot.

## Source and scope

- [Synthetic preview harness](../../../scripts/preview-plugin-ui.mjs) and its
  compiled settings validator.
- Actual [UI templates, styles and scripts](../../../src/homebridge-ui/public/).
- Puppeteer 25.17.0, Chrome for Testing 156.0.8078.47, and Node.js 26.15.0 on macOS arm64.
- Viewport 1000 × 1500 CSS pixels, device scale 1.5; the source harness's 800 CSS-pixel
  content area produces 1200-pixel-wide images.
- Capture of `.blink-ui`, excluding synthetic host controls. The camera picture
  expands the first camera disclosure and ends after its first system group.
- No image editing, replacement styles, real credentials or provider calls.
  Keyboard focus is cleared after navigation. The discovery timestamp comes from
  the synthetic inventory created when the harness starts.
- Browser requests outside the loopback origin and data URLs are blocked.

| Image | Actual UI section | Illustrated controls |
| --- | --- | --- |
| [Camera selection](images/cameras-in-home.png) | Cameras in Home | Camera inclusion, naming, motion, and recording controls |
| [Live video and audio](images/live-viewing-sound.png) | Live viewing & sound | Viewing, picture quality and listening audio |
| [Recording setup](images/recording-setup.png) | HomeKit recording | Camera selection, prerequisites, and the collapsed clip timing and storage section |

## Reproduce

From a checkout at the cited revision, use its supported Node.js runtime:

```sh
npm ci --ignore-scripts
npm run build
node scripts/preview-plugin-ui.mjs --check
node scripts/preview-plugin-ui.mjs 8891
```

Use an existing local Puppeteer installation and a compatible Chromium build.
Set `BLINK_DOCS_PUPPETEER` to its public ES-module entry point if it is outside
the project module search path. Set `PUPPETEER_EXECUTABLE_PATH` to select an
installed browser executable when needed.
In another terminal, save this code as a temporary `capture-blink-docs.mjs` at the
repository root and run `node capture-blink-docs.mjs`:

```js
const { default: puppeteer } = await import(process.env.BLINK_DOCS_PUPPETEER || 'puppeteer');
import fs from 'node:fs/promises';
const out='output/articles/set-up-blink-cameras-in-apple-home/images';
const browser=await puppeteer.launch({headless:true});
try {
 const page=await browser.newPage();await page.setViewport({width:1000,height:1500,deviceScaleFactor:1.5});
 await page.setRequestInterception(true);page.on('request',r=>r.url().startsWith('http://127.0.0.1:8891/')||r.url().startsWith('data:')?r.continue():r.abort());
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 for(const [name,label] of [['cameras-in-home','Cameras in Home'],['live-viewing-sound','Live viewing & sound'],['recording-setup','HomeKit recording']]){
  await page.goto('http://127.0.0.1:8891/',{waitUntil:'networkidle0'});
  await page.waitForSelector('#settingsNavigation button');
  await page.evaluate(label=>[...document.querySelectorAll('#settingsNavigation button')].find(b=>b.textContent===label).click(),label);
  await page.waitForFunction(label=>document.querySelector('#sectionTitle')?.textContent===label,{},label);
  if(name==='cameras-in-home')await page.click('.blink-camera summary');
  await page.waitForNetworkIdle();
  await page.evaluate(()=>{document.activeElement.blur();window.scrollTo(0,0);});
  const ui=await page.$('.blink-ui');
  if(name==='cameras-in-home'){
   const clip=await page.evaluate(()=>{const u=document.querySelector('.blink-ui').getBoundingClientRect(),card=document.querySelector('.blink-system').getBoundingClientRect();return{x:u.x+scrollX,y:u.y+scrollY,width:u.width,height:card.bottom-u.top+12};});
   await page.screenshot({path:out+'/'+name+'.png',clip,captureBeyondViewport:true});
  }else await ui.screenshot({path:out+'/'+name+'.png'});
  console.log('Captured '+name);
 }
 if(errors.length)throw new Error(errors.join('\n'));
 console.log('Current main UI images captured with external requests blocked.');
} finally {await browser.close();}
```

Review all three images after capture. Stop the preview server and discard the
temporary capture script when done. Preserve this note's distinction between
synthetic UI illustrations and physical recording/playback evidence.

## Historical capture

The [recording activity screenshot](images/recording-activity.png) was captured
on November 16, 2026 with the synthetic `backlog` preset. It shows clip
preparation and queue pressure in the earlier HomeKit recording screen. The
current walkthrough uses the three captures listed above.
