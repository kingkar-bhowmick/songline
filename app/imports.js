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

let analyzingAudio = false;
async function analyzeAudio(...args) {
  if (recordingActive()) throw Error('Stop recording before analyzing audio.');
  if (analyzingAudio) throw Error('Audio analysis is already running.');
  analyzingAudio = true;
  try { return await analyzeAudioFile(...args); }
  finally { analyzingAudio = false; }
}

async function analyzeAudioFile(file, tempo, mode = 'chords', progress = toast, task = {}, meter = [4,4], tagTempo, variant = '') {
  const bytes = await file.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  const cacheKey = ['audio-v2', Array.from(hash, b => b.toString(16).padStart(2,'0')).join(''), tempo || 'auto', mode, meter.join('-'), variant].join('/');
  const saved = (await dbAll()).find(r=>r.song.cacheKey===cacheKey);
  if (saved) return {...saved.song, fromAnalysisCache:true};
  const rate=8000;
  const decoder = new OfflineAudioContext(1,1,rate);
  const buffer = await decoder.decodeAudioData(bytes);
  if (!buffer.duration || buffer.duration > 900) throw Error('Choose a recording up to 15 minutes long.');
  const data = buffer.getChannelData(0);
  if (buffer.numberOfChannels>1) {
    const right=buffer.getChannelData(1);
    for (let i=0;i<data.length;i++) data[i]=(data[i]+right[i])/2;
  }
  const pulse = tempo || tagTempo ? null : estimateTempo(data, rate);
  const detectedTempo = tempo || tagTempo || pulse?.bpm || 90;
  const tempoSource = tempo ? 'manual' : tagTempo ? 'tag' : pulse ? 'estimated' : 'default';
  tempo = detectedTempo;
  const notes=[], chords=[], pitchContour=[];
  const pitchFrames = [];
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
    if (mode === 'melody' || mode === 'both') {
      for (let at = i; at < Math.min(i + hop, data.length); at += 160) {
        const left = Math.max(0, at - 240);
        const frame = pitchFrame(data.subarray(left, Math.min(data.length, at + 240)), rate);
        pitchFrames.push(frame.midi);
        if (frame.midi !== null) pitchContour.push({t:at/rate, midi:frame.midi, confidence:frame.confidence});
      }
    }
    if (i%(hop*100)===0) {
      if (task.cancelled) throw Error('Preparation cancelled.');
      progress('Analyzing locally… '+Math.floor(100*i/data.length)+'%');
      await new Promise(resolve=>setTimeout(resolve,0));
    }
  }
  for (let first = 0; first < pitchFrames.length;) {
    const midi = pitchFrames[first] === null ? null : Math.round(pitchFrames[first]);
    let end = first + 1;
    while (end < pitchFrames.length && pitchFrames[end] !== null && Math.abs(pitchFrames[end] - midi) < 0.8) end++;
    if (midi !== null && end - first >= 3) {
      const t = first * 0.02;
      notes.push({t:secondsToBeat(t), dur:secondsToBeat(Math.min(buffer.duration,end * 0.02)-t), midi});
    }
    first = end;
  }
  const key = estimateKey(chords);
  const song = practiceSong(file.name,tempo,secondsToBeat(buffer.duration),notes,chords,meter);
  return {...song, key:key.name, duration:buffer.duration, timeSignature:meter, audio:file, cacheKey,
    pitchContour, analysis:{tempoSource,
      tempoConfidence:pulse?.confidence ?? null, keyConfidence:key.confidence, chords:'triad estimates',
      melodySource:mode === 'chords' ? null : 'recording estimate'}};

}

const mixerTracks = {
  vocals:{label:'Vocals', volume:100},
  instrumental:{label:'Instrumental backing', volume:85},
  original:{label:'Original full mix', volume:85},
  piano:{label:'Guide piano', volume:80},
  backing:{label:'Piano chord accompaniment', volume:35},
  click:{label:'Metronome', volume:100}
};
let audioURL, mediaRunning = false;
const pitchPcm = new WeakMap();

