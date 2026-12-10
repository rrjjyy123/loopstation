'use strict';
/* Loopstation — original Web Audio implementation.
   8 tracks, lookahead scheduler, built-in synth sounds, mic looping,
   metronome, offline WAV export, localStorage session. No dependencies. */

const $ = (s) => document.querySelector(s);
const STORAGE_KEY = 'loopstation-session-v1';
const SOURCES = [
  { value: 'kick', label: 'Kick' },
  { value: 'snare', label: 'Snare' },
  { value: 'hat', label: 'Hat' },
  { value: 'bass', label: 'Bass' },
  { value: 'keys', label: 'Keys' },
  { value: 'shaker', label: 'Shaker' },
  { value: 'mic', label: '마이크' },
];
const SOURCE_LABEL = Object.fromEntries(SOURCES.map((s) => [s.value, s.label]));
const DEFAULT_SOURCES = ['kick', 'snare', 'hat', 'bass', 'keys', 'shaker', 'bass', 'mic'];

let audioCtx = null;
let masterGain = null, masterAnalyser = null, convolver = null, reverbGain = null;
let isPlaying = false;
let bpm = 120;
let metronomeOn = false;
let masterVolume = 0.8;
let startTime = 0;
let globalStep = 0;
let nextNoteTime = 0;
let schedulerTimer = null;
let tapTimes = [];
let saveTimer = null;
let toastTimer = null;

const tracks = DEFAULT_SOURCES.map((source, i) => ({
  id: i, name: '트랙 ' + (i + 1), source,
  enabled: false, muted: false, solo: false,
  volume: 0.8, pan: 0, filter: 18000, reverb: 0.15, bars: 1,
  buffer: null, hasMic: false, recording: false,
  nodes: null, micSource: null, mediaRecorder: null, micStream: null,
}));

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4200);
}

/* ---------- Audio setup ---------- */
function midiToFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }

function getNoiseBuffer(ctx) {
  if (ctx._noiseBuffer) return ctx._noiseBuffer;
  const len = ctx.sampleRate * 1;
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  ctx._noiseBuffer = buf;
  return buf;
}

function makeImpulse(ctx, seconds, decay) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return buf;
}

function initAudio() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) { toast('이 브라우저는 Web Audio를 지원하지 않아요.'); return null; }
  audioCtx = new AC();
  masterGain = audioCtx.createGain();
  masterGain.gain.value = masterVolume;
  masterAnalyser = audioCtx.createAnalyser();
  masterAnalyser.fftSize = 512;
  masterGain.connect(masterAnalyser);
  masterAnalyser.connect(audioCtx.destination);

  convolver = audioCtx.createConvolver();
  convolver.buffer = makeImpulse(audioCtx, 1.8, 2.5);
  reverbGain = audioCtx.createGain();
  reverbGain.gain.value = 0.9;
  convolver.connect(reverbGain);
  reverbGain.connect(masterGain);

  tracks.forEach((t) => createTrackNodes(t));
  return audioCtx;
}

function createTrackNodes(track, ctx) {
  const ac = ctx || audioCtx;
  if (!ac || track.nodes) return;
  const filter = ac.createBiquadFilter();
  filter.type = 'lowpass'; filter.frequency.value = track.filter; filter.Q.value = 0.7;
  const pan = ac.createStereoPanner ? ac.createStereoPanner() : ac.createGain();
  if (pan.pan) pan.pan.value = track.pan;
  const gain = ac.createGain();
  gain.gain.value = effectiveGain(track);
  const analyser = ac.createAnalyser();
  analyser.fftSize = 256;
  const send = ac.createGain();
  send.gain.value = track.reverb;
  filter.connect(pan); pan.connect(gain); gain.connect(analyser);
  if (ctx) { /* offline: caller wires analyser onward */ }
  else { analyser.connect(masterGain); gain.connect(send); send.connect(convolver); }
  track.nodes = { filter, pan, gain, analyser, send };
}

function effectiveGain(track) {
  if (track.muted) return 0;
  const anySolo = tracks.some((t) => t.solo);
  if (anySolo && !track.solo) return 0;
  return track.volume * 0.9;
}

