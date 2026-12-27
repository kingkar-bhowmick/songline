'use strict';
// Fold windowed Goertzel energies into 12 pitch classes, then match triads.
function estimateChord(samples, rate) {
  const chroma = new Float32Array(12);
  for (let midi=40; midi<=83; midi++) {
    const coeff = 2*Math.cos(2*Math.PI*440*2**((midi-69)/12)/rate);
    let a=0, b=0;
    for (const sample of samples) {
      const next = sample + coeff*a - b;
      b=a;
      a=next;
    }
    chroma[midi%12] += Math.sqrt(Math.max(0,a*a+b*b-coeff*a*b));
  }
  const peak=Math.max(...chroma);
  let best=0, name='';
  for (let root=0;root<12;root++) {
    for (const third of [3,4]) {
      const tones=[chroma[root],chroma[(root+third)%12],chroma[(root+7)%12]];
      if (Math.min(...tones)<peak*.07) continue;
      const score = tones[0]+tones[1]+tones[2];
      if (score>best) { best=score; name=roots[root]+(third===3?'m':''); }
    }
  }
  return best>2 ? name : '';
}

async function analyzeAudio(file, tempo, mode = $('extract').value, progress = toast) {
  const bytes = await file.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  const cacheKey = [hash.join('.'),tempo,mode].join('/');
  const saved = (await dbAll()).find(r=>r.song.cacheKey===cacheKey);
  if (saved) return saved.song;
  const rate=8000;
  const decoder = new OfflineAudioContext(1,1,rate);
  const buffer = await decoder.decodeAudioData(bytes);
  const data = buffer.getChannelData(0);
  if (buffer.numberOfChannels>1) {
    const right=buffer.getChannelData(1);
    for (let i=0;i<data.length;i++) data[i]=(data[i]+right[i])/2;
  }
  const notes=[], chords=[];
  const secondsToBeat = t => t*tempo/60;
  const hop=800;
  for (let i=0;i<data.length;i+=hop) {
    const t=secondsToBeat(i/rate);
    if (mode!=='melody' && i%(5*hop)===0) {
      const frame=data.slice(i,i+2400);
      for (let j=0;j<frame.length;j++) frame[j]*=.5-.5*Math.cos(2*Math.PI*j/frame.length);
      const name=estimateChord(frame,rate);
      if (name && name!==chords.at(-1)?.name) chords.push({t,name});
    }
    if (mode!=='chords') {
      const pitch=detectPitch(data.subarray(i,i+hop),rate);
      if (pitch!==null) {
        const midi=Math.round(pitch), dur=secondsToBeat(Math.min(hop,data.length-i)/rate);
        const prev=notes.at(-1);
        if (prev && prev.midi===midi && t-prev.t-prev.dur<.001) prev.dur+=dur;
        else notes.push({t,dur,midi});
      }
    }
    if (i%(hop*100)===0) {
      progress('Analyzing locally… '+Math.floor(100*i/data.length)+'%');
      await new Promise(resolve=>setTimeout(resolve,0));
    }
  }
  const song=practiceSong(file.name,tempo,secondsToBeat(buffer.duration),notes,chords);
  return {...song,audio:file,cacheKey};
}

const original = new Audio();
let audioURL, mediaRunning=false;
function detachMedia() {
  original.pause();
  mediaRunning=false;
  if (audioURL) URL.revokeObjectURL(audioURL);
  audioURL=null;
  $('videoHost').replaceChildren();
}
function attachMedia(song) {
  detachMedia();
  if (song.audio instanceof Blob) {
    audioURL=URL.createObjectURL(song.audio);
    original.src=audioURL;
  }
  if (/^[\w-]{11}$/.test(song.youtube || '')) {
    const frame=document.createElement('iframe');
    frame.title='YouTube backing video';
    frame.allow='autoplay';
    frame.src='https://www.youtube.com/embed/'+song.youtube+'?enablejsapi=1&origin='+encodeURIComponent(location.origin);
    frame.onload=()=>{ mediaRunning=false; };
    $('videoHost').append(frame);
  }
  $('show-chart').checked=!!song.sheet;
  if (song.sheet) $('show-guitar').checked=true;
  if (song.notes.length && !song.bars.some(b=>b.chords.length) && $('mode').value==='Guitar') preset('Singing');
}
function videoCommand(func,...args) {
  $('videoHost').firstChild?.contentWindow.postMessage(JSON.stringify({event:'command',func,args}),'https://www.youtube.com');
}
function stopMedia() {
  original.pause();
  videoCommand('pauseVideo');
  mediaRunning=false;
}
function syncMedia(beat) {
  if (!audioURL && !$('videoHost').firstChild) return;
  const run=T.playing && beat>=T.countEnd && enabled('original');
  const seconds=beat*60/S.song.tempo;
  if (!run) { if (mediaRunning) stopMedia(); return; }
  if (audioURL) {
    if (!mediaRunning || Math.abs(original.currentTime-seconds)>.25) original.currentTime=seconds;
    if (original.playbackRate!==S.tempoPct/100) original.playbackRate=S.tempoPct/100;
    if (!mediaRunning) original.play().catch(()=>toast('Could not start original audio.'));
  } else if (!mediaRunning) {
    videoCommand('seekTo',seconds,true);
    videoCommand('setPlaybackRate',S.tempoPct/100);
    videoCommand('playVideo');
  }
  mediaRunning=true;
}