// Relabel PCM at a shifted sample rate, then use the browser's pitch-preserving
// media playback rate to restore its original timing. The saved source stays intact.
async function pitchedRecording(source, semitones) {
  let pcmTask = pitchPcm.get(source);
  if (!pcmTask) {
    pcmTask = (async () => {
      const rate = 32000;
      const decoder = new OfflineAudioContext(1,1,rate);
      const decoded = await decoder.decodeAudioData(await source.arrayBuffer());
      const channels = Math.min(2,decoded.numberOfChannels);
      const planes = Array.from({length:channels},(_,i) => decoded.getChannelData(i));
      const samples = new Int16Array(decoded.length*channels);
      for (let i = 0; i < decoded.length; i++) {
        for (let c = 0; c < channels; c++) samples[i*channels+c] = Math.round(clamp(planes[c][i],-1,1)*32767);
      }
      return {rate,channels,data:new Blob([samples])};
    })();
    pitchPcm.set(source,pcmTask);
    pcmTask.catch(() => pitchPcm.delete(source));
  }
  const {rate,channels,data} = await pcmTask;
  const shiftedRate = Math.round(rate * 2 ** (semitones/12));
  const header = new DataView(new ArrayBuffer(44));
  for (const [offset,name] of [[0,'RIFF'],[8,'WAVE'],[12,'fmt '],[36,'data']]) {
    for (let i = 0; i < name.length; i++) header.setUint8(offset+i,name.charCodeAt(i));
  }
  header.setUint32(4,data.size+36,true);
  header.setUint32(16,16,true);
  header.setUint16(20,1,true);
  header.setUint16(22,channels,true);
  header.setUint32(24,shiftedRate,true);
  header.setUint32(28,shiftedRate*channels*2,true);
  header.setUint16(32,channels*2,true);
  header.setUint16(34,16,true);
  header.setUint32(40,data.size,true);
  return {blob:new Blob([header.buffer,data],{type:'audio/wav'}),ratio:shiftedRate/rate};
}

const recordingShift = id => S.shift + (id === 'instrumental' ? 0 : octave());
function recordingRateSupported(id) {
  const ratio = 2 ** (recordingShift(id)/12), rate = S.tempoPct / 100 / ratio;
  return !recordingShift(id) || (rate >= 0.5 && rate <= 2 && 'preservesPitch' in mixerTracks[id].audio);
}

function setRecordingSource(track, blob, ratio) {
  if (track.url) URL.revokeObjectURL(track.url);
  track.url = URL.createObjectURL(blob);
  track.ratio = ratio;
  track.failed = false;
  track.audio.src = track.url;
}

function refreshRecordingPitch() {
  const local = Object.entries(mixerTracks).filter(([,track]) => track.audio);
  const notices = [];
  if ($('videoHost').firstChild && (S.shift || octave())) notices.push('Video playback is paused in the selected key or octave.');
  for (const [id,track] of local) {
    const shift = recordingShift(id);
    if (!recordingRateSupported(id)) {
      notices.push('This key and tempo combination is outside the recording playback range.');
      continue;
    }
    if (track.shift !== shift) {
      stopMedia();
      track.shift = shift;
      track.pitchFailed = false;
      const audio = track.audio, source = track.source;
      const request = {};
      track.pitchRequest = request;
      if (!shift) setRecordingSource(track,source,1);
      track.loadingPitch = !!shift;
      if (shift) pitchedRecording(source,shift).then(({blob,ratio}) => {
        if (track.audio !== audio || track.pitchRequest !== request) return;
        setRecordingSource(track,blob,ratio);
      }).catch(() => {
        if (track.audio === audio && track.pitchRequest === request) track.pitchFailed = true;
      }).finally(() => {
        if (track.audio !== audio || track.pitchRequest !== request) return;
        track.loadingPitch = false;
        refreshRecordingPitch();
      });
    }
    if (track.loadingPitch) notices.push('Preparing the recording in your practice key…');
    if (track.pitchFailed) notices.push('Could not shift this recording. Guide piano is available in your practice key.');
  }
  if (notices.length && local.some(([id,track]) => !recordingRateSupported(id) || track.pitchFailed)) stopMedia();
  const notice = notices[0] || '';
  $('mixerNoticeText').textContent = notice;
  $('mixerNotice').hidden = !notice;
  $('recordingKeyNotice').hidden = !notice;
  $('recordingKeyNotice').textContent = local.some(([,track]) => track.loadingPitch) ? 'Shifting recording…' : 'Recording paused · Mixer';
}