function applyTrackAudio(track) {
  if (!track.nodes || !audioCtx) return;
  const now = audioCtx.currentTime;
  track.nodes.gain.gain.setTargetAtTime(effectiveGain(track), now, 0.02);
  track.nodes.filter.frequency.setTargetAtTime(track.filter, now, 0.02);
  if (track.nodes.pan.pan) track.nodes.pan.pan.setTargetAtTime(track.pan, now, 0.02);
  track.nodes.send.gain.setTargetAtTime(track.reverb, now, 0.02);
}
function applyAllTrackAudio() { tracks.forEach(applyTrackAudio); }

/* ---------- Synth voices (ctx-agnostic) ---------- */
function playKick(ctx, dest, t, vel) {
  const osc = ctx.createOscillator(), g = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(150, t);
  osc.frequency.exponentialRampToValueAtTime(45, t + 0.12);
  g.gain.setValueAtTime(0.9 * vel, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
  osc.connect(g); g.connect(dest);
  osc.start(t); osc.stop(t + 0.3);
}
function playSnare(ctx, dest, t, vel) {
  const noise = ctx.createBufferSource(); noise.buffer = getNoiseBuffer(ctx);
  const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1800; bp.Q.value = 0.9;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.55 * vel, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
  noise.connect(bp); bp.connect(g); g.connect(dest);
  noise.start(t); noise.stop(t + 0.2);
  const osc = ctx.createOscillator(), og = ctx.createGain();
  osc.type = 'triangle'; osc.frequency.value = 185;
  og.gain.setValueAtTime(0.35 * vel, t);
  og.gain.exponentialRampToValueAtTime(0.001, t + 0.1);
  osc.connect(og); og.connect(dest);
  osc.start(t); osc.stop(t + 0.12);
}
function playHat(ctx, dest, t, vel, open) {
  const noise = ctx.createBufferSource(); noise.buffer = getNoiseBuffer(ctx);
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 7800;
  const g = ctx.createGain();
  const dur = open ? 0.18 : 0.045;
  g.gain.setValueAtTime(0.32 * vel, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  noise.connect(hp); hp.connect(g); g.connect(dest);
  noise.start(t); noise.stop(t + dur + 0.02);
}
function playBass(ctx, dest, t, midi, dur, vel) {
  const osc = ctx.createOscillator(), lp = ctx.createBiquadFilter(), g = ctx.createGain();
  osc.type = 'sawtooth'; osc.frequency.value = midiToFreq(midi);
  lp.type = 'lowpass'; lp.frequency.value = 520; lp.Q.value = 4;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.5 * vel, t + 0.015);
  g.gain.setValueAtTime(0.5 * vel, t + Math.max(0.02, dur - 0.06));
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  osc.connect(lp); lp.connect(g); g.connect(dest);
  osc.start(t); osc.stop(t + dur + 0.02);
}
function playKeys(ctx, dest, t, midis, dur, vel) {
  midis.forEach((m) => {
    const osc = ctx.createOscillator(), g = ctx.createGain();
    osc.type = 'triangle'; osc.frequency.value = midiToFreq(m);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.16 * vel, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    osc.connect(g); g.connect(dest);
    osc.start(t); osc.stop(t + dur + 0.02);
  });
}
function playShaker(ctx, dest, t, vel) {
  const noise = ctx.createBufferSource(); noise.buffer = getNoiseBuffer(ctx);
  const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 5200; bp.Q.value = 1.2;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.22 * vel, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
  noise.connect(bp); bp.connect(g); g.connect(dest);
  noise.start(t); noise.stop(t + 0.09);
}
function playClick(ctx, dest, t, high) {
  const osc = ctx.createOscillator(), g = ctx.createGain();
  osc.type = 'square'; osc.frequency.value = high ? 1568 : 1046;
  g.gain.setValueAtTime(0.22, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
  osc.connect(g); g.connect(dest);
  osc.start(t); osc.stop(t + 0.06);
}

/* Patterns: 16 steps per bar */
const BASS_ROOTS = [36, 39, 41, 43]; // C2 Eb2 F2 G2
const KEY_CHORDS = [
  [48, 51, 55, 58], // Cm7
  [51, 55, 58, 62], // Eb maj7
  [53, 57, 60, 65], // F
  [55, 59, 62, 65], // G
];
function patternEvent(source, stepInBar, barInLoop) {
  switch (source) {
    case 'kick': return [0, 4, 8, 12].includes(stepInBar) ? { kind: 'kick', vel: stepInBar === 0 ? 1 : 0.9 } : null;
    case 'snare': return [4, 12].includes(stepInBar) ? { kind: 'snare', vel: 1 } : null;
    case 'hat': {
      if (stepInBar % 2 !== 0) return null;
      return { kind: 'hat', vel: stepInBar % 4 === 0 ? 0.9 : 0.6, open: stepInBar === 14 };
    }
    case 'bass': {
      const hits = { 0: 0, 3: 0, 6: 1, 8: 0, 11: 2, 14: 1 };
      if (!(stepInBar in hits)) return null;
      const root = BASS_ROOTS[barInLoop % BASS_ROOTS.length];
      return { kind: 'bass', midi: root + [0, 0, 7][hits[stepInBar]], vel: 0.95 };
    }
    case 'keys': {
      if (![0, 8].includes(stepInBar)) return null;
      return { kind: 'keys', midis: KEY_CHORDS[barInLoop % KEY_CHORDS.length], vel: 0.9 };
    }
    case 'shaker': return { kind: 'shaker', vel: stepInBar % 2 === 0 ? 0.6 : 1 };
    default: return null;
  }
}
function playEvent(ctx, dest, ev, t, stepDur) {
  if (!ev) return;
  if (ev.kind === 'kick') playKick(ctx, dest, t, ev.vel);
  else if (ev.kind === 'snare') playSnare(ctx, dest, t, ev.vel);
  else if (ev.kind === 'hat') playHat(ctx, dest, t, ev.vel, ev.open);
  else if (ev.kind === 'bass') playBass(ctx, dest, t, ev.midi, stepDur * 1.8, ev.vel);
  else if (ev.kind === 'keys') playKeys(ctx, dest, t, ev.midis, stepDur * 6, ev.vel);
  else if (ev.kind === 'shaker') playShaker(ctx, dest, t, ev.vel);
}

/* ---------- Scheduler ---------- */
function stepDuration() { return 60 / bpm / 4; }
function scheduleStep(step, t) {
  const stepDur = stepDuration();
  if (metronomeOn && step % 4 === 0) playClick(audioCtx, masterGain, t, step % 16 === 0);
  tracks.forEach((track) => {
    if (!track.enabled || track.source === 'mic' || !track.nodes) return;
    if (track.muted) return;
    const anySolo = tracks.some((x) => x.solo);
    if (anySolo && !track.solo) return;
    const patternLen = track.bars * 16;
    const local = step % patternLen;
    const ev = patternEvent(track.source, local % 16, Math.floor(local / 16));
    playEvent(audioCtx, track.nodes.filter, ev, t, stepDur);
  });
}
function schedulerTick() {
  if (!isPlaying || !audioCtx) return;
  while (nextNoteTime < audioCtx.currentTime + 0.12) {
    scheduleStep(globalStep, nextNoteTime);
    nextNoteTime += stepDuration();
    globalStep += 1;
  }
}
function startTransport() {
  if (!initAudio()) return;
  if (isPlaying) return;
  isPlaying = true;
  startTime = audioCtx.currentTime + 0.06;
  globalStep = 0;
  nextNoteTime = startTime;
  schedulerTimer = setInterval(schedulerTick, 25);
  tracks.forEach(startMicLoop);
  updateTransportUI();
  saveSessionSoon();
}
function stopTransport() {
  isPlaying = false;
  clearInterval(schedulerTimer);
  schedulerTimer = null;
  tracks.forEach(stopMicLoop);
  updateTransportUI();
}
function toggleTransport() { if (isPlaying) stopTransport(); else startTransport(); }

function startMicLoop(track) {
  if (!track.enabled || !track.buffer || !audioCtx || track.micSource) return;
  const src = audioCtx.createBufferSource();
  src.buffer = track.buffer; src.loop = true;
  src.connect(track.nodes.filter);
  src.start(startTime);
  track.micSource = src;
}
function stopMicLoop(track) {
  if (!track.micSource) return;
  try { track.micSource.stop(); } catch (e) { /* already stopped */ }
  try { track.micSource.disconnect(); } catch (e) { /* ignore */ }
  track.micSource = null;
}

/* ---------- Mic recording ---------- */
async function startMicRecording(track) {
  if (!initAudio()) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('이 브라우저에서는 마이크를 사용할 수 없어요. 내장 사운드로 계속할 수 있어요.');
    return;
  }
  const loopSeconds = track.bars * 4 * (60 / bpm);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    track.micStream = stream;
    track.recording = true;
    updateTrackUI(track);
    toast('녹음 중… ' + track.bars + '마디 (' + loopSeconds.toFixed(1) + '초) 동안 소리를 내보세요.');
    const rec = new MediaRecorder(stream);
    track.mediaRecorder = rec;
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = async () => {
      track.recording = false;
      stream.getTracks().forEach((t) => t.stop());
      track.micStream = null;
      try {
        const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
        const ab = await blob.arrayBuffer();
        const decoded = await audioCtx.decodeAudioData(ab);
        track.buffer = decoded;
        track.hasMic = true;
        track.enabled = true;
        if (isPlaying) startMicLoop(track);
        toast('녹음 완료! 이제 루프로 반복 재생돼요.');
      } catch (err) {
        toast('녹음을 불러오지 못했어요. 다시 시도해 주세요.');
      }
      updateTrackUI(track);
      saveSessionSoon();
    };
    rec.start();
    setTimeout(() => { if (rec.state !== 'inactive') rec.stop(); }, loopSeconds * 1000);
  } catch (err) {
    track.recording = false;
    updateTrackUI(track);
    toast('마이크를 사용할 수 없어요. 권한을 허용했는지 확인하고, 내장 사운드로 계속할 수 있어요.');
  }
}

