const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('app/app.js', 'utf8');
const pitch = vm.runInNewContext(source.slice(source.indexOf('// McLeod normalized'), source.indexOf('function activeNote')) +
  '({pitchFrame, makeLivePitch})', {performance:{now:()=>0}, median: values => [...values].sort((a,b) => a-b)[1]});
const rate = 48000;
const tone = (hz, gain = 0.1, harmonic = 0, offset = 0, phase = 0) =>
  Float32Array.from({length:4096}, (_, i) => {
    const angle = 2 * Math.PI * hz * (phase + i / rate);
    return offset + gain * (Math.sin(angle) + harmonic * Math.sin(2 * angle));
  });
const midi = hz => 69 + 12 * Math.log2(hz / 440);
const near = (value, hz) => assert.ok(value !== null && Math.abs(value - midi(hz)) < 0.25, String(value));
for (const hz of [47, 82.4, 220, 440, 1000]) near(pitch.pitchFrame(tone(hz), rate).midi, hz);
near(pitch.pitchFrame(tone(150, 0.035, 4), rate).midi, 150);
assert.equal(pitch.pitchFrame(tone(440, 0, 0, 0.2), rate).midi, null);
const live = pitch.makeLivePitch();
near(live.read(tone(220, 0.0015), rate, 95), 220);
assert.equal(live.read(tone(220, 0), rate, 50), null);
near(live.read(tone(220), rate, 50), 220);
assert.equal(live.read(tone(440), rate, 50), null);
near(live.read(tone(220), rate, 50), 220);
assert.equal(live.read(tone(330), rate, 50), null);
near(live.read(tone(330, 0.1, 0, 0, 0.025), rate, 50), 330);
const vibrato = [330, 334, 338, 334, 330, 326, 322, 326, 330]
  .map(hz => live.read(tone(hz), rate, 50));
assert.ok(vibrato.every(Number.isFinite));
assert.ok(Math.max(...vibrato) - Math.min(...vibrato) > 0.35);
const slide = [220, 225, 230, 235, 240, 245].map(hz => live.read(tone(hz), rate, 50));
assert.equal(slide[0], null);
assert.ok(slide.slice(1).every(Number.isFinite));
assert.ok(slide.at(-1) > slide[1]);
let random = 17;
const noise = Float32Array.from({length:4096}, () => {
  random = (1664525 * random + 1013904223) >>> 0;
  return (random / 2**32 - 0.5) * 0.032;
});
assert.equal(live.read(noise, rate, 50), null);
const continuity = pitch.makeLivePitch();
near(continuity.read(tone(220), rate, 50, 0), 220);
assert.equal(continuity.read(noise, rate, 50, 33), null);
assert.equal(continuity.ambiguous, true);
near(continuity.read(tone(220), rate, 50, 67), 220);
assert.equal(continuity.read(tone(220,0), rate, 50, 100), null);
assert.equal(continuity.ambiguous, false);
near(continuity.read(tone(330), rate, 50, 140), 330);
