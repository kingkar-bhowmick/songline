"""Browser smoke tests: the app loads without errors, plays nothing unexpected,
and the range measurement works with a simulated microphone.

Optional: needs Playwright (pip install playwright && playwright install chromium).
Skipped automatically when Playwright isn't installed.
"""
import json
import math
import os
import re
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
import wave

try:
    from playwright.sync_api import sync_playwright
except ImportError:
    sync_playwright = None

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8797


def sung_notes_wav(path, freqs, seconds=2.0, sr=48000):
    """A looping 'voice': each frequency held for `seconds`, with a few harmonics."""
    frames = []
    for f in freqs:
        for i in range(int(sr * seconds)):
            t = i / sr
            v = 0.5 * math.sin(2 * math.pi * f * t) + 0.25 * math.sin(4 * math.pi * f * t) + 0.12 * math.sin(6 * math.pi * f * t)
            frames.append(int(v * 12000))
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(struct.pack(f"<{len(frames)}h", *frames))


@unittest.skipIf(sync_playwright is None, "Playwright not installed")
class Browser(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = subprocess.Popen([sys.executable, os.path.join(ROOT, "tools", "serve.py"), "--port", str(PORT)],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cls.url = f"http://localhost:{PORT}/"
        for _ in range(50):
            try:
                urllib.request.urlopen(cls.url, timeout=1)
                break
            except OSError:
                time.sleep(0.1)
        cls.tmp = tempfile.mkdtemp()
        cls.wav = os.path.join(cls.tmp, "voice.wav")
        sung_notes_wav(cls.wav, [110.0, 329.63])          # A2 then E4, looping
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(args=[
            "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
            f"--use-file-for-fake-audio-capture={cls.wav}", "--autoplay-policy=no-user-gesture-required"])

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()
        cls.srv.terminate()
        cls.srv.wait()

    def open(self, **ctx):
        page = self.browser.new_context(**ctx).new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "page errors"))
        page.goto(self.url)
        page.wait_for_function("() => S.song && S.song.notes.length")
        return page

    def test_loads_demo_and_lists_server_songs(self):
        page = self.open()
        self.assertIn("Amazing Grace", page.inner_text("#songTitle"))
        page.click("#libBtn")
        page.wait_for_function("() => document.querySelectorAll('#songList li').length >= 2")
        songs = page.inner_text("#songList")
        self.assertIn("Twinkle, Twinkle, Little Star", songs)
        self.assertEqual(songs.count("Amazing Grace"), 1, "demo listed twice")

    def test_staff_view_and_key_shift(self):
        page = self.open(viewport={"width": 412, "height": 860}, is_mobile=True, has_touch=True)
        page.click("#viewBtn")
        page.fill("#transpose", "-12")
        page.dispatch_event("#transpose", "input")
        self.assertIn("D3–D4", page.inner_text("#rangeOut"))

    def test_measure_range_with_fake_mic(self):
        page = self.open()
        page.click("#moreBtn")
        page.click("#measureBtn2")
        page.wait_for_function("() => M && M.segs.includes(45)", timeout=10000)    # heard a steady A2
        page.click("#mNext")
        page.wait_for_function("() => M && M.segs.includes(64)", timeout=10000)    # heard a steady E4
        page.click("#mNext")
        self.assertEqual(page.inner_text("#mNote"), "A2–E4")
        page.wait_for_selector("#mCoach li")
        coach = page.inner_text("#mCoach")
        self.assertIn("19 semitones", coach)
        self.assertIn("closest to Baritone", coach)
        self.assertIn("Amazing Grace", coach)
        page.click("#mNext")
        self.assertEqual(page.evaluate("[S.myLo, S.myHi]"), [45, 64])
        self.assertTrue(page.is_hidden("#measure"))
        self.assertTrue(page.is_hidden("#mCoach"))
        self.assertFalse(page.evaluate("!!micStream"), "mic left on after measuring")

    # A simulated singer: for every pass through every note, readings every 33 ms of how many
    # cents off they are, from a model of (interval into the note, ms since the note started).
    SIMULATE = """model => {
        S.stats = new Map();
        const ns = S.song.notes;
        for (let i = 1; i < ns.length; i++) {
            const iv = ns[i].midi - ns[i - 1].midi, len = ns[i].dur * 60000 / bpm(), runs = [];
            for (let pass = 0; pass < 3; pass++) {
                const run = [];
                for (let ms = 0; ms < len; ms += 33) run.push([ms, Math.round(model(iv, ms))]);
                runs.push(run);
            }
            S.stats.set(i, { f: 9, h: 9, runs });
        }
    }"""

    def report(self, page, model):
        page.evaluate(f"({self.SIMULATE})({model})")
        return page.evaluate("transitionReport(S.song.notes, S.stats)")

    def test_report_finds_short_leaps(self):
        page = self.open()
        # Steps land at once; leaps of a 4th or more stay 70 cents short of the target.
        rep = self.report(page, "(iv, ms) => Math.abs(iv) >= 5 ? -70 * Math.sign(iv) : 5")
        tips = " ".join(rep["tips"])
        self.assertIn("big jumps are the problem", tips)
        self.assertIn("Leaps up (4th or more): you fall short", tips)
        self.assertNotIn("arrive late", tips)
        self.assertTrue(rep["worst"], "no hardest spots listed")
        self.assertTrue(all(abs(t["iv"]) >= 5 for t in rep["worst"]))

    def test_report_finds_late_arrival(self):
        page = self.open()
        # Every new note starts on the old pitch and only moves over after 400 ms.
        rep = self.report(page, "(iv, ms) => ms < 400 ? -100 * iv : 0")
        tips = " ".join(rep["tips"])
        self.assertIn("You arrive late", tips)
        self.assertIn("still on the old pitch", tips)
        self.assertNotIn("big jumps", tips)

    def test_report_clean_singer_and_sheet(self):
        page = self.open(viewport={"width": 412, "height": 860}, is_mobile=True, has_touch=True)
        page.click("#reportBtn")
        self.assertIn("Not enough singing", page.inner_text("#rTips"))
        page.click("#rClose")
        self.assertTrue(page.is_hidden("#report"))
        self.report(page, "(iv, ms) => ms < 66 ? 30 : 0")
        page.click("#reportBtn")
        self.assertIn("transitions look solid", page.inner_text("#rTips"))
        self.assertIn("Leaps up (4th or more): landed 12 of 12", page.inner_text("#rGroups"))
        # A spot that fails: the first leap up, never landed. Practise loops its line.
        page.evaluate("""() => { const ns = S.song.notes; const i = ns.findIndex((n, k) => k && n.midi - ns[k - 1].midi >= 5);
            S.stats.get(i).runs = S.stats.get(i).runs.map(r => r.map(([ms]) => [ms, -80])); window._i = i; }""")
        page.click("#rClose")
        page.click("#reportBtn")
        page.click("#rWorst li:first-child button")
        self.assertTrue(page.is_hidden("#report"))
        self.assertTrue(page.evaluate("(() => { const L = S.lines[S.lineOf[_i]]; return S.loop && S.loop.a <= L.start && S.loop.b >= L.end; })()"))

    def test_attach_separated_vocal_preserves_offset_and_rests(self):
        page = self.open(service_workers="block", viewport={"width": 390, "height": 844})
        calls = []

        def vocal_api(route):
            request = route.request
            calls.append(request.method)
            if request.method == "POST":
                route.fulfill(json={"id": "test"})
            elif request.url.endswith("pitch.json"):
                route.fulfill(json={"lead": True, "duration": 4, "notes": [
                    {"t": 0.5, "dur": 0.5, "midi": 57},
                    {"t": 2.5, "dur": 0.5, "midi": 64},
                ]})
            elif request.url.endswith(".wav"):
                route.fulfill(path=self.wav, content_type="audio/wav")
            else:
                route.fulfill(json={"ready": True})

        page.route(re.compile(r"/api/vocal(?:/|$)"), vocal_api)
        page.click("#attachGuide")
        page.set_input_files("#guideFile", self.wav)
        self.assertEqual(page.locator("#guideAudioMode").input_value(), "clean")
        self.assertEqual(calls, [])
        page.select_option("#guideAudioMode", "full")
        self.assertTrue(page.is_disabled("#saveGuide"))
        page.click("#extractGuide")
        page.locator("#vocalPreview").wait_for()
        self.assertIn("Lead vocal ready", page.inner_text("#guideMessage"))
        page.fill("#guideOffset", "-0.75")
        page.click("#saveGuide")
        page.wait_for_function("() => S.song.guideStems?.vocals instanceof Blob")
        self.assertEqual(page.evaluate("S.song.notes.map(n => n.midi)"), [57, 64])
        first, second = page.evaluate("S.song.notes.map(n => n.t * 60 / S.song.tempo)")
        self.assertEqual(first, 0)
        self.assertAlmostEqual(second, 1.75)
        page.reload()
        page.wait_for_function("() => S.song.guideStems?.offset === -0.75")
        self.assertTrue(page.evaluate("S.song.guideLyrics.some(n => n.lyric)"))
        page.click("#mixerBtn")
        page.select_option("#vocalBacking", "instrumental")
        self.assertTrue(page.evaluate("!!audioURL"))
        page.select_option("#vocalBacking", "none")
        self.assertFalse(page.evaluate("!!audioURL"))
        self.assertEqual(calls.count("POST"), 1)

    def test_prepare_song_cancels_worker_and_allows_retry(self):
        page = self.open(service_workers="block")
        methods = []

        def vocal_api(route):
            method = route.request.method
            methods.append(method)
            if method == "POST":
                route.fulfill(json={"id": "test"})
            elif method == "DELETE":
                route.fulfill(json={"stage": "Cancelled"})
            elif route.request.url.endswith("/test"):
                route.fulfill(json={"stage": "Separating vocals…"})
            else:
                route.fulfill(json={"available": True})

        page.route(re.compile(r"/api/vocal(?:/|$)"), vocal_api)
        page.set_input_files("#fileIn", self.wav)
        page.wait_for_function("() => $('prepareVocal').value === 'separate'")
        page.click("#prepareStart")
        page.get_by_text("Separating vocals…", exact=True).wait_for()
        page.click("#prepareCancel")
        page.get_by_text("Preparation cancelled.", exact=True).wait_for()
        self.assertIn("DELETE", methods)
        self.assertIn("Amazing Grace", page.inner_text("#songTitle"))
        page.select_option("#prepareVocal", "clean")
        page.click("#prepareStart")
        page.wait_for_function("() => S.song.title === 'voice'")
        self.assertTrue(page.evaluate("S.song.notes.length > 0"))
        self.assertEqual(methods.count("POST"), 1)
        page.set_input_files("#fileIn", self.wav)
        page.evaluate("() => { estimateChord = () => { throw Error('Cache missed'); }; }")
        page.click("#prepareStart")
        page.wait_for_function("() => !$('prepareDialog').open")
        self.assertEqual(methods.count("POST"), 1)

    def test_prepare_song_mixer_and_json_round_trip(self):
        for width in (390, 768, 1280):
            with self.subTest(width=width):
                page = self.open(service_workers="block", viewport={"width": width, "height": 850})
                page.set_default_timeout(6000)
                page.route("**/api/vocal", lambda route: route.fulfill(json={"available": True})
                           if route.request.method == "GET" else route.fulfill(json={"id": "test"}))
                page.route("**/api/vocal/test", lambda route: route.fulfill(json={"ready": True}))
                page.route("**/api/vocal/test/pitch.json", lambda route: route.fulfill(json={
                    "lead": False, "duration": 4,
                    "notes": [{"t": 0.5, "dur": 0.75, "midi": 57}, {"t": 2.5, "dur": 0.75, "midi": 64}],
                    "contour": [{"t": 0.5, "midi": 56.9, "confidence": 0.9}],
                }))
                page.route("**/api/vocal/test/*.wav", lambda route: route.fulfill(path=self.wav, content_type="audio/wav"))
                page.click("#libBtn")
                page.click("#prepareOpen")
                page.wait_for_function("() => $('prepareVocal').value === 'separate'")
                self.assertTrue(page.is_disabled("#prepareStart"))
                self.assertTrue(page.is_visible("#prepareFile"))
                page.set_input_files("#prepareFile", self.wav)
                page.click("#prepareFields summary")
                page.fill("#prepareLyrics", "[00:00.50]First line\n[00:02.50]Second line")
                page.click("#prepareStart")
                page.wait_for_function("() => S.song.guideStems?.instrumental instanceof Blob")
                self.assertEqual(page.evaluate("S.song.timedLyrics.map(l => l.t)"), [0.5, 2.5])
                self.assertEqual(page.evaluate("S.song.pitchContour[0].midi"), 56.9)
                self.assertEqual(page.evaluate("$('vocalBacking').value"), "both")
                page.click("#mixerBtn")
                self.assertTrue(page.get_by_text("Separated vocals (may include backing singers)").is_visible())
                self.assertTrue(page.evaluate("() => $('mixer').getBoundingClientRect().right <= innerWidth"))
                page.select_option("#mixPreset", "Karaoke")
                self.assertTrue(page.evaluate("mixerTracks.vocals.muted && !mixerTracks.instrumental.muted"))
                page.keyboard.press("Escape")
                page.evaluate("S.countIn = false")
                page.click("#play")
                self.assertTrue(page.evaluate("!mixerTracks.original.audio"))
                page.wait_for_function("() => Object.values(mixerTracks).filter(t => t.audio && !t.audio.paused).length === 2")
                page.evaluate("seek(1.6 * S.song.tempo/60, false)")
                page.wait_for_function("() => mixerTracks.instrumental.audio.currentTime >= 1.6")
                page.evaluate("() => { $('tempo').value = 80; $('tempo').dispatchEvent(new Event('input')); }")
                page.wait_for_function("() => mixerTracks.vocals.audio.playbackRate === 0.8")
                self.assertLess(page.evaluate("Math.abs(mixerTracks.vocals.audio.currentTime - mixerTracks.instrumental.audio.currentTime)"), 0.12)
                page.evaluate("() => { const beats = S.song.tempo/60; S.loop = {a:0.5*beats,b:2*beats}; }")
                page.wait_for_function("() => !mixerTracks.vocals.audio.paused && mixerTracks.vocals.audio.currentTime < 1")
                self.assertLess(page.evaluate("Math.abs(mixerTracks.vocals.audio.currentTime - mixerTracks.instrumental.audio.currentTime)"), 0.12)
                page.uncheck("#show-vocalContour")
                self.assertFalse(page.evaluate("showVocalContour()"))
                self.assertEqual(page.evaluate("S.song.pitchContour[0].midi"), 56.9)
                self.assertTrue(page.evaluate("mixerTracks.vocals.muted"))
                page.check("#show-vocalContour")
                self.assertTrue(page.evaluate("showVocalContour()"))
                page.evaluate("() => { $('transpose').value = -2; $('transpose').dispatchEvent(new Event('input')); }")
                page.wait_for_function("""() => mixerTracks.vocals.ratio < 0.9 &&
                    mixerTracks.vocals.ratio === mixerTracks.instrumental.ratio &&
                    !mixerTracks.vocals.audio.paused && !mixerTracks.instrumental.audio.paused""")
                self.assertAlmostEqual(page.evaluate("mixerTracks.vocals.audio.playbackRate * mixerTracks.vocals.ratio"),
                                       0.8, delta=0.035)
                self.assertEqual(page.evaluate("S.song.notes[0].midi"), 57)
                page.click("#play")
                page.click("#editMelody")
                page.fill("#melodyRows", "0.5 0.75 58\n2.5 0.75 64")
                page.click("#applyMelody")
                page.wait_for_function("() => S.song.notes[0].midi === 58")
                page.click("#libBtn")
                with page.expect_download() as downloaded:
                    page.click("#exportSong")
                with open(downloaded.value.path()) as exported:
                    song = json.load(exported)
                self.assertEqual(song["notes"][0]["startSeconds"], 0.5)
                self.assertEqual(song["timedLyrics"][1]["text"], "Second line")
                self.assertEqual(song["practice"]["shift"], -2)
                self.assertEqual(song["guideStems"]["vocals"]["name"], "vocals.wav")
                page.route("**/api/vocal/**", lambda route: route.abort())
                page.set_input_files("#fileIn", {"name": "roundtrip.json", "mimeType": "application/json",
                                                 "buffer": json.dumps({**song, "title": "Roundtrip"}).encode()})
                page.wait_for_function("() => S.song.title === 'Roundtrip'")
                self.assertEqual(page.evaluate("S.song.notes.map(n => n.midi)"), [58, 64])
                self.assertEqual(page.evaluate("S.song.timedLyrics[0].t"), 0.5)
                page.close()

    def test_retained_recording_changes_audible_pitch_at_original_timing(self):
        page = self.open()
        page.route("**/retained-vocal.wav", lambda route: route.fulfill(path=self.wav, content_type="audio/wav"))
        page.evaluate("""async () => {
            const blob = await (await fetch('retained-vocal.wav')).blob();
            S.song.guideStems = {vocals:blob, instrumental:blob, lead:true, offset:0};
            S.countIn = false;
            attachMedia(S.song);
            S.shift = 2;
            prepare();
        }""")
        page.click("#play")
        page.wait_for_function("() => mixerTracks.vocals.audio?.currentTime > 0.3")
        result = page.evaluate("""async () => {
            const track = mixerTracks.vocals, analyser = ctx.createAnalyser();
            analyser.fftSize = 4096;
            track.node.connect(analyser);
            await new Promise(resolve => setTimeout(resolve,150));
            const samples = new Float32Array(analyser.fftSize);
            analyser.getFloatTimeDomainData(samples);
            return {pitch:detectPitch(samples,ctx.sampleRate),length:track.audio.duration*track.ratio,
                position:track.audio.currentTime*track.ratio, clock:nowBeat()*60/S.song.tempo,
                backing:mixerTracks.instrumental.ratio};
        }""")
        self.assertAlmostEqual(result["pitch"], 47, delta=0.3)
        self.assertAlmostEqual(result["length"], 4, delta=0.02)
        self.assertAlmostEqual(result["position"], result["clock"], delta=0.12)
        self.assertGreater(result["backing"], 1.1)

    def test_raw_audio_recording_shares_mic_with_pitch_and_survives_hide(self):
        page = self.open()
        page.click("#micSettingsBtn")
        self.assertEqual(page.locator("#micMode").input_value(), "music")
        page.click("#micMeterBtn")
        page.wait_for_function("() => micTrack() && $('micLevel').value > 0.02")
        self.assertEqual(page.evaluate("""() => {
            const s = micTrack().getSettings();
            return [s.echoCancellation, s.noiseSuppression, s.autoGainControl];
        }"""), [False, False, False])
        self.assertIn("Channels:", page.inner_text("#micDetails"))
        page.click("#audioRecordBtn")
        page.wait_for_function("() => capture?.recorder.state === 'recording'")
        self.assertTrue(page.evaluate("capture.recorder.stream.getAudioTracks()[0] === micTrack()"))
        page.keyboard.press("Escape")
        page.click("#micBtn")
        page.wait_for_function("() => !!analyser")
        page.click("#micBtn")
        self.assertTrue(page.evaluate("!analyser && micTrack().readyState === 'live'"))
        page.evaluate("""() => {
            Object.defineProperty(document,'hidden',{configurable:true,value:true});
            document.dispatchEvent(new Event('visibilitychange'));
            delete document.hidden;
        }""")
        self.assertTrue(page.evaluate("capture.recorder.state === 'recording' && micTrack().readyState === 'live'"))
        page.click("#micSettingsBtn")
        page.wait_for_timeout(1200)
        with page.expect_download() as downloaded:
            page.click("#audioRecordBtn")
        self.assertGreater(os.path.getsize(downloaded.value.path()), 1000)
        page.wait_for_function("() => !micStream && !capture")

    def test_camera_recording_uses_same_raw_track_as_pitch(self):
        page = self.open()
        page.click("#micBtn")
        page.wait_for_function("() => !!analyser")
        page.click("#recordBtn")
        page.wait_for_function("() => capture?.recorder.state === 'recording'")
        self.assertTrue(page.evaluate("capture.recorder.stream.getAudioTracks()[0] === micTrack()"))
        self.assertEqual(page.evaluate("[capture.canvas.width,capture.canvas.height]"), [1280,720])
        page.wait_for_timeout(1200)
        with page.expect_download() as downloaded:
            page.click("#recordBtn")
        self.assertGreater(os.path.getsize(downloaded.value.path()), 1000)
        self.assertTrue(page.evaluate("micTrack().readyState === 'live' && $('cameraView').hidden"))
        page.click("#micBtn")
        page.wait_for_function("() => !micStream && !capture")

    def test_raw_recording_with_instrumental_playback(self):
        page = self.open()
        page.route("**/mic-test-backing.wav", lambda route: route.fulfill(path=self.wav, content_type="audio/wav"))
        page.evaluate("""async () => {
            const blob = await (await fetch('mic-test-backing.wav')).blob();
            S.song.guideStems = {instrumental:blob,offset:0};
            attachMedia(S.song);
            S.countIn = false;
        }""")
        page.click("#micSettingsBtn")
        page.click("#audioRecordBtn")
        page.wait_for_function("() => capture?.recorder.state === 'recording'")
        page.keyboard.press("Escape")
        page.click("#micBtn")
        page.click("#play")
        page.wait_for_function("() => mixerTracks.instrumental.audio.currentTime > 0.3")
        page.evaluate("""() => {
            const audio = mixerTracks.instrumental.audio;
            const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'currentTime');
            time.set.call(audio,0.05);
            window.hardSeeks = 0;
            Object.defineProperty(audio,'currentTime',{get:() => time.get.call(audio),
                set:value => { window.hardSeeks++; time.set.call(audio,value); }});
        }""")
        page.wait_for_function("() => mixerTracks.instrumental.audio.playbackRate > 1")
        self.assertEqual(page.evaluate("window.hardSeeks"), 0)
        self.assertTrue(page.evaluate("micTrack() === capture.recorder.stream.getAudioTracks()[0]"))
        page.wait_for_function("() => S.trace.some(point => point.m !== null)")
        page.click("#micSettingsBtn")
        with page.expect_download() as downloaded:
            page.click("#audioRecordBtn")
        self.assertGreater(os.path.getsize(downloaded.value.path()), 1000)

    def test_mic_records_note_passes(self):
        page = self.open()
        page.click("#micBtn")
        page.wait_for_function("() => !!micStream", timeout=10000)
        page.click("#play")
        page.wait_for_function("() => [...S.stats.values()].some(st => st.runs.length && st.runs[0].length >= 4)", timeout=20000)
        page.click("#play")

    def test_pitch_detector_hears_quiet_voice_and_rejects_silence(self):
        page = self.open()
        pitch = page.evaluate("""() => {
            const sr = 48000, quiet = new Float32Array(2048), silence = new Float32Array(2048);
            for (let i = 0; i < quiet.length; i++) {
                const t = i / sr;
                quiet[i] = 0.006 * Math.sin(2 * Math.PI * 220 * t) + 0.002 * Math.sin(2 * Math.PI * 440 * t);
            }
            return {heard: detectPitch(quiet, sr), silent: detectPitch(silence, sr)};
        }""")
        self.assertAlmostEqual(pitch["heard"], 57, delta=0.25)
        self.assertIsNone(pitch["silent"])


if __name__ == "__main__":
    unittest.main()