/* ---------- Track actions ---------- */
function toggleTrack(track) {
  initAudio();
  if (track.recording) return;
  if (track.source === 'mic' && !track.buffer) { startMicRecording(track); return; }
  track.enabled = !track.enabled;
  if (track.enabled && track.source === 'mic' && track.buffer && isPlaying) startMicLoop(track);
  if (!track.enabled) stopMicLoop(track);
  updateTrackUI(track);
  saveSessionSoon();
}
function clearTrack(track) {
  stopMicLoop(track);
  track.buffer = null; track.hasMic = false; track.enabled = false;
  if (track.micStream) { track.micStream.getTracks().forEach((t) => t.stop()); track.micStream = null; }
  updateTrackUI(track);
  saveSessionSoon();
}

/* ---------- UI: track cards ---------- */
function sliderRow(track, key, label, min, max, step, toSlider, fromSlider, fmt) {
  const row = document.createElement('div');
  row.className = 'slider-row';
  const lab = document.createElement('label');
  lab.textContent = label;
  lab.htmlFor = 't' + track.id + '-' + key;
  const input = document.createElement('input');
  input.type = 'range'; input.id = 't' + track.id + '-' + key;
  input.min = min; input.max = max; input.step = step; input.value = toSlider(track[key]);
  input.setAttribute('aria-label', '트랙 ' + (track.id + 1) + ' ' + label);
  const out = document.createElement('output');
  out.textContent = fmt(track[key]);
  input.addEventListener('input', () => {
    track[key] = fromSlider(Number(input.value));
    out.textContent = fmt(track[key]);
    applyTrackAudio(track);
    saveSessionSoon();
  });
  row.append(lab, input, out);
  return row;
}

