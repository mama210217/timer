(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const els = {
    time: $('time'),
    ring: $('ringProgress'),
    status: $('status'),
    next: $('next'),
    statusPanel: $('statusPanel'),
    start: $('startBtn'),
    reset: $('resetBtn'),
    test: $('testBtn'),
    settings: $('settings'),
    settingsToggle: $('settingsToggle'),
    closeSettings: $('closeSettings'),
    backdrop: $('backdrop'),
    duration: $('duration'),
    reminders: $('reminders'),
    soundType: $('soundType'),
    soundToggle: $('soundToggle'),
    volume: $('volume')
  };

  const DEFAULT_RING_TIMES = 3;
  const STORAGE_KEY = 'interview-timer-pwa-v1';
  const RING_LENGTH = 2 * Math.PI * 106;

  const state = {
    runState: 'ready',
    totalMs: 300000,
    remainingMs: 300000,
    deadline: 0,
    reminders: [],
    soundType: 'crisp',
    soundEnabled: true,
    volume: 75,
    statusText: '准备就绪 · 点击开始',
    statusTone: 'ready',
    audioCtx: null,
    activeNodes: [],
    wakeLock: null
  };

  function parseTime(text) {
    const value = String(text).trim();
    if (!value) return null;
    if (value.includes(':')) {
      const parts = value.split(':');
      if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return null;
      const minutes = Number(parts[0]);
      const seconds = Number(parts[1]);
      if (seconds > 59 || minutes > 1000000) return null;
      return minutes * 60 + seconds;
    }
    if (!/^\d+$/.test(value)) return null;
    const seconds = Number(value);
    return seconds <= 1000000 ? seconds : null;
  }

  function parseReminders(text) {
    const result = [];
    for (const raw of String(text).split(/[,，;；]/)) {
      const token = raw.trim();
      if (!token) continue;
      let separator = token.indexOf('=');
      if (separator < 0) separator = token.indexOf('＝');
      const timeText = (separator < 0 ? token : token.slice(0, separator)).trim();
      const seconds = parseTime(timeText);
      if (seconds === null) return null;

      let times = DEFAULT_RING_TIMES;
      if (separator >= 0) {
        const countText = token.slice(separator + 1).trim();
        if (!/^\d+$/.test(countText)) return null;
        times = Number(countText);
        if (times < 1 || times > 10) return null;
      }
      result.push({ seconds, times, triggered: false });
    }
    result.sort((a, b) => b.seconds - a.seconds);
    const unique = [];
    for (const item of result) {
      if (!unique.some((existing) => existing.seconds === item.seconds)) unique.push(item);
    }
    return unique;
  }

  function formatTime(milliseconds) {
    let total = Math.max(0, Math.floor(milliseconds / 1000));
    const hours = Math.floor(total / 3600);
    total %= 3600;
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
  }

  function toneColor(tone) {
    if (tone === 'running') return '#0d9488';
    if (tone === 'paused') return '#d97706';
    if (tone === 'finished' || tone === 'alert' || tone === 'error') return '#dc2626';
    if (tone === 'muted') return '#64748b';
    return '#2563eb';
  }

  function setStatus(text, tone) {
    state.statusText = text;
    state.statusTone = tone;
  }

  function updateStatus() {
    document.documentElement.style.setProperty('--state', toneColor(state.statusTone));
    els.status.textContent = state.statusText;
  }

  function updateUI() {
    els.time.textContent = formatTime(state.remainingMs);
    const fraction = state.totalMs > 0
      ? Math.max(0, Math.min(1, state.remainingMs / state.totalMs)) : 0;
    els.ring.style.strokeDasharray = String(RING_LENGTH);
    els.ring.style.strokeDashoffset = String(RING_LENGTH * (1 - fraction));

    const next = state.reminders.find((item) => !item.triggered);
    els.next.textContent = next
      ? `下一个提醒：${formatTime(next.seconds * 1000)} ×${next.times}`
      : '下一个提醒：无';

    els.start.textContent = state.runState === 'running' ? '暂停' : '开始';
    els.soundToggle.textContent = state.soundEnabled ? '提示音：开' : '提示音：关';
    els.soundToggle.classList.toggle('on', state.soundEnabled);
    els.soundToggle.setAttribute('aria-pressed', String(state.soundEnabled));
    updateStatus();
  }

  function ensureAudio() {
    if (!state.audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return null;
      state.audioCtx = new AudioContextClass();
    }
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();
    return state.audioCtx;
  }

  function stopRinging() {
    for (const node of state.activeNodes) {
      try { node.stop(); } catch (_) { /* already stopped */ }
    }
    state.activeNodes = [];
  }

  function scheduleChime(ctx, when, type, master) {
    const crisp = type === 'crisp';
    const partials = crisp
      ? [
          [1046.5, 1.00, 0.46, 4.2],
          [1046.5, 2.01, 0.22, 6.8],
          [1046.5, 2.76, 0.15, 9.4],
          [1046.5, 4.07, 0.09, 12.0],
          [1046.5, 5.43, 0.05, 14.6]
        ]
      : [
          [659.25, 1, 0.55, 6.5],
          [987.77, 1, 0.26, 6.5],
          [1318.51, 1, 0.10, 6.5]
        ];
    const attack = crisp ? 0.002 : 0.018;
    const duration = crisp ? 0.55 : 0.32;

    for (const [base, ratio, gain, decay] of partials) {
      const oscillator = ctx.createOscillator();
      const envelope = ctx.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(base * ratio, when);
      envelope.gain.setValueAtTime(0.0001, when);
      envelope.gain.linearRampToValueAtTime(gain, when + attack);
      envelope.gain.exponentialRampToValueAtTime(0.0001, when + duration);
      if (!crisp) envelope.gain.setTargetAtTime(0.0001, when + attack, 1 / decay);
      oscillator.connect(envelope);
      envelope.connect(master);
      oscillator.start(when);
      oscillator.stop(when + duration + 0.02);
      state.activeNodes.push(oscillator);
    }
  }

  function playRings(times, type) {
    if (!state.soundEnabled || state.volume <= 0) return false;
    const ctx = ensureAudio();
    if (!ctx) return false;
    stopRinging();
    const master = ctx.createGain();
    master.gain.value = (state.volume / 100) * 0.5;
    master.connect(ctx.destination);
    const start = ctx.currentTime + 0.03;
    for (let i = 0; i < times; ++i) scheduleChime(ctx, start + i * 0.72, type, master);
    return true;
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !state.wakeLock) {
        state.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (_) { /* unsupported or denied */ }
  }

  function releaseWakeLock() {
    if (state.wakeLock) {
      try { state.wakeLock.release(); } catch (_) { /* ignore */ }
      state.wakeLock = null;
    }
  }

  function saveConfig() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        duration: els.duration.value,
        reminders: els.reminders.value,
        soundType: els.soundType.value,
        soundEnabled: state.soundEnabled,
        volume: els.volume.value
      }));
    } catch (_) { /* storage unavailable */ }
  }

  function loadConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      if (saved.duration) els.duration.value = saved.duration;
      if (saved.reminders) els.reminders.value = saved.reminders;
      if (saved.soundType === 'crisp' || saved.soundType === 'soft') els.soundType.value = saved.soundType;
      if (typeof saved.soundEnabled === 'boolean') state.soundEnabled = saved.soundEnabled;
      if (saved.volume !== undefined) els.volume.value = String(saved.volume);
    } catch (_) { /* ignore corrupt config */ }
  }

  function applySettings() {
    const total = parseTime(els.duration.value);
    if (total === null || total <= 0 || total > 86400) {
      setStatus('总时长格式不正确，请输入如 5:00 或 300', 'error');
      updateUI();
      return false;
    }
    const reminders = parseReminders(els.reminders.value);
    if (!reminders) {
      setStatus('节点格式或次数不正确，请用 2:00=3，次数 1-10', 'error');
      updateUI();
      return false;
    }
    if (reminders.some((item) => item.seconds > total)) {
      setStatus('提醒节点不能超过总时长', 'error');
      updateUI();
      return false;
    }

    state.totalMs = total * 1000;
    state.remainingMs = state.totalMs;
    state.reminders = reminders;
    state.soundType = els.soundType.value === 'soft' ? 'soft' : 'crisp';
    state.volume = Number(els.volume.value);
    return true;
  }

  function resetTimer() {
    stopRinging();
    releaseWakeLock();
    if (!applySettings()) return;
    state.runState = 'ready';
    state.remainingMs = state.totalMs;
    setStatus('已重置 · 准备就绪，按空格开始', 'ready');
    updateUI();
  }

  function toggleStartPause() {
    if (state.runState === 'running') {
      state.remainingMs = Math.max(0, state.deadline - Date.now());
      state.runState = 'paused';
      state.statusTone = 'paused';
      setStatus('已暂停 · 点击继续', 'paused');
      releaseWakeLock();
    } else if (state.runState === 'paused') {
      state.deadline = Date.now() + state.remainingMs;
      state.runState = 'running';
      setStatus('计时中 · 专注面试', 'running');
      requestWakeLock();
    } else {
      if (!applySettings()) return;
      state.deadline = Date.now() + state.totalMs;
      state.runState = 'running';
      setStatus('计时中 · 专注面试', 'running');
      requestWakeLock();
    }
    updateUI();
  }

  function testRing() {
    state.soundType = els.soundType.value === 'soft' ? 'soft' : 'crisp';
    state.volume = Number(els.volume.value);
    playRings(DEFAULT_RING_TIMES, state.soundType);
    if (!state.soundEnabled) {
      setStatus('提示音已关闭 · 仅保留视觉提醒', 'muted');
    } else if (state.volume === 0) {
      setStatus('音量已静音 · 仅保留视觉提醒', 'muted');
    } else {
      const name = state.soundType === 'crisp' ? '清脆铛铛' : '柔和';
      setStatus(`测试响铃 · ${name} ${DEFAULT_RING_TIMES} 下 · ${state.volume}%`, 'ready');
    }
    updateUI();
  }

  function tick() {
    if (state.runState !== 'running') return;
    state.remainingMs = Math.max(0, state.deadline - Date.now());

    let endRung = false;
    for (const item of state.reminders) {
      if (!item.triggered && state.remainingMs <= item.seconds * 1000) {
        item.triggered = true;
        playRings(item.times, state.soundType);
        if (item.seconds === 0) {
          endRung = true;
          setStatus('时间到！面试结束', 'finished');
        } else {
          setStatus(`提醒：剩余 ${formatTime(item.seconds * 1000)} · ${item.times} 下`, 'alert');
        }
      }
    }

    if (state.remainingMs <= 0) {
      state.remainingMs = 0;
      state.runState = 'finished';
      if (!endRung) playRings(DEFAULT_RING_TIMES, state.soundType);
      setStatus('时间到！面试结束', 'finished');
      releaseWakeLock();
    }
    updateUI();
  }

  function setSettingsOpen(open) {
    els.settings.classList.toggle('open', open);
    els.settings.setAttribute('aria-hidden', String(!open));
    els.settingsToggle.setAttribute('aria-expanded', String(open));
    els.backdrop.classList.toggle('show', open);
  }

  els.settingsToggle.addEventListener('click', () => setSettingsOpen(true));
  els.closeSettings.addEventListener('click', () => setSettingsOpen(false));
  els.backdrop.addEventListener('click', () => setSettingsOpen(false));

  els.start.addEventListener('click', toggleStartPause);
  els.reset.addEventListener('click', resetTimer);
  els.test.addEventListener('click', testRing);

  els.soundToggle.addEventListener('click', () => {
    state.soundEnabled = !state.soundEnabled;
    if (!state.soundEnabled) stopRinging();
    setStatus(state.soundEnabled ? '提示音已开启' : '提示音已关闭 · 仅保留视觉提醒',
              state.soundEnabled ? 'ready' : 'muted');
    saveConfig();
    updateUI();
  });

  document.querySelectorAll('[data-preset]').forEach((button) => {
    button.addEventListener('click', () => {
      const minutes = button.dataset.preset;
      els.duration.value = `${minutes}:00`;
      els.reminders.value = minutes === '5'
        ? '2:00=3, 1:00=3, 0:00=3'
        : minutes === '10'
          ? '3:00=3, 1:00=3, 0:00=3'
          : '5:00=3, 1:00=3, 0:00=3';
      saveConfig();
      resetTimer();
    });
  });

  for (const input of [els.duration, els.reminders, els.soundType, els.volume]) {
    input.addEventListener('change', saveConfig);
  }

  window.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.repeat) return;
    const active = document.activeElement;
    if (active && ['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName)) return;
    if (event.code === 'Space' && active && active.tagName === 'BUTTON') return;

    if (event.code === 'Space') {
      event.preventDefault();
      toggleStartPause();
    } else if (event.key === 'r' || event.key === 'R') {
      event.preventDefault();
      resetTimer();
    } else if (event.key === 't' || event.key === 'T') {
      event.preventDefault();
      testRing();
    }
  });

  window.addEventListener('pointerdown', () => { ensureAudio(); }, { once: true });
  window.addEventListener('keydown', () => { ensureAudio(); }, { once: true });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.runState === 'running') {
      tick();
      requestWakeLock();
    }
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => { /* offline cache unavailable */ });
    });
  }

  loadConfig();
  applySettings();
  updateUI();
  setInterval(tick, 50);
})();
