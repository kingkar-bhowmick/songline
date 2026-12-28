'use strict';

function estimateTempo(data, rate) {
  const size = Math.round(rate / 100), onset = [];
  let previous = 0;
  for (let i = 0; i + size <= data.length; i += size) {
    let power = 0;
    for (let j = i; j < i + size; j++) power += data[j] ** 2;
    const level = Math.log1p(100 * Math.sqrt(power / size));
    onset.push(Math.max(0, level - previous));
    previous = level;
  }
  const scores = [];
  for (let lag = 25; lag <= 150; lag++) {
    let product = 0, energy = 0;
    for (let i = lag; i < onset.length; i++) {
      product += onset[i] * onset[i-lag];
      energy += (onset[i] ** 2 + onset[i-lag] ** 2) / 2;
    }
    scores[lag] = energy ? product / energy : 0;
  }
  const peaks = scores.flatMap((score, lag) => score >= scores[lag-1] && score > scores[lag+1] ? [lag] : []);
  const best = peaks.sort((a,b) => scores[b] - scores[a])[0];
  const lag = peaks.find(l => scores[l] >= 0.88 * scores[best] && l >= 33 && l <= 93) || best;
  return lag && scores[lag] >= 0.1 ? {bpm:Math.round(6000 / lag), confidence:scores[lag]} : null;
}

function estimateKey(chords) {
  const major = [6.35,2.23,3.48,2.33,4.38,4.09,2.52,5.19,2.39,3.66,2.29,2.88];
  const minor = [6.33,2.68,3.52,5.38,2.60,3.53,2.54,4.75,3.98,2.69,3.34,3.17];
  const chroma = new Array(12).fill(0);
  for (const [i, chord] of chords.entries()) {
    const root = pcOf(chord.name), third = chord.name.endsWith('m') ? 3 : 4;
    const weight = Math.min(8, (chords[i+1]?.t ?? chord.t+2) - chord.t);
    for (const [interval, strength] of [[0,2],[third,0.8],[7,1]]) chroma[(root+interval)%12] += weight*strength;
  }
  const scores = roots.flatMap((root, pc) => [major, minor].map((profile, mode) => ({
    name:root + (mode ? 'm' : ''),
    score:profile.reduce((sum, weight, interval) => sum + weight * chroma[(pc+interval)%12], 0)
  }))).sort((a,b) => b.score-a.score);
  return {name:chords.length ? scores[0].name : 'C', confidence:scores[0].score ?
    (scores[0].score - scores[1].score) / scores[0].score : 0};
}

async function recordingTags(file) {
  const bytes = new Uint8Array(await file.slice(0, 1024 * 1024).arrayBuffer());
  const view = new DataView(bytes.buffer);
  const ascii = (i,n) => String.fromCharCode(...bytes.slice(i,i+n));
  const size = i => bytes[i]*2**21 + bytes[i+1]*2**14 + bytes[i+2]*128 + bytes[i+3];
  const tags = {};
  const save = (field, value) => {
    value = value.replace(/\0/g,'').trim();
    if (field && value) tags[field] = value;
  };
  if (ascii(0,3) === 'ID3' && [3,4].includes(bytes[3])) {
    const end = Math.min(bytes.length, size(6) + 10);
    for (let i = 10; i + 10 <= end;) {
      const field = {TIT2:'title',TPE1:'artist',TBPM:'tempo',TKEY:'key',USLT:'lyrics'}[ascii(i,4)];
      const length = bytes[3] === 4 ? size(i+4) : view.getUint32(i+4);
      if (!length || i+10+length > end) break;
      const encoding = ['windows-1252','utf-16','utf-16be','utf-8'][bytes[i+10]];
      if (field && encoding && !bytes[i+9]) {
        const decoder = new TextDecoder(encoding);
        const first = i + (field === 'lyrics' ? 14 : 11);
        const value = decoder.decode(bytes.subarray(first,i+10+length));
        save(field,field === 'lyrics' ? value.slice(value.indexOf('\0')+1) : value);
      }
      i += 10 + length;
    }
  } else if (ascii(0,4) === 'RIFF' && ascii(8,4) === 'WAVE') {
    for (let i = 12; i + 8 <= bytes.length;) {
      const length = view.getUint32(i+4,true);
      if (ascii(i,4) === 'LIST' && ascii(i+8,4) === 'INFO') {
        for (let j = i+12; j+8 <= Math.min(i+8+length, bytes.length);) {
          const n = view.getUint32(j+4,true);
          save({INAM:'title',IART:'artist'}[ascii(j,4)], new TextDecoder().decode(bytes.subarray(j+8,j+8+n)));
          j += 8 + n + n%2;
        }
      }
      i += 8 + length + length%2;
    }
  }
  if (!tags.title && /\.mp3$/i.test(file.name)) {
    const tail = await file.slice(-128).text();
    if (tail.startsWith('TAG')) { save('title',tail.slice(3,33)); save('artist',tail.slice(33,63)); }
  }
  return tags;
}