function buildTrackCard(track) {
  const card = document.createElement('article');
  card.className = 'track';
  card.id = 'track-' + track.id;

  const head = document.createElement('div');
  head.className = 'track-head';
  const name = document.createElement('div');
  name.className = 'track-name';
  name.innerHTML = '<span class="track-no">' + String(track.id + 1).padStart(2, '0') + '</span>' + track.name;
  const sel = document.createElement('select');
  sel.className = 'source-select';
  sel.setAttribute('aria-label', '트랙 ' + (track.id + 1) + ' 소스 선택');
  SOURCES.forEach((s) => {
    const o = document.createElement('option');
    o.value = s.value; o.textContent = s.label;
    if (s.value === track.source) o.selected = true;
    sel.appendChild(o);
  });
  sel.addEventListener('change', () => {
    track.source = sel.value;
    if (track.source !== 'mic') { /* keep mic buffer until cleared */ }
    updateTrackUI(track);
    saveSessionSoon();
  });
  head.append(name, sel);
  card.appendChild(head);

  const pad = document.createElement('button');
  pad.type = 'button';
  pad.className = 'pad';
  pad.id = 'pad-' + track.id;
  pad.setAttribute('aria-label', '트랙 ' + (track.id + 1) + ' 패드 — 켜기, 끄기 또는 마이크 녹음');
  pad.innerHTML = '<span class="pad-label">' + SOURCE_LABEL[track.source] + '</span><span class="pad-sub">눌러서 켜기 / 끄기</span>';
  pad.addEventListener('click', () => toggleTrack(track));
  card.appendChild(pad);

  const prog = document.createElement('div');
  prog.className = 'track-progress';
  const progFill = document.createElement('div');
  progFill.className = 'track-progress-fill'; progFill.id = 'prog-' + track.id;
  prog.appendChild(progFill);
  card.appendChild(prog);

  const meter = document.createElement('div');
  meter.className = 'level-meter';
  const meterFill = document.createElement('div');
  meterFill.className = 'level-fill'; meterFill.id = 'level-' + track.id;
  meter.appendChild(meterFill);
  card.appendChild(meter);

  const status = document.createElement('p');
  status.className = 'track-status'; status.id = 'status-' + track.id;
  status.textContent = '꺼짐';
  card.appendChild(status);

  const btns = document.createElement('div');
  btns.className = 'track-buttons';
  const mkBtn = (label, aria, fn) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn btn-small'; b.textContent = label;
    b.setAttribute('aria-label', '트랙 ' + (track.id + 1) + ' ' + aria);
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', fn);
    return b;
  };
  const playBtn = mkBtn('재생', '재생 또는 정지', () => toggleTrack(track));
  playBtn.id = 'play-' + track.id;
  const muteBtn = mkBtn('음소거', '음소거', () => { track.muted = !track.muted; applyTrackAudio(track); updateTrackUI(track); saveSessionSoon(); });
  muteBtn.id = 'mute-' + track.id;
  const soloBtn = mkBtn('솔로', '솔로', () => { track.solo = !track.solo; applyAllTrackAudio(); updateAllTrackUI(); saveSessionSoon(); });
  soloBtn.id = 'solo-' + track.id;
  const clearBtn = mkBtn('지우기', '트랙 지우기', () => clearTrack(track));
  clearBtn.id = 'clear-' + track.id;
  btns.append(playBtn, muteBtn, soloBtn, clearBtn);
  card.appendChild(btns);

  const barsRow = document.createElement('div');
  barsRow.className = 'bars-row';
  const barsLabel = document.createElement('span');
  barsLabel.textContent = '루프 길이';
  barsRow.appendChild(barsLabel);
  [1, 2, 4].forEach((n) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn btn-small bar-btn'; b.textContent = n + '마디';
    b.id = 'bars-' + track.id + '-' + n;
    b.setAttribute('aria-pressed', String(track.bars === n));
    b.setAttribute('aria-label', '트랙 ' + (track.id + 1) + ' 루프 길이 ' + n + '마디');
    b.addEventListener('click', () => { track.bars = n; updateTrackUI(track); saveSessionSoon(); });
    barsRow.appendChild(b);
  });
  card.appendChild(barsRow);

  const sliders = document.createElement('div');
  sliders.className = 'sliders';
  const pct = (v) => Math.round(v * 100) + '%';
  const id = (v) => v;
  sliders.append(
    sliderRow(track, 'volume', '볼륨', 0, 100, 1, (v) => Math.round(v * 100), (v) => v / 100, pct),
    sliderRow(track, 'pan', '팬', -50, 50, 1, (v) => Math.round(v * 50), (v) => v / 50, (v) => (v > 0 ? 'R' + Math.round(v * 50) : v < 0 ? 'L' + Math.round(-v * 50) : '중앙')),
    sliderRow(track, 'filter', '필터', 200, 18000, 100, id, id, (v) => v >= 1000 ? (v / 1000).toFixed(1) + 'kHz' : v + 'Hz'),
    sliderRow(track, 'reverb', '리버브', 0, 100, 1, (v) => Math.round(v * 100), (v) => v / 100, pct)
  );
  card.appendChild(sliders);
  return card;
}

