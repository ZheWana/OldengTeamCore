import assert from 'node:assert/strict';
import { startMcp } from './desktop.mjs';

export function readerDrag({evaluate, send, wait}) {
  const card = `document.querySelector('.tc-book-ai')`;
  const bounds = `(()=>{
    const el=${card}, box=el.getBoundingClientRect(), pane=el.parentElement.getBoundingClientRect();
    return {x:box.left-pane.left,y:box.top-pane.top,right:pane.right-box.right,bottom:pane.bottom-box.bottom};
  })()`;
  const point = selector => evaluate(`(()=>{const box=${card}.querySelector('${selector}').getBoundingClientRect();
    return {x:box.left+box.width/2,y:box.top+box.height/2}})()`);
  const mouse = (type, pos) => send('Input.dispatchMouseEvent',{type,...pos,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1});
  const stable = async () => {
    await wait(`${card}?.matches(':not(.is-entering,.is-morphing,.is-dragging)')`, 'reader panel settled');
    await wait(`Object.values(${bounds}).every(n=>n>=-1)`, 'reader panel within pane');
    return evaluate(bounds);
  };
  const drag = async (dx,dy) => {
    const from=await point('.tc-ai-title'), to={x:from.x+dx,y:from.y+dy};
    await mouse('mousePressed',from);
    try {
      assert.ok(await evaluate(`${card}.matches('.is-dragging') && [...${card}.querySelectorAll('iframe')].every(f=>getComputedStyle(f).pointerEvents==='none')`));
      await mouse('mouseMoved',to);
    } finally { await mouse('mouseReleased',to); }
    assert.ok(await evaluate(`[...${card}.querySelectorAll('iframe')].every(f=>getComputedStyle(f).pointerEvents!=='none')`));
    return stable();
  };
  const firstTurn = async () => {
    const button=await point('.tc-ai-turn');
    await mouse('mousePressed',button);
    try { assert.ok(await evaluate(`!${card}.matches('.is-dragging')`)); }
    finally { await mouse('mouseReleased',button); }
  };
  return {stable,drag,firstTurn};
}

export async function withBookAi(desktop, { evaluate, send, wait }, test) {
  const mcp = await startMcp(desktop);
  const tool = async (name, args = {}) => {
    const { result, error } = await mcp.call(name, args);
    assert.equal(error, undefined);
    const text = result.content[0].text;
    assert.ok(!result.isError, text);
    return JSON.parse(text);
  };
  const action = label => evaluate(`[...document.querySelectorAll('.tc-book-ai button')].find(b=>b.textContent===${JSON.stringify(label)}).click();true`);
  const ask = async text => {
    await wait(`!!document.activeElement.closest('.tc-book-ai .tc-ai-input-shell')`, 'focused native reader prompt');
    await send('Input.insertText',{text});
    await action('发送');
    const {events} = await tool('poll_obsidian_events');
    assert.equal(events.length,1);
    const [event] = events;
    assert.equal(event.type,'book_prompt');
    assert.equal(event.prompt,text);
    assert.equal(event.selection,null);
    assert.equal(event.book.bookPath,event.path);
    return event;
  };
  const reply = async (event,message,visual_type,widget_html) => {
    const result = await tool('reply_to_event',{event_id:event.id,message,visual_type,widget_html});
    assert.ok(result.displayed);
    await wait(`!!document.querySelector('.tc-book-ai[data-stage=replied]:not(.is-morphing) .tc-ai-answer')`, 'reader answer');
  };
  try { await test({tool,action,ask,reply}); }
  finally { await mcp.close(); }
}
