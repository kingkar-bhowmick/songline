'use strict';

let micStream = null, micRequest, micSource, analyser, micBuf;
const micUsers = new Set();
const micEvents = [];
let lastMicSample = -Infinity, lastMicDisplay = -Infinity, inputRms = 0, inputPeak = 0;

function micTrack() { return micStream?.getAudioTracks()[0]; }

function updateMicAnalyser() {
  const wantsAnalysis = ['pitch','measure','meter'].some(user => micUsers.has(user));
  if (micStream && wantsAnalysis && !analyser) {
    ensureAudio(false);
    micSource = ctx.createMediaStreamSource(micStream);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 2 ** Math.ceil(Math.log2(ctx.sampleRate * 0.045));
    micBuf = new Float32Array(analyser.fftSize);
    micSource.connect(analyser);
  } else if (!wantsAnalysis || !micStream) {
    micSource?.disconnect();
    micSource = analyser = micBuf = null;
    inputRms = inputPeak = 0;
  }
}

function logMicEvent(message) {
  micEvents.unshift(new Date().toLocaleTimeString() + ' · ' + message);
  if (micEvents.length > 8) micEvents.pop();
  updateMicDiagnostics();
}

async function listMicDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput' && d.deviceId);
    const select = $('micDevice'), saved = store.get('micDevice','');
    select.replaceChildren(new Option('System default',''), ...devices.map((d,i) =>
      new Option(d.label || 'Microphone ' + (i+1),d.deviceId)));
    if (devices.some(d => d.deviceId === saved)) select.value = saved;
  } catch { /* The system default remains available. */ }
}

async function micOn(user, report = toast) {
  if (!navigator.mediaDevices?.getUserMedia) {
    report('Microphone access requires HTTPS or localhost.');
    return false;
  }
  micUsers.add(user);
  try {
    if (!micStream) {
      if (!micRequest) {
        const speech = $('micMode').value === 'speech';
        const deviceId = $('micDevice').value || store.get('micDevice','');
        const audio = {echoCancellation:speech, noiseSuppression:false, autoGainControl:false,
          sampleRate:{ideal:48000}, channelCount:{exact:1}, ...(deviceId ? {deviceId:{exact:deviceId}} : {})};
        const open = () => navigator.mediaDevices.getUserMedia({audio,video:false});
        micRequest = open().catch(error => {
          if (!micUsers.size || !['NotFoundError','OverconstrainedError'].includes(error.name)) throw error;
          if (deviceId && (error.constraint === 'deviceId' || error.name === 'NotFoundError')) {
            store.set('micDevice','');
            delete audio.deviceId;
          }
          // Some raw drivers expose a fixed number of channels.
          audio.channelCount = {ideal:1};
          return open();
        }).then(stream => {
          if (!micUsers.size) { stream.getTracks().forEach(track => track.stop()); return; }
          micStream = stream;
          const track = micTrack();
          console.info('Songline microphone settings', track.getSettings());
          for (const event of ['mute','unmute','ended']) track.addEventListener(event, () => {
            if (track !== micTrack()) return;
            logMicEvent('Track ' + event);
            if (event === 'ended') {
              stopPracticeRecording();
              micOff('all');
              toast('The microphone disconnected.');
            }
          });
          logMicEvent('Microphone opened');
          listMicDevices();
        }).finally(() => { micRequest = null; updateMicDiagnostics(); });
        updateMicDiagnostics();
      }
      await micRequest;
    }
    if (!micUsers.has(user) || !micStream) return false;
    updateMicAnalyser();
    updateMicDiagnostics();
    return true;
  } catch (error) {
    micOff(user);
    report(error.name === 'NotAllowedError' ? 'Microphone permission was refused.' :
      'Could not open the microphone (' + error.message + ').');
    return false;
  }
}