function updateTrackUI(track) {
  const card = $('#track-' + track.id);
  if (!card) return;
  const pad = $('#pad-' + track.id);
  const status = $('#status-' + track.id);
  pad.querySelector('.pad-label').textContent = SOURCE_LABEL[track.source] + (track.source === 'mic' && track.hasMic ? ' • 녹음됨' : '');
  pad.querySelector('.pad-sub').textContent = track.recording ? '녹음 중…' : track.source === 'mic' && !track.hasMic ? '눌러서 녹음 시작' : track.enabled ? '재생 중 — 눌러서 끄기' : '눌러서 켜기';
  pad.classList.toggle('is-on', track.enabled);
  pad.classList.toggle('is-recording', track.recording);
  card.classList.toggle('is-recording', track.recording);
  card.classList.toggle('is-playing', track.enabled && isPlaying);
  const playBtn = $('#play-' + track.id);
  playBtn.setAttribute('aria-pressed', String(track.enabled));
  playBtn.textContent = track.enabled ? '정지' : '재생';
  const muteBtn = $('#mute-' + track.id);
  muteBtn.setAttribute('aria-pressed', String(track.muted));
  muteBtn.classList.toggle('mute-on', track.muted);
  const soloBtn = $('#solo-' + track.id);
  soloBtn.setAttribute('aria-pressed', String(track.solo));
  soloBtn.classList.toggle('solo-on', track.solo);
  [1, 2, 4].forEach((n) => {
    const b = $('#bars-' + track.id + '-' + n);
    if (b) b.setAttribute('aria-pressed', String(track.bars === n));
  });
  const sel = card.querySelector('.source-select');
  if (sel && sel.value !== track.source) sel.value = track.source;
  status.textContent = track.recording ? '● 녹음 중…' : track.enabled ? (isPlaying ? '▶ 재생 중 · ' + track.bars + '마디 루프' : '대기 중 · ' + track.bars + '마디 루프') : '꺼짐';
}
function updateAllTrackUI() { tracks.forEach(updateTrackUI); }

