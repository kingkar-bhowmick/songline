'use strict';

let capture, recordingStarting = false;

function recordingActive() { return recordingStarting || !!capture; }
function stopPracticeRecording() {
  if (capture?.recorder.state === 'recording' || capture?.recorder.state === 'paused') capture.recorder.stop();
}

const recordedDiagrams = new Map();

function recordFrame() {
  if (capture?.recorder.state !== 'recording') return;
  const {canvas, pen} = capture, video = $('cameraView');
  if (!canvas) return;
  const now = performance.now();
  if (now < capture.nextFrame - 1) return;
  capture.nextFrame = Math.max(now, capture.nextFrame + 1000/30);
  const w = canvas.width, h = canvas.height;
  pen.fillStyle = colors.ground;
  pen.fillRect(0,0,w,h);
  if (video.readyState >= 2 && !video.hidden) {
    const scale = Math.max(w/video.videoWidth,h/video.videoHeight);
    const vw = video.videoWidth*scale, vh = video.videoHeight*scale;
    pen.save();
    pen.translate(w,0);
    pen.scale(-1,1);
    pen.drawImage(video,(w-vw)/2,(h-vh)/2,vw,vh);
    pen.restore();
  }
  pen.fillStyle = 'rgba(0,0,0,.62)';
  pen.fillRect(0,0,w,64);
  pen.fillRect(0,h-82,w,82);
  pen.fillStyle = colors.ink;
  pen.font = 'bold 24px system-ui';
  pen.fillText($('songTitle').textContent,24,39,w-48);
  if (!$('score').hidden && cv.width && cv.height) {
    const width = w-48, height = Math.min(290,width*cv.height/cv.width);
    pen.fillStyle = 'rgba(12,21,28,.72)';
    pen.fillRect(24,h-94-height,width,height);
    pen.drawImage(cv,24,h-94-height,width,height);
  }
  const chord = !$('guitar').hidden && changes[active];
  if (chord) {
    const name = shapeName(chord.name), key = name+':'+(positions.get(name)||0);
    pen.fillStyle = 'rgba(12,21,28,.78)';
    pen.fillRect(w-200,76,176,168);
    pen.fillStyle = colors.accent;
    pen.fillText(name,w-186,106,148);
    const svg = diagram(name);
    if (svg.startsWith('<svg')) {
      if (!recordedDiagrams.has(key)) {
        const image = new Image();
        image.src = 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" width="132" height="116" '));
        recordedDiagrams.set(key,image);
      }
      const image = recordedDiagrams.get(key);
      if (image.complete && image.naturalWidth) pen.drawImage(image,w-180,113,132,116);
    }
  }
  if (!$('strum').hidden) {
    pen.fillStyle = colors.ink;
    pen.fillText($('strum').querySelector('.lit')?.textContent || '',24,108);
  }
  if (!$('karaoke').hidden) {
    pen.fillStyle = colors.accent;
    pen.font = 'bold 28px Georgia';
    pen.fillText($('kcur').textContent,24,h-48,w-48);
    pen.fillStyle = colors.ink;
    pen.font = '21px Georgia';
    pen.fillText($('knext').textContent,24,h-19,w-48);
  }
}

function recordingOptions(audioOnly) {
  const candidates = audioOnly ? ['audio/webm;codecs=opus','audio/mp4;codecs=mp4a.40.2','audio/mp4'] :
    ['video/webm;codecs=vp8,opus','video/mp4;codecs=avc1,mp4a.40.2','video/mp4','video/webm'];
  const mimeType = candidates.find(type => MediaRecorder.isTypeSupported?.(type));
  return {audioBitsPerSecond:160000, ...(mimeType ? {mimeType} : {})};
}

function updateRecordingControls() {
  for (const [id,label,kind] of [['recordBtn','Record','video'],['audioRecordBtn','Record audio-only test','audio']]) {
    const button = $(id), ownsCapture = capture?.kind === kind;
    button.textContent = ownsCapture ? 'Stop recording' : label;
    button.setAttribute('aria-pressed',String(ownsCapture));
    button.disabled = recordingStarting || (!!capture && !ownsCapture);
  }
  updateMicDiagnostics();
}

async function startPracticeRecording(audioOnly) {
  if (capture) { stopPracticeRecording(); return; }
  if (recordingStarting) return;
  if (importing || separating || analyzingAudio) return toast('Wait for audio analysis to finish before recording.');
  const canvas = audioOnly ? null : document.createElement('canvas');
  if (!window.MediaRecorder || (canvas && !canvas.captureStream)) return toast('This browser does not support this recording mode.');
  recordingStarting = true;
  updateRecordingControls();
  let videoStream, recorder, recordingCamera;
  const finish = () => {
    videoStream?.getTracks().forEach(track => track.stop());
    if (recordingCamera && $('cameraView').srcObject === recordingCamera) stopCamera();
    if (capture?.recorder === recorder) capture = null;
    micOff('recording');
    recordedDiagrams.clear();
    updateRecordingControls();
  };
  try {
    if (canvas && $('cameraView').hidden) {
      $('show-camera').checked = true;
      await toggleCamera();
      if ($('cameraView').hidden) return;
      recordingCamera = $('cameraView').srcObject;
    }
    if (!(await micOn('recording'))) { finish(); return; }
    if (canvas) {
      canvas.width = 1280;
      canvas.height = 720;
      videoStream = canvas.captureStream(30);
    }
    // The recorder and analyser consume the same microphone track.
    // The analyser has no connection to the recorded stream or speakers.
    const stream = audioOnly ? micStream : new MediaStream([...videoStream.getVideoTracks(), micTrack()]);
    try {
      recorder = new MediaRecorder(stream, recordingOptions(audioOnly));
    } catch (error) {
      if (error.name !== 'NotSupportedError') throw error;
      recorder = new MediaRecorder(stream, {audioBitsPerSecond:160000});
    }
    const chunks = [];
    let failed = false;
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    recorder.onerror = () => {
      failed = true;
      finish();
      toast('Recording ended because of a browser error.');
    };
    recorder.onstop = () => {
      if (failed) return;
      finish();
      if (!chunks.length) return toast('The recorder returned no data.');
      const type = recorder.mimeType || chunks[0].type;
      const extension = type.includes('mp4') ? (audioOnly ? 'm4a' : 'mp4') : type.includes('ogg') ? 'ogg' : 'webm';
      const url = URL.createObjectURL(new Blob(chunks,{type}));
      const link = document.createElement('a');
      link.href = url;
      link.download = (audioOnly ? 'songline-mic-test.' : 'songline-practice.') + extension;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url),60000);
      toast('Recording sent to browser downloads.');
    };
    recorder.start(1000);
    capture = {kind:audioOnly ? 'audio' : 'video',canvas,pen:canvas?.getContext('2d'),recorder,nextFrame:performance.now()};
    recordFrame();
  } catch (error) {
    finish();
    toast('Could not start recording (' + error.message + ').');
  } finally {
    recordingStarting = false;
    updateRecordingControls();
  }
}

function setupRecording() {
  $('recordBtn').onclick = () => startPracticeRecording(false);
  $('audioRecordBtn').onclick = () => startPracticeRecording(true);
}