function micOff(user) {
  if (user === 'all') micUsers.clear(); else micUsers.delete(user);
  if (!micUsers.has('pitch') && !micUsers.has('measure')) {
    livePitch.reset();
    S.pitch = null;
    $('tuner').textContent = '';
  }
  if (!micUsers.size && micStream) {
    micStream.getTracks().forEach(track => track.stop());
    micStream = null;
    logMicEvent('Microphone released');
  }
  updateMicAnalyser();
  updateMicDiagnostics();
}

function sampleMicrophone(beat) {
  if (!analyser || ctx.state !== 'running') return;
  const now = performance.now();
  const pitch = micUsers.has('measure') || (micUsers.has('pitch') && enabled('live'));
  if (!pitch && !micUsers.has('meter')) return;
  if (now - lastMicSample < (pitch ? 30 : 100)) return;
  lastMicSample = now;
  analyser.getFloatTimeDomainData(micBuf);
  if (pitch && M) measureFrame();
  else if (pitch && S.song) micFrame(beat);
  if ($('micDiagnostics').open && now - lastMicDisplay >= 100) {
    let power = 0, peak = 0;
    for (const sample of micBuf) {
      power += sample * sample;
      peak = Math.max(peak,Math.abs(sample));
    }
    inputRms = Math.sqrt(power / micBuf.length);
    inputPeak = peak;
    lastMicDisplay = now;
    updateMicDiagnostics();
  }
}

function updateMicDiagnostics() {
  const track = micTrack(), busy = !!(track || micRequest);
  $('micBtn').setAttribute('aria-pressed',String(micUsers.has('pitch')));
  $('micMode').disabled = $('micDevice').disabled = busy;
  $('micMeterBtn').textContent = micUsers.has('meter') ? 'Stop level meter' : 'Start level meter';
  if (!$('micDiagnostics').open) return;
  const settings = track?.getSettings() || {};
  const setting = key => settings[key] === undefined ? 'unreported' : String(settings[key]);
  const db = level => level ? (20*Math.log10(level)).toFixed(1) + ' dBFS' : 'silent';
  $('micLevel').value = inputRms;
  $('micDetails').textContent = [
    'Input: ' + (track?.label || $('micDevice').selectedOptions[0]?.text || 'System default'),
    'Sample rate: ' + setting('sampleRate') + ' Hz · Channels: ' + setting('channelCount'),
    'Echo cancellation: ' + setting('echoCancellation'),
    'Noise suppression: ' + setting('noiseSuppression'),
    'Automatic gain: ' + setting('autoGainControl'),
    analyser ? 'RMS: ' + db(inputRms) + ' · Peak: ' + db(inputPeak) : 'Input meter: off',
    'AudioContext: ' + (ctx?.state || 'inactive'),
    track ? 'Track: ' + track.readyState + ' · muted ' + track.muted + ' · enabled ' + track.enabled : 'Track: inactive',
    'Recording: ' + (capture?.recorder.state || (recordingStarting ? 'starting' : 'inactive')) +
      (capture?.recorder.audioBitsPerSecond ? ' · ' + Math.round(capture.recorder.audioBitsPerSecond/1000) + ' kbps audio' : '')
  ].join('\n');
  $('micEvents').textContent = micEvents.join('\n');
}

function setupMicrophone() {
  const dialog = $('micDiagnostics'), mode = $('micMode'), device = $('micDevice');
  mode.value = store.get('micMode','music');
  mode.onchange = () => store.set('micMode', mode.value);
  device.onchange = () => store.set('micDevice', device.value);
  $('micBtn').onclick = () => micUsers.has('pitch') ? micOff('pitch') : micOn('pitch');
  $('micSettingsBtn').onclick = () => {
    dialog.showModal();
    listMicDevices();
    updateMicDiagnostics();
  };
  $('micMeterBtn').onclick = () => micUsers.has('meter') ? micOff('meter') : micOn('meter');
  dialog.onclose = () => micOff('meter');
  navigator.mediaDevices?.addEventListener('devicechange',listMicDevices);
}