/* ---------- Transport UI ---------- */
function updateTransportUI() {
  const btn = $('#masterPlayBtn');
  btn.setAttribute('aria-pressed', String(isPlaying));
  $('#masterPlayLabel').textContent = isPlaying ? '정지' : '재생';
  btn.querySelector('.play-icon').textContent = isPlaying ? '■' : '▶';
  const metro = $('#metroBtn');
  metro.setAttribute('aria-pressed', String(metronomeOn));
  metro.classList.toggle('is-on', metronomeOn);
  updateAllTrackUI();
}

/* ---------- Visual loop (meters / progress / beats) ---------- */
const levelData = new Uint8Array(256);
function visualLoop() {
  if (audioCtx) {
    const now = audioCtx.currentTime;
    if (isPlaying) {
      const beatDur = 60 / bpm;
      const stepDur = beatDur / 4;
      const elapsed = Math.max(0, now - startTime);
      const beatIndex = Math.floor(elapsed / beatDur) % 4;
      const barIndex = Math.floor(elapsed / (beatDur * 4)) + 1;
      const beatInBar = Math.floor(elapsed / beatDur) % 4 + 1;
      $('#barBeatLabel').textContent = '마디 ' + barIndex + ' · 박 ' + beatInBar;
      $('#transportProgress').style.width = ((elapsed % (beatDur * 4)) / (beatDur * 4) * 100) + '%';
      document.querySelectorAll('.beat-dot').forEach((dot, i) => {
        dot.classList.toggle('active', i === beatIndex);
        dot.classList.toggle('active-first', i === beatIndex && i === 0);
      });
      const stepsElapsed = elapsed / stepDur;
      tracks.forEach((track) => {
        const len = track.bars * 16;
        const fill = $('#prog-' + track.id);
        if (fill) fill.style.width = track.enabled ? ((stepsElapsed % len) / len * 100) + '%' : '0%';
      });
    } else {
      $('#transportProgress').style.width = '0%';
      document.querySelectorAll('.beat-dot').forEach((d) => d.classList.remove('active', 'active-first'));
      tracks.forEach((track) => { const f = $('#prog-' + track.id); if (f) f.style.width = '0%'; });
    }
    tracks.forEach((track) => {
      const fill = $('#level-' + track.id);
      if (!fill) return;
      let level = 0;
      if (track.nodes && track.enabled && isPlaying) {
        track.nodes.analyser.getByteTimeDomainData(levelData);
        let sum = 0;
        for (let i = 0; i < levelData.length; i++) { const v = (levelData[i] - 128) / 128; sum += v * v; }
        level = Math.min(1, Math.sqrt(sum / levelData.length) * 3);
      }
      fill.style.width = (level * 100) + '%';
    });
  }
  requestAnimationFrame(visualLoop);
}

