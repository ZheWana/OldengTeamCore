import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { listenLocal, until } from './desktop.mjs';

// Short PCM test signal. Keep the real requestUrl, decoder, Web Audio graph,
// media element and sentence-end events in both Obsidian hosts.
function wav(speed) {
  const rate = 16000, n = Math.round(rate * 1.6 / speed);
  const out = Buffer.alloc(44 + n * 2);
  out.write('RIFF'); out.writeUInt32LE(out.length - 8, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(900 * Math.sin(i * 2 * Math.PI * 300 / rate) * Math.min(1,i / 200,(n-i)/200)), 44 + i * 2);
  return out;
}

export async function speechFixture() {
  const requests = [];
  const server = createServer(async (req,res) => {
    if (req.method !== 'POST' || req.url !== '/speech') return res.writeHead(404).end();
    try {
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      const {input,speed,voice} = JSON.parse(Buffer.concat(chunks));
      assert.ok(input.trim() && voice && speed >= .5 && speed <= 2);
      const bytes=wav(speed);
      requests.push({input:input.slice(0,60),speed,voice,bytes:bytes.length});
      res.writeHead(200,{'Content-Type':'audio/wav','Content-Length':bytes.length}).end(bytes);
    } catch { res.writeHead(400).end(); }
  });
  const url=await listenLocal(server);
  return {requests, endpoint:url+'/speech',port:new URL(url).port, close:()=>{server.close();server.closeAllConnections();}};
}

export async function exerciseSpeech({evaluate,press,capture,fixture,mobile=false,whilePlaying}) {
  const plugin=`app.plugins.plugins['team-core']`;
  const original=await evaluate(`${plugin}.teamCoreSettings.ttsEndpoint`);
  const state=()=>evaluate(`(()=>{
    const v=app.workspace.activeLeaf.view,t=v.tts,a=t?.audio,b=t?.bar;
    const rect=b?.getBoundingClientRect(),foot=v.contentEl.querySelector('${mobile?'.tc-thumb':'.tc-reader-bottom'}')?.getBoundingClientRect();
    const marks=[...v.contentEl.querySelectorAll('.tc-tts-mark')].filter(m=>getComputedStyle(m).backgroundColor!=='rgba(0, 0, 0, 0)').map(m=>m.getBoundingClientRect()).filter(r=>r.width>0 && r.height>0);
    return {playing:t?.isPlaying,active:t?.active,visible:!!b?.offsetWidth,index:t?.index,speed:t?.speed,
      context:t?.audioCtx?.state,media:a?.currentTime,paused:a?.paused,live:a?.srcObject?.getAudioTracks()[0]?.readyState,
      duration:t?.currentSource?.buffer?.duration,peak:t?.currentSource?.buffer?.getChannelData(0).slice(0,2048).reduce((n,x)=>Math.max(n,Math.abs(x)),0),
      mark:marks[0] && [marks[0].x,marks[0].y,marks[0].width],bar:rect && [rect.left,rect.right,rect.bottom],footer:foot?.top,
      overflow:b && b.scrollWidth-b.clientWidth,width:innerWidth,preview:t?.previewBtn?.textContent.slice(0,60)};
  })()`);
  let last;
  const check=(label,predicate)=>until(async()=>{last=await state();return predicate(last)&&last;},label,12000);
  const live=s=>s.playing && !s.paused && s.live==='live' && s.context==='running' && s.duration>1 && s.peak>.01 && s.mark;
  try {
    // Silence only the fixture's output sink, leaving PCM, graph and timing intact.
    await evaluate(`(()=>{const root=app.workspace.activeLeaf.view.contentEl;
      root.addEventListener('play',e=>{if(e.target.matches('.tc-tts-audio'))e.target.volume=0},true);
      const observer=new MutationObserver(()=>{const audio=root.querySelector('.tc-tts-audio');if(audio){audio.volume=0;observer.disconnect()}});
      observer.observe(root,{childList:true,subtree:true});return true})()`);
    await evaluate(`${plugin}.teamCoreSettings.ttsEndpoint=${JSON.stringify(fixture.endpoint)};true`);
    await press('听书');
    const open=await check('decoded WAV playing with sentence highlight',s=>live(s)&&s.visible&&s.media>0&&s.index>=1);
    assert.ok(open.bar[0]>=0 && open.bar[1]<=open.width+1 && open.overflow<=1 && open.bar[2]<=open.footer+1,JSON.stringify(open));
    await capture('tts-open',['.tc-tts-hide','.tc-tts-close','.tc-tts-play',...(mobile?['.tc-thumb [aria-label="进度"]']:[])]);
    await press('收起听书栏');
    const hidden=await check('collapsed floating player',s=>live(s)&&!s.visible);
    const advanced=await check('media and highlights advance while collapsed',s=>live(s)&&!s.visible&&s.media>hidden.media+.25&&s.index>hidden.index&&String(s.mark)!==String(hidden.mark));
    await capture('tts-hidden',['.tc-reader-top [aria-label="听书"]']);
    await press('听书');
    const expanded=await check('restore without restart',s=>live(s)&&s.visible&&s.index>=advanced.index&&s.media>=advanced.media);
    await press('下一句');
    const next=await check('skip forward',s=>live(s)&&s.index>expanded.index);
    await press('上一句');
    await check('skip back',s=>live(s)&&s.index<next.index);
    await press('切换语速');
    const faster=await check('new speed applied to decoded audio',s=>live(s)&&s.speed===1.25&&Math.abs(s.duration-1.28)<.01);
    assert.ok(fixture.requests.some(r=>r.speed===1)&&fixture.requests.some(r=>r.speed===1.25));
    await until(()=>evaluate(`app.vault.adapter.read(app.vault.configDir+'/plugins/team-core/data.json').then(s=>JSON.parse(s).readingPreferences?.ttsSpeed===1.25)`),'persisted narration speed');
    await whilePlaying?.();
    await press('关闭听书');
    const stopped=await check('stop releases audio and marks',s=>!s.visible&&!s.active&&!s.playing&&s.paused&&!s.live&&!s.context&&!s.mark);
    return {open,hidden,advanced,expanded,next,faster,stopped,requests:fixture.requests};
  } catch (error) {
    console.error('Speech state',last,fixture.requests.slice(-2));
    throw error;
  } finally { await evaluate(`${plugin}.teamCoreSettings.ttsEndpoint=${JSON.stringify(original)};true`); }
}
