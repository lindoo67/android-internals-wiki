/* ============================================================================
   newspaper-reader.js — Broadsheet Pagination & Editorial Interaction Engine
   Android Internals Wiki (阶段 2 · 报纸排版与双页翻页阅读)
   ============================================================================ */
(function () {
  'use strict';

  var STORAGE_MODE_KEY = 'aiw-reading-mode';
  var SESSION_TAIL_KEY = 'aiw-nav-tail';
  var TAIL_TTL_MS = 15000;

  /* ---- 1. Complete Print Bypass (print.html & data-is-print) ---- */
  function isPrintPage() {
    if (document.documentElement.getAttribute('data-is-print') === 'true') {
      return true;
    }
    var path = (window.location && window.location.pathname) || '';
    return /(^|\/)print\.html$/i.test(path);
  }

  if (isPrintPage()) {
    document.documentElement.classList.add('np-print-bypass');
    return;
  }

  /* ---- State ---- */
  var state = {
    initialized: false,
    userPref: getSavedMode(),       // 'paged' | 'scroll'
    effectiveMode: 'paged-dual',    // 'paged-dual' | 'paged-single' | 'scroll'
    isNarrow: false,
    cols: 2,
    W: 1000,
    H: 680,
    G: 48,
    C: 476,
    P: 524,
    stride: 1048,
    totalPages: 1,
    totalSpreads: 1,
    currentSpread: 0,
    pinnedToTail: false,
    startupUntil: Date.now() + 2200,
    pendingHashTarget: null,
    highlights: [],
    activeHighlightIdx: 0,
    headings: [],
    prevChapterHref: null,
    nextChapterHref: null,
    nextChapterTitle: '',
    partTitle: 'Android 技术内幕',
    chapterTitle: '',
    kickerBadge: '专刊正文',
    modalReturnFocus: null,
    reflowTimer: null,
    scrollRaf: 0,
    scrollSettleTimer: null,
    programmaticTargetLeft: null,
    programmaticScrollUntil: 0,
    suppressScrollSync: false
  };

  /* ---- DOM References ---- */
  var dom = {
    html: document.documentElement,
    pageWrapper: null,
    menuBar: null,
    content: null,
    main: null,
    modeSwitch: null,
    btnModePaged: null,
    btnModeScroll: null,
    sheet: null,
    folio: null,
    folioLeft: null,
    folioTocBtn: null,
    folioTocTitle: null,
    folioRight: null,
    miniToc: null,
    miniTocList: null,
    highlightBar: null,
    highlightStatus: null,
    frame: null,
    viewport: null,
    bottomBar: null,
    prevBtn: null,
    nextBtn: null,
    firstBtn: null,
    scrubber: null,
    bottomPageLabel: null,
    mastheadMetaPages: null,
    sentinel: null,
    endCard: null,
    tailSpacer: null,
    modalBackdrop: null,
    modalTitle: null,
    modalActions: null,
    modalBody: null
  };

  /* ---- Storage Helpers ---- */
  function getSavedMode() {
    try {
      var v = localStorage.getItem(STORAGE_MODE_KEY);
      if (v === 'scroll' || v === 'paged') return v;
    } catch (e) { /* ignore */ }
    return 'paged';
  }

  function setSavedMode(mode) {
    state.userPref = mode;
    try {
      localStorage.setItem(STORAGE_MODE_KEY, mode);
    } catch (e) { /* ignore */ }
  }

  function consumeTailMarker() {
    try {
      var raw = sessionStorage.getItem(SESSION_TAIL_KEY);
      if (!raw) return false;
      sessionStorage.removeItem(SESSION_TAIL_KEY);
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed.ts === 'number' && (Date.now() - parsed.ts) < TAIL_TTL_MS) {
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function writeTailMarker() {
    try {
      sessionStorage.setItem(SESSION_TAIL_KEY, JSON.stringify({ ts: Date.now() }));
    } catch (e) { /* ignore */ }
  }

  /* ---- DOM Ready Bootstrap ---- */
  function ready(fn) {
    if (document.readyState !== 'loading') fn();
    else document.addEventListener('DOMContentLoaded', fn);
  }

  ready(init);

  function init() {
    dom.pageWrapper = document.getElementById('page-wrapper');
    dom.menuBar = document.getElementById('menu-bar');
    dom.content = document.getElementById('content');
    dom.main = dom.content ? dom.content.querySelector('main') : null;
    if (!dom.pageWrapper || !dom.content || !dom.main) return;

    state.pinnedToTail = consumeTailMarker() && !window.location.hash && !hasUrlHighlightParam();

    extractChapterMetadata();
    injectModeSwitch();
    buildNewspaperSheet();
    enhanceMastheadAndLead();
    prepareCodeBlocks();
    prepareTables();
    appendTailSentinels();
    buildModalSingleton();

    bindEvents();

    state.initialized = true;
    recalculateLayout(null);

    /* Initial positioning priority: ?highlight=... > #hash > sessionStorage tail > page 1 */
    handleInitialPositioning();
  }

  /* ---- 2. Extract Chapter & Part Metadata ---- */
  function extractChapterMetadata() {
    var prevLink = document.querySelector('a.nav-chapters.previous, a.mobile-nav-chapters.previous');
    var nextLink = document.querySelector('a.nav-chapters.next, a.mobile-nav-chapters.next');
    state.prevChapterHref = prevLink ? prevLink.href : null;
    state.nextChapterHref = nextLink ? nextLink.href : null;

    var firstH1 = dom.main.querySelector('h1');
    state.chapterTitle = firstH1 ? firstH1.textContent.trim() : (document.title || '正文');

    var activeLink = document.querySelector('#sidebar a.active');
    if (activeLink) {
      var activeText = activeLink.textContent.trim();
      var numMatch = activeText.match(/^(\d+(?:\.\d+)*|第\s*\d+\s*章|附录\s*[A-Z])/);
      if (numMatch) {
        state.kickerBadge = 'SECTION ' + numMatch[1].replace(/\s+/g, ' ');
      } else {
        state.kickerBadge = '专题文章';
      }

      /* Walk up / backwards in #sidebar to find nearest .part-title */
      var cursor = activeLink.closest('li');
      while (cursor && cursor.id !== 'sidebar') {
        var prev = cursor.previousElementSibling;
        while (prev) {
          if (prev.classList && prev.classList.contains('part-title')) {
            state.partTitle = prev.textContent.trim();
            break;
          }
          var innerPart = prev.querySelector ? prev.querySelector('.part-title') : null;
          if (innerPart) {
            state.partTitle = innerPart.textContent.trim();
            break;
          }
          prev = prev.previousElementSibling;
        }
        if (state.partTitle !== 'Android 技术内幕') break;
        cursor = cursor.parentElement ? cursor.parentElement.closest('li') : null;
      }
      if (state.partTitle === 'Android 技术内幕' && !numMatch) {
        state.partTitle = '卷首导读';
      }
    }

    if (state.nextChapterHref) {
      var targetUrl = state.nextChapterHref.split('#')[0].split('?')[0];
      var sidebarLinks = document.querySelectorAll('#sidebar a');
      for (var i = 0; i < sidebarLinks.length; i++) {
        var sHref = (sidebarLinks[i].href || '').split('#')[0].split('?')[0];
        if (sHref && sHref === targetUrl) {
          state.nextChapterTitle = sidebarLinks[i].textContent.trim();
          break;
        }
      }
      if (!state.nextChapterTitle) {
        state.nextChapterTitle = '继续阅读下一章';
      }
    }
  }

  /* ---- 3. Top-Bar Segmented Switch (报纸双页 ↔ 长文滚动) ---- */
  function injectModeSwitch() {
    if (!dom.menuBar || document.querySelector('.np-mode-switch')) return;
    var rightButtons = dom.menuBar.querySelector('.right-buttons');
    var wrap = document.createElement('div');
    wrap.className = 'np-mode-switch';
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', '阅读排版模式切换');

    var btnPaged = document.createElement('button');
    btnPaged.type = 'button';
    btnPaged.setAttribute('data-np-mode', 'paged');
    btnPaged.textContent = '报纸双页';
    btnPaged.setAttribute('aria-pressed', 'true');

    var btnScroll = document.createElement('button');
    btnScroll.type = 'button';
    btnScroll.setAttribute('data-np-mode', 'scroll');
    btnScroll.textContent = '长文滚动';
    btnScroll.setAttribute('aria-pressed', 'false');

    btnPaged.addEventListener('click', function () {
      if (state.isNarrow) return;
      switchUserMode('paged');
    });
    btnScroll.addEventListener('click', function () {
      switchUserMode('scroll');
    });

    wrap.appendChild(btnPaged);
    wrap.appendChild(btnScroll);

    if (rightButtons) {
      rightButtons.insertBefore(wrap, rightButtons.firstChild);
    } else {
      dom.menuBar.appendChild(wrap);
    }

    dom.modeSwitch = wrap;
    dom.btnModePaged = btnPaged;
    dom.btnModeScroll = btnScroll;
  }

  function switchUserMode(nextPref) {
    if (state.userPref === nextPref && !state.isNarrow) return;
    var anchor = captureReadingAnchor();
    state.pinnedToTail = false;
    setSavedMode(nextPref);
    recalculateLayout(anchor);
  }

  /* ---- 4. Newspaper Sheet, Running Folio, Mini-TOC & Bottom Control Bar ---- */
  function buildNewspaperSheet() {
    var sheet = document.createElement('div');
    sheet.className = 'np-sheet';

    /* Running Folio */
    var folio = document.createElement('header');
    folio.className = 'np-running-folio';

    var folioLeft = document.createElement('div');
    folioLeft.className = 'np-folio-left';
    folioLeft.textContent = 'ANDROID 技术内幕 · ' + state.partTitle;

    var folioCenter = document.createElement('div');
    folioCenter.className = 'np-folio-center';

    var tocBtn = document.createElement('button');
    tocBtn.type = 'button';
    tocBtn.className = 'np-folio-toc-btn';
    tocBtn.setAttribute('aria-expanded', 'false');
    tocBtn.setAttribute('aria-haspopup', 'true');
    tocBtn.title = '展开本版目录索引 (Mini-TOC)';

    var tocTitle = document.createElement('span');
    tocTitle.className = 'np-folio-toc-title';
    tocTitle.textContent = '§ ' + state.chapterTitle;

    var tocCaret = document.createElement('span');
    tocCaret.setAttribute('aria-hidden', 'true');
    tocCaret.textContent = '▾';

    tocBtn.appendChild(tocTitle);
    tocBtn.appendChild(tocCaret);
    folioCenter.appendChild(tocBtn);

    var folioRight = document.createElement('div');
    folioRight.className = 'np-folio-right';
    folioRight.textContent = '第 1 页 / 共 1 页';

    /* Mini-TOC Dropdown */
    var miniToc = document.createElement('div');
    miniToc.className = 'np-mini-toc';
    miniToc.hidden = true;
    miniToc.setAttribute('role', 'region');
    miniToc.setAttribute('aria-label', '本版目录索引');

    var miniHead = document.createElement('div');
    miniHead.className = 'np-mini-toc-head';
    miniHead.innerHTML = '<span>本版目录索引 · MINI-TOC</span><span>所在版面</span>';

    var miniList = document.createElement('ul');
    miniList.className = 'np-mini-toc-list';

    miniToc.appendChild(miniHead);
    miniToc.appendChild(miniList);

    folio.appendChild(folioLeft);
    folio.appendChild(folioCenter);
    folio.appendChild(folioRight);
    folio.appendChild(miniToc);

    /* Multi-hit Search Highlight Bar */
    var highlightBar = document.createElement('div');
    highlightBar.className = 'np-highlight-bar';
    highlightBar.hidden = true;
    highlightBar.innerHTML =
      '<span class="np-highlight-status">检索命中：第 1 / 1 处</span>' +
      '<div class="np-highlight-actions">' +
      '<button type="button" class="np-hit-prev" title="跳至上一处命中">↑ 上一处</button>' +
      '<button type="button" class="np-hit-next" title="跳至下一处命中">↓ 下一处</button>' +
      '<button type="button" class="np-hit-clear" title="关闭命中导航条">× 收起</button>' +
      '</div>';

    /* Viewport Frame & Native Horizontal Scroll Viewport */
    var frame = document.createElement('div');
    frame.className = 'np-viewport-frame';

    var viewport = document.createElement('div');
    viewport.className = 'np-viewport';

    /* Bottom Control Bar */
    var bottomBar = document.createElement('footer');
    bottomBar.className = 'np-bottom-bar';
    bottomBar.innerHTML =
      '<button type="button" class="np-ctrl-btn np-prev-btn">← 上一版</button>' +
      '<div class="np-progress-center">' +
      '<input type="range" class="np-scrubber" min="0" max="0" step="1" value="0" aria-label="拖拽跳转版面进度">' +
      '<span class="np-bottom-page-label">1 / 1</span>' +
      '</div>' +
      '<div class="np-bottom-right">' +
      '<button type="button" class="np-ctrl-btn np-next-btn">下一版 →</button>' +
      '<button type="button" class="np-ctrl-btn np-first-btn" title="回到本章第 1 页">回第 1 页</button>' +
      '</div>';

    /* Reparent original <main> inside viewport without re-creating it */
    dom.content.insertBefore(sheet, dom.main);
    viewport.appendChild(dom.main);
    frame.appendChild(viewport);

    sheet.appendChild(folio);
    sheet.appendChild(highlightBar);
    sheet.appendChild(frame);
    sheet.appendChild(bottomBar);

    dom.sheet = sheet;
    dom.folio = folio;
    dom.folioLeft = folioLeft;
    dom.folioTocBtn = tocBtn;
    dom.folioTocTitle = tocTitle;
    dom.folioRight = folioRight;
    dom.miniToc = miniToc;
    dom.miniTocList = miniList;
    dom.highlightBar = highlightBar;
    dom.highlightStatus = highlightBar.querySelector('.np-highlight-status');
    dom.frame = frame;
    dom.viewport = viewport;
    dom.bottomBar = bottomBar;
    dom.prevBtn = bottomBar.querySelector('.np-prev-btn');
    dom.nextBtn = bottomBar.querySelector('.np-next-btn');
    dom.firstBtn = bottomBar.querySelector('.np-first-btn');
    dom.scrubber = bottomBar.querySelector('.np-scrubber');
    dom.bottomPageLabel = bottomBar.querySelector('.np-bottom-page-label');
  }

  /* ---- 5. Chapter Masthead & Lead Paragraph ---- */
  function enhanceMastheadAndLead() {
    var firstH1 = dom.main.querySelector(':scope > h1');
    if (!firstH1) return;

    var rawText = (dom.main.textContent || '').replace(/\s+/g, '');
    var charCount = Math.max(1, rawText.length);
    var readMins = Math.max(1, Math.round(charCount / 480));

    var masthead = document.createElement('header');
    masthead.className = 'np-masthead';

    var kicker = document.createElement('div');
    kicker.className = 'np-masthead-kicker';
    var badgeSpan = document.createElement('span');
    badgeSpan.className = 'np-masthead-badge';
    badgeSpan.textContent = state.kickerBadge;
    var partSpan = document.createElement('span');
    partSpan.textContent = state.partTitle;
    kicker.appendChild(badgeSpan);
    kicker.appendChild(partSpan);

    var meta = document.createElement('div');
    meta.className = 'np-masthead-meta';
    meta.innerHTML =
      '<span>Android 技术内幕专刊</span>' +
      '<span>约 ' + charCount.toLocaleString('zh-CN') + ' 字</span>' +
      '<span>预计阅读 ' + readMins + ' 分钟</span>' +
      '<span class="np-meta-pages">共 1 页</span>';

    dom.main.insertBefore(masthead, firstH1);
    masthead.appendChild(kicker);
    masthead.appendChild(firstH1);
    masthead.appendChild(meta);
    dom.mastheadMetaPages = meta.querySelector('.np-meta-pages');

    /* Optional gentle drop-cap on pure-text lead paragraph */
    var lead = masthead.nextElementSibling;
    if (isPureTextParagraph(lead)) {
      lead.classList.add('np-lead-dropcap');
    }
  }

  function isPureTextParagraph(el) {
    if (!el || el.tagName !== 'P') return false;
    if (el.querySelector('img, svg, pre, table, br, input, button')) return false;
    var first = el.firstChild;
    if (!first || first.nodeType !== Node.TEXT_NODE) return false;
    var leading = (first.nodeValue || '').replace(/^\s+/, '');
    if (!leading || !/^[\u4e00-\u9fffA-Za-z]/.test(leading)) return false;
    var full = (el.textContent || '').trim();
    return full.length >= 36;
  }

  /* ---- 6. Code Blocks, Wide Tables & Tail Sentinels ---- */
  function prepareCodeBlocks() {
    var pres = dom.main.querySelectorAll('pre');
    for (var i = 0; i < pres.length; i++) {
      var pre = pres[i];
      if (pre.classList.contains('mermaid') || pre.querySelector('code.language-mermaid')) {
        continue;
      }
      var buttons = pre.querySelector(':scope > .buttons');
      if (!buttons) {
        buttons = document.createElement('div');
        buttons.className = 'buttons';
        pre.insertBefore(buttons, pre.firstChild);
      }
      if (!buttons.querySelector('.np-code-expand-btn')) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'np-code-expand-btn';
        btn.textContent = '浮层全览';
        btn.title = '在全屏模态框中完整查看代码';
        btn.setAttribute('aria-label', '浮层全览完整代码');
        btn.hidden = true;
        (function (targetPre, triggerBtn) {
          triggerBtn.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            openCodeModal(targetPre, triggerBtn);
          });
        })(pre, btn);
        buttons.appendChild(btn);
      }
    }
  }

  function prepareTables() {
    var wrappers = Array.prototype.slice.call(dom.main.querySelectorAll('.table-wrapper'));
    for (var i = 0; i < wrappers.length; i++) {
      var tw = wrappers[i];
      if (tw.parentElement && tw.parentElement.classList.contains('np-table-box')) continue;

      var box = document.createElement('div');
      box.className = 'np-table-box';

      var toolbar = document.createElement('div');
      toolbar.className = 'np-table-toolbar';
      var hint = document.createElement('span');
      hint.textContent = '⇄ 宽表可横向滚动审阅';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'np-table-expand-btn';
      btn.textContent = '宽屏浮层查看';
      btn.setAttribute('aria-label', '宽屏浮层查看完整表格');

      toolbar.appendChild(hint);
      toolbar.appendChild(btn);

      tw.parentNode.insertBefore(box, tw);
      box.appendChild(toolbar);
      box.appendChild(tw);

      (function (targetBox, targetTw, triggerBtn) {
        targetTw.addEventListener('scroll', function () {
          var atEnd = targetTw.scrollLeft + targetTw.clientWidth >= targetTw.scrollWidth - 4;
          targetBox.classList.toggle('is-at-end', atEnd);
        }, { passive: true });

        triggerBtn.addEventListener('click', function (e) {
          e.preventDefault();
          openTableModal(targetTw, triggerBtn);
        });
      })(box, tw, btn);
    }
  }

  function appendTailSentinels() {
    var sentinel = document.createElement('div');
    sentinel.className = 'np-sentinel';
    sentinel.setAttribute('aria-hidden', 'true');

    var endCard = document.createElement('aside');
    endCard.className = 'np-end-card';
    endCard.setAttribute('aria-label', '本节结语与下一章预告');

    var html = '<div class="np-end-fin">本节完 ■</div>';
    if (state.nextChapterHref) {
      html +=
        '<div class="np-end-next-kicker">下一章导读预告 · NEXT IN THIS EDITION</div>' +
        '<div class="np-end-next-title">' + escapeHtml(state.nextChapterTitle) + '</div>' +
        '<div class="np-end-actions">' +
        '<a class="np-end-link" href="' + escapeAttr(state.nextChapterHref) + '">翻阅下一章 →</a>' +
        '<button type="button" class="np-ctrl-btn np-end-top-btn">↺ 回第 1 页</button>' +
        '</div>';
    } else {
      html +=
        '<div class="np-end-next-kicker">全书终篇 · FINIS</div>' +
        '<div class="np-end-next-title">本卷全部章节已阅读完毕</div>' +
        '<div class="np-end-actions">' +
        '<button type="button" class="np-ctrl-btn np-end-top-btn">↺ 回第 1 页</button>' +
        '</div>';
    }
    endCard.innerHTML = html;

    var topBtn = endCard.querySelector('.np-end-top-btn');
    if (topBtn) {
      topBtn.addEventListener('click', function () {
        if (state.effectiveMode === 'scroll') {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        } else {
          goToSpread(0, 'smooth');
        }
      });
    }

    var tailSpacer = document.createElement('div');
    tailSpacer.className = 'np-tail-spacer';
    tailSpacer.setAttribute('aria-hidden', 'true');

    dom.main.appendChild(sentinel);
    dom.main.appendChild(endCard);
    dom.main.appendChild(tailSpacer);

    dom.sentinel = sentinel;
    dom.endCard = endCard;
    dom.tailSpacer = tailSpacer;
  }

  /* ---- 7. Modal Singleton (Code / Wide Table / Lightbox) ---- */
  function buildModalSingleton() {
    var backdrop = document.createElement('div');
    backdrop.className = 'np-modal-backdrop';
    backdrop.hidden = true;
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');

    backdrop.innerHTML =
      '<div class="np-modal-dialog">' +
      '<header class="np-modal-header">' +
      '<div class="np-modal-title">详细审阅</div>' +
      '<div class="np-modal-actions"></div>' +
      '</header>' +
      '<div class="np-modal-body"></div>' +
      '</div>';

    backdrop.addEventListener('click', function (e) {
      if (e.target === backdrop) {
        closeModal();
      }
    });

    document.body.appendChild(backdrop);
    dom.modalBackdrop = backdrop;
    dom.modalTitle = backdrop.querySelector('.np-modal-title');
    dom.modalActions = backdrop.querySelector('.np-modal-actions');
    dom.modalBody = backdrop.querySelector('.np-modal-body');
  }

  function isModalOpen() {
    return Boolean(dom.modalBackdrop && !dom.modalBackdrop.hidden);
  }

  function openModal(titleText, triggerEl, setupFn) {
    if (!dom.modalBackdrop) return;
    state.modalReturnFocus = triggerEl || document.activeElement;
    dom.modalTitle.textContent = titleText;
    dom.modalActions.innerHTML = '';
    dom.modalBody.innerHTML = '';
    dom.modalBody.tabIndex = 0;

    setupFn(dom.modalBody, dom.modalActions);

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'np-modal-btn np-modal-close';
    closeBtn.textContent = '× 关闭 (Esc)';
    closeBtn.addEventListener('click', closeModal);
    dom.modalActions.appendChild(closeBtn);

    var bodyContainer = document.getElementById('body-container');
    if (bodyContainer) {
      bodyContainer.inert = true;
    }

    dom.modalBackdrop.hidden = false;
    closeBtn.focus();
  }

  function closeModal() {
    if (!isModalOpen()) return;
    var bodyContainer = document.getElementById('body-container');
    if (bodyContainer) {
      bodyContainer.inert = false;
    }
    dom.modalBackdrop.hidden = true;
    dom.modalBody.innerHTML = '';
    if (state.modalReturnFocus && typeof state.modalReturnFocus.focus === 'function') {
      try {
        state.modalReturnFocus.focus({ preventScroll: true });
      } catch (e) { /* ignore */ }
    }
    state.modalReturnFocus = null;
  }

  function getModalFocusableElements() {
    if (!dom.modalBackdrop || dom.modalBackdrop.hidden) return [];
    var candidates = dom.modalBackdrop.querySelectorAll(
      'button:not(:disabled):not([hidden]), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
    );
    var out = [];
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0) {
        out.push(el);
      }
    }
    return out;
  }

  function openCodeModal(preEl, triggerEl) {
    var codeEl = preEl.querySelector('code');
    var rawText = codeEl ? codeEl.textContent : preEl.textContent;
    var lineCount = rawText.replace(/\n$/, '').split('\n').length;

    openModal('代码浮层全览（共 ' + lineCount + ' 行）', triggerEl, function (body, actions) {
      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'np-modal-btn';
      copyBtn.textContent = '复制完整代码';
      copyBtn.addEventListener('click', function () {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(rawText).then(function () {
            copyBtn.textContent = '✓ 已复制';
            setTimeout(function () { copyBtn.textContent = '复制完整代码'; }, 1400);
          }).catch(function () {
            fallbackCopyText(rawText, copyBtn);
          });
        } else {
          fallbackCopyText(rawText, copyBtn);
        }
      });
      actions.appendChild(copyBtn);

      var clonePre = document.createElement('pre');
      var cloneCode = codeEl ? codeEl.cloneNode(true) : document.createElement('code');
      if (!codeEl) cloneCode.textContent = rawText;
      clonePre.appendChild(cloneCode);
      body.appendChild(clonePre);
    });
  }

  function fallbackCopyText(text, btn) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      btn.textContent = '✓ 已复制';
      setTimeout(function () { btn.textContent = '复制完整代码'; }, 1400);
    } catch (e) { /* ignore */ }
    ta.remove();
  }

  function openTableModal(tableWrapperEl, triggerEl) {
    var tbl = tableWrapperEl.querySelector('table');
    if (!tbl) return;
    var colCount = tbl.querySelectorAll('thead th').length || tbl.rows[0]?.cells.length || 0;
    openModal('宽表全览（' + colCount + ' 列 × ' + tbl.rows.length + ' 行）', triggerEl, function (body) {
      var clone = tbl.cloneNode(true);
      body.appendChild(clone);
    });
  }

  function openLightboxModal(targetEl) {
    var isSvg = targetEl.tagName.toLowerCase() === 'svg' || targetEl.classList.contains('mermaid-box');
    var svg = isSvg ? (targetEl.tagName.toLowerCase() === 'svg' ? targetEl : targetEl.querySelector('svg')) : null;
    var caption = '';
    if (!isSvg && targetEl.tagName === 'IMG') {
      caption = targetEl.getAttribute('alt') || targetEl.getAttribute('title') || '插图放大审阅';
    } else {
      caption = '架构与时序图放大审阅';
    }

    openModal(caption, targetEl, function (body) {
      var stage = document.createElement('div');
      stage.className = 'np-lightbox-stage';
      if (svg) {
        var clonedSvg = svg.cloneNode(true);
        clonedSvg.removeAttribute('height');
        clonedSvg.style.maxHeight = 'none';
        stage.appendChild(clonedSvg);
      } else if (targetEl.tagName === 'IMG') {
        var img = document.createElement('img');
        img.src = targetEl.currentSrc || targetEl.src;
        img.alt = caption;
        stage.appendChild(img);
      }
      if (caption) {
        var capEl = document.createElement('div');
        capEl.className = 'np-lightbox-caption';
        capEl.textContent = caption;
        stage.appendChild(capEl);
      }
      body.appendChild(stage);
    });
  }

  /* ---- 8. Core Geometry, Overflow Normalization & Pagination Engine ---- */
  function sumClientRectHeights(el) {
    var rects = el.getClientRects();
    var sum = 0;
    for (var i = 0; i < rects.length; i++) {
      sum += rects[i].height;
    }
    return sum;
  }

  function recalculateLayout(anchor) {
    if (!state.initialized || !dom.pageWrapper || !dom.main) return;

    var stageWidth = dom.pageWrapper.clientWidth || window.innerWidth;
    state.isNarrow = stageWidth < 680;

    var nextMode;
    if (state.isNarrow || state.userPref === 'scroll') {
      nextMode = 'scroll';
    } else if (stageWidth >= 1040) {
      nextMode = 'paged-dual';
    } else {
      nextMode = 'paged-single';
    }

    var prevMode = state.effectiveMode;
    state.effectiveMode = nextMode;

    /* Update segmented switch UI */
    if (dom.btnModePaged && dom.btnModeScroll) {
      dom.btnModePaged.disabled = state.isNarrow;
      dom.btnModePaged.title = state.isNarrow
        ? '当前视口宽度 < 680px，已自动无感降级为长文滚动'
        : '切换为报纸翻页模式';
      dom.btnModePaged.setAttribute('aria-pressed', String(nextMode !== 'scroll'));
      dom.btnModeScroll.setAttribute('aria-pressed', String(nextMode === 'scroll'));
    }

    if (nextMode === 'scroll') {
      applyScrollMode(anchor, prevMode !== 'scroll');
      return;
    }

    state.cols = nextMode === 'paged-dual' ? 2 : 1;
    dom.html.classList.remove('np-mode-scroll');
    dom.html.classList.add('np-mode-paged');
    dom.html.classList.toggle('np-paged-dual', state.cols === 2);
    dom.html.classList.toggle('np-paged-single', state.cols === 1);

    /* Ensure window itself is at top (0, 0) in paged mode */
    if (window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }

    /* Reset tail fillers before measuring pure content pages */
    dom.endCard.classList.remove('is-active-odd', 'is-active-scroll');
    dom.endCard.style.breakBefore = '';
    dom.tailSpacer.classList.remove('is-active');
    dom.main.style.paddingRight = '';

    /* Integer Geometry Model:
       G = 48 (dual) or 32 (single)
       C = floor((availW - G) / 2) (dual) or floor(availW) (single)
       P = C + G, stride = 2P (dual) or P (single) */
    var frameStyle = window.getComputedStyle(dom.frame);
    var padX = (parseFloat(frameStyle.paddingLeft) || 0) + (parseFloat(frameStyle.paddingRight) || 0);
    var padY = (parseFloat(frameStyle.paddingTop) || 0) + (parseFloat(frameStyle.paddingBottom) || 0);

    var availW = Math.max(280, Math.floor(dom.frame.clientWidth - padX));
    var availH = Math.max(240, Math.floor(dom.frame.clientHeight - padY));

    var G = state.cols === 2 ? 48 : 32;
    var C = state.cols === 2 ? Math.max(200, Math.floor((availW - G) / 2)) : availW;
    var W = state.cols === 2 ? (2 * C + G) : C;
    var P = C + G;
    var stride = state.cols * P;

    state.W = W;
    state.H = availH;
    state.G = G;
    state.C = C;
    state.P = P;
    state.stride = stride;

    dom.html.style.setProperty('--np-stage-w', W + 'px');
    dom.html.style.setProperty('--np-page-w', C + 'px');
    dom.html.style.setProperty('--np-page-h', availH + 'px');
    dom.html.style.setProperty('--np-gutter', G + 'px');

    /* Normalize long code blocks & wide/tall tables BEFORE probing sentinel */
    normalizeMediaAndBlocks(availH, C);

    /* Probe actual content totalPages via 0-height sentinel + getClientRects() */
    var detectedPages = detectContentTotalPages(P);
    state.totalPages = detectedPages;
    state.totalSpreads = Math.max(1, Math.ceil(detectedPages / state.cols));

    /* Odd last page right-hand preview card & tail scroll allowance */
    var endTopBtn = dom.endCard.querySelector('.np-end-top-btn');
    if (endTopBtn) {
      endTopBtn.hidden = (state.totalSpreads <= 1);
    }
    if (state.cols === 2 && (detectedPages % 2 === 1)) {
      dom.endCard.classList.add('is-active-odd');
      var mainLeft = dom.main.getBoundingClientRect().left;
      var cardLeft = dom.endCard.getBoundingClientRect().left;
      var cardCol = Math.floor((cardLeft - mainLeft + 6) / P);
      /* If trailing margin already pushed flow onto the odd right column,
         suppress double column break so endCard stays on column = detectedPages */
      if (cardCol > detectedPages) {
        dom.endCard.style.breakBefore = 'auto';
      }
    }

    var expectedScrollWidth = W + (state.totalSpreads - 1) * stride;
    if (dom.viewport.scrollWidth < expectedScrollWidth - 2) {
      dom.tailSpacer.classList.add('is-active');
    }

    if (dom.mastheadMetaPages) {
      dom.mastheadMetaPages.textContent = '共 ' + state.totalPages + ' 页';
    }
    dom.scrubber.max = String(Math.max(0, state.totalSpreads - 1));

    rebuildMiniToc();

    /* Restore reading anchor after reflow */
    if (state.pinnedToTail && Date.now() <= state.startupUntil) {
      goToSpread(state.totalSpreads - 1, 'instant');
    } else if (state.pendingHashTarget && Date.now() <= state.startupUntil) {
      scrollElementIntoSpread(state.pendingHashTarget, 'instant');
    } else if (anchor && anchor.el && dom.main.contains(anchor.el)) {
      var targetSpread = getElementSpreadIndex(anchor.el);
      goToSpread(targetSpread, 'instant');
    } else {
      var clamped = Math.max(0, Math.min(state.totalSpreads - 1, state.currentSpread));
      goToSpread(clamped, 'instant');
    }

    syncPageUi();
  }

  function applyScrollMode(anchor, switchedFromPaged) {
    dom.html.classList.remove('np-mode-paged', 'np-paged-dual', 'np-paged-single');
    dom.html.classList.add('np-mode-scroll');

    dom.endCard.classList.remove('is-active-odd');
    dom.endCard.classList.add('is-active-scroll');
    dom.endCard.style.breakBefore = '';
    dom.tailSpacer.classList.remove('is-active');

    var refH = Math.max(480, window.innerHeight - 80);
    var refW = Math.max(300, dom.main.clientWidth || 740);
    dom.html.style.setProperty('--np-page-h', refH + 'px');
    normalizeMediaAndBlocks(refH, refW);

    state.totalPages = 1;
    state.totalSpreads = 1;
    state.currentSpread = 0;

    if (dom.mastheadMetaPages) {
      dom.mastheadMetaPages.textContent = '长文连读版';
    }

    rebuildMiniToc();
    syncScrollModeUi();

    if (switchedFromPaged && anchor && anchor.el && dom.main.contains(anchor.el)) {
      requestAnimationFrame(function () {
        var top = anchor.el.getBoundingClientRect().top + window.scrollY - 92;
        window.scrollTo({ top: Math.max(0, top), behavior: 'instant' });
      });
    }
  }

  function normalizeMediaAndBlocks(H, colW) {
    /* 1. Code blocks <pre>: <= 0.72H break-inside: avoid; > 0.72H .np-code-capped */
    var pres = dom.main.querySelectorAll('pre');
    var capThreshold = 0.72 * H;
    for (var i = 0; i < pres.length; i++) {
      var pre = pres[i];
      if (pre.classList.contains('mermaid') || pre.querySelector('code.language-mermaid')) {
        continue;
      }
      var codeEl = pre.querySelector('code');
      var naturalH;
      if (pre.classList.contains('np-code-capped')) {
        naturalH = pre.scrollHeight;
      } else {
        naturalH = Math.max(
          pre.scrollHeight,
          sumClientRectHeights(pre),
          codeEl ? codeEl.scrollHeight : 0
        );
      }
      var shouldCap = naturalH > capThreshold;
      pre.classList.toggle('np-code-capped', shouldCap);
      var expandBtn = pre.querySelector('.np-code-expand-btn');
      if (expandBtn) expandBtn.hidden = !shouldCap;

      var isPreScrollable = shouldCap || (pre.scrollWidth > pre.clientWidth + 2) ||
        Boolean(codeEl && codeEl.scrollWidth > pre.clientWidth + 2);
      if (isPreScrollable) {
        if (!pre.hasAttribute('tabindex')) {
          pre.setAttribute('tabindex', '0');
          pre.setAttribute('data-np-focusable', '1');
        }
      } else if (pre.getAttribute('data-np-focusable') === '1') {
        pre.removeAttribute('tabindex');
        pre.removeAttribute('data-np-focusable');
      }
    }

    /* 2. Tables .np-table-box: wide -> horizontal scroll + fade + modal; > 0.75H -> row break */
    var tableBoxes = dom.main.querySelectorAll('.np-table-box');
    var tallThreshold = 0.75 * H;
    for (var j = 0; j < tableBoxes.length; j++) {
      var box = tableBoxes[j];
      var tw = box.querySelector('.table-wrapper');
      var tbl = tw ? tw.querySelector('table') : null;
      if (!tw || !tbl) continue;

      var isWide = tbl.scrollWidth > colW + 2;
      box.classList.toggle('np-table-wide', isWide);
      if (isWide) {
        var atEnd = tw.scrollLeft + tw.clientWidth >= tw.scrollWidth - 4;
        box.classList.toggle('is-at-end', atEnd);
        if (!tw.hasAttribute('tabindex')) {
          tw.setAttribute('tabindex', '0');
          tw.setAttribute('data-np-focusable', '1');
        }
      } else if (tw.getAttribute('data-np-focusable') === '1') {
        tw.removeAttribute('tabindex');
        tw.removeAttribute('data-np-focusable');
      }

      var naturalTblH = Math.max(tbl.offsetHeight, sumClientRectHeights(tbl));
      var isTall = naturalTblH > tallThreshold;
      box.classList.toggle('np-table-tall', isTall);
    }
  }

  function detectContentTotalPages(P) {
    var mainRect = dom.main.getBoundingClientRect();
    var sRects = dom.sentinel.getClientRects();
    var sRect = sRects.length ? sRects[0] : dom.sentinel.getBoundingClientRect();
    var sOffsetX = sRect.left - mainRect.left;
    var sentinelCol = Math.max(0, Math.floor((sOffsetX + 6) / P));

    /* Check if sentinel slipped onto top of empty column solely due to preceding margin */
    if (sentinelCol > 0 && (sRect.top - mainRect.top) <= 4) {
      if (!hasRealContentInColumn(sentinelCol, mainRect.left, P)) {
        sentinelCol -= 1;
      }
    }

    /* Cross-check last real content children rects to ensure no float/block went further */
    var maxCol = sentinelCol;
    var cursor = dom.sentinel.previousElementSibling;
    var checked = 0;
    while (cursor && checked < 6) {
      var rects = cursor.getClientRects();
      for (var i = 0; i < rects.length; i++) {
        if (rects[i].width > 0 && rects[i].height > 1) {
          var c = Math.floor((rects[i].left - mainRect.left + 6) / P);
          if (c > maxCol) maxCol = c;
        }
      }
      cursor = cursor.previousElementSibling;
      checked++;
    }

    return Math.max(1, maxCol + 1);
  }

  function hasRealContentInColumn(targetCol, mainLeft, P) {
    var cursor = dom.sentinel.previousElementSibling;
    var checked = 0;
    while (cursor && checked < 8) {
      var rects = cursor.getClientRects();
      for (var i = 0; i < rects.length; i++) {
        if (rects[i].width > 0 && rects[i].height > 1) {
          var col = Math.floor((rects[i].left - mainLeft + 6) / P);
          if (col >= targetCol) return true;
        }
      }
      cursor = cursor.previousElementSibling;
      checked++;
    }
    return false;
  }

  /* ---- 9. Page & Spread Coordinate Helpers ---- */
  function getElementPageIndex(el) {
    if (!el || state.effectiveMode === 'scroll') return 0;
    var mainLeft = dom.main.getBoundingClientRect().left;
    var rects = el.getClientRects();
    var r = rects.length ? rects[0] : el.getBoundingClientRect();
    var offsetX = r.left - mainLeft;
    var pageIdx = Math.floor((offsetX + 6) / state.P);
    return Math.max(0, Math.min(state.totalPages - 1, pageIdx));
  }

  function getElementSpreadIndex(el) {
    var pageIdx = getElementPageIndex(el);
    return Math.max(0, Math.min(state.totalSpreads - 1, Math.floor(pageIdx / state.cols)));
  }

  function captureReadingAnchor() {
    if (!dom.main) return null;
    var blocks = dom.main.querySelectorAll(
      ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > p, :scope > pre, :scope > blockquote, :scope > ul, :scope > ol, :scope > .np-table-box, :scope > .mermaid-box, :scope > .np-masthead'
    );
    if (!blocks.length) return null;

    if (state.effectiveMode === 'scroll') {
      var topLimit = (dom.menuBar ? dom.menuBar.offsetHeight : 46) + 38;
      for (var i = 0; i < blocks.length; i++) {
        var r = blocks[i].getBoundingClientRect();
        if (r.bottom > topLimit + 8) {
          return { el: blocks[i] };
        }
      }
      return { el: blocks[0] };
    }

    if (state.currentSpread === 0 && dom.viewport.scrollLeft < 10) {
      return { el: blocks[0] };
    }

    var targetOffsetMin = state.currentSpread * state.stride - 8;
    var mainLeft = dom.main.getBoundingClientRect().left;
    for (var j = 0; j < blocks.length; j++) {
      var rects = blocks[j].getClientRects();
      for (var k = 0; k < rects.length; k++) {
        if (rects[k].height > 1 && (rects[k].left - mainLeft) >= targetOffsetMin) {
          return { el: blocks[j] };
        }
      }
    }
    return { el: blocks[blocks.length - 1] };
  }

  function goToSpread(spreadIdx, behavior) {
    if (state.effectiveMode === 'scroll' || !dom.viewport) return;
    var clamped = Math.max(0, Math.min(state.totalSpreads - 1, spreadIdx));
    state.currentSpread = clamped;
    var targetLeft = clamped * state.stride;
    var mode = behavior === 'instant' ? 'auto' : (behavior || 'smooth');

    if (state.scrollSettleTimer) {
      clearTimeout(state.scrollSettleTimer);
      state.scrollSettleTimer = null;
    }

    if (mode === 'auto') {
      state.programmaticTargetLeft = null;
      state.programmaticScrollUntil = 0;
      try {
        dom.viewport.scrollTo({ left: targetLeft, behavior: 'instant' });
      } catch (e) {
        dom.viewport.scrollLeft = targetLeft;
      }
      dom.viewport.scrollLeft = targetLeft;
    } else {
      state.programmaticTargetLeft = targetLeft;
      state.programmaticScrollUntil = Date.now() + 650;
      dom.viewport.scrollTo({ left: targetLeft, behavior: 'smooth' });
      state.scrollSettleTimer = setTimeout(settleHorizontalScroll, 670);
    }
    syncPageUi();
  }

  function settleHorizontalScroll() {
    if (state.scrollSettleTimer) {
      clearTimeout(state.scrollSettleTimer);
      state.scrollSettleTimer = null;
    }
    if (state.effectiveMode === 'scroll' || !dom.viewport || state.stride <= 0) return;

    var sl = dom.viewport.scrollLeft;

    /* Handle active programmatic smooth flip: reschedule during lock window, force instant snap on expiry */
    if (state.programmaticTargetLeft !== null) {
      var targetLeft = state.programmaticTargetLeft;
      if (Math.abs(sl - targetLeft) <= 1) {
        if (sl !== targetLeft) {
          dom.viewport.scrollLeft = targetLeft;
        }
        state.programmaticTargetLeft = null;
        state.programmaticScrollUntil = 0;
        syncPageUi();
        return;
      }
      var now = Date.now();
      if (now < state.programmaticScrollUntil) {
        var remaining = Math.max(25, state.programmaticScrollUntil - now + 20);
        state.scrollSettleTimer = setTimeout(settleHorizontalScroll, remaining);
        return;
      }
      var expiredSpread = Math.round(targetLeft / state.stride);
      expiredSpread = Math.max(0, Math.min(state.totalSpreads - 1, expiredSpread));
      state.programmaticTargetLeft = null;
      state.programmaticScrollUntil = 0;
      goToSpread(expiredSpread, 'instant');
      return;
    }

    var nearestSpread = Math.round(sl / state.stride);
    nearestSpread = Math.max(0, Math.min(state.totalSpreads - 1, nearestSpread));
    var alignedLeft = nearestSpread * state.stride;

    if (Math.abs(sl - alignedLeft) > 1) {
      goToSpread(nearestSpread, 'instant');
    } else {
      if (sl !== alignedLeft) {
        dom.viewport.scrollLeft = alignedLeft;
      }
      syncPageUi();
    }
  }

  function scrollElementIntoSpread(el, behavior) {
    if (!el) return;
    if (state.effectiveMode === 'scroll') {
      el.scrollIntoView({ block: 'center', behavior: behavior === 'instant' ? 'auto' : 'smooth' });
      return;
    }
    var spreadIdx = getElementSpreadIndex(el);
    var effectiveBehavior = behavior || 'smooth';
    if (effectiveBehavior === 'smooth' && Math.abs(spreadIdx - state.currentSpread) > 2) {
      effectiveBehavior = 'instant';
    }
    goToSpread(spreadIdx, effectiveBehavior);

    /* If target is inside a capped <pre> or wide .table-wrapper, scroll inner container too */
    var parentPre = el.closest ? el.closest('pre.np-code-capped') : null;
    if (parentPre && el !== parentPre) {
      var preRect = parentPre.getBoundingClientRect();
      var elRect = el.getBoundingClientRect();
      parentPre.scrollTop += (elRect.top - preRect.top) - parentPre.clientHeight / 3;
    }
    var parentTw = el.closest ? el.closest('.table-wrapper') : null;
    if (parentTw && el !== parentTw) {
      var twRect = parentTw.getBoundingClientRect();
      var cellRect = el.getBoundingClientRect();
      if (cellRect.right > twRect.right || cellRect.left < twRect.left) {
        parentTw.scrollLeft += (cellRect.left - twRect.left) - 24;
      }
    }
  }

  /* ---- 10. UI Synchronization (Running Folio, Scrubber & Top Progress Bar) ---- */
  function syncPageUi() {
    if (state.effectiveMode === 'scroll') {
      syncScrollModeUi();
      return;
    }
    var scrollLeft = dom.viewport ? dom.viewport.scrollLeft : 0;
    if (state.programmaticTargetLeft !== null &&
        Math.abs(scrollLeft - state.programmaticTargetLeft) <= 1) {
      state.programmaticTargetLeft = null;
      state.programmaticScrollUntil = 0;
    }
    var nearestSpread = state.stride > 0 ? Math.round(scrollLeft / state.stride) : 0;
    nearestSpread = Math.max(0, Math.min(state.totalSpreads - 1, nearestSpread));
    state.currentSpread = nearestSpread;

    var leftPage = nearestSpread * state.cols + 1;
    var rightPage = Math.min(state.totalPages, leftPage + state.cols - 1);

    var folioLabel;
    var shortLabel;
    if (state.cols === 2 && leftPage < rightPage) {
      folioLabel = '第 ' + leftPage + '–' + rightPage + ' 页 / 共 ' + state.totalPages + ' 页';
      shortLabel = leftPage + '–' + rightPage + ' / ' + state.totalPages;
    } else {
      folioLabel = '第 ' + leftPage + ' 页 / 共 ' + state.totalPages + ' 页';
      shortLabel = leftPage + ' / ' + state.totalPages;
    }

    if (dom.folioRight) dom.folioRight.textContent = folioLabel;
    if (dom.bottomPageLabel) dom.bottomPageLabel.textContent = shortLabel;
    if (dom.scrubber) dom.scrubber.value = String(nearestSpread);

    if (dom.prevBtn) {
      var atStart = nearestSpread === 0;
      dom.prevBtn.disabled = atStart && !state.prevChapterHref;
      dom.prevBtn.textContent = (atStart && state.prevChapterHref) ? '← 上一章' : '← 上一版';
    }
    if (dom.nextBtn) {
      var atEnd = nearestSpread >= state.totalSpreads - 1;
      dom.nextBtn.disabled = atEnd && !state.nextChapterHref;
      dom.nextBtn.textContent = (atEnd && state.nextChapterHref) ? '下一章 →' : '下一版 →';
    }
    if (dom.firstBtn) {
      dom.firstBtn.disabled = nearestSpread === 0;
    }

    updateMiniTocActive(rightPage);

    var maxScroll = Math.max(0, (state.totalSpreads - 1) * state.stride);
    var pct = maxScroll > 0 ? Math.min(100, Math.max(0, (scrollLeft / maxScroll) * 100)) : 100;
    dispatchPageChangeEvent(leftPage, rightPage, pct);
  }

  function syncScrollModeUi() {
    var doc = document.documentElement;
    var scrolled = window.scrollY || doc.scrollTop || 0;
    var total = Math.max(1, doc.scrollHeight - doc.clientHeight);
    var pct = doc.scrollHeight <= doc.clientHeight + 4
      ? 100
      : Math.min(100, Math.max(0, Math.round((scrolled / total) * 100)));
    if (dom.folioRight) {
      dom.folioRight.textContent = '长文滚动 · ' + pct + '%';
    }
    dispatchPageChangeEvent(1, 1, pct);
  }

  function dispatchPageChangeEvent(leftPage, rightPage, progressPct) {
    window.dispatchEvent(new CustomEvent('aiw:page-change', {
      detail: {
        mode: state.effectiveMode,
        leftPage: leftPage,
        rightPage: rightPage,
        totalPages: state.totalPages,
        currentSpread: state.currentSpread,
        totalSpreads: state.totalSpreads,
        progressPct: progressPct
      }
    }));
  }

  /* ---- 11. Mini-TOC with Live Page Numbers ---- */
  function rebuildMiniToc() {
    if (!dom.miniTocList || !dom.main) return;
    dom.miniTocList.innerHTML = '';
    var rawHeadings = dom.main.querySelectorAll('h2, h3');
    var list = [];

    for (var i = 0; i < rawHeadings.length; i++) {
      var h = rawHeadings[i];
      if (h.closest('.np-end-card')) continue;
      var pageNum = state.effectiveMode === 'scroll' ? null : (getElementPageIndex(h) + 1);
      var item = document.createElement('li');
      item.className = 'np-mini-toc-item' + (h.tagName === 'H3' ? ' is-h3' : '');

      var btn = document.createElement('button');
      btn.type = 'button';

      var titleSpan = document.createElement('span');
      titleSpan.textContent = h.textContent.trim();

      var pageSpan = document.createElement('span');
      pageSpan.className = 'np-mini-toc-page';
      pageSpan.textContent = pageNum ? ('第 ' + pageNum + ' 页') : '跳转';

      btn.appendChild(titleSpan);
      btn.appendChild(pageSpan);
      item.appendChild(btn);

      (function (targetHeading) {
        btn.addEventListener('click', function () {
          toggleMiniToc(false);
          state.pinnedToTail = false;
          state.pendingHashTarget = null;
          if (targetHeading.id) {
            history.replaceState(null, '', '#' + encodeURIComponent(targetHeading.id));
          }
          scrollElementIntoSpread(targetHeading, 'smooth');
        });
      })(h);

      dom.miniTocList.appendChild(item);
      list.push({ el: h, li: item, pageNum: pageNum || 1 });
    }

    if (!list.length) {
      var empty = document.createElement('li');
      empty.className = 'np-mini-toc-item';
      empty.innerHTML = '<button type="button" disabled><span>本章无二级子标题</span><span class="np-mini-toc-page">第 1 页</span></button>';
      dom.miniTocList.appendChild(empty);
    }

    state.headings = list;
  }

  function updateMiniTocActive(currentRightPage) {
    if (!state.headings.length) return;
    var activeIdx = -1;
    for (var i = 0; i < state.headings.length; i++) {
      if (state.headings[i].pageNum <= currentRightPage) {
        activeIdx = i;
      }
    }
    for (var j = 0; j < state.headings.length; j++) {
      state.headings[j].li.classList.toggle('is-active', j === activeIdx);
    }
  }

  function toggleMiniToc(forceState) {
    if (!dom.miniToc || !dom.folioTocBtn) return;
    var nextOpen = typeof forceState === 'boolean' ? forceState : dom.miniToc.hidden;
    if (nextOpen) {
      rebuildMiniToc();
      var rightPage = Math.min(state.totalPages, state.currentSpread * state.cols + state.cols);
      updateMiniTocActive(rightPage);
    }
    dom.miniToc.hidden = !nextOpen;
    dom.folioTocBtn.setAttribute('aria-expanded', String(nextOpen));
  }

  /* ---- 12. Chapter Turns & Reverse Cross-Chapter Tail Marker ---- */
  function stepPrev() {
    state.pinnedToTail = false;
    state.pendingHashTarget = null;
    if (state.currentSpread > 0) {
      goToSpread(state.currentSpread - 1, 'smooth');
    } else if (state.prevChapterHref) {
      goPrevChapter(true);
    }
  }

  function stepNext() {
    state.pinnedToTail = false;
    state.pendingHashTarget = null;
    if (state.currentSpread < state.totalSpreads - 1) {
      goToSpread(state.currentSpread + 1, 'smooth');
    } else if (state.nextChapterHref) {
      goNextChapter();
    }
  }

  function goPrevChapter(jumpToTail) {
    if (!state.prevChapterHref) return;
    if (jumpToTail) {
      writeTailMarker();
    }
    window.location.href = state.prevChapterHref;
  }

  function goNextChapter() {
    if (!state.nextChapterHref) return;
    window.location.href = state.nextChapterHref;
  }

  /* ---- 13. URL #hash, ?highlight=... <mark> & Multi-Hit Jump Bar ---- */
  function hasUrlHighlightParam() {
    return /[?&]highlight=[^&#]+/.test(window.location.search || '');
  }

  function resolveHashElement(hashStr) {
    if (!hashStr || hashStr === '#') return null;
    var raw = hashStr.charAt(0) === '#' ? hashStr.slice(1) : hashStr;
    if (!raw) return null;
    var decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch (e) { /* keep raw */ }
    return document.getElementById(decoded) || document.getElementById(raw) || document.getElementsByName(decoded)[0] || null;
  }

  function refreshSearchHighlights(jumpToFirst) {
    if (!dom.main || !dom.highlightBar) return false;
    var marks = Array.prototype.slice.call(dom.main.querySelectorAll('mark:not(.fade-out)'));
    state.highlights = marks;

    if (!marks.length) {
      dom.highlightBar.hidden = true;
      return false;
    }

    var startIdx = 0;
    var hashEl = resolveHashElement(window.location.hash);
    if (hashEl && dom.main.contains(hashEl)) {
      for (var i = 0; i < marks.length; i++) {
        var pos = hashEl.compareDocumentPosition(marks[i]);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING || hashEl.contains(marks[i])) {
          startIdx = i;
          break;
        }
      }
    }

    state.activeHighlightIdx = Math.min(marks.length - 1, Math.max(0, startIdx));
    dom.highlightBar.hidden = false;
    /* Reveal highlight bar affects frame height by 30px -> reflow cleanly once */
    recalculateLayout(null);
    focusHighlightAt(state.activeHighlightIdx, jumpToFirst ? 'instant' : 'smooth');
    return true;
  }

  function focusHighlightAt(idx, behavior) {
    var marks = Array.prototype.slice.call(dom.main.querySelectorAll('mark:not(.fade-out)'));
    state.highlights = marks;
    if (!marks.length) {
      dom.highlightBar.hidden = true;
      recalculateLayout(captureReadingAnchor());
      return;
    }
    var safeIdx = ((idx % marks.length) + marks.length) % marks.length;
    state.activeHighlightIdx = safeIdx;

    for (var i = 0; i < marks.length; i++) {
      marks[i].classList.toggle('np-mark-active', i === safeIdx);
    }
    if (dom.highlightStatus) {
      dom.highlightStatus.textContent = '检索命中：第 ' + (safeIdx + 1) + ' / ' + marks.length + ' 处';
    }
    scrollElementIntoSpread(marks[safeIdx], behavior || 'smooth');
  }

  function handleInitialPositioning() {
    if (refreshSearchHighlights(true)) {
      return;
    }
    var hashEl = resolveHashElement(window.location.hash);
    if (hashEl && dom.main.contains(hashEl)) {
      state.pendingHashTarget = hashEl;
      scrollElementIntoSpread(hashEl, 'instant');
      return;
    }
    if (state.pinnedToTail) {
      goToSpread(state.totalSpreads - 1, 'instant');
    }
  }

  /* ---- 14. Keyboard Capture Coordination & Event Listeners ---- */
  function hasActiveSelection() {
    var sel = window.getSelection ? window.getSelection() : null;
    return Boolean(sel && !sel.isCollapsed && sel.toString().length > 0);
  }

  function isEditableOrPopupTarget(target) {
    if (window.search && typeof window.search.hasFocus === 'function' && window.search.hasFocus()) {
      return true;
    }
    var active = target || document.activeElement;
    if (active && active.closest) {
      if (active.closest('input, textarea, select, [contenteditable="true"]')) return true;
      var sw = document.getElementById('search-wrapper');
      if (sw && !sw.classList.contains('hidden') && sw.contains(active)) return true;
      var tp = document.getElementById('theme-list');
      if (tp && tp.style.display === 'block') return true;
      var hc = document.getElementById('mdbook-help-container');
      if (hc && hc.style.display === 'flex') return true;
    }
    return false;
  }

  function resolveInnerScrollBox(target) {
    var box = (target && target.closest) ? target.closest('pre, .table-wrapper') : null;
    if (!box && document.activeElement && document.activeElement.closest) {
      box = document.activeElement.closest('pre, .table-wrapper');
    }
    if (!box || !dom.main || !dom.main.contains(box)) return null;
    return box;
  }

  function canInnerContainerScroll(target, dir) {
    var box = resolveInnerScrollBox(target);
    if (!box) return false;

    if (dir === 'left') {
      return (box.scrollWidth > box.clientWidth + 2) && (box.scrollLeft > 2);
    }
    if (dir === 'right') {
      return (box.scrollWidth > box.clientWidth + 2) &&
             (box.scrollLeft + box.clientWidth < box.scrollWidth - 2);
    }
    if (dir === 'up') {
      return (box.scrollHeight > box.clientHeight + 2) && (box.scrollTop > 2);
    }
    if (dir === 'down') {
      return (box.scrollHeight > box.clientHeight + 2) &&
             (box.scrollTop + box.clientHeight < box.scrollHeight - 2);
    }
    return false;
  }

  function onKeyDownCapture(e) {
    /* 1. Modal open: Esc closes modal; Tab / Shift+Tab trapped inside modal */
    if (isModalOpen()) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeModal();
      } else if (e.key === 'Tab') {
        var focusables = getModalFocusableElements();
        if (!focusables.length) {
          e.preventDefault();
          return;
        }
        var firstEl = focusables[0];
        var lastEl = focusables[focusables.length - 1];
        var activeEl = document.activeElement;
        if (e.shiftKey) {
          if (activeEl === firstEl || !dom.modalBackdrop.contains(activeEl)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            lastEl.focus();
          }
        } else {
          if (activeEl === lastEl || !dom.modalBackdrop.contains(activeEl)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            firstEl.focus();
          }
        }
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        /* Prevent mdBook's bubble chapter navigation while viewing wide code/table modal */
        e.stopImmediatePropagation();
      }
      return;
    }

    /* 2. Mini-TOC open: Esc closes Mini-TOC */
    if (dom.miniToc && !dom.miniToc.hidden && e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      toggleMiniToc(false);
      dom.folioTocBtn.focus();
      return;
    }

    /* 3. Only intercept page-flip keys in Paged Mode */
    if (state.effectiveMode === 'scroll') return;

    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isEditableOrPopupTarget(e.target)) return;

    /* Shift + ArrowLeft / Shift + ArrowRight: Force jump to prev / next chapter */
    if (e.shiftKey && e.key === 'ArrowLeft') {
      if (hasActiveSelection()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      goPrevChapter(false);
      return;
    }
    if (e.shiftKey && e.key === 'ArrowRight') {
      if (hasActiveSelection()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      goNextChapter();
      return;
    }

    var key = e.key;
    var isFlipKey = (
      key === 'ArrowLeft' ||
      key === 'ArrowRight' ||
      key === 'PageUp' ||
      key === 'PageDown' ||
      key === ' ' ||
      key === 'Home' ||
      key === 'End'
    );
    if (!isFlipKey) return;
    if (e.shiftKey && key !== ' ') return;

    /* Respect active text selection: do not yank page, and keep book.js from jumping chapters */
    if (hasActiveSelection()) {
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        e.stopImmediatePropagation();
      }
      return;
    }

    /* Respect inner scrollable <pre> / .table-wrapper when not at scroll boundary */
    var innerBox = resolveInnerScrollBox(e.target);
    if (innerBox) {
      if (key === 'ArrowLeft' && canInnerContainerScroll(e.target, 'left')) {
        e.stopImmediatePropagation();
        var prevSlL = innerBox.scrollLeft;
        requestAnimationFrame(function () {
          if (innerBox.scrollLeft === prevSlL) {
            innerBox.scrollBy({ left: -64, behavior: 'auto' });
          }
        });
        return;
      }
      if (key === 'ArrowRight' && canInnerContainerScroll(e.target, 'right')) {
        e.stopImmediatePropagation();
        var prevSlR = innerBox.scrollLeft;
        requestAnimationFrame(function () {
          if (innerBox.scrollLeft === prevSlR) {
            innerBox.scrollBy({ left: 64, behavior: 'auto' });
          }
        });
        return;
      }
      if ((key === 'PageUp' || (key === ' ' && e.shiftKey) || key === 'Home') &&
          canInnerContainerScroll(e.target, 'up')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (key === 'Home') {
          innerBox.scrollTo({ top: 0, behavior: 'smooth' });
        } else {
          innerBox.scrollBy({ top: -Math.max(48, Math.round(innerBox.clientHeight * 0.85)), behavior: 'smooth' });
        }
        return;
      }
      if ((key === 'PageDown' || (key === ' ' && !e.shiftKey) || key === 'End') &&
          canInnerContainerScroll(e.target, 'down')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (key === 'End') {
          innerBox.scrollTo({ top: innerBox.scrollHeight, behavior: 'smooth' });
        } else {
          innerBox.scrollBy({ top: Math.max(48, Math.round(innerBox.clientHeight * 0.85)), behavior: 'smooth' });
        }
        return;
      }
    }

    /* Execute newspaper page step */
    e.preventDefault();
    e.stopImmediatePropagation();
    state.pinnedToTail = false;
    state.pendingHashTarget = null;

    if (key === 'ArrowRight' || key === 'PageDown' || (key === ' ' && !e.shiftKey)) {
      stepNext();
    } else if (key === 'ArrowLeft' || key === 'PageUp' || (key === ' ' && e.shiftKey)) {
      stepPrev();
    } else if (key === 'Home') {
      goToSpread(0, 'smooth');
    } else if (key === 'End') {
      goToSpread(state.totalSpreads - 1, 'smooth');
    }
  }

  function scheduleReflow() {
    if (!state.initialized) return;
    if (state.reflowTimer) clearTimeout(state.reflowTimer);
    var anchor = captureReadingAnchor();
    state.reflowTimer = setTimeout(function () {
      state.reflowTimer = null;
      requestAnimationFrame(function () {
        recalculateLayout(anchor);
      });
    }, 65);
  }

  function bindEvents() {
    /* Capture-phase keyboard handler before mdBook's book.js */
    document.addEventListener('keydown', onKeyDownCapture, true);

    /* Bottom bar buttons & scrubber */
    dom.prevBtn.addEventListener('click', stepPrev);
    dom.nextBtn.addEventListener('click', stepNext);
    dom.firstBtn.addEventListener('click', function () {
      state.pinnedToTail = false;
      state.pendingHashTarget = null;
      goToSpread(0, 'smooth');
    });
    dom.scrubber.addEventListener('input', function () {
      state.pinnedToTail = false;
      state.pendingHashTarget = null;
      var idx = parseInt(dom.scrubber.value, 10) || 0;
      goToSpread(idx, 'instant');
    });

    /* Top menu title click in paged mode returns to spread 0 */
    var menuTitle = document.querySelector('.menu-title');
    if (menuTitle) {
      menuTitle.addEventListener('click', function () {
        if (state.effectiveMode !== 'scroll') {
          state.pinnedToTail = false;
          goToSpread(0, 'smooth');
        }
      });
    }

    /* Mini-TOC toggle & outside click close */
    dom.folioTocBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      toggleMiniToc();
    });
    document.addEventListener('click', function (e) {
      if (dom.miniToc && !dom.miniToc.hidden) {
        if (!dom.miniToc.contains(e.target) && !dom.folioTocBtn.contains(e.target)) {
          toggleMiniToc(false);
        }
      }
    });

    /* Search multi-hit bar buttons */
    dom.highlightBar.querySelector('.np-hit-prev').addEventListener('click', function () {
      focusHighlightAt(state.activeHighlightIdx - 1, 'smooth');
    });
    dom.highlightBar.querySelector('.np-hit-next').addEventListener('click', function () {
      focusHighlightAt(state.activeHighlightIdx + 1, 'smooth');
    });
    dom.highlightBar.querySelector('.np-hit-clear').addEventListener('click', function () {
      dom.highlightBar.hidden = true;
      recalculateLayout(captureReadingAnchor());
    });

    /* Observe <mark> removal (e.g. Esc or clicking mark in searcher.js) */
    var markObserver = new MutationObserver(function () {
      if (!dom.highlightBar.hidden) {
        var remaining = dom.main.querySelectorAll('mark:not(.fade-out)');
        if (!remaining.length) {
          dom.highlightBar.hidden = true;
          scheduleReflow();
        }
      }
    });
    markObserver.observe(dom.main, { childList: true, subtree: true });

    /* Native horizontal scroll listener on .np-viewport (rAF UI sync + scrollend & 140ms debounce snap) */
    dom.viewport.addEventListener('scroll', function () {
      if (state.effectiveMode === 'scroll') return;
      if (!state.scrollRaf) {
        state.scrollRaf = requestAnimationFrame(function () {
          state.scrollRaf = 0;
          syncPageUi();
        });
      }
      if (state.scrollSettleTimer) {
        clearTimeout(state.scrollSettleTimer);
      }
      state.scrollSettleTimer = setTimeout(settleHorizontalScroll, 140);
    }, { passive: true });

    dom.viewport.addEventListener('scrollend', function () {
      if (state.effectiveMode === 'scroll') return;
      if (state.programmaticTargetLeft !== null &&
          Math.abs(dom.viewport.scrollLeft - state.programmaticTargetLeft) <= 2) {
        state.programmaticTargetLeft = null;
        state.programmaticScrollUntil = 0;
        if (state.scrollSettleTimer) {
          clearTimeout(state.scrollSettleTimer);
          state.scrollSettleTimer = null;
        }
        syncPageUi();
        return;
      }
      /* Clear expired/interrupted programmatic lock on real scrollend and snap if needed */
      state.programmaticTargetLeft = null;
      state.programmaticScrollUntil = 0;
      settleHorizontalScroll();
    }, { passive: true });

    /* Vertical scroll listener for Scroll Mode folio progress */
    window.addEventListener('scroll', function () {
      if (state.effectiveMode === 'scroll') {
        syncScrollModeUi();
      } else if (window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
    }, { passive: true });

    /* Click delegation for Lightbox (images & Mermaid diagrams) and internal #hash links */
    dom.main.addEventListener('click', function (e) {
      var anchorLink = e.target.closest ? e.target.closest('a[href^="#"]') : null;
      if (anchorLink) {
        var href = anchorLink.getAttribute('href');
        var target = resolveHashElement(href);
        if (target && dom.main.contains(target)) {
          e.preventDefault();
          state.pinnedToTail = false;
          state.pendingHashTarget = null;
          if (window.location.hash !== href) {
            history.pushState(null, '', href);
          }
          scrollElementIntoSpread(target, 'smooth');
        }
        return;
      }

      var mermaidBox = e.target.closest ? e.target.closest('.mermaid-box') : null;
      if (mermaidBox && mermaidBox.querySelector('svg')) {
        e.preventDefault();
        openLightboxModal(mermaidBox);
        return;
      }

      if (e.target && e.target.tagName === 'IMG' && !e.target.closest('a[href]')) {
        e.preventDefault();
        openLightboxModal(e.target);
      }
    });

    /* hashchange & popstate */
    window.addEventListener('hashchange', function () {
      var target = resolveHashElement(window.location.hash);
      if (target && dom.main.contains(target)) {
        state.pinnedToTail = false;
        state.pendingHashTarget = null;
        scrollElementIntoSpread(target, 'smooth');
      }
    });

    window.addEventListener('popstate', function () {
      setTimeout(function () {
        if (!refreshSearchHighlights(false)) {
          var target = resolveHashElement(window.location.hash);
          if (target && dom.main.contains(target)) {
            scrollElementIntoSpread(target, 'smooth');
          }
        }
      }, 30);
    });

    /* focusin inside <main>: snap cleanly to exact spread boundary containing focused element
       (aborts Chromium's native smooth focus-scroll animation so columns never stop mid-spread) */
    dom.main.addEventListener('focusin', function (e) {
      if (state.effectiveMode === 'scroll') return;
      var el = e.target;
      if (el && el !== dom.main && dom.main.contains(el)) {
        var targetSpread = getElementSpreadIndex(el);
        var snapToSpread = function () {
          if (state.effectiveMode === 'scroll' || !dom.viewport) return;
          var desiredLeft = targetSpread * state.stride;
          if (Math.abs(dom.viewport.scrollLeft - desiredLeft) > 1) {
            goToSpread(targetSpread, 'instant');
          }
        };
        snapToSpread();
        requestAnimationFrame(function () {
          snapToSpread();
          setTimeout(snapToSpread, 0);
          setTimeout(snapToSpread, 60);
        });
      }
    });

    /* Reflow triggers: fonts.ready, ResizeObserver (including sidebar toggle/drag), img load/error, aiw:mermaid-rendered */
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () {
        scheduleReflow();
      }).catch(function () { /* ignore */ });
    }

    if (typeof ResizeObserver !== 'undefined') {
      var lastW = dom.pageWrapper.clientWidth;
      var lastH = dom.pageWrapper.clientHeight;
      var ro = new ResizeObserver(function () {
        var cw = dom.pageWrapper.clientWidth;
        var ch = dom.pageWrapper.clientHeight;
        if (Math.abs(cw - lastW) >= 1 || Math.abs(ch - lastH) >= 1) {
          lastW = cw;
          lastH = ch;
          scheduleReflow();
        }
      });
      ro.observe(dom.pageWrapper);
    } else {
      window.addEventListener('resize', scheduleReflow, { passive: true });
    }

    /* Sidebar CSS transition end (300ms slide animation) */
    var sidebar = document.getElementById('sidebar');
    if (sidebar) {
      sidebar.addEventListener('transitionend', scheduleReflow);
    }
    dom.pageWrapper.addEventListener('transitionend', scheduleReflow);

    /* Images load / error inside <main> */
    var imgs = dom.main.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      if (!imgs[i].complete) {
        imgs[i].addEventListener('load', scheduleReflow, { once: true });
        imgs[i].addEventListener('error', scheduleReflow, { once: true });
      }
    }

    /* Mermaid async render / theme re-render event */
    window.addEventListener('aiw:mermaid-rendered', function () {
      scheduleReflow();
    });
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeAttr(str) {
    return escapeHtml(str).replace(/'/g, '&#39;');
  }
})();
