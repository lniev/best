import type { Shot, Step } from './index.js';

// This offline report only displays captured frames. No browser commands,
// user input or page-controlled HTML ever go into the report.
export function render(steps: Step[], final?: Shot) {
  const safe = (shot?: Shot) =>
    shot && /^image\/(png|jpeg|webp)$/.test(shot.mimeType) && /^[A-Za-z0-9+/=]+$/.test(shot.data)
      ? '<img alt="页面截图" src="data:' + shot.mimeType + ';base64,' + shot.data + '">'
      : '';
  const timeline = [...steps, { op: 'end', ok: true, duration: 1200, image: final }];
  const rows = timeline
    .map(
      (s, i) =>
        '<li><button data-i="' +
        i +
        '">' +
        (i + 1) +
        ' · ' +
        (s.op === 'end' ? '最终画面' : s.op + ' · ' + (s.ok ? '完成' : '未完成') + ' · ' + s.duration + ' ms') +
        '</button></li>',
    )
    .join('');
  const lost = steps.filter((s) => !s.ok).length;
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Everon · 网页验收记录</title>
<style>
body{font:15px system-ui;color:#24272c;max-width:1140px;margin:35px auto;padding:16px}
main{display:grid;grid-template-columns:265px minmax(0,1fr);gap:20px}
img{width:100%;border:1px solid #dadde0;border-radius:10px}
button{font:inherit;border:none;padding:9px;border-radius:8px;cursor:pointer}
li button{background:white;text-align:left;width:100%}button:hover,button.active{background:#dfeaff}
ul{padding:0;list-style:none;max-height:70vh;overflow:auto}p{color:#666c78}
#stage{align-self:start;position:sticky;top:10px}#time{width:100%;margin:0 0 15px;accent-color:#264279}
#play{color:white;background:#182a4a;margin-right:12px}
@media(max-width:680px){main{display:flex;flex-direction:column-reverse}#stage{width:100%;position:static}}
</style>
<h1>网页验收记录</h1><p>共 ${steps.length} 步 · ${lost} 步未完成　回放仅展示已记录的画面。请根据最终页面核验业务结果。</p>
<main><section><button id="play">▶ 回放</button><span id="pos"></span><ul>${rows}</ul></section>
<section id="stage"><input id="time" type="range" min="0" aria-label="回放进度">
<div id="shots">${timeline.map((s) => '<div hidden>' + (safe(s.image) || '本步没有录制画面') + '</div>').join('')}</div></section></main>
<script>
// browser-harness 0.1.16 video-template.html, MIT, Copyright (c) 2026 Browser Use
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const beatAt = t => { let i = beats.length - 1; while (i > 0 && t < starts[i]) i--; return i; };
const beats=${JSON.stringify(timeline.map((s) => s.duration))},starts=[];let end=0;
for (const ms of beats) {starts.push(end);end+=clamp(ms,850,3200)}
const slider=document.querySelector('#time'),play=document.querySelector('#play')
const framesList=document.querySelector('#shots').children,buttons=[...document.querySelectorAll('li button')]
slider.max=end
let timer,offset=end,previous=-1
function show(t){
  offset=clamp(t,0,end);slider.value=offset
  const i=beatAt(offset);if(previous===i)return;previous=i
  buttons.forEach((el,n)=>{el.classList.toggle('active',n===i);framesList[n].hidden=n!==i})
  document.getElementById('pos').textContent=(i+1)+' / '+beats.length
}
function pause(){clearInterval(timer);timer=null;play.textContent='▶ 回放'}
buttons.forEach((b,i)=>b.onclick=()=>{pause();show(starts[i])})
slider.oninput=()=>{pause();show(Number(slider.value))}
play.onclick=()=>{
 if(timer)return pause()
 const start=performance.now()-(offset===end?0:offset)
 play.textContent='暂停'
 timer=setInterval(()=>{show(performance.now()-start);if(offset>=end)pause()},70)
}
show(end)
</script></html>`;
}