let importing=false;
function importTempo() {
  if (!$('importTempo').valueAsNumber || !$('importTempo').checkValidity()) throw Error('Choose a BPM from 30 to 300.');
  return +$('importTempo').value;
}

function readMidi(bytes,title) {
  const midi=new Midi(bytes);
  const tempo=midi.header.tempos[0]?.bpm || 120;
  const track=midi.tracks.find(t=>!t.instrument.percussion && t.notes.length);
  if (!track) throw Error('No pitched MIDI track found.');
  const notes=[];
  for (const note of track.notes) {
    const t=note.time*tempo/60, dur=note.duration*tempo/60;
    const prev=notes.at(-1);
    if (prev?.t===t) {
      if (prev.midi>=note.midi) continue;
      notes.pop();
    } else if (prev && prev.t+prev.dur>t) prev.dur=t-prev.t;
    notes.push({t,dur,midi:note.midi});
  }
  toast('Using the first pitched MIDI track.');
  return practiceSong(title,tempo,midi.duration*tempo/60,notes);
}

const chordToken=/^[A-G][#b]?(?:maj|min|m|dim|aug|sus|add|M|[0-9+#b°()-])*(?:\/[A-G][#b]?)?$/;
function parseSheet(text,title) {
  const chords=[], rows=[];
  const add = name => {
    const index=chords.length;
    chords.push({name:name.replace('min','m'),t:index*4});
    return index;
  };
  for (const raw of text.split(/\r\n?|\n/)) {
    const line=raw.replace(/\t/g,'    ').replace(/\u00a0/g,' ').replace(/♯/g,'#').replace(/♭/g,'b')
      .replace(/\[\/?(?:tab|ch)\]/gi,'');
    if (/^\s*Capo\s*:?\s*(?:fret\s*)?\d+\s*$/i.test(line)) continue;
    const directive=line.match(/^\{(title|t|comment|c):\s*(.*?)\}$/i);
    if (directive) {
      if (/^t/i.test(directive[1])) title=directive[2];
      else rows.push(directive[2]);
      continue;
    }
    const tokens=[...line.matchAll(/[^\s|:%]+/g)];
    if (tokens.length && tokens.every(m=>chordToken.test(m[0]))) {
      rows.push(tokens.map(m=>({index:add(m[0]),col:m.index})));
      continue;
    }
    let lyric='', end=0;
    const row=[];
    for (const m of line.matchAll(/\[([^\]]+)\]/g)) {
      if (!chordToken.test(m[1])) continue;
      lyric+=line.slice(end,m.index);
      row.push({index:add(m[1]),col:lyric.length});
      end=m.index+m[0].length;
    }
    if (row.length) rows.push(row);
    rows.push(lyric+line.slice(end));
  }
  if (!text.trim()) throw Error('Paste a chord sheet first.');
  return {...practiceSong(title || 'Practice sheet',importTempo(),Math.max(4,chords.length*4),[],chords),
    sheet:rows,localId:'sheet-'+crypto.randomUUID()};
}

function renderSheet() {
  let cursor=0;
  const rows=S.song.sheet || changes.flatMap((c,i)=>{
    const end=changes[i+1]?.t ?? Infinity;
    const line=[];
    while (cursor<S.song.notes.length && S.song.notes[cursor].t<end) {
      const note=S.song.notes[cursor++];
      if (note.t>=c.t && note.lyric) line.push(note.lyric);
    }
    return [[{index:i,col:0}],line.join(' ')];
  });
  const chart=$('chart');
  chart.replaceChildren();
  for (const row of rows) {
    if (typeof row==='string') chart.append(row);
    else {
      let col=0;
      for (const cell of row) {
        const tag=document.createElement('b');
        tag.textContent=shapeName(changes[cell.index].name);
        tag.dataset.index=cell.index;
        const spaces=clamp(cell.col-col,col ? 1 : 0,500);
        chart.append(' '.repeat(spaces),tag);
        col+=spaces+tag.textContent.length;
      }
    }
    chart.append('\n');
  }
  if (!rows.length) chart.textContent='No chord sheet for this song.';
}

