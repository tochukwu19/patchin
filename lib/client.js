// Runs in the previewed page: reloads when the code changes and shows build errors.
// JS changes reload the page; CSS changes swap in place. It asks once a second instead of holding
// a connection open, because the public --tunnel link doesn't pass server-sent events through.
(function () {
  var base = document.currentScript.src.replace(/\/reload\.js.*$/, '');
  var seen = null;
  var closed = ''; // the errors the developer has already closed
  var panel = null;

  function hide() {
    if (panel) panel.remove();
    panel = null;
  }

  function show(errors) {
    var key = JSON.stringify(errors);
    if (key === closed || (panel && panel.key === key)) return;
    hide();
    var host = document.createElement('div');
    host.key = key;
    host.setAttribute('role', 'region');
    host.setAttribute('aria-label', 'Build errors');
    // A manual popover sits above everything on the page, whatever its z-index, and leaves the
    // page usable. The fixed position is what browsers without popovers get.
    host.setAttribute('popover', 'manual');
    host.style.cssText = 'all:initial;position:fixed;inset:auto 16px 16px auto;z-index:2147483647;display:block;max-width:min(704px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow:auto';
    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>'
      + ':host{color-scheme:dark}'
      + 'section{background:#1b1b1f;color:#f4f4f5;font:14px/1.5 system-ui,sans-serif;border:1px solid #ff6b6b;border-radius:8px;padding:16px}'
      + 'header{display:flex;justify-content:space-between;gap:16px;align-items:start}'
      + 'strong{color:#ff8f8f}'
      + 'button{font:inherit;color:inherit;background:#34343a;border:1px solid #71717a;border-radius:4px;padding:2px 10px;cursor:pointer}'
      + 'button:focus-visible{outline:2px solid #fff;outline-offset:2px}'
      + 'p{margin:12px 0 0;overflow-wrap:anywhere}'
      + 'code,pre{font:13px/1.5 ui-monospace,monospace}'
      + 'pre{margin:4px 0 0;padding:8px;background:#000;border-radius:4px;overflow:auto}'
      + '</style><section><header><strong></strong><button type="button">Close</button></header><div role="alert"></div></section>';
    root.querySelector('strong').textContent = 'Your code didn’t build. Until it does, the page keeps the last version that worked.';
    root.querySelector('button').onclick = function () { closed = key; hide(); };
    document.documentElement.appendChild(host);
    if (host.showPopover) host.showPopover();
    panel = host;
    var list = root.querySelector('[role=alert]');
    errors.forEach(function (e) {
      var p = document.createElement('p');
      p.textContent = e.text;
      list.appendChild(p);
      if (e.at) {
        var at = document.createElement('code');
        at.textContent = e.at;
        list.appendChild(at);
      }
      if (e.code) {
        var pre = document.createElement('pre');
        pre.textContent = e.code.trim();
        list.appendChild(pre);
      }
    });
  }

  function tick() {
    fetch(base + '/state', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (now) {
      if (seen && now.js !== seen.js) return location.reload();
      if (seen && now.css !== seen.css) {
        document.querySelectorAll('link[rel~="stylesheet"]').forEach(function (l) {
          if (l.href.indexOf(base + '/') === 0) l.href = l.href.split('?')[0] + '?v=' + Date.now();
        });
      }
      seen = now;
      if (now.errors.length) show(now.errors);
      else { closed = ''; hide(); }
    }).catch(function () { /* stopped or restarting: keep asking */ }).then(function () { setTimeout(tick, 1000); });
  }
  tick();
})();