function lyricData(text, song) {
  if (!text.trim()) return {};
  const timedLyrics = [], plain = [];
  const offset = Number(text.match(/^\[offset:([+-]?\d+)\]/im)?.[1] || 0) / 1000;
  for (const row of text.split(/\r?\n/)) {
    const stamps = [...row.matchAll(/\[(\d+):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!stamps.length) {
      if (row.trim() && !/^\[[a-z]+:.*\]$/i.test(row.trim())) plain.push(row.trim());
      continue;
    }
    const content = row.slice(stamps.at(-1).index + stamps.at(-1)[0].length);
    const words = [...content.matchAll(/<(\d+):(\d{2})(?:[.:](\d{1,3}))?>([^<]*)/g)];
    const time = match => 60 * +match[1] + +match[2] + Number('0.' + (match[3] || 0));
    for (const stamp of stamps) timedLyrics.push({t:time(stamp), text:content.replace(/<\d+:\d{2}(?:[.:]\d{1,3})?>/g,'').trim(),
      ...(words.length ? {words:words.map(word => ({t:time(word),text:word[4]}))} : {})});
  }
  if (timedLyrics.length) return {lyrics:text, timedLyrics:timedLyrics.sort((a,b)=>a.t-b.t), lyricOffset:offset, lyricTiming:'supplied'};
  const notes = song.notes;
  const approximate = plain.map((line,i) => ({
    t:notes.length ? notes[Math.floor(i * notes.length / plain.length)].t * 60 / song.tempo :
      i * song.totalBeats * 60 / song.tempo / plain.length,
    text:line
  }));
  return {lyrics:text, timedLyrics:approximate, lyricTiming:'approximate'};
}

function setupPrepareSong() {
  const dialog = $('prepareDialog'), status = $('prepareStatus'), input = $('prepareFile');
  let file, task;
  const pick = selected => {
    file = selected;
    $('prepareName').textContent = file && !input.files.length ? file.name : '';
    $('prepareName').hidden = !$('prepareName').textContent;
    $('prepareStart').disabled = !file;
  };
  $('prepareOpen').onclick = () => openPrepareSong();
  $('prepareVocal').onchange = e => { e.target.dataset.changed = 'true'; };
  input.onchange = () => pick(input.files[0]);
  $('prepareCancel').onclick = () => {
    if (!task) { dialog.close(); return; }
    task.cancelled = true;
    status.textContent = 'Cancelling preparation…';
    stopSeparation(task).catch(() => {});
  };
  dialog.oncancel = e => { if (task) { e.preventDefault(); $('prepareCancel').click(); } };
  $('prepareStart').onclick = async () => {
    if (!file || task || importing || separating) return;
    if (recordingActive()) { status.textContent = 'Stop recording before preparing audio.'; return; }
    if (!/\.(mp3|wav)$/i.test(file.name)) { status.textContent = 'Choose an MP3 or WAV.'; return; }
    if (!file.size || file.size > 100 * 1024 * 1024) { status.textContent = 'Choose an audio file under 100 MB.'; return; }
    const bpm = $('prepareBpm');
    if (!bpm.checkValidity()) { bpm.reportValidity(); return; }
    const meter = $('prepareMeter').value.split('/').map(Number);
    const method = $('prepareVocal').value;
    const optional = $('prepareLyricsFile').files[0];
    const progress = text => { if (!task.cancelled) status.textContent = text; };
    importing = true;
    task = {cancelled:false};
    $('prepareFields').disabled = $('prepareStart').disabled = true;
    try {
      pause();
      progress('Reading audio and metadata…');
      const tags = await recordingTags(file);
      const tagTempo = Number(tags.tempo);
      const mode = method === 'clean' ? 'both' : 'chords';
      let song = await analyzeAudio(file, +bpm.value, mode, progress, task, meter, tagTempo >= 30 && tagTempo <= 300 ? tagTempo : null, method);
      const cacheKey = song.cacheKey;
      const cached = song.fromAnalysisCache;
      delete song.fromAnalysisCache;
      song = cached ? song : {...song, cacheKey, title:tags.title || file.name.replace(/\.[^.]+$/, ''),
        artist:tags.artist || '', key:/^[A-G][#b]?m?$/.test(tags.key || '') ? tags.key : song.key};
      if (!cached && method === 'separate' && !task.cancelled) {
        progress('Sending audio to the local vocal worker…');
        const result = await separateRecording(file, task, progress);
        if (result) {
          const ratio = song.tempo / 60;
          const notes = result.notes.map(n => ({...n,t:n.t*ratio,dur:n.dur*ratio,
            bar:Math.floor(n.t*ratio / song.bars[0].beats)+1, lyric:''}));
          song = {...song, notes, pitchContour:result.contour || [],
            guideStems:{vocals:result.vocals,instrumental:result.instrumental,offset:0,lead:result.lead},
            analysis:{...song.analysis, melodySource:result.lead ? 'isolated lead' : 'separated vocals', lowConfidence:result.lowConfidence}};
        }
      }
      const lyrics = optional ? await optional.text() : $('prepareLyrics').value || (!cached ? tags.lyrics : '') || '';
      if (lyrics.trim()) song = {...song,...lyricData(lyrics,song)};
      if (task.cancelled) throw Error('Preparation cancelled.');
      validateSong(song);
      await dbPut({id:cacheKey,song,added:Date.now()});
      openSong(song,cacheKey);
      closeLibrary();
      dialog.close();
      toast(song.notes.length ? 'Song prepared. Review the estimated melody before practice.' :
        'Song prepared. Use Add melody to attach MIDI, Songline JSON or a vocal recording.');
    } catch (error) {
      status.textContent = task.cancelled ? 'Preparation cancelled.' :
        error.name === 'EncodingError' ? 'This audio file could not be decoded. Try a different MP3 or WAV.' : error.message;
    } finally {
      importing = false;
      task = null;
      $('prepareFields').disabled = $('prepareStart').disabled = false;
    }
  };
  return selected => {
    if (dialog.open) return;
    input.value = '';
    $('prepareLyrics').value = $('prepareLyricsFile').value = status.textContent = '';
    pick(selected);
    dialog.showModal();
    if (!['localhost','127.0.0.1'].includes(location.hostname)) return;
    vocalApi('').then(r=>r.json()).then(data => {
      if (dialog.open && !task && data.available && !$('prepareVocal').dataset.changed) $('prepareVocal').value = 'separate';
    }).catch(() => {});
  };
}

function setupMelodyEditor() {
  const dialog = $('melodyEditor'), rows = $('melodyRows'), preview = $('editPreview');
  let url, song;
  const readNotes = () => {
    const ratio = song.tempo / 60;
    const edited = rows.value.trim().split(/\n/).filter(line => line.trim()).map((line,i) => {
      const [start, duration, midi, ...extra] = line.trim().split(/[\s,]+/).map(Number);
      if (extra.length || !Number.isFinite(start) || start < 0 || !Number.isFinite(duration) ||
          duration <= 0 || !Number.isInteger(midi) || midi < 0 || midi > 127 ||
          (start+duration)*ratio > song.totalBeats + 0.001) throw Error('Check the values in row ' + (i+1) + '.');
      const t = start * ratio;
      const original = song.notes.find(n => Math.abs(n.t-t) < 0.00001);
      return {...original,t,dur:duration*ratio,midi,bar:barAt(t).n,lyric:original?.lyric || ''};
    }).sort((a,b) => a.t-b.t);
    if (!edited.length) throw Error('Enter at least one note.');
    if (edited.some((note,i) => i > 0 && note.t < edited[i-1].t + edited[i-1].dur - 0.001))
      throw Error('Melody notes must not overlap.');
    return edited;
  };
  $('editMelody').onclick = () => {
    song = S.song;
    pause();
    const seconds = 60 / song.tempo;
    rows.value = song.notes.map(n => [n.t*seconds,n.dur*seconds,n.midi].map(x => +x.toFixed(7)).join('\t')).join('\n');
    const audio = song.guideStems?.vocals instanceof Blob ? song.guideStems.vocals : song.audio;
    preview.hidden = !(audio instanceof Blob);
    if (!preview.hidden) preview.src = url = URL.createObjectURL(audio);
    $('melodyError').textContent = '';
    dialog.showModal();
  };
  preview.onplay = () => { if (T.playing) pause(); };
  dialog.onclose = () => {
    preview.pause();
    if (!T.playing) stopVoices(false);
    preview.removeAttribute('src');
    preview.load();
    if (url) URL.revokeObjectURL(url);
    url = null;
  };
  $('previewGuide').onclick = () => {
    try {
      const notes = readNotes();
      preview.pause();
      ensureAudio();
      stopVoices(false);
      const delay = 0.06, first = notes[0].t, seconds = 60 / song.tempo;
      const bus = master;
      for (const n of notes) {
        const at = (n.t-first) * seconds;
        if (at >= 8) break;
        playTone(n.midi + S.shift + octave(),ctx.currentTime+delay+at,n.dur*seconds,bus,0.65);
      }
    } catch (error) { $('melodyError').textContent = error.message; }
  };
  $('applyMelody').onclick = async () => {
    try {
      if (song !== S.song) throw Error('The active song changed. Reopen the editor.');
      const notes = readNotes();
      const guideLyrics = song.guideLyrics || (song.notes.some(n => n.lyric) ? song.notes : undefined);
      const id = S.songId === 'demo' ? 'demo-edited' : S.songId;
      const updated = {...song,notes,guideLyrics,attachedMelody:true};
      await dbPut({id,song:updated,added:Date.now()});
      openSong(updated,id);
      dialog.close();
      toast('Melody corrections saved.');
    } catch (error) { $('melodyError').textContent = error.message; }
  };
}