async function importSong(file) {
  if (/\.json$/i.test(file.name)) return JSON.parse(await file.text());
  if (/\.midi?$/i.test(file.name)) return {...readMidi(await file.arrayBuffer(),file.name),localId:'midi-'+crypto.randomUUID()};
  if (/\.(mp3|wav)$/i.test(file.name)) return analyzeAudio(file,importTempo());
  if (/\.(txt|cho|chopro|chordpro|pro|tab)$/i.test(file.name)) return parseSheet(await file.text(),file.name);
  throw Error('Unsupported song type.');
}
function setupImports() {
  $('addSheet').onclick=async()=>{
    try {
      await keepSong(parseSheet($('paste').value,$('sheetTitle').value));
      closeLibrary();
    } catch (e) { toast(e.message); }
  };
  $('pair').onclick=async()=>{
    try {
      const url=new URL($('youtube').value);
      if (!/^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)$/.test(url.hostname)) throw Error();
      const id=url.searchParams.get('v') || url.pathname.split('/').pop();
      if (!/^[\w-]{11}$/.test(id) || !S.song) throw Error();
      await keepSong({...S.song,title:S.song.title+' · YouTube',youtube:id,audio:null,cacheKey:null,localId:'video-'+id});
      closeLibrary();
    } catch { toast('Open a song and enter a valid YouTube URL.'); }
  };
}

// The sheet timeline is approximate. Attach a separate performance for vocal targets.
function sheetLyricLines(song) {
  const events = song.bars.flatMap(bar => bar.chords), lines = [];
  let start = 0;
  for (const [i, row] of song.sheet.entries()) {
    if (Array.isArray(row)) start = events[row[0]?.index]?.t ?? start;
    else if (Array.isArray(song.sheet[i-1]) && row.trim() && !/^\s*\[/.test(row) && !/^\s*[eBGDAE]?\|/.test(row)) {
      lines.push({start, text:row.trim()});
    }
  }
  return lines;
}

function setupGuide() {
  $('attachGuide').onclick = () => {
    $('guideMessage').textContent = '';
    $('guideDialog').showModal();
  };
  $('saveGuide').onclick = async () => {
    const button = $('saveGuide'), message = $('guideMessage'), file = $('guideFile').files[0];
    if (!file) {
      message.textContent = 'Choose a melody file first.';
      $('guideFile').focus();
      return;
    }
    const offsetInput = $('guideOffset');
    const offset = offsetInput.value === '' ? 0 : offsetInput.valueAsNumber;
    if (offsetInput.validity.badInput || !Number.isFinite(offset)) {
      message.textContent = 'Enter an offset in seconds.';
      offsetInput.focus();
      return;
    }
    const song = S.song, id = S.songId;
    button.disabled = true;
    try {
      let source;
      if (/\.(wav|mp3)$/i.test(file.name)) source = await analyzeAudio(file, song.tempo, 'melody', text => { message.textContent = text; });
      else if (/\.midi?$/i.test(file.name)) source = readMidi(await file.arrayBuffer(), file.name);
      else if (/\.json$/i.test(file.name)) source = JSON.parse(await file.text());
      if (!Array.isArray(source?.notes) || !(source.tempo > 0)) throw Error('Choose a supported melody file.');
      const ratio = song.tempo/source.tempo, shift = offset*song.tempo/60;
      const notes = source.notes.flatMap(note => {
        const t = note.t*ratio + shift, end = t + note.dur*ratio;
        if (!Number.isFinite(t) || !Number.isFinite(end) || !Number.isInteger(note.midi) ||
            note.midi<0 || note.midi>127 || end<=Math.max(0,t)) return [];
        return [{t:Math.max(0,t),dur:end-Math.max(0,t),midi:note.midi,lyric:typeof note.lyric==='string' ? note.lyric : ''}];
      }).sort((a,b)=>a.t-b.t);
      if (!notes.length) throw Error('No usable melody notes found at this offset.');
      if (S.song !== song) throw Error('The active song changed. Reopen its melody dialog.');
      const total = notes.reduce((end,n)=>Math.max(end,n.t+n.dur),song.totalBeats);
      const timeline = practiceSong(song.title,song.tempo,total,notes);
      const updated = {...song,notes,bars:song.bars.concat(timeline.bars.slice(song.bars.length)),totalBeats:total};
      await dbPut({id,song:updated,added:Date.now()});
      openSong(updated,id);
      $('guideFile').value = '';
      $('guideDialog').close();
      toast('Melody saved with this sheet.');
    } catch (error) { message.textContent = error.message; }
    finally { button.disabled = false; }
  };
}