function mixerGain(id) {
  const track = mixerTracks[id];
  return track.muted ? 0 : track.volume / 100;
}
function detachMedia() {
  stopMedia();
  for (const track of Object.values(mixerTracks)) {
    if (!track.audio) continue;
    track.audio.removeAttribute('src');
    track.audio.load();
    URL.revokeObjectURL(track.url);
    track.node?.disconnect();
    track.gain?.disconnect();
    track.audio = track.url = track.node = track.gain = track.source = track.pitchRequest = null;
    track.starting = false;
  }
  audioURL = null;
  $('videoHost').replaceChildren();
}
function selectMedia(song) {
  detachMedia();
  const choice = $('vocalBacking').value;
  const sources = {original:song.audio, vocals:song.guideStems?.vocals, instrumental:song.guideStems?.instrumental};
  for (const [id, source] of Object.entries(sources)) {
    const selected = choice === 'both' ? id !== 'original' : choice === id;
    if (!(source instanceof Blob) || !selected) continue;
    const track = mixerTracks[id];
    track.audio = new Audio();
    track.failed = false;
    track.audio.preload = 'auto';
    track.audio.onerror = () => { track.failed = true; toast('Could not decode ' + track.label.toLowerCase() + '.'); };
    if ('preservesPitch' in track.audio) track.audio.preservesPitch = true;
    track.source = source;
    track.shift = 0;
    track.pitchFailed = track.loadingPitch = false;
    setRecordingSource(track,source,1);
    audioURL = true;
    track.offset = id === 'original' ? 0 : song.guideStems.offset || 0;
  }
  if (choice === 'original' && !audioURL && /^[\w-]{11}$/.test(song.youtube || '')) {
    const frame = document.createElement('iframe');
    frame.title = 'YouTube backing video';
    frame.allow = 'autoplay';
    frame.src = 'https://www.youtube.com/embed/' + song.youtube + '?enablejsapi=1&origin=' + encodeURIComponent(location.origin);
    frame.onload = () => { mediaRunning = false; };
    $('videoHost').append(frame);
  }
  updateMixer();
}
function attachMedia(song) {
  const selector = $('vocalBacking');
  const available = {original:song.audio instanceof Blob || !!song.youtube,
    instrumental:song.guideStems?.instrumental instanceof Blob,
    vocals:song.guideStems?.vocals instanceof Blob, none:true};
  available.both = available.vocals && available.instrumental;
  for (const option of selector.options) option.hidden = option.disabled = !available[option.value];
  selector.querySelector('[value="vocals"]').textContent = song.guideStems?.lead ? 'Lead vocals' : 'Vocal recording';
  $('vocalBackingLabel').hidden = !available.original && !available.vocals && !available.instrumental;
  mixerTracks.vocals.label = song.guideStems?.lead ? 'Lead vocals' :
    song.guideStems?.clean ? 'Vocal recording' : 'Separated vocals (may include backing singers)';
  const fallback = available.both ? 'both' : available.original ? 'original' : available.vocals ? 'vocals' : available.instrumental ? 'instrumental' : 'none';
  const choice = store.get('recording.' + S.songId, fallback);
  selector.value = available[choice] ? choice : fallback;
  $('recordingLayerLabel').textContent = 'Recording playback';
  selectMedia(song);
  $('show-chart').checked = !!(song.sheet || song.tablature);
  if (song.sheet) $('show-guitar').checked = true;
  if (song.notes.length && !song.bars.some(b=>b.chords.length) && $('mode').value === 'Guitar') preset('Singing');
}
function videoCommand(func,...args) {
  $('videoHost').firstChild?.contentWindow.postMessage(JSON.stringify({event:'command',func,args}),'https://www.youtube.com');
}
function stopMedia() {
  for (const track of Object.values(mixerTracks)) {
    track.audio?.pause();
    track.synced = false;
  }
  videoCommand('pauseVideo');
  mediaRunning = false;
}
function updateMixer() {
  refreshRecordingPitch();
  for (const [id, track] of Object.entries(mixerTracks)) {
    if (track.gain) track.gain.gain.value = mixerGain(id);
    track.name.textContent = track.label;
    track.slider.value = track.volume;
    track.mute.setAttribute('aria-label', 'Mute ' + track.label);
    track.mute.checked = !!track.muted;
    const recorded = ['vocals','instrumental','original'].includes(id);
    const available = id === 'original' ? S.song?.audio instanceof Blob || !!S.song?.youtube :
      S.song?.guideStems?.[id] instanceof Blob;
    track.row.hidden = recorded && !available;
    track.row.classList.toggle('inactive-track', recorded && !track.audio &&
      !(id === 'original' && $('videoHost').firstChild));
  }
  videoCommand('setVolume',Math.round(mixerGain('original') * 100));
  setBusGains();
}
function setupMixer() {
  for (const [id, track] of Object.entries(mixerTracks)) {
    track.row = document.createElement('div');
    track.row.className = 'mixer-track';
    track.row.innerHTML = '<label><span></span><input type="range" min="0" max="100"></label> <label><input type="checkbox"> Mute</label>';
    [track.slider, track.mute] = track.row.querySelectorAll('input');
    track.name = track.row.querySelector('span');
    track.mute.setAttribute('aria-label', 'Mute ' + track.label);
    track.volume = store.get('mix.' + id, id === 'piano' ? S.guide : id === 'backing' ? S.chords : track.volume);
    track.slider.oninput = () => {
      track.volume = +track.slider.value;
      store.set('mix.' + id, track.volume);
      updateMixer();
    };
    track.mute.onchange = () => { track.muted = track.mute.checked; updateMixer(); };
    $('mixerTracks').append(track.row);
  }
  $('mixerBtn').onclick = () => { updateMixer(); $('mixer').showModal(); };
  $('recordingKeyNotice').onclick = () => $('mixerBtn').click();
  $('mixPreset').onchange = e => {
    const choice = e.target.value;
    if (!choice) return;
    const free = choice === 'Free Practice', karaoke = choice === 'Karaoke';
    const selector = $('vocalBacking');
    if (!S.song) return;
    selector.value = free ? 'none' : !selector.querySelector('[value="both"]').disabled ? 'both' :
      karaoke ? 'none' : !selector.querySelector('[value="original"]').disabled ? 'original' :
      !selector.querySelector('[value="vocals"]').disabled ? 'vocals' : 'none';
    $('show-original').checked = !free;
    mixerTracks.vocals.muted = karaoke || free;
    mixerTracks.vocals.volume = choice === 'Sing Along' ? 25 : 100;
    mixerTracks.instrumental.muted = mixerTracks.original.muted = free;
    for (const id of ['piano','backing']) mixerTracks[id].muted = !free;
    if (free) $('show-piano').checked = true;
    if (!free && S.click) $('clickBtn').click();
    layoutPractice();
    selectMedia(S.song);
    if (karaoke && selector.value === 'none') toast('Karaoke backing requires an instrumental stem.');
    e.target.value = '';
  };
  $('mixGuide').onclick = () => {
    $('show-piano').checked = true;
    mixerTracks.piano.muted = false;
    if (!mixerTracks.piano.volume) mixerTracks.piano.volume = 80;
    updateMixer();
  };
}
let nextMediaCorrection = 0;
function mediaTempoChanged() {
  const rate = S.tempoPct / 100;
  refreshRecordingPitch();
  for (const [id,track] of Object.entries(mixerTracks)) {
    if (track.audio && recordingRateSupported(id)) track.audio.playbackRate = rate / track.ratio;
  }
  videoCommand('setPlaybackRate',rate);
  nextMediaCorrection = performance.now() + 400;
}

