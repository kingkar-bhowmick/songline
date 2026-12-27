'use strict';

let capture;
const recordedDiagrams = new Map();

function recordFrame() {
  if (capture?.recorder.state !== 'recording') return;
  const {canvas, pen} = capture, video = $('cameraView');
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

function setupRecording() {
  $('recordBtn').onclick = async () => {
    const button = $('recordBtn');
    if (capture?.recorder.state === 'recording') { capture.recorder.stop(); return; }
    const canvas = document.createElement('canvas');
    if (!canvas.captureStream || !window.MediaRecorder) return toast('This browser cannot record the composed practice view.');
    button.disabled = true;
    let videoStream, audioTracks = [];
    try {
      if ($('cameraView').hidden) {
        $('show-camera').checked = true;
        await toggleCamera();
        if ($('cameraView').hidden) return;
      }
      audioTracks = micStream ? micStream.getAudioTracks().map(track=>track.clone())
        : (await navigator.mediaDevices.getUserMedia({audio:true})).getAudioTracks();
      canvas.width = 1280;
      canvas.height = 720;
      videoStream = canvas.captureStream(30);
      const recorder = new MediaRecorder(new MediaStream([...videoStream.getVideoTracks(),...audioTracks]));
      const chunks = [];
      const finish = () => {
        videoStream.getTracks().forEach(track=>track.stop());
        audioTracks.forEach(track=>track.stop());
        capture = null;
        button.textContent = 'Record';
        button.setAttribute('aria-pressed','false');
        button.disabled = false;
      };
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = () => { finish(); toast('Recording ended because of a browser error.'); };
      recorder.onstop = () => {
        finish();
        if (!chunks.length) return toast('No video was captured.');
        const type = recorder.mimeType || chunks[0].type;
        const url = URL.createObjectURL(new Blob(chunks,{type}));
        const link = document.createElement('a');
        link.href = url;
        link.download = 'songline-practice.'+(type.includes('mp4') ? 'mp4' : 'webm');
        link.click();
        setTimeout(()=>URL.revokeObjectURL(url),60000);
        toast('Recording sent to browser downloads.');
      };
      recorder.start(1000);
      capture = {canvas,pen:canvas.getContext('2d'),recorder};
      recordFrame();
      button.textContent = 'Stop recording';
      button.setAttribute('aria-pressed','true');
    } catch {
      videoStream?.getTracks().forEach(track=>track.stop());
      audioTracks.forEach(track=>track.stop());
      toast('Could not start recording. Check camera and microphone permissions.');
    } finally { button.disabled = false; }
  };
}