/* ---------- WAV export (offline render) ---------- */
function encodeWAV(buffer) {
  const numCh = buffer.numberOfChannels;
  const sr = buffer.sampleRate;
  const len = buffer.length * numCh * 2 + 44;
  const out = new DataView(new ArrayBuffer(len));
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) out.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF'); out.setUint32(4, len - 8, true); writeStr(8, 'WAVE');
  writeStr(12, 'fmt '); out.setUint32(16, 16, true); out.setUint16(20, 1, true);
  out.setUint16(22, numCh, true); out.setUint32(24, sr, true);
  out.setUint32(28, sr * numCh * 2, true); out.setUint16(32, numCh * 2, true); out.setUint16(34, 16, true);
  writeStr(36, 'data'); out.setUint32(40, buffer.length * numCh * 2, true);
  const channels = [];
  for (let c = 0; c < numCh; c++) channels.push(buffer.getChannelData(c));
  let off = 44;
  for (let i = 0; i < buffer.length; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      out.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
  }
  return new Blob([out.buffer], { type: 'audio/wav' });
}

async function exportWAV() {
  const btn = $('#exportBtn');
  const statusEl = $('#exportStatus');
  if (!tracks.some((t) => t.enabled)) { toast('내보낼 트랙이 없어요. 먼저 트랙을 켜주세요.'); return; }
  btn.disabled = true;
  statusEl.textContent = '믹스를 렌더링하고 있어요…';
  try {
    const sr = 44100;
    const bars = 4;
    const duration = bars * 4 * (60 / bpm);
    const offline = new OfflineAudioContext(2, Math.ceil(sr * duration), sr);
    const oMaster = offline.createGain(); oMaster.gain.value = masterVolume;
    oMaster.connect(offline.destination);
    const oConv = offline.createConvolver();
    oConv.buffer = makeImpulse(offline, 1.8, 2.5);
    const oRev = offline.createGain(); oRev.gain.value = 0.9;
    oConv.connect(oRev); oRev.connect(oMaster);
    const stepDur = 60 / bpm / 4;
    const totalSteps = bars * 16;
    tracks.forEach((track) => {
      if (!track.enabled) return;
      const filter = offline.createBiquadFilter();
      filter.type = 'lowpass'; filter.frequency.value = track.filter;
      const pan = offline.createStereoPanner ? offline.createStereoPanner() : offline.createGain();
      if (pan.pan) pan.pan.value = track.pan;
      const gain = offline.createGain(); gain.gain.value = effectiveGain(track);
      const send = offline.createGain(); send.gain.value = track.reverb;
      filter.connect(pan); pan.connect(gain); gain.connect(oMaster); gain.connect(send); send.connect(oConv);
      if (track.source === 'mic' && track.buffer) {
        const src = offline.createBufferSource();
        const buf = offline.createBuffer(track.buffer.numberOfChannels, track.buffer.length, track.buffer.sampleRate);
        for (let c = 0; c < buf.numberOfChannels; c++) buf.copyToChannel(track.buffer.getChannelData(c), c);
        src.buffer = buf; src.loop = true;
        src.connect(filter); src.start(0); src.stop(duration);
        return;
      }
      for (let step = 0; step < totalSteps; step++) {
        const patternLen = track.bars * 16;
        const local = step % patternLen;
        const ev = patternEvent(track.source, local % 16, Math.floor(local / 16));
        playEvent(offline, filter, ev, step * stepDur, stepDur);
      }
    });
    if (metronomeOn) {
      for (let b = 0; b < bars * 4; b++) playClick(offline, oMaster, b * (60 / bpm), b % 4 === 0);
    }
    const rendered = await offline.startRendering();
    const blob = encodeWAV(rendered);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'loopstation-mix.wav';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    statusEl.textContent = '내보내기 완료 — loopstation-mix.wav (' + bars + '마디, BPM ' + bpm + ')';
    toast('믹스를 WAV로 저장했어요.');
  } catch (err) {
    statusEl.textContent = '';
    toast('내보내기에 실패했어요. 다시 시도해 주세요.');
  } finally {
    btn.disabled = false;
  }
}

