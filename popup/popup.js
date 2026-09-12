/* Stereo Fixer - popup. */
(function () {
  'use strict';

  var api = typeof browser !== 'undefined' ? browser : chrome;

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    frames: $('frames'),
    status: $('status'),
    gate: $('gate'),
    gateText: $('gateText'),
    gateGo: $('gateGo'),
    controls: $('controls'),
    auto: $('auto'),
    modes: $('modes'),
    balance: $('balance'),
    balanceVal: $('balanceVal'),
    boost: $('boost'),
    boostVal: $('boostVal'),
    autoReset: $('autoReset'),
    reset: $('reset'),
    barL: $('barL'), barR: $('barR'),
    peakL: $('peakL'), peakR: $('peakR'),
    tagL: $('tagL'), tagR: $('tagR')
  };

  var ports = [];
  var active = null;
  var lastReady = null;
  var found = false;

  // ----------------------------------------------------------------- helpers

  function send(msg) {
    if (!active) return;
    try { active.postMessage(msg); } catch (err) { /* frame went away */ }
  }

  function say(text, busy) {
    els.status.textContent = text;
    els.status.classList.toggle('busy', !!busy);
  }

  // -------------------------------------------------------------- connection

  api.runtime.onConnect.addListener(function (port) {
    if (port.name !== 'stereo-fixer') return;
    ports.push(port);
    port.onMessage.addListener(function (msg) { onMessage(port, msg); });
    port.onDisconnect.addListener(function () {
      ports = ports.filter(function (p) { return p !== port; });
      if (active === port) active = ports[0] || null;
      renderFrames();
    });
    if (!active) active = port;
    renderFrames();
  });

  function renderFrames() {
    if (ports.length < 2) { els.frames.hidden = true; return; }
    els.frames.hidden = false;
    els.frames.innerHTML = '';
    ports.forEach(function (p, i) {
      var o = document.createElement('option');
      o.value = String(i);
      o.textContent = p.__label || ('Frame ' + (i + 1));
      o.selected = p === active;
      els.frames.appendChild(o);
    });
  }

  els.frames.addEventListener('change', function () {
    active = ports[Number(els.frames.value)] || active;
    send({ t: 'ping' });
  });

  api.tabs.query({ active: true, currentWindow: true }).then(function (tabs) {
    if (!tabs.length) return say('No active tab.');
    return api.tabs.sendMessage(tabs[0].id, { t: 'hello' });
  }).catch(function () {
    // Content scripts do not run on about:, addons.mozilla.org, the PDF viewer, etc.
  });

  setTimeout(function () {
    if (!found) say('No video or audio found on this page. Start the video, then reopen this popup.');
  }, 900);

  // ---------------------------------------------------------------- messages

  function onMessage(port, msg) {
    if (!msg) return;
    if (msg.t === 'ready') {
      port.__label = msg.label;
      renderFrames();
      if (port !== active) return;
      onReady(msg);
    } else if (msg.t === 'levels') {
      if (port === active) onLevels(msg);
    } else if (msg.t === 'state') {
      if (port !== active) return;
      paintState(msg.state);
      if (msg.note === 'reset') say('New video loaded - reset to Stereo.');
    } else if (msg.t === 'auto-result') {
      if (port === active) onAutoResult(msg);
    }
  }

  function onReady(msg) {
    found = true;
    lastReady = msg;

    if (!msg.count) {
      say('No video or audio found on this page.');
      els.controls.hidden = true;
      return;
    }

    if (!msg.attached) {
      if (msg.safety.reason === 'drm') {
        els.controls.hidden = true;
        els.gate.hidden = false;
        els.gateGo.hidden = true;
        els.gateText.textContent =
          'This video is DRM-protected, so Firefox will not let any extension touch its ' +
          'audio. Nothing here can fix it - try your system sound settings instead.';
        say('');
        return;
      }
      if (msg.safety.reason === 'cors') {
        els.controls.hidden = true;
        els.gate.hidden = false;
        els.gateGo.hidden = false;
        els.gateText.textContent =
          'This video is served from another domain without CORS headers. Processing it ' +
          'may silence the tab until you reload the page.';
        say('');
        return;
      }
      // Safe: take over now so the meters have something to show.
      send({ t: 'attach' });
      return;
    }

    els.gate.hidden = true;
    els.controls.hidden = false;
    paintState(msg.state);

    if (!msg.attachedCount) {
      say('Could not take over this page’s audio. Reload the page and try again.');
      return;
    }
    say(msg.attachedCount === 1
      ? 'Connected to 1 video. Press play and watch the meters.'
      : 'Connected to ' + msg.attachedCount + ' media elements.');
  }

  els.gateGo.addEventListener('click', function () {
    send({ t: 'attach', force: true });
  });

  // ------------------------------------------------------------------ meters

  var peak = { l: 0, r: 0 };
  var quietSince = { l: 0, r: 0 };

  function dbPct(rms) {
    if (!(rms > 0)) return 0;
    var db = 20 * Math.log10(rms);
    return Math.max(0, Math.min(1, (db + 60) / 60));
  }

  function onLevels(msg) {
    paintChannel('l', msg.l, msg.playing, els.barL, els.peakL, els.tagL);
    paintChannel('r', msg.r, msg.playing, els.barR, els.peakR, els.tagR);
  }

  function paintChannel(key, rms, playing, bar, peakEl, tag) {
    var pct = dbPct(rms);
    bar.style.width = (pct * 100).toFixed(1) + '%';

    peak[key] = Math.max(pct, peak[key] - 0.01);
    peakEl.style.left = (peak[key] * 100).toFixed(1) + '%';

    var now = Date.now();
    var quiet = playing && pct <= 0;                    // at or below -60 dBFS
    if (!quiet) quietSince[key] = 0;
    else if (!quietSince[key]) quietSince[key] = now;

    var dead = quietSince[key] && now - quietSince[key] > 1000;
    tag.textContent = dead ? 'silent' : '';
    bar.parentNode.parentNode.classList.toggle('dead', !!dead);
  }

  // ----------------------------------------------------------------- actions

  els.auto.addEventListener('click', function () {
    els.auto.disabled = true;
    say('Listening for 1.5 seconds…', true);
    send({ t: 'auto' });
  });

  function onAutoResult(msg) {
    els.auto.disabled = false;
    var r = msg.result;
    paintState(msg.state);

    if (!r.ok) {
      say('No sound came through. Make sure the video is playing and not muted, then try again.');
      return;
    }
    // A truly empty channel measures hundreds of dB down, which is a silly
    // number to show. Call it what it is.
    var SILENT = 1e-4;
    var d = Math.abs(r.diff).toFixed(0);
    if (r.balanced) {
      say('Both channels are active - nothing looks broken. Use Mono anyway if you want them combined.');
    } else if (r.mode === 'left') {
      say('Right channel was ' + (r.r < SILENT ? 'completely silent' : d + ' dB down') +
          '. Copied the left channel to both speakers.');
    } else if (r.mode === 'right') {
      say('Left channel was ' + (r.l < SILENT ? 'completely silent' : d + ' dB down') +
          '. Copied the right channel to both speakers.');
    } else {
      say('Channels were ' + d + ' dB apart. Mixed them down to mono.');
    }
  }

  els.modes.addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    send({ t: 'set', mode: btn.dataset.mode });
  });

  els.balance.addEventListener('input', function () {
    send({ t: 'set', balance: Number(els.balance.value) / 100 });
  });

  els.balance.addEventListener('dblclick', function () {
    els.balance.value = '0';
    send({ t: 'set', balance: 0 });
  });

  els.boost.addEventListener('input', function () {
    send({ t: 'set', boost: Number(els.boost.value) / 100 });
  });

  els.boost.addEventListener('dblclick', function () {
    els.boost.value = '100';
    send({ t: 'set', boost: 1 });
  });

  els.autoReset.addEventListener('change', function () {
    send({ t: 'set', autoReset: els.autoReset.checked });
  });

  els.reset.addEventListener('click', function () {
    send({ t: 'reset' });
    say('Back to untouched stereo.');
  });

  // -------------------------------------------------------------- state view

  function paintState(s) {
    if (!s) return;
    var buttons = els.modes.querySelectorAll('button[data-mode]');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].classList.toggle('on', buttons[i].dataset.mode === s.mode);
    }
    els.balance.value = String(Math.round(s.balance * 100));
    els.balanceVal.textContent = s.balance === 0
      ? 'C'
      : (s.balance < 0 ? 'L' : 'R') + Math.round(Math.abs(s.balance) * 100);
    els.boost.value = String(Math.round(s.boost * 100));
    els.boostVal.textContent = Math.round(s.boost * 100) + '%';
    els.autoReset.checked = !!s.autoReset;
  }
})();
