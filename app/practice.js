'use strict';
const graphics = new Map(), positions = new Map();
const roots = 'C C# D Eb E F F# G Ab A Bb B'.split(' ');
function shapeName(name, capo = +$('capo').value) {
  return name.replace(/^([A-G][#b]?)|\/([A-G][#b]?)$/g, (_, root, bass) =>
    (bass ? '/' : '') + roots[(pcOf(root || bass) + S.shift - capo + 48) % 12]);
}

function diagram(name) {
  const pos = positions.get(name) || 0;
  const key = name + ':' + pos;
  if (graphics.has(key)) return graphics.get(key);
  const shape = shapes[name]?.[pos];
  if (!shape) return '<small>Shape unavailable</small>';
  const {frets, baseFret, barres, fingers} = shape;
  const x = i => 24 + i * 18;
  const y = fret => 16 + fret * 20;
  const parts = [`<svg viewBox="0 0 132 116" role="img" aria-label="Low E to high E: ${frets.map(f => f < 0 ? 'mute' : f ? baseFret+f-1 : 'open').join(', ')}" fill="white" text-anchor="middle" font-size="12">`];
  for (let i = 0; i <= 5; i++) {
    parts.push(`<path d="M${x(i)} 26v80" stroke="white"/>`);
    if (i < 5) parts.push(`<path d="M24 ${26+i*20}h90" stroke="white" stroke-width="${!i && baseFret===1 ? 4 : 1}"/>`);
  }
  parts.push(`<text x="10" y="40">${baseFret}</text>`);
  for (const f of barres) parts.push(`<path d="M${x(frets.indexOf(f))} ${y(f)}H${x(frets.lastIndexOf(f))}" stroke="white" stroke-width="14" stroke-linecap="round"/>`);
  frets.forEach((f,i) => {
    if (f <= 0) parts.push(`<text x="${x(i)}" y="18" font-size="16">${f ? '×' : '○'}</text>`);
    else parts.push(`<circle cx="${x(i)}" cy="${y(f)}" r="8"/><text x="${x(i)}" y="${y(f)+4}" fill="black">${fingers[i] || ''}</text>`);
  });
  const result = parts.join('') + '</svg>';
  graphics.set(key,result);
  return result;
}

let changes = [], active = -2, pulse = -1;
function rebuildPractice() {
  changes = S.song.bars.flatMap(b => b.chords);
  active = -2;
  const cost = fret => changes.reduce((sum,c) => {
    const name = shapeName(c.name, fret);
    return sum + (/^(C|D|E|G|A|Am|Dm|Em|A7|D7|E7|G7)$/.test(name) ? 0 : shapes[name]?.[0]?.barres.length === 0 ? 1 : 3);
  }, fret * .12);
  const best = [0,1,2,3,4,5,6,7].sort((a,b) => cost(a)-cost(b))[0];
  $('suggest').textContent = best ? 'Try capo ' + best : 'Try open';
  $('suggest').onclick = () => { $('capo').value = best; $('capo').onchange(); };
  $('progression').replaceChildren(...changes.map(c => {
    const button = document.createElement('button');
    button.textContent = shapeName(c.name);
    button.onclick = () => seek(c.t,false);
    return button;
  }));
  if (enabled("chart")) renderSheet();
  layoutPractice();
}

function practiceFrame(now) {
  if (!$('strum').hidden && pulse !== Math.floor(now*2)) {
    pulse = Math.floor(now*2);
    const bar = barAt(Math.max(now,0));
    const steps = Math.round(bar.beats*2);
    const pattern = $('pattern').value;
    $('strum').innerHTML = Array.from({length:steps}, (_,i) =>
      `<span class="${i===Math.floor((now-bar.t)*2) ? 'lit' : ''}">${i%2 ? '&amp;' : 1+i/2} ${pattern[i%pattern.length]}</span>`).join('');
  }
  if ($('guitar').hidden && $('chart').hidden) return;
  const index = changes.findLastIndex(c => c.t <= Math.max(0,now));
  if (index === active) return;
  active = index;
  const name = changes[index] && shapeName(changes[index].name);
  $('cards').innerHTML = [-1,0,1].map(offset => {
    const event = changes[index+offset];
    if (!event) return '<div></div>';
    const label = shapeName(event.name);
    return `<div><small>${['Previous', 'Current', 'Next'][offset+1]}</small><strong>${esc(label)}</strong>${diagram(label)}</div>`;
  }).join('') || '';
  const count = shapes[name]?.length || 0;
  $('position').disabled = count < 2;
  $('position').textContent = count ? 'Shape ' + ((positions.get(name)||0)+1) + '/' + count : 'Shape —';
  $('position').onclick = () => { positions.set(name, ((positions.get(name)||0)+1)%count); active = -2; };
  for (const id of ['progression','chart']) {
    const panel = $(id);
    const previous = panel.querySelector('.lit');
    previous?.classList.remove('lit');
    previous?.removeAttribute('aria-current');
    const item = id==='chart' ? panel.querySelector('[data-index="'+index+'"]') : panel.children[index];
    if (!item) continue;
    item.classList.add('lit');
    item.setAttribute('aria-current', 'true');
    if (id==='progression') panel.scrollLeft = item.offsetLeft - panel.clientWidth/2 + item.clientWidth/2;
    else panel.scrollTop = item.offsetTop - panel.clientHeight/3;
  }
}

const octave = () => +$('octave').value;
const enabled = id => $('show-'+id).checked;
function showVocalContour() {
  return enabled('vocalContour') && $('mode').value !== 'Guitar' && !!S.song?.pitchContour?.length;
}
function layoutPractice() {
  $('guitar').hidden = !enabled('guitar') || !changes.length;
  $('emptyChords').hidden = !enabled('guitar') || !!changes.length || !!S.song?.sheet;
  $('strum').hidden = !enabled('strum');
  $('vocalContourLabel').hidden = !S.song?.pitchContour?.length || $('mode').value === 'Guitar';
  $('vocalContourName').textContent = S.song?.guideStems?.lead ? 'Lead vocal pitch' : 'Vocal pitch';
  $('score').hidden = !enabled('live') && !enabled('reference') && !showVocalContour() && $('vocalContourLabel').hidden;
  $('karaoke').hidden = !enabled('lyrics') || !(S.karaokeLines?.length || S.sheetLines?.length);
  $('sheetGuide').hidden = !S.song || S.songId === 'exercise';
  $('guideStatus').textContent = S.song?.attachedMelody || (S.song?.sheet && S.song.notes.length)
    ? 'Melody attached' : S.song?.sheet ? 'Chord tones · harmony practice' : '';
  if (S.song?.lyricTiming === 'approximate') $('guideStatus').textContent += ' Lyrics timing is approximate.';
  $('editMelody').hidden = !S.song?.notes.length || S.songId === 'exercise';
  $('attachGuide').textContent = S.song?.notes.length ? 'Replace melody' : 'Add melody';
  if (enabled('chart') && $('chart').hidden && S.song) renderSheet();
  $('chart').hidden = !enabled('chart');
  $('stage').classList.toggle('guitarOnly',$('score').hidden);
  active = -2;
  pulse = -1;
  setBusGains();
}
function preset(mode) {
  $('mode').value = mode;
  for (const input of $('practiceModes').querySelectorAll('input')) input.checked = input.value === mode;
  const guitar = mode === 'Guitar', free = mode === 'Free Practice';
  const values = {live:!guitar,reference:!guitar,guitar:guitar || mode==='Sing & Play',
    lyrics:!guitar,chart:!!(S.song?.sheet || S.song?.tablature),strum:guitar,original:!free,piano:!free && !guitar,backing:!free};
  for (const [id,value] of Object.entries(values)) $('show-'+id).checked = value;
  layoutPractice();
}
function setupPractice() {
  $('show-vocalContour').checked = store.get('vocalContour',true);
  $('show-vocalContour').onchange = e => { store.set('vocalContour',e.target.checked); layoutPractice(); };
  for (let i=0;i<=11;i++) $('capo').add(new Option(i,i));
  const labels = {live:'Live pitch graph', reference:'Reference melody', guitar:'Guitar diagrams',
    chart:'Chord sheet', lyrics:'Lyrics', strum:'Strumming guide', original:'Original audio',
    piano:'Guide piano', backing:'Piano chords', click:'Metronome', camera:'Camera'};
  for (const [id,label] of Object.entries(labels)) {
    const row = document.createElement('label');
    row.innerHTML = `<input type="checkbox" id="show-${id}"> <span>${label}</span>`;
    if (id === 'original') row.lastChild.id = 'recordingLayerLabel';
    $('switches').append(row);
    row.firstChild.onchange = () => {
      if (id==='click') $('clickBtn').click();
      if (id==='camera') toggleCamera();
      layoutPractice();
    };
  }
  $('cameraBtn').onclick = () => { $('show-camera').checked = !enabled('camera'); toggleCamera(); };
  $('options').onclick = () => { $('show-click').checked = S.click; $('layers').showModal(); };
  $('mode').onchange = $('practiceModes').onchange = e => preset(e.target.value);
  $('capo').onchange = () => { store.set('capo.' + S.songId,+$('capo').value); rebuildPractice(); };
  $('pattern').onchange = layoutPractice;
  $('octave').onchange = () => { store.set('octave.' + S.songId,octave()); prepare(); retime(); };
  $('exercise').onchange = e => { exercise(e.target.value); e.target.value=''; };
  preset('Sing & Play');
}

function practiceSong(title, tempo, totalBeats, notes=[], chords=[], meter=[4,4]) {
  const beats = meter[0] * 4 / meter[1];
  const bars = Array.from({length:Math.ceil(totalBeats/beats)}, (_,i) =>
    ({t:i*beats,n:i+1,pass:1,beats,ts:meter,chords:[]}));
  for (const c of chords) bars[Math.floor(c.t/beats)].chords.push(c);
  for (const n of notes) { n.bar = Math.floor(n.t/beats)+1; n.lyric ??= ''; }
  return {format:'sing-app/1',title,key:'C',tempo,totalBeats,bars,notes};
}

function exercise(title) {
  if (!title) return;
  preset('Singing');
  if (title==='Reference melody') {
    if (!S.song.notes.length) return toast('Open a song with melody notes first.');
    seek(0,false);
    return;
  }
  const span = S.myHi-S.myLo;
  const scale = [0,2,4,5,7,9,11,12].filter(n => n<=span);
  if (title==='Warm-up') scale.splice(5);
  const tonic = S.myLo + Math.floor((span-scale.at(-1))/2);
  let sequence = scale.concat(scale.slice(0,-1).reverse());
  if (title==='Intervals' && scale.length>1) sequence = scale.slice(1).flatMap(n => [0,n]);
  if (title==='Sustain') sequence = [0,0,0].map(() => Math.round(scale.at(-1)/2));
  if (title==='Free singing') sequence = [];
  const step = title==='Sustain' ? 6 : 1;
  const notes = sequence.map((n,i) => ({
    t:i*step,dur:step===6 ? 5 : .94,midi:tonic+n,
    lyric:title==='Sa Re Ga Ma' ? 'Sa Re Ga Ma Pa Dha Ni Sa'.split(' ')[scale.indexOf(n)]
      : title==='Warm-up' ? 'Ma' : roots[(tonic+n)%12]
  }));
  S.shift=0;
  $('transpose').value=0;
  $('octave').value=0;
  openSong(practiceSong(title,72,sequence.length*step || 720,notes),'exercise');
  if (!notes.length) {
    if (!micStream) $('micBtn').click();
    start(0,false);
  }
}

let cameraRequest = 0;
function stopCamera() {
  cameraRequest++;
  const video=$('cameraView');
  video.srcObject?.getTracks().forEach(track=>track.stop());
  video.srcObject=null;
  video.hidden=true;
  $('show-camera').checked=false;
  $('cameraBtn').setAttribute('aria-pressed','false');
  $('stage').classList.remove('camera-on');
}
async function toggleCamera() {
  if (!enabled('camera')) return stopCamera();
  const request = ++cameraRequest;
  try {
    const stream=await navigator.mediaDevices.getUserMedia({video:{width:640},audio:false});
    if (request !== cameraRequest) return stream.getTracks().forEach(track=>track.stop());
    $('cameraView').srcObject=stream;
    $('cameraView').hidden=false;
    $('cameraBtn').setAttribute('aria-pressed','true');
    $('stage').classList.add('camera-on');
  } catch {
    if (request !== cameraRequest) return;
    stopCamera();
    toast('Camera unavailable. Check browser permissions.');
  }
}
addEventListener('pagehide',()=>{
  stopCamera();
  stopPracticeRecording();
  micOff('all');
  stopMedia();
});