/* ---------- Session save / load ---------- */
function saveSession() {
  try {
    const data = {
      bpm, metronomeOn, masterVolume,
      tracks: tracks.map((t) => ({
        source: t.source, enabled: t.enabled, muted: t.muted, solo: t.solo,
        volume: t.volume, pan: t.pan, filter: t.filter, reverb: t.reverb, bars: t.bars,
      })),
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch (e) { /* storage unavailable — ignore */ }
}
function saveSessionSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSession, 400);
}
function loadSession() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    const data = JSON.parse(raw);
    if (typeof data.bpm === 'number') bpm = Math.min(180, Math.max(60, data.bpm));
    if (typeof data.metronomeOn === 'boolean') metronomeOn = data.metronomeOn;
    if (typeof data.masterVolume === 'number') masterVolume = data.masterVolume;
    if (Array.isArray(data.tracks)) {
      data.tracks.forEach((saved, i) => {
        if (!saved || !tracks[i]) return;
        Object.assign(tracks[i], saved);
        tracks[i].buffer = null; tracks[i].hasMic = false; tracks[i].enabled = saved.source === 'mic' ? false : saved.enabled;
      });
    }
    return true;
  } catch (e) { return false; }
}

/* ---------- Init ---------- */
function init() {
  const container = $('#tracks');
  loadSession();
  tracks.forEach((track) => container.appendChild(buildTrackCard(track)));

  // Transport controls
  $('#bpmSlider').value = bpm;
  $('#bpmValue').textContent = bpm;
  $('#bpmSlider').addEventListener('input', (e) => {
    bpm = Number(e.target.value);
    $('#bpmValue').textContent = bpm;
    saveSessionSoon();
  });
  $('#masterVol').value = Math.round(masterVolume * 100);
  $('#masterVol').addEventListener('input', (e) => {
    masterVolume = Number(e.target.value) / 100;
    if (masterGain) masterGain.gain.setTargetAtTime(masterVolume, audioCtx.currentTime, 0.02);
    saveSessionSoon();
  });
  $('#masterPlayBtn').addEventListener('click', toggleTransport);
  $('#metroBtn').addEventListener('click', () => { metronomeOn = !metronomeOn; updateTransportUI(); saveSessionSoon(); });
  $('#tapBtn').addEventListener('click', () => {
    const now = performance.now();
    tapTimes.push(now);
    tapTimes = tapTimes.filter((t) => now - t < 4000);
    if (tapTimes.length > 1) {
      const intervals = [];
      for (let i = 1; i < tapTimes.length; i++) intervals.push(tapTimes[i] - tapTimes[i - 1]);
      const avg = intervals.reduce((a, b) => a + b, 0) / intervals.length;
      bpm = Math.round(Math.min(180, Math.max(60, 60000 / avg)));
      $('#bpmSlider').value = bpm;
      $('#bpmValue').textContent = bpm;
      saveSessionSoon();
    }
  });
  $('#clearAllBtn').addEventListener('click', () => {
    if (!window.confirm('모든 트랙을 지울까요? 마이크 녹음도 함께 사라집니다.')) return;
    stopTransport();
    tracks.forEach(clearTrack);
    toast('모든 트랙을 지웠어요.');
  });
  $('#exportBtn').addEventListener('click', exportWAV);
  $('#saveBtn').addEventListener('click', () => { saveSession(); toast('세션을 저장했어요. 마이크 녹음은 저장되지 않아요.'); });
  const dialog = $('#helpDialog');
  $('#helpBtn').addEventListener('click', () => { if (typeof dialog.showModal === 'function') dialog.showModal(); });
  $('#helpCloseBtn').addEventListener('click', () => dialog.close());

  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.target.closest('dialog')) return;
    if (e.code === 'Space') { e.preventDefault(); toggleTransport(); }
    else if (e.key >= '1' && e.key <= '8') { toggleTrack(tracks[Number(e.key) - 1]); }
    else if (e.key === 'm' || e.key === 'M') { metronomeOn = !metronomeOn; updateTransportUI(); saveSessionSoon(); }
  });

  updateTransportUI();
  requestAnimationFrame(visualLoop);
}

document.addEventListener('DOMContentLoaded', init);
