/* book-enhance.js — Mode-aware Reading Progress & Back-to-Top
 * Coordinates seamlessly with newspaper-reader.js:
 * - In newspaper paged mode (np-mode-paged): syncs top progress bar to horizontal spread progress,
 *   and suppresses floating back-to-top button (replaced by bottom bar "回第 1 页").
 * - In long-form scroll mode (np-mode-scroll): tracks vertical document scroll & shows back-to-top.
 */
(function () {
  'use strict';

  function ready(fn) {
    if (document.readyState !== 'loading') fn();
    else document.addEventListener('DOMContentLoaded', fn);
  }

  ready(function () {
    if (document.documentElement.classList.contains('np-print-bypass') ||
        document.documentElement.getAttribute('data-is-print') === 'true' ||
        /(^|\/)print\.html$/i.test((window.location && window.location.pathname) || '')) {
      return;
    }
    injectProgressBar();
    injectToTop();
    wireProgress();
    wireToTop();
  });

  function isPagedMode() {
    return document.documentElement.classList.contains('np-mode-paged');
  }

  /* ---- progress bar ---- */
  function injectProgressBar() {
    if (document.getElementById('prch-progress')) return;
    var bar = document.createElement('div');
    bar.id = 'prch-progress';
    bar.innerHTML = '<span></span>';
    document.body.appendChild(bar);
  }

  function wireProgress() {
    var fill = document.querySelector('#prch-progress > span');
    if (!fill) return;

    var ticking = false;
    function updateVertical() {
      ticking = false;
      if (isPagedMode()) return;
      var doc = document.documentElement;
      var scrolled = window.scrollY || doc.scrollTop;
      var total = (doc.scrollHeight - doc.clientHeight) || 1;
      var pct = Math.min(100, Math.max(0, (scrolled / total) * 100));
      fill.style.width = pct.toFixed(2) + '%';
    }

    function onScroll() {
      if (isPagedMode()) return;
      if (!ticking) {
        window.requestAnimationFrame(updateVertical);
        ticking = true;
      }
    }

    window.addEventListener('aiw:page-change', function (e) {
      if (e && e.detail && typeof e.detail.progressPct === 'number') {
        var pct = Math.min(100, Math.max(0, e.detail.progressPct));
        fill.style.width = pct.toFixed(2) + '%';
      }
    });

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    updateVertical();
  }

  /* ---- back to top ---- */
  function injectToTop() {
    if (document.getElementById('prch-totop')) return;
    var btn = document.createElement('button');
    btn.id = 'prch-totop';
    btn.type = 'button';
    btn.title = '回到顶部';
    btn.setAttribute('aria-label', '回到顶部');
    btn.innerHTML = '&uarr;';
    btn.addEventListener('click', function () {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    document.body.appendChild(btn);
  }

  function wireToTop() {
    var btn = document.getElementById('prch-totop');
    if (!btn) return;

    var last = false;
    function update() {
      var show = !isPagedMode() && ((window.scrollY || document.documentElement.scrollTop) > 480);
      if (show !== last) {
        btn.classList.toggle('show', show);
        last = show;
      }
    }
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('aiw:page-change', update);
    update();
  }
})();
