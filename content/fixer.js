/*
 * Stereo Fixer - content script.
 *
 * Stays completely passive until the popup asks for something. Taking over a
 * media element's output with createMediaElementSource() cannot be undone for
 * the life of that element, so we never do it just because a page loaded.
 */
(function () {
  'use strict';

  var api = typeof browser !== 'undefined' ? browser : chrome;
  if (!api || !api.runtime) return;

  // [ L->L, L->R, R->L, R->R ]
  var MODES = {
    stereo: [1, 0, 0, 1],
    mono:   [0.5, 0.5, 0.5, 0.5],
    left:   [1, 1, 0, 0],
    right:  [0, 0, 1, 1],
    swap:   [0, 1, 1, 0]
  };

  var DEFAULTS = { mode: 'stereo', balance: 0, boost: 1, autoReset: true };

  var state = { mode: 'stereo', balance: 0, boost: 1, autoReset: true };
  var attached = false;          // have we taken over the audio yet?
  var ctx = null;                // one AudioContext per frame
  var chains = new WeakMap();    // media element -> audio graph
  var known = new Set();         // every media element we have seen
  var port = null;               // live connection to the popup
  var meterTimer = null;

  // ---------------------------------------------------------------- discovery

  function scan() {
    var els = document.querySelectorAll('video, audio');
    for (var i = 0; i < els.length; i++) note(els[i]);
    return known.size;
  }

  function note(el) {
    if (!el || (el.tagName !== 'VIDEO' && el.tagName !== 'AUDIO')) return;
    if (known.has(el)) return;
    known.add(el);
    if (attached) attach(el);
  }

  function liveElements() {
    var out = [];
    known.forEach(function (el) {
      if (el.isConnected || chains.has(el)) out.push(el);
    });
    return out;
  }

  document.addEventListener('play', function (e) {
    var el = (e.composedPath && e.composedPath()[0]) || e.target;
    note(el);
    resume();
  }, true);

  new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) {
      var added = records[i].addedNodes;
      for (var j = 0; j < added.length; j++) {
        var n = added[j];
        if (n.nodeType !== 1) continue;
        if (n.tagName === 'VIDEO' || n.tagName === 'AUDIO') note(n);
        else if (n.querySelectorAll) {
          var inner = n.querySelectorAll('video, audio');
          for (var k = 0; k < inner.length; k++) note(inner[k]);
        }
      }
    }
  }).observe(document.documentElement || document, { childList: true, subtree: true });

  // ------------------------------------------------------------ safety checks

  // Two situations make createMediaElementSource() emit permanent silence.
  // Detect them up front instead of letting the user discover it by muting
  // their own tab.
  function safetyOf(el) {
    if (el.mediaKeys) return { safe: false, reason: 'drm' };

    var src = el.currentSrc || el.src || '';
    if (!src) return { safe: true, reason: '' };
    if (/^(blob:|data:|mediasource:)/i.test(src)) return { safe: true, reason: '' };

    try {
      var u = new URL(src, location.href);
      if (u.protocol === 'file:') return { safe: true, reason: '' };
      if (u.origin === location.origin) return { safe: true, reason: '' };
    } catch (err) { /* unparseable - fall through to the cautious answer */ }

    if (el.crossOrigin) return { safe: true, reason: '' };
    return { safe: false, reason: 'cors' };
  }

  function safety() {
    var worst = { safe: true, reason: '' };
    var els = liveElements();
    for (var i = 0; i < els.length; i++) {
      var s = safetyOf(els[i]);
      if (s.reason === 'drm') return s;          // nothing beats DRM for badness
      if (!s.safe) worst = s;
    }
    return worst;
  }

  // -------------------------------------------------------------- audio graph

  function getCtx() {
    if (!ctx) {
      var C = window.AudioContext || window.webkitAudioContext;
      if (!C) return null;
      ctx = new C();
    }
    resume();
    return ctx;
  }

  function resume() {
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(function () {});
  }

  document.addEventListener('click', resume, true);
  document.addEventListener('keydown', resume, true);

  function attach(el) {
    if (chains.has(el)) return chains.get(el);
    var c = getCtx();
    if (!c) return null;

    var source;
    try {
      source = c.createMediaElementSource(el);
    } catch (err) {
      // Already routed by the page (or by us) - it cannot be wired a second time.
      return null;
    }

    var splitter = c.createChannelSplitter(2);
    var merger = c.createChannelMerger(2);
    var g = {
      LL: c.createGain(), LR: c.createGain(),
      RL: c.createGain(), RR: c.createGain()
    };
    var boost = c.createGain();

    // Sits at the end purely so the boost slider cannot produce hard clipping.
    // Transparent below -1 dBFS.
    var limiter = c.createDynamicsCompressor();
    limiter.threshold.value = -1;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.25;

    // Metering taps the source side, before the matrix, so the popup keeps
    // showing which channel is actually dead even after a fix is applied.
    var anL = c.createAnalyser(), anR = c.createAnalyser();
    anL.fftSize = 1024;
    anR.fftSize = 1024;
    anL.smoothingTimeConstant = 0;
    anR.smoothingTimeConstant = 0;

    source.connect(splitter);
    splitter.connect(g.LL, 0);
    splitter.connect(g.LR, 0);
    splitter.connect(g.RL, 1);
    splitter.connect(g.RR, 1);
    g.LL.connect(merger, 0, 0);
    g.RL.connect(merger, 0, 0);
    g.LR.connect(merger, 0, 1);
    g.RR.connect(merger, 0, 1);
    merger.connect(boost);
    boost.connect(limiter);
    limiter.connect(c.destination);
    splitter.connect(anL, 0);
    splitter.connect(anR, 1);

    var chain = {
      source: source, splitter: splitter, merger: merger, g: g,
      boost: boost, limiter: limiter, anL: anL, anR: anR,
      buf: new Float32Array(anL.fftSize)
    };
    chains.set(el, chain);
    el.addEventListener('loadstart', onLoadStart);
    applyTo(chain);
    return chain;
  }

  function attachAll() {
    var n = 0;
    var els = liveElements();
    for (var i = 0; i < els.length; i++) if (attach(els[i])) n++;
    return n;
  }

  function applyTo(chain) {
    var m = MODES[state.mode] || MODES.stereo;
    var outL = state.balance <= 0 ? 1 : 1 - state.balance;
    var outR = state.balance >= 0 ? 1 : 1 + state.balance;
    var t = ctx ? ctx.currentTime : 0;

    function set(param, v) {
      try { param.setTargetAtTime(v, t, 0.01); }
      catch (err) { param.value = v; }
    }

    set(chain.g.LL.gain, m[0] * outL);
    set(chain.g.LR.gain, m[1] * outR);
    set(chain.g.RL.gain, m[2] * outL);
    set(chain.g.RR.gain, m[3] * outR);
    set(chain.boost.gain, state.boost);
  }

  function applyAll() {
    var els = liveElements();
    for (var i = 0; i < els.length; i++) {
      var chain = chains.get(els[i]);
      if (chain) applyTo(chain);
    }
  }

  function onLoadStart() {
    if (!state.autoReset) return;
    if (state.mode === 'stereo' && state.balance === 0 && state.boost === 1) return;
    state.mode = DEFAULTS.mode;
    state.balance = DEFAULTS.balance;
    state.boost = DEFAULTS.boost;
    applyAll();
    post({ t: 'state', state: state, note: 'reset' });
  }

  // ----------------------------------------------------------------- metering

  // The element the popup should be showing: whatever is playing, biggest first.
  function primary() {
    var best = null, bestScore = -1;
    var els = liveElements();
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!chains.has(el)) continue;
      var playing = !el.paused && !el.ended;
      var area = (el.clientWidth || 0) * (el.clientHeight || 0);
      var score = (playing ? 1e9 : 0) + area;
      if (score > bestScore) { bestScore = score; best = el; }
    }
    return best;
  }

  function rmsOf(analyser, buf) {
    analyser.getFloatTimeDomainData(buf);
    var sum = 0;
    for (var i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    return Math.sqrt(sum / buf.length);
  }

  function levels() {
    var el = primary();
    if (!el) return null;
    var chain = chains.get(el);
    if (!chain) return null;
    return {
      l: rmsOf(chain.anL, chain.buf),
      r: rmsOf(chain.anR, chain.buf),
      playing: !el.paused && !el.ended
    };
  }

  function startMeters() {
    if (meterTimer) return;
    meterTimer = setInterval(function () {
      if (!port) { stopMeters(); return; }
      var lv = levels();
      if (lv) post({ t: 'levels', l: lv.l, r: lv.r, playing: lv.playing });
    }, 60);
  }

  function stopMeters() {
    if (meterTimer) clearInterval(meterTimer);
    meterTimer = null;
  }

  // ------------------------------------------------------------------ autofix

  var SILENT = 1e-4;   // about -80 dBFS

  function autoDetect(done) {
    var maxL = 0, maxR = 0, ticks = 0;
    var timer = setInterval(function () {
      var el = primary();
      var chain = el ? chains.get(el) : null;
      if (chain) {
        maxL = Math.max(maxL, rmsOf(chain.anL, chain.buf));
        maxR = Math.max(maxR, rmsOf(chain.anR, chain.buf));
      }
      if (++ticks >= 30) {                       // 30 x 50 ms = 1.5 s
        clearInterval(timer);
        done(decide(maxL, maxR));
      }
    }, 50);
  }

  function decide(l, r) {
    if (l < SILENT && r < SILENT) {
      return { ok: false, reason: 'silent', l: l, r: r };
    }
    var diff = 20 * Math.log10((l || 1e-12) / (r || 1e-12));
    if (r < SILENT || diff > 20) return { ok: true, mode: 'left', diff: diff, l: l, r: r };
    if (l < SILENT || diff < -20) return { ok: true, mode: 'right', diff: diff, l: l, r: r };
    if (Math.abs(diff) > 6) return { ok: true, mode: 'mono', diff: diff, l: l, r: r };
    return { ok: true, mode: 'stereo', diff: diff, l: l, r: r, balanced: true };
  }

  // ---------------------------------------------------------------- messaging

  function countAttached() {
    var n = 0;
    var els = liveElements();
    for (var i = 0; i < els.length; i++) if (chains.has(els[i])) n++;
    return n;
  }

  function describe() {
    return {
      t: 'ready',
      count: liveElements().length,
      attachedCount: countAttached(),
      attached: attached,
      safety: safety(),
      state: state,
      top: window.top === window,
      label: (document.title || location.hostname || 'frame').slice(0, 60)
    };
  }

  function post(msg) {
    if (!port) return;
    try { port.postMessage(msg); }
    catch (err) { port = null; stopMeters(); }
  }

  function onPortMessage(msg) {
    if (!msg) return;
    switch (msg.t) {
      case 'attach': {
        var s = safety();
        if (!s.safe && !msg.force) { post(describe()); return; }
        resume();
        attachAll();
        attached = true;
        post(describe());
        break;
      }
      case 'set': {
        if (msg.mode && MODES[msg.mode]) state.mode = msg.mode;
        if (typeof msg.balance === 'number') {
          state.balance = Math.max(-1, Math.min(1, msg.balance));
        }
        if (typeof msg.boost === 'number') {
          state.boost = Math.max(0.5, Math.min(4, msg.boost));
        }
        if (typeof msg.autoReset === 'boolean') state.autoReset = msg.autoReset;
        if (!attached) { attachAll(); attached = true; }
        applyAll();
        post({ t: 'state', state: state });
        break;
      }
      case 'auto': {
        if (!attached) { attachAll(); attached = true; }
        autoDetect(function (res) {
          if (res.ok) {
            state.mode = res.mode;
            state.balance = 0;
            applyAll();
          }
          post({ t: 'auto-result', result: res, state: state });
        });
        break;
      }
      case 'reset': {
        state.mode = DEFAULTS.mode;
        state.balance = DEFAULTS.balance;
        state.boost = DEFAULTS.boost;
        applyAll();
        post({ t: 'state', state: state });
        break;
      }
      case 'ping':
        post(describe());
        break;
    }
  }

  function openPort() {
    if (port) { post(describe()); startMeters(); return; }
    try {
      port = api.runtime.connect({ name: 'stereo-fixer' });
    } catch (err) {
      port = null;
      return;
    }
    port.onMessage.addListener(onPortMessage);
    port.onDisconnect.addListener(function () {
      // The popup closed. Stop metering, but leave the audio exactly as set:
      // closing the popup must never undo the fix.
      port = null;
      stopMeters();
    });
    post(describe());
    startMeters();
  }

  api.runtime.onMessage.addListener(function (msg) {
    if (!msg || msg.t !== 'hello') return;
    scan();
    if (known.size === 0) return;   // no media in this frame: say nothing at all
    openPort();
  });

  scan();
})();