function syncMedia(beat) {
  const video = $('videoHost').firstChild;
  if (!audioURL && !video) return;
  const run = T.playing && beat >= T.countEnd && enabled('original') && (!video || (!S.shift && !octave()));
  if (!run) { if (mediaRunning) stopMedia(); return; }
  const seconds = beat * 60 / S.song.tempo;
  const tracks = Object.entries(mixerTracks).filter(([,track]) => track.audio && !track.failed);
  if (tracks.some(([id,track]) => track.loadingPitch || track.pitchFailed || !recordingRateSupported(id))) return;
  // Start selected stems together after decoding enough data. Transport beat
  // is derived from the same AudioContext that drives the piano and metronome.
  if (!mediaRunning && tracks.some(([,track]) => track.audio.readyState < 2)) return;
  const now = performance.now(), adjust = now >= nextMediaCorrection;
  for (const [id, track] of tracks) {
    const audio = track.audio, position = (seconds - track.offset) / track.ratio;
    const rate = S.tempoPct / 100 / track.ratio;
    if (position < 0 || position >= audio.duration) { audio.pause(); continue; }
    if (!track.node) {
      track.node = ctx.createMediaElementSource(audio);
      track.gain = ctx.createGain();
      track.gain.gain.value = mixerGain(id);
      track.node.connect(track.gain).connect(master);
    }
    if (!track.synced) {
      audio.currentTime = position;
      audio.playbackRate = rate;
      track.synced = true;
    } else if (adjust && !audio.paused && audio.readyState >= 2 && !audio.seeking) {
      const error = position - audio.currentTime;
      const desired = rate * (1 + (Math.abs(error) < 0.02 ? 0 : clamp(error * 0.25,-0.035,0.035)));
      if (Math.abs(desired - audio.playbackRate) > 0.002) audio.playbackRate = desired;
    }
    if (audio.paused && !track.starting) {
      track.starting = true;
      audio.play().catch(error => {
        if (error.name !== 'AbortError' && track.audio === audio) {
          track.failed = true;
          toast('Could not start ' + track.label.toLowerCase() + '.');
        }
      }).finally(() => { track.starting = false; });
    }
  }
  if (adjust) nextMediaCorrection = now + 250;
  if (!mediaRunning && video) {
    videoCommand('setVolume',Math.round(mixerGain('original') * 100));
    videoCommand('seekTo',seconds,true);
    videoCommand('setPlaybackRate',S.tempoPct / 100);
    videoCommand('playVideo');
  }
  mediaRunning = true;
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
    const lyrics = S.song.guideLyrics || S.song.notes;
    while (cursor<lyrics.length && lyrics[cursor].t<end) {
      const note=lyrics[cursor++];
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
  const tab = S.song.tablature;
  if (typeof tab === 'string') chart.append(tab);
  else if (Array.isArray(tab)) chart.append(tab.filter(row => typeof row === 'string').join('\n'));
  else if (!rows.length) chart.textContent='No chord sheet for this song.';
}

async function importSong(file) {
  if (/\.json$/i.test(file.name)) return JSON.parse(await file.text());
  if (/\.midi?$/i.test(file.name)) return {...readMidi(await file.arrayBuffer(),file.name),localId:'midi-'+crypto.randomUUID()};
  if (/\.(mp3|wav)$/i.test(file.name)) throw Error('Use Prepare Song for MP3 and WAV.');
  if (/\.(txt|cho|chopro|chordpro|pro|tab)$/i.test(file.name)) return parseSheet(await file.text(),file.name);
  throw Error('Unsupported song type.');
}
function exportSong() {
  if (!S.song) return;
  const {audio, guideStems, cacheKey, localId, ...song} = S.song;
  const fileRef = (blob, fallback) => blob instanceof Blob ?
    {name:blob.name || fallback,type:blob.type,size:blob.size} : blob;
  const stemRefs = guideStems && {...guideStems,
    vocals:fileRef(guideStems.vocals,'vocals.wav'),instrumental:fileRef(guideStems.instrumental,'instrumental.wav')};
  const exportData = {...song,audio:fileRef(audio,'original.wav'),guideStems:stemRefs,
    notes:song.notes.map(note => ({...note, startSeconds:note.t*60/song.tempo, durationSeconds:note.dur*60/song.tempo})),
    duration:song.duration ?? song.totalBeats*60/song.tempo,timeSignature:song.timeSignature ?? song.bars[0].ts,
    practice:{...song.practice,shift:S.shift,capo:+$('capo').value,octave:octave()}};
  const url = URL.createObjectURL(new Blob([JSON.stringify(exportData,null,2)],{type:'application/json'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = (slug(song.title) || 'songline') + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function setupImports() {
  $('exportSong').onclick = exportSong;
  $('saveLyrics').onclick = async () => {
    const song = S.song, id = S.songId === 'demo' ? 'demo-edited' : S.songId;
    if (!song) return;
    try {
      const file = $('lyricsFile').files[0];
      const text = file ? await file.text() : $('lyricsPaste').value;
      if (!text.trim()) throw Error('Paste lyrics or choose a TXT or LRC file.');
      const updated = {...song,...lyricData(text,song),attachedMelody:true};
      validateSong(updated);
      await dbPut({id,song:updated,added:Date.now()});
      openSong(updated,id);
      $('lyricsPaste').value = $('lyricsFile').value = '';
      closeLibrary();
      toast(updated.lyricTiming === 'approximate' ? 'Lyrics attached with approximate timing.' : 'Timed lyrics attached.');
    } catch (error) { toast(error.message); }
  };
  $('audioRelink').onchange = async e => {
    const file = e.target.files[0], song = S.song, id = S.songId;
    if (!file || !song) return;
    if (!/\.(mp3|wav)$/i.test(file.name)) return toast('Choose an MP3 or WAV.');
    const layer = $('relinkLayer').value;
    const updated = layer === 'original' ? {...song,audio:file} :
      {...song,guideStems:{...song.guideStems,[layer]:file}};
    try {
      await dbPut({id,song:updated,added:Date.now()});
      if (S.song === song) openSong(updated,id);
      toast('Recording linked.');
    } catch (error) { toast(error.message); }
    finally { e.target.value = ''; }
  };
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

async function vocalApi(path, options = {}) {
  let response;
  try {
    response = await fetch('/api/vocal' + path, {...options, cache:'no-store',
      headers:{'X-Songline':'vocals', ...options.headers}});
  } catch {
    throw Error('Could not reach the local extraction server. See README setup.');
  }
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw Error(error.error || 'Full-song extraction requires the local server with --vocals. See README setup.');
  }
  return response;
}
function stopSeparation(task) {
  if (task.id && !task.stop) task.stop = vocalApi('/' + task.id, {method:'DELETE'});
  return task.stop || Promise.resolve();
}

let separating = false;
async function separateRecording(file, task, progress) {
  if (recordingActive()) throw Error('Stop recording before separating vocals.');
  if (separating) throw Error('Another vocal extraction is running.');
  separating = true;
  try {
    const response = await vocalApi('', {method:'POST', body:file,
      headers:{'X-Audio-Format':file.name.split('.').pop().toLowerCase()}});
    task.id = (await response.json()).id;
    while (!task.cancelled) {
      const status = await (await vocalApi('/' + task.id)).json();
      if (status.ready) {
        const [pitch, vocals, instrumental] = await Promise.all([
          vocalApi('/' + task.id + '/pitch.json').then(r => r.json()),
          vocalApi('/' + task.id + '/vocals.wav').then(r => r.blob()),
          vocalApi('/' + task.id + '/instrumental.wav').then(r => r.blob())
        ]);
        return task.cancelled ? null : {...pitch, vocals, instrumental};
      }
      if (!task.cancelled) progress(status.stage);
      await new Promise(resolve => setTimeout(resolve, 600));
    }
    return null;
  } finally {
    if (task.cancelled) await stopSeparation(task).catch(() => {});
    separating = false;
  }
}

function setupGuide() {
  const dialog = $('guideDialog'), fileInput = $('guideFile'), mode = $('guideAudioMode');
  const message = $('guideMessage'), preview = $('vocalPreview');
  const extract = $('extractGuide'), cancel = $('cancelExtract'), save = $('saveGuide');
  let job, result, previewURL, saving = false;
  const audioFile = () => /\.(wav|mp3)$/i.test(fileInput.files[0]?.name || '');
  const full = () => audioFile() && mode.value === 'full';
  const update = () => {
    $('guideAudioOptions').hidden = !audioFile();
    extract.hidden = !full() || !!result || !!job;
    cancel.hidden = !job;
    cancel.disabled = !!job?.cancelled;
    save.disabled = saving || !!job || (full() && !result?.notes.length);
    fileInput.disabled = mode.disabled = saving || !!job;
  };
  const reset = () => {
    result = null;
    preview.pause();
    preview.removeAttribute('src');
    preview.load();
    if (previewURL) URL.revokeObjectURL(previewURL);
    previewURL = null;
    preview.hidden = true;
    message.textContent = '';
    update();
  };
  cancel.onclick = async () => {
    const task = job;
    if (!task) return;
    task.cancelled = true;
    update();
    message.textContent = 'Cancelling extraction…';
    await stopSeparation(task).catch(() => {});
  };
  extract.onclick = async () => {
    if (job || !full() || importing) return;
    if (!['localhost', '127.0.0.1'].includes(location.hostname)) {
      message.textContent = 'Open Songline from the local server with --vocals. See README setup.';
      return;
    }
    const file = fileInput.files[0], task = {cancelled:false};
    job = task;
    update();
    message.textContent = 'Sending recording to Songline on this Mac…';
    try {
      const pitch = await separateRecording(file, task, stage => { message.textContent = stage; });
      if (pitch) {
        result = pitch;
        preview.src = previewURL = URL.createObjectURL(pitch.vocals);
        preview.hidden = false;
        message.textContent = (pitch.lead ? 'Lead vocal ready. ' : 'Vocal preview ready. The stem may include backing singers. ') +
            (pitch.lowConfidence ? 'Pitch confidence is low. Review the preview before attaching. ' : '') +
            (pitch.notes.length ? 'Backing vocals and separation artifacts can cause incorrect pitches or gaps.'
              : 'No reliable melody notes were found.');
      }
    } catch (error) {
      if (!task.cancelled) message.textContent = error.message;
    } finally {
      if (task.cancelled) {
        await stopSeparation(task).catch(() => {});
        if (dialog.open) message.textContent = 'Extraction cancelled.';
      }
      job = null;
      update();
    }
  };
  preview.onplay = () => { if (T.playing) pause(); };
  fileInput.onchange = mode.onchange = reset;
  dialog.onclose = () => { cancel.click(); reset(); };
  $('vocalBacking').onchange = () => {
    store.set('recording.' + S.songId, $('vocalBacking').value);
    selectMedia(S.song);
  };
  $('attachGuide').onclick = () => {
    $('guideTitle').textContent = $('attachGuide').textContent;
    reset();
    dialog.showModal();
  };
  save.onclick = async () => {
    if (save.disabled || importing) return;
    const file = fileInput.files[0];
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
    saving = true;
    update();
    const separated = full() ? result : null;
    try {
      let source;
      if (separated) source = {tempo:60, notes:separated.notes};
      else if (/\.(wav|mp3)$/i.test(file.name)) source = await analyzeAudio(file, song.tempo, 'melody', text => { message.textContent = text; });
      else if (/\.midi?$/i.test(file.name)) source = readMidi(await file.arrayBuffer(), file.name);
      else if (/\.json$/i.test(file.name)) source = JSON.parse(await file.text());
      if (!Array.isArray(source?.notes) || !(source.tempo > 0)) throw Error('Choose a supported melody file.');
      const ratio = song.tempo/source.tempo, shift = offset*song.tempo/60;
      const notes = source.notes.flatMap(note => {
        const t = note.t*ratio + shift, end = t + note.dur*ratio;
        if (!Number.isFinite(t) || !Number.isFinite(end) || !Number.isInteger(note.midi) ||
            note.midi<0 || note.midi>127 || end<=Math.max(0,t)) return [];
        return [{t:Math.max(0,t),dur:end-Math.max(0,t),midi:note.midi,lyric:typeof note.lyric==='string' ? note.lyric : '',
          hyphen:!!note.hyphen,melisma:!!note.melisma}];
      }).sort((a,b)=>a.t-b.t);
      if (!notes.length) throw Error('No usable melody notes found at this offset.');
      if (S.song !== song) throw Error('The active song changed. Reopen its melody dialog.');
      const recordingEnd = separated ? (separated.duration + offset) * song.tempo / 60 : 0;
      const total = notes.reduce((end,n)=>Math.max(end,n.t+n.dur),Math.max(song.totalBeats, recordingEnd));
      const bars = song.bars.slice(), last = bars.at(-1);
      const nextBeat = last.t + last.beats, meter = last.ts || [4,4];
      const beats = meter[0] * 4 / meter[1];
      const extraBars = Math.max(0, Math.ceil((total - nextBeat) / beats));
      if (!Number.isFinite(extraBars) || extraBars > 10000) throw Error('This offset or recording extends the song too far.');
      for (let i = 0; i < extraBars; i++) {
        bars.push({t:nextBeat+i*beats,n:last.n+i+1,pass:1,beats,ts:meter,chords:[]});
      }
      let bar = 0;
      for (const note of notes) {
        while (bar + 1 < bars.length && bars[bar + 1].t <= note.t) bar++;
        note.bar = bars[bar].n;
      }
      const updated = {...song,notes,bars,totalBeats:total,attachedMelody:true};
      if (!notes.some(note => note.lyric) && song.notes.some(note => note.lyric)) {
        updated.guideLyrics = song.notes.map(({t,dur,lyric,hyphen,melisma}) => ({t,dur,lyric,hyphen,melisma}));
      } else if (notes.some(note => note.lyric)) delete updated.guideLyrics;
      if (separated) updated.guideStems = {vocals:separated.vocals, instrumental:separated.instrumental, lead:separated.lead, offset};
      else if (audioFile()) updated.guideStems = {vocals:file, clean:true, offset};
      if (separated?.contour || source.pitchContour) updated.pitchContour = (separated?.contour || source.pitchContour)
        .map(point => ({...point,t:point.t + offset})).filter(point => point.t >= 0);
      else delete updated.pitchContour;
      await dbPut({id,song:updated,added:Date.now()});
      openSong(updated,id);
      fileInput.value = '';
      mode.value = 'clean';
      dialog.close();
      toast('Melody saved with this song.');
    } catch (error) { message.textContent = error.message; }
    finally { saving = false; update(); }
  };
}
