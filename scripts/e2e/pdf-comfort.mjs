import assert from 'node:assert/strict';

// Run the same coordinate and paint checks in Electron and Android WebView.
export async function pdfComfort({evaluate,wait,btn},number,words) {
  const page = `document.querySelector('.tc-pdf-page[data-page="${number}"]')`;
  const stats = `(()=>{
    const p=${page}, stage=p.querySelector('.tc-pdf-stage'),c=stage.querySelector('canvas');
    const line=[...stage.querySelectorAll('.tc-pdf-text span')].find(e=>e.textContent.startsWith('${words}'));
    const mark=stage.querySelector('.tc-pdf-mark.pdf-text.tc-ink-green');
    const range=document.createRange();range.selectNodeContents(line);
    const r=range.getBoundingClientRect(),m=mark.getBoundingClientRect(),s=stage.getBoundingClientRect();
    return {width:c.width,stage:s.width,shell:p.getBoundingClientRect().width,
      error:Math.max(...['left','right','top','bottom'].map(k=>Math.abs(r[k]-m[k]))),
      rect:[(m.left-s.left)/s.width,(m.top-s.top)/s.height,m.width/s.width,m.height/s.height],
      filter:getComputedStyle(c).filter,markFilter:getComputedStyle(mark).filter,color:getComputedStyle(mark).backgroundColor,
      paper:c.getContext('2d').getImageData(2,2,1,1).data[0]};
  })()`;
  const before=await evaluate(stats);
  const papers={};
  for (const id of ['paper','green','white']) {
    await evaluate(`document.querySelector('.tc-reader-colors button[data-paper="${id}"]').click()`);
    const sample=papers[id]=await evaluate(stats);
    assert.equal(sample.markFilter,'none');
    assert.equal(sample.color,before.color);
    assert.equal(sample.paper,before.paper);
    assert.deepEqual(sample.rect,before.rect);
    if(id==='white')assert.equal(sample.filter,'none');
    else assert.match(sample.filter,/sepia/);
  }
  assert.notEqual(papers.paper.filter,papers.green.filter);
  await evaluate(`(()=>{window.cropFrames={count:0,blank:0};const sample=()=>{
    const c=${page}?.querySelector('canvas');if(!c?.width||!c.height||!c.offsetWidth)cropFrames.blank++;
    if(++cropFrames.count<50)requestAnimationFrame(sample);
  };sample()})()`);
  await btn('深色护眼');
  await btn('自动切白边');
  const ready = `(()=>{const p=${page},s=p?.querySelector('.tc-pdf-stage'),t=s?.querySelector('.tc-pdf-text');return t?.textContent.includes('${words}') && Math.abs(t.offsetWidth-s.offsetWidth)<2 && s.querySelector('canvas').width>${before.width}})()`;
  await wait(ready,'higher resolution cropped page');
  await wait('cropFrames.count===50','crop paint frames');
  const cropped=await evaluate(stats);
  const frames=await evaluate('cropFrames');
  assert.equal(frames.blank,0);
  assert.ok(cropped.stage>cropped.shell*1.06 && cropped.error<3,JSON.stringify(cropped));
  assert.match(cropped.filter,/invert/);
  assert.equal(cropped.markFilter,'none');
  assert.equal(cropped.color,before.color);
  assert.ok(cropped.paper>240);
  await btn('自动切白边');
  await wait(`${page}.querySelector('canvas').width===${before.width} && ${page}.querySelector('.tc-pdf-text')?.textContent.includes('${words}')`,'restore full page');
  const restored=await evaluate(stats);
  for(const state of [cropped,restored]) {
    assert.ok(state.error<3,JSON.stringify(state));
    state.rect.forEach((n,i)=>assert.ok(Math.abs(n-before.rect[i])<.001));
  }
  await btn('自动切白边');
  await wait(ready,'re-enable crop');
  return {before,papers,cropped,restored,frames};
}
