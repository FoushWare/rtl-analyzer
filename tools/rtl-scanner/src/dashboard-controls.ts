// Preview status modals and the End Review action. Injected by the dashboard session into the generated dashboard
// page only when the page is served by a running session; the static report file is never modified.
// Plain browser JavaScript, kept free of template literals so it can be embedded verbatim. Text is always set with
// textContent, so evidence from a child process can never become markup.

export const CONTROLS_SCRIPT = String.raw`(function () {
  var cfg = window.__RTL_PREVIEW_SESSION__;
  if (!cfg) return;
  var state = cfg.state;
  var bar = document.getElementById('rtl-preview-bar');
  var statusText = document.getElementById('rtl-preview-status');
  var dialog = document.getElementById('rtl-preview-dialog');
  var title = document.getElementById('rtl-preview-title');
  var body = document.getElementById('rtl-preview-body');
  var details = document.getElementById('rtl-preview-details');
  var recovery = document.getElementById('rtl-preview-recovery');
  var actions = document.getElementById('rtl-preview-actions');
  var poll = null;

  function request(path) {
    return fetch(path, { method: 'POST', headers: { 'x-rtl-session': cfg.secret } }).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
        return data;
      });
    });
  }
  function button(label, primary, onClick) {
    var element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.className = primary ? 'rtl-preview-primary' : 'rtl-preview-secondary';
    element.addEventListener('click', onClick);
    return element;
  }
  function closeDialog() { if (dialog.open) dialog.close(); }
  function setActions(buttons) {
    actions.replaceChildren.apply(actions, buttons);
  }
  // The review screen is fixed and full-screen; it starts below the status bar and the application panel, which stay in flow.
  function syncBarOffset() {
    var bottom = 0;
    ['rtl-preview-bar', 'rtl-preview-apps'].forEach(function (id) {
      var node = document.getElementById(id);
      if (node && !node.hidden) bottom = Math.max(bottom, node.getBoundingClientRect().bottom + window.scrollY);
    });
    document.documentElement.style.setProperty('--rtl-bar-offset', bottom > 0 ? Math.ceil(bottom + 8) + 'px' : '0px');
  }
  window.addEventListener('resize', syncBarOffset);
  if (typeof ResizeObserver === 'function') {
    var barObserver = new ResizeObserver(syncBarOffset);
    ['rtl-preview-bar', 'rtl-preview-apps'].forEach(function (id) { var node = document.getElementById(id); if (node) barObserver.observe(node); });
  }
  function setBar(text) { statusText.textContent = text; syncBarOffset(); }
  function setStartCancel(visible) { document.getElementById('rtl-preview-cancel-start').hidden = !visible; }
  function announce(next) {
    // The review view learns about readiness from this event, not by reloading. Each change is also kept on window,
    // so code that starts after a change can read the current state.
    window.rtlPreviewState = { state: next.state };
    window.dispatchEvent(new CustomEvent('rtl-preview-state', { detail: { state: next.state, ready: next.state === 'ready' } }));
  }
  function row(list, label, value) {
    if (value === undefined || value === null || value === '') return;
    var term = document.createElement('dt');
    term.textContent = label;
    var description = document.createElement('dd');
    description.textContent = String(value);
    list.append(term, description);
  }
  function renderRecovery(diagnostic) {
    recovery.replaceChildren();
    if (!diagnostic || !diagnostic.recovery) { recovery.hidden = true; return; }
    var label = document.createElement('p');
    label.textContent = 'Suggested command. Run it yourself in the project folder; RTL Analyzer does not run it.';
    var line = document.createElement('div');
    line.className = 'rtl-preview-command';
    var code = document.createElement('code');
    code.textContent = diagnostic.recovery;
    var copy = button('Copy command', false, function () { copyText(diagnostic.recovery, copy); });
    line.append(code, copy);
    recovery.append(label, line);
    recovery.hidden = false;
  }
  function renderTechnical(diagnostic, failure) {
    details.replaceChildren();
    var list = document.createElement('dl');
    list.className = 'rtl-preview-facts';
    if (diagnostic) {
      var t = diagnostic.technical || {};
      row(list, 'Category', diagnostic.category);
      row(list, 'Code', diagnostic.code);
      row(list, 'Reason', t.reason);
      row(list, 'Exit code', t.exitCode === null ? 'none' : t.exitCode);
      row(list, 'Signal', t.signal);
      row(list, 'Spawn error', t.spawnErrorCode);
      row(list, 'Command', t.command ? t.command + (t.startupScript ? ' run ' + t.startupScript : '') : '');
      row(list, 'Project folder', t.cwd);
      row(list, 'Port', t.port);
      row(list, 'Waited', t.waitedMs !== undefined ? Math.round(t.waitedMs / 100) / 10 + ' s' : '');
    } else {
      row(list, 'Code', failure ? failure.code : 'UNKNOWN');
    }
    details.append(list);
    var output = document.createElement('pre');
    output.className = 'rtl-preview-output';
    output.textContent = diagnostic && diagnostic.technical && diagnostic.technical.output ? diagnostic.technical.output : 'No output was captured.';
    details.append(output);
    if (failure && failure.message) {
      var message = document.createElement('p');
      message.textContent = failure.message;
      details.append(message);
    }
  }
  function copyText(text, element) {
    if (!navigator.clipboard || !navigator.clipboard.writeText) { setBar('Copy is unavailable in this browser. Select the text in Technical details.'); return; }
    navigator.clipboard.writeText(text).then(function () {
      if (element) { var original = element.textContent; element.textContent = 'Copied'; setTimeout(function () { element.textContent = original; }, 1500); }
    }, function () { setBar('Copy was blocked by the browser. Select the text in Technical details.'); });
  }
  function copyDiagnostics(element) {
    request('/preview/diagnostics').then(function (data) { copyText(data.text, element); }, function (error) { setBar('Copy failed: ' + error.message); });
  }

  function el(tag, text, className) {
    var element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  }
  // Guided setup for a project the analyzer could not preview: discovered applications, framework, start command and
  // the answers still needed. Text is always set with textContent; nothing here starts a script or writes a file.
  function renderGuided() {
    var panel = document.getElementById('rtl-guided-setup');
    if (!panel || panel.dataset.loaded) return;
    panel.dataset.loaded = '1';
    fetch('/guided/setup').then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json();
    }).then(function (data) {
      buildGuided(panel, data);
      addReopenControl(panel);
    }).catch(function () {
      panel.replaceChildren(el('p', 'Guided setup is unavailable. The static report is still available.'));
      openGuided(panel);
    });
  }
  // The setup is a modal dialog: the dashboard's fixed header and its screens cannot cover it.
  function openGuided(panel) {
    if (typeof panel.showModal === 'function' && !panel.open) panel.showModal();
  }
  function pill(text, kind) { return el('span', text, 'rtl-guided-pill rtl-guided-pill-' + kind); }
  function labelled(text, control, hint) {
    var wrap = el('label', undefined, 'rtl-guided-field');
    wrap.appendChild(el('span', text, 'rtl-guided-field-label'));
    wrap.appendChild(control);
    if (hint) wrap.appendChild(el('p', hint, 'rtl-guided-hint'));
    return wrap;
  }
  function textInput(value, placeholder, id) {
    var input = el('input');
    input.type = 'text';
    input.value = value || '';
    input.placeholder = placeholder || '';
    input.autocomplete = 'off';
    input.spellcheck = false;
    if (id) input.id = id;
    return input;
  }
  function relativeOf(url) { var u = new URL(url); return u.pathname + u.search; }
  function parseExtraParams(text) {
    var params = {};
    var lines = String(text || '').split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      var eq = line.indexOf('=');
      if (eq <= 0) throw new Error('Use name=value on each line (' + line + ').');
      params[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
    return params;
  }
  function reopenGuided(panel) {
    fetch('/guided/setup').then(function (r) { return r.json(); }).then(function (data) { buildGuided(panel, data); });
  }
  function addReopenControl(panel) {
    if (document.getElementById('rtl-guided-reopen')) return;
    var reopen = el('button', 'Live preview setup', 'rtl-preview-secondary');
    reopen.id = 'rtl-guided-reopen';
    reopen.type = 'button';
    reopen.addEventListener('click', function () { reopenGuided(panel); });
    document.body.appendChild(reopen);
  }
  function buildGuided(panel, data) {
    var view = data.view;
    var previous = data.answers || {};
    var supported = view.applications.filter(function (a) { return a.selectable; });
    var rows = {};
    var selectAllBox = null;
    panel.replaceChildren();

    var head = el('div', undefined, 'rtl-guided-head');
    var icon = el('span', '▷', 'rtl-guided-head-icon');
    icon.setAttribute('aria-hidden', 'true');
    var titleBox = el('div');
    var heading = el('h2', 'Live Preview Setup');
    heading.id = 'rtl-guided-title';
    titleBox.appendChild(heading);
    titleBox.appendChild(el('p', 'Select the applications to preview. Settings are detected automatically.', 'rtl-guided-hint'));
    var closeX = el('button', '×', 'rtl-guided-close');
    closeX.type = 'button';
    closeX.setAttribute('aria-label', 'Close');
    closeX.addEventListener('click', function () { panel.close(); });
    head.appendChild(icon);
    head.appendChild(titleBox);
    head.appendChild(closeX);
    panel.appendChild(head);
    panel.appendChild(el('p', 'Package manager: ' + view.packageManager + (view.packageManagerAssumed ? ' (assumed; no lockfile found)' : '') + ' · Workspace: ' + view.workspace, 'rtl-guided-meta'));

    var selectBar = el('div', undefined, 'rtl-guided-selectbar');
    selectBar.appendChild(el('span', 'Detected applications (' + view.applications.length + ')', 'rtl-guided-selectbar-title'));
    var selectAllLabel = el('label', undefined, 'rtl-guided-selectall');
    selectAllBox = el('input');
    selectAllBox.type = 'checkbox';
    selectAllBox.id = 'rtl-guided-select-all';
    selectAllBox.disabled = supported.length === 0;
    selectAllLabel.appendChild(selectAllBox);
    selectAllLabel.appendChild(document.createTextNode(' Select all'));
    selectBar.appendChild(selectAllLabel);
    panel.appendChild(selectBar);

    var list = el('div', undefined, 'rtl-guided-apps');
    var status = el('p', undefined, 'rtl-guided-status');
    status.setAttribute('role', 'status');
    var planBox = el('div', undefined, 'rtl-guided-plan');

    function selectedNames() {
      return view.applications.filter(function (a) { return rows[a.name] && rows[a.name].check.checked; }).map(function (a) { return a.name; });
    }
    function usable(name) { var r = rows[name]; return !!r && !r.stale && (r.verified || r.saved || r.reopened); }

    // Status pill: Auto-detected only for a fresh successful verification. Anything else is labelled as it is.
    function statusOf(r) {
      if (!r.app.selectable) return ['Unsupported', 'off'];
      if (r.checking) return ['Checking', 'idle'];
      if (r.stale) return ['Changed · re-run Auto Detect', 'manual'];
      if (r.verified) return ['Auto-detected', 'ok'];
      if (r.failed) return [r.failedLabel || 'Needs configuration', 'manual'];
      if (r.saved) return ['Manual settings', 'neutral'];
      if (r.reopened) return ['Saved · not re-verified', 'neutral'];
      return ['Not checked', 'idle'];
    }
    function render(name) {
      var r = rows[name];
      if (!r) return;
      var s = statusOf(r);
      r.pillBox.replaceChildren(pill(s[0], s[1]));
      r.verifyBox.replaceChildren(pill(s[0], s[1]));
      r.urlText.textContent = r.url || 'Not set';
      r.strategyText.textContent = r.strategy || 'Not configured';
      // Values from an earlier run are shown as last known, never as detected or verified.
      var live = !!r.verified;
      r.chipBox.replaceChildren();
      if (r.chip && live) r.chipBox.appendChild(el('span', r.chip, 'rtl-guided-chip'));
      r.settingsLabel.textContent = live ? 'Detected settings' : 'Last settings (not verified)';
      r.settingsList.classList.toggle('rtl-guided-settings-stale', !live);
      r.settingsList.replaceChildren();
      (r.settings || []).forEach(function (line) { r.settingsList.appendChild(el('li', line)); });
      r.readyText.textContent = r.readySelectorText ? 'Ready selector: ' + r.readySelectorText : '';
      r.note.textContent = r.message || '';
      r.note.hidden = !r.message;
      r.recheck.disabled = r.checking;
    }
    function markStale(name) {
      var r = rows[name];
      if (!r || !(r.verified || r.saved || r.reopened || r.failed)) return;
      r.stale = true;
      r.verified = false;
      r.message = 'The settings changed. Run Auto Detect again before starting this application.';
      render(name);
      refreshFooter();
    }
    function setSummaryFrom(r, url, strategy, chip, settings) {
      r.url = url; r.strategy = strategy; r.chip = chip; r.settings = settings;
    }

    function expand(name, open) {
      var r = rows[name];
      if (!r) return;
      r.body.hidden = !open;
      r.toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      r.toggle.textContent = open ? '⌃' : '⌄';
    }

    function saveAnswers(r, ltrRoute, rtlRoute, readySelector, onDone) {
      var body = { application: r.app.name, ltrRoute: ltrRoute, rtlRoute: rtlRoute, readySelector: readySelector };
      fetch('/guided/setup', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rtl-session': cfg.secret }, body: JSON.stringify(body) })
        .then(function (response) { return response.json().then(function (result) { return { ok: response.ok, result: result }; }); })
        .then(function (outcome) {
          if (!outcome.ok) { onDone(false, (outcome.result.errors || [outcome.result.error || 'The settings could not be saved.']).join(' ')); return; }
          r.answers = body;
          fetch('/guided/setup').then(function (r2) { return r2.json(); }).then(function (next) { data.answers = next.answers; showPlan(planBox, next); });
          onDone(true, 'Settings saved for this session. Nothing was written to your project.');
        })
        .catch(function () { onDone(false, 'The settings could not be saved. Check that the dashboard is still running.'); });
    }

    // Runs read-only Auto Detect for one application and updates its row. Resolves when the row is final.
    function detect(name) {
      var r = rows[name];
      if (!r || !r.app.selectable) return Promise.resolve();
      var declared;
      try { declared = parseExtraParams(r.extra.value); } catch (error) { r.message = error.message; r.failed = true; r.verified = false; render(name); return Promise.resolve(); }
      r.checking = true; r.message = 'Checking the Preview URL. Nothing is started or changed.';
      render(name);
      return fetch('/guided/detect', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rtl-session': cfg.secret }, body: JSON.stringify({ baseUrl: r.urlInput.value.trim(), readySelector: r.selector.value.trim(), declaredParams: declared }) })
        .then(function (response) { return response.json().then(function (result) { return { ok: response.ok, body: result }; }); })
        .then(function (outcome) {
          r.checking = false;
          if (!outcome.ok) {
            r.failed = true; r.verified = false; r.failedLabel = 'Needs configuration';
            r.message = outcome.body.errors ? outcome.body.errors.join(' ') : 'Auto Detect could not run. Check that the dashboard is still running.';
            r.advanced.open = true;
            render(name); refreshFooter();
            return;
          }
          var d = outcome.body;
          if (d.status === 'direction-verified') {
            var m = d.mechanism || {};
            var settings = [];
            if (m.kind === 'query') settings.push(m.parameter + ' = ' + m.ltrValue + ' / ' + m.rtlValue);
            Object.keys(d.declaredParams || {}).forEach(function (key) { settings.push(key + ' = ' + d.declaredParams[key]); });
            var chip = m.kind === 'query' ? '?' + m.parameter + '=' + m.ltrValue + '|' + m.rtlValue : '/' + (m.ltrSegment || 'en') + '|/' + (m.rtlSegment || 'ar');
            return new Promise(function (resolve) {
              var readySelector = d.readiness && d.readiness.selector ? d.readiness.selector : r.selector.value.trim();
              saveAnswers(r, relativeOf(d.ltrUrl), relativeOf(d.rtlUrl), readySelector, function (saved, message) {
                if (saved) {
                  r.verified = true; r.stale = false; r.failed = false; r.saved = false; r.reopened = false;
                  setSummaryFrom(r, d.ltrUrl.split('?')[0], m.kind === 'query' ? 'URL query parameter' : 'Locale path', chip, settings);
                  r.readySelectorText = d.readiness && d.readiness.selector ? d.readiness.selector + (d.readiness.source === 'detected' ? ' (detected)' : ' (entered)') : r.selector.value.trim();
                  r.message = d.reason;
                  r.advanced.open = false;
                } else {
                  r.failed = true; r.verified = false; r.failedLabel = 'Needs configuration';
                  r.message = message;
                  r.advanced.open = true;
                }
                render(name); refreshFooter(); resolve();
              });
            });
          }
          r.verified = false; r.stale = false;
          r.failed = true;
          r.failedLabel = d.status === 'unsupported' ? 'Unsupported' : (d.status === 'detected' ? 'Needs confirmation' : 'Needs configuration');
          r.message = d.reason + ' Open Advanced Options to enter the settings manually.';
          r.advanced.open = d.status !== 'unsupported';
          render(name); refreshFooter();
          return undefined;
        })
        .catch(function () { r.checking = false; r.failed = true; r.verified = false; r.message = 'Auto Detect could not reach the dashboard.'; r.advanced.open = true; render(name); refreshFooter(); });
    }

    function saveManual(name) {
      var r = rows[name];
      var base;
      try { base = new URL((r.ltrUrlInput.value.trim() || r.urlInput.value.trim())); } catch (error) { r.manualMessage.textContent = 'Enter a Preview URL first.'; return; }
      var ltr, rtl, chip, settings = [], strategy;
      if (!r.selector.value.trim()) { r.manualMessage.textContent = 'Enter a ready selector, or run Auto Detect to detect one.'; return; }
      if (r.ltrUrlInput.value.trim() && r.rtlUrlInput.value.trim()) {
        ltr = relativeOf(r.ltrUrlInput.value.trim()); rtl = relativeOf(r.rtlUrlInput.value.trim());
        strategy = 'Separate URLs'; chip = null;
      } else {
        var extras;
        try { extras = parseExtraParams(r.extra.value); } catch (error) { r.manualMessage.textContent = error.message; return; }
        var lang = r.langName.value.trim();
        if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(lang)) { r.manualMessage.textContent = 'Enter a valid language parameter name.'; return; }
        var ltrBuilt = new URL(base.href), rtlBuilt = new URL(base.href);
        Object.keys(extras).forEach(function (key) { ltrBuilt.searchParams.set(key, extras[key]); rtlBuilt.searchParams.set(key, extras[key]); });
        ltrBuilt.searchParams.set(lang, r.ltrValue.value.trim());
        rtlBuilt.searchParams.set(lang, r.rtlValue.value.trim());
        ltr = ltrBuilt.pathname + ltrBuilt.search; rtl = rtlBuilt.pathname + rtlBuilt.search;
        strategy = 'Manual query parameter';
        chip = '?' + lang + '=' + r.ltrValue.value.trim() + '|' + r.rtlValue.value.trim();
        settings.push(lang + ' = ' + r.ltrValue.value.trim() + ' / ' + r.rtlValue.value.trim());
        Object.keys(extras).forEach(function (key) { settings.push(key + ' = ' + extras[key]); });
      }
      saveAnswers(r, ltr, rtl, r.selector.value.trim(), function (saved, message) {
        if (saved) r.readySelectorText = r.selector.value.trim() + ' (entered)';
        r.manualMessage.textContent = message;
        if (saved) {
          r.saved = true; r.stale = false; r.verified = false; r.failed = false; r.reopened = false;
          setSummaryFrom(r, base.origin + base.pathname, strategy, chip, settings);
          r.message = 'Manual settings saved. Not verified by Auto Detect.';
        }
        render(name); refreshFooter();
      });
    }

    function appRow(app, index) {
      var name = app.name;
      var row = el('section', undefined, 'rtl-guided-row' + (app.selectable ? '' : ' rtl-guided-row-off'));
      var headRow = el('div', undefined, 'rtl-guided-row-head');
      var check = el('input');
      check.type = 'checkbox';
      check.id = 'rtl-guided-app-' + index;
      check.disabled = !app.selectable;
      check.setAttribute('aria-label', 'Select ' + name);
      var nameBox = el('div', undefined, 'rtl-guided-row-name');
      nameBox.appendChild(el('strong', name));
      nameBox.appendChild(el('span', app.root === '.' ? 'Project root' : app.root, 'rtl-guided-hint'));
      var badges = el('div', undefined, 'rtl-guided-badges');
      badges.appendChild(el('span', app.frameworkLabel || 'Framework not detected', 'rtl-guided-badge'));
      if (app.declaredPort) badges.appendChild(el('span', 'Port ' + app.declaredPort, 'rtl-guided-badge'));
      var pillBox = el('div', undefined, 'rtl-guided-pill-box');
      var toggle = el('button', '⌄', 'rtl-guided-toggle');
      toggle.type = 'button';
      toggle.setAttribute('aria-label', 'Show settings for ' + name);
      toggle.setAttribute('aria-expanded', 'false');
      headRow.appendChild(check);
      headRow.appendChild(nameBox);
      headRow.appendChild(badges);
      headRow.appendChild(pillBox);
      headRow.appendChild(toggle);
      row.appendChild(headRow);

      var body = el('div', undefined, 'rtl-guided-row-body');
      body.hidden = true;
      app.blockers.forEach(function (blocker) { body.appendChild(el('p', blocker.explanation, 'rtl-guided-blocker')); });

      // Read-only summary: the default view.
      var summary = el('div', undefined, 'rtl-guided-summary');
      var grid = el('div', undefined, 'rtl-guided-summary-grid');
      var urlCell = el('div', undefined, 'rtl-guided-cell');
      urlCell.appendChild(el('span', 'Preview URL', 'rtl-guided-cell-label'));
      var urlText = el('span', 'Not set', 'rtl-guided-cell-value');
      urlCell.appendChild(urlText);
      var strategyCell = el('div', undefined, 'rtl-guided-cell');
      strategyCell.appendChild(el('span', 'Language / direction strategy', 'rtl-guided-cell-label'));
      var strategyText = el('span', 'Not configured', 'rtl-guided-cell-value');
      strategyCell.appendChild(strategyText);
      var chipBox = el('div', undefined, 'rtl-guided-chips');
      strategyCell.appendChild(chipBox);
      var settingsCell = el('div', undefined, 'rtl-guided-cell');
      var settingsLabel = el('span', 'Detected settings', 'rtl-guided-cell-label');
      settingsCell.appendChild(settingsLabel);
      var settingsList = el('ul', undefined, 'rtl-guided-settings');
      settingsCell.appendChild(settingsList);
      grid.appendChild(urlCell);
      grid.appendChild(strategyCell);
      grid.appendChild(settingsCell);
      var verifyRow = el('div', undefined, 'rtl-guided-verify-row');
      verifyRow.appendChild(el('span', 'Verification', 'rtl-guided-cell-label'));
      var verifyBox = el('span', undefined, 'rtl-guided-verify');
      verifyRow.appendChild(verifyBox);
      var readyText = el('span', '', 'rtl-guided-ready-line');
      verifyRow.appendChild(readyText);
      summary.appendChild(grid);
      summary.appendChild(verifyRow);
      var note = el('p', undefined, 'rtl-guided-note-line');
      note.setAttribute('role', 'status');
      note.hidden = true;
      summary.appendChild(note);
      var helper = el('p', 'Settings are detected automatically. You can customize URLs, language parameters, and runtime settings in Advanced Options.', 'rtl-guided-helper');
      summary.appendChild(helper);
      var recheck = el('button', 'Run Auto Detect', 'rtl-preview-secondary');
      recheck.type = 'button';
      summary.appendChild(recheck);
      body.appendChild(summary);

      // Advanced Options: collapsed by default, per application. Every editable setting lives here.
      var advanced = el('details', undefined, 'rtl-guided-advanced');
      advanced.appendChild(el('summary', 'Advanced Options', 'rtl-guided-advanced-title'));
      advanced.appendChild(el('p', 'Edit URLs, language parameters, locale paths, runtime switches, ready selector.', 'rtl-guided-hint'));
      var urlInput = textInput(app.declaredPort ? 'http://127.0.0.1:' + app.declaredPort + '/' : '', 'http://127.0.0.1:4200/', 'rtl-guided-url-' + index);
      var selector = textInput(previous.application === name ? (previous.readySelector || '') : '', 'e.g. .app-shell', 'rtl-guided-selector-' + index);
      advanced.appendChild(labelled('Preview URL', urlInput, 'The address of the running application. Loopback addresses only. Suggested from the declared port until Auto Detect runs.'));
      advanced.appendChild(labelled('Ready selector (optional)', selector, 'Leave empty to detect it. Auto Detect verifies a detected selector before using it; a typed one overrides it.'));
      var langName = textInput('lang', 'lang', 'rtl-guided-lang-' + index);
      var ltrValue = textInput('en', 'en', 'rtl-guided-ltrval-' + index);
      var rtlValue = textInput('ar', 'ar', 'rtl-guided-rtlval-' + index);
      advanced.appendChild(labelled('Language parameter name', langName, 'The query parameter that switches the language, for example lang or locale.'));
      advanced.appendChild(labelled('LTR value', ltrValue));
      advanced.appendChild(labelled('RTL value', rtlValue));
      var extra = el('textarea', undefined, 'rtl-guided-extra');
      extra.rows = 2;
      extra.placeholder = 'demo=unmigrated-rtl';
      extra.setAttribute('aria-label', 'Additional query parameters, one name=value per line');
      advanced.appendChild(labelled('Query parameters and custom keys', extra, 'One name=value per line. Only parameters your application needs. Nothing is guessed.'));
      var ltrUrlInput = textInput('', 'Separate LTR URL (optional)', 'rtl-guided-ltrurl-' + index);
      var rtlUrlInput = textInput('', 'Separate RTL URL (optional)', 'rtl-guided-rtlurl-' + index);
      advanced.appendChild(labelled('Separate LTR URL', ltrUrlInput, 'Use only when one URL cannot support both directions.'));
      advanced.appendChild(labelled('Separate RTL URL', rtlUrlInput));
      var useManual = el('button', 'Use these settings', 'rtl-preview-secondary');
      useManual.type = 'button';
      advanced.appendChild(useManual);
      var manualMessage = el('p', undefined, 'rtl-guided-hint');
      manualMessage.setAttribute('role', 'status');
      advanced.appendChild(manualMessage);
      body.appendChild(advanced);
      row.appendChild(body);

      rows[name] = {
        app: app, check: check, body: body, toggle: toggle, pillBox: pillBox, verifyBox: verifyBox,
        urlText: urlText, strategyText: strategyText, chipBox: chipBox, settingsList: settingsList, settingsLabel: settingsLabel, readyText: readyText, readySelectorText: '', note: note, helper: helper,
        recheck: recheck, advanced: advanced, urlInput: urlInput, selector: selector, langName: langName, ltrValue: ltrValue,
        rtlValue: rtlValue, extra: extra, ltrUrlInput: ltrUrlInput, rtlUrlInput: rtlUrlInput, manualMessage: manualMessage,
        verified: false, stale: false, failed: false, saved: false, reopened: false, checking: false,
        url: '', strategy: '', chip: '', settings: [], message: ''
      };
      // A reopened application shows its saved settings as not re-verified. Verification is never restored from memory.
      if (previous.application === name && previous.ltrRoute) {
        rows[name].reopened = true;
        rows[name].answers = { application: name, ltrRoute: previous.ltrRoute, rtlRoute: previous.rtlRoute, readySelector: previous.readySelector };
        rows[name].url = (app.declaredPort ? 'http://127.0.0.1:' + app.declaredPort + '/' : '');
        rows[name].strategy = 'Saved settings';
        rows[name].readySelectorText = previous.readySelector ? previous.readySelector + ' (saved)' : '';
        rows[name].message = 'Settings were saved earlier in this session. Run Auto Detect to verify them again.';
      }

      toggle.addEventListener('click', function () { expand(name, body.hidden); });
      check.addEventListener('change', function () {
        if (check.checked) expand(name, true);
        refreshFooter();
      });
      recheck.addEventListener('click', function () { detect(name).then(function () { refreshFooter(); }); });
      useManual.addEventListener('click', function () { saveManual(name); });
      // Any edit to a setting invalidates the previous verification until Auto Detect runs again.
      [urlInput, selector, langName, ltrValue, rtlValue, extra, ltrUrlInput, rtlUrlInput].forEach(function (control) {
        control.addEventListener('input', function () { markStale(name); });
      });
      render(name);
      return row;
    }

    function refreshFooter() {
      var names = selectedNames();
      var allFresh = names.length > 0 && names.every(usable);
      if (names.length === 0) { primary.disabled = true; primary.textContent = 'Next: Auto Detect'; footHint.textContent = 'Select an application to preview.'; }
      else if (!allFresh) { primary.disabled = false; primary.textContent = 'Next: Auto Detect (' + names.length + ')'; footHint.textContent = ''; }
      else if (names.length > 1 && !(data.multi && names.every(function (n) { return !!(rows[n] && rows[n].answers); }))) { primary.disabled = true; primary.textContent = 'Start selected previews'; footHint.textContent = 'Starting several applications at once is not verified yet. Select one application for now (issue #49).'; }
      else { primary.disabled = false; primary.textContent = 'Start selected previews'; footHint.textContent = ''; }
      if (selectAllBox) {
        selectAllBox.checked = supported.length > 0 && supported.every(function (a) { return rows[a.name].check.checked; });
        selectAllBox.indeterminate = names.length > 0 && !selectAllBox.checked;
      }
    }

    view.applications.forEach(function (app, index) { list.appendChild(appRow(app, index)); });
    panel.appendChild(list);
    if (supported.length === 1) {
      rows[supported[0].name].check.checked = true;
      expand(supported[0].name, true);
    }
    // Pre-select a previously saved application so its state is visible on reopen.
    if (previous.application && rows[previous.application] && rows[previous.application].app.selectable && supported.length !== 1) {
      rows[previous.application].check.checked = true;
      expand(previous.application, true);
    }
    if (selectAllBox) selectAllBox.addEventListener('change', function () {
      supported.forEach(function (a) { rows[a.name].check.checked = selectAllBox.checked; if (selectAllBox.checked) expand(a.name, true); });
      refreshFooter();
    });

    panel.appendChild(status);
    panel.appendChild(planBox);

    var footer = el('div', undefined, 'rtl-guided-footer-bar');
    var note2 = el('p', 'Nothing runs or changes until you approve.', 'rtl-guided-note');
    var cancel = el('button', 'Cancel', 'rtl-preview-secondary');
    cancel.type = 'button';
    cancel.addEventListener('click', function () { panel.close(); });
    var primary = el('button', 'Next: Auto Detect', 'rtl-preview-primary');
    primary.type = 'button';
    var footHint = el('p', undefined, 'rtl-guided-hint');
    footHint.setAttribute('role', 'status');
    primary.addEventListener('click', function () {
      var names = selectedNames();
      if (names.length === 0) return;
      if (names.every(usable) && names.length === 1) {
        var only = names[0];
        status.textContent = 'Review the execution details below, then approve. Nothing starts before you approve.';
        fetch('/guided/setup').then(function (r2) { return r2.json(); }).then(function (next) { data.answers = next.answers; showPlan(planBox, next); planBox.scrollIntoView({ block: 'nearest' }); });
        expand(only, true);
        return;
      }
      if (names.length > 1 && data.multi && names.every(usable) && names.every(function (n) { return !!rows[n].answers; })) {
        // One approval covers the whole selection: the settings of every selected application are saved as one set.
        status.textContent = 'Review the execution plan for every selected application, then approve. Nothing starts before you approve.';
        fetch('/guided/setup', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rtl-session': cfg.secret }, body: JSON.stringify({ applications: names.map(function (n) { return rows[n].answers; }) }) })
          .then(function (response) { return response.json().then(function (result) { return { ok: response.ok, result: result }; }); })
          .then(function (outcome) {
            if (!outcome.ok) { status.textContent = (outcome.result.errors || [outcome.result.error || 'The settings could not be saved.']).join(' '); return; }
            return fetch('/guided/setup').then(function (r2) { return r2.json(); }).then(function (next) { showPlanSet(planBox, next); planBox.scrollIntoView({ block: 'nearest' }); });
          })
          .catch(function () { status.textContent = 'The settings could not be saved. Check that the dashboard is still running.'; });
        return;
      }
      // Next: run Auto Detect for each selected application that is not fresh, one after another.
      primary.disabled = true;
      var queue = names.filter(function (n) { return !usable(n); });
      var run = queue.reduce(function (chain, name) { return chain.then(function () { return detect(name); }); }, Promise.resolve());
      run.then(function () { primary.disabled = false; refreshFooter(); });
    });
    footer.appendChild(note2);
    footer.appendChild(cancel);
    footer.appendChild(primary);
    footer.appendChild(footHint);
    panel.appendChild(footer);
    refreshFooter();

    // A plan is shown only after the settings are saved; the approval below is bound to its digest.
    function showPlan(box, info) {
      box.replaceChildren();
      box.plan = null;
      if (info.planErrors && info.planErrors.length) {
        box.appendChild(el('p', 'Live preview cannot start yet:'));
        var reasons = el('ul');
        info.planErrors.forEach(function (message) { reasons.appendChild(el('li', message)); });
        box.appendChild(reasons);
        return;
      }
      if (!info.plan) return;
      var plan = info.plan;
      box.plan = plan;
      box.appendChild(el('h3', 'Approve the preview plan'));
      var facts = el('dl', undefined, 'rtl-preview-facts');
      [['Application', plan.application], ['Startup command', plan.command], ['Allocated port', String(plan.port)], ['Original address', plan.origin], ['LTR route', plan.ltrRoute], ['RTL route', plan.rtlRoute], ['Ready selector', plan.readySelector], ['Temporary configuration', 'Generated for this run only; no rtl-preview.config.json is written'], ['Project scripts', 'Run only after you approve below'], ['Writes', plan.writes.join(' ')]].forEach(function (pair) {
        facts.appendChild(el('dt', pair[0]));
        facts.appendChild(el('dd', pair[1]));
      });
      box.appendChild(facts);
      box.appendChild(el('p', 'Approving runs the command above from the project root and starts the original application and an isolated candidate. The project source is not changed.', 'rtl-guided-meta'));
      var approve = el('button', 'Approve and start preview');
      approve.type = 'button';
      approve.className = 'rtl-preview-primary';
      approve.addEventListener('click', function () {
        approve.disabled = true;
        fetch('/guided/start', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rtl-session': cfg.secret }, body: JSON.stringify({ digest: plan.configDigest, confirm: 'START_APPROVED' }) })
          .then(function (response) { return response.json().then(function (result) { return { status: response.status, result: result }; }); })
          .then(function (outcome) {
            if (outcome.status === 202) {
              setBar('Starting live preview…');
              closeGuided();
              // Follow the session until the start finishes, then show its real state (ready or the failure).
              var follow = setInterval(function () {
                fetch('/preview/status').then(function (r) { return r.json(); }).then(function (next) {
                  if (next.state === 'starting') return;
                  clearInterval(follow);
                  apply(next);
                }).catch(function () { clearInterval(follow); });
              }, 1000);
              return;
            }
            approve.disabled = false;
            if (outcome.status === 409 && outcome.result.plan) { showPlan(box, { plan: outcome.result.plan }); box.insertBefore(el('p', 'The plan changed since you reviewed it. Review the new plan, then approve again.'), box.firstChild); return; }
            box.appendChild(el('p', outcome.result.error === 'PREVIEW_ALREADY_RUNNING' ? 'A preview is already running in this dashboard.' : (outcome.result.errors ? outcome.result.errors.join(' ') : 'The preview could not be started.')));
          })
          .catch(function () { approve.disabled = false; box.appendChild(el('p', 'The approval could not be sent. Check that the dashboard is still running.')); });
      });
      box.appendChild(approve);
    }
    // One approval for the whole selected set. The digest covers every application's command, port, routes and selector.
    function showPlanSet(box, info) {
      box.replaceChildren();
      box.plan = null;
      if (info.planSetErrors && info.planSetErrors.length) {
        box.appendChild(el('p', 'Live preview cannot start yet:'));
        var reasons = el('ul');
        info.planSetErrors.forEach(function (message) { reasons.appendChild(el('li', message)); });
        box.appendChild(reasons);
        return;
      }
      if (!info.planSet) return;
      var set = info.planSet;
      box.appendChild(el('h3', 'Approve the preview plan'));
      set.plans.forEach(function (plan) {
        box.appendChild(el('h4', plan.application, 'rtl-guided-plan-app'));
        var facts = el('dl', undefined, 'rtl-preview-facts');
        [['Startup command', plan.command], ['Allocated port', String(plan.port)], ['Original address', plan.origin], ['LTR route', plan.ltrRoute], ['RTL route', plan.rtlRoute], ['Ready selector', plan.readySelector]].forEach(function (pair) {
          facts.appendChild(el('dt', pair[0]));
          facts.appendChild(el('dd', pair[1]));
        });
        box.appendChild(facts);
      });
      var shared = el('dl', undefined, 'rtl-preview-facts');
      [['Applications', set.plans.length + ' start together'], ['Temporary configuration', 'Generated for this run only; no rtl-preview.config.json is written'], ['Writes', (set.plans[0] && set.plans[0].writes ? set.plans[0].writes.join(' ') : 'Generated runtime files under .rtl-preview/ in the project.')], ['Project scripts', 'Run only after you approve below']].forEach(function (pair) {
        shared.appendChild(el('dt', pair[0]));
        shared.appendChild(el('dd', pair[1]));
      });
      box.appendChild(shared);
      box.appendChild(el('p', 'Approving runs every command above from the project root and starts each original application. Each application gets its own isolated candidate when you review. The project source is not changed.', 'rtl-guided-meta'));
      var approve = el('button', 'Approve and start previews');
      approve.type = 'button';
      approve.className = 'rtl-preview-primary';
      approve.addEventListener('click', function () {
        approve.disabled = true;
        fetch('/guided/start', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rtl-session': cfg.secret }, body: JSON.stringify({ digest: set.configDigest, confirm: 'START_APPROVED' }) })
          .then(function (response) { return response.json().then(function (result) { return { status: response.status, result: result }; }); })
          .then(function (outcome) {
            if (outcome.status === 202) {
              setBar('Starting live previews…');
              closeGuided();
              var follow = setInterval(function () {
                fetch('/preview/status').then(function (r) { return r.json(); }).then(function (next) {
                  apply(next);
                  if (next.state === 'starting') return;
                  clearInterval(follow);
                }).catch(function () { clearInterval(follow); });
              }, 1000);
              return;
            }
            approve.disabled = false;
            if (outcome.status === 409 && outcome.result.plans) { showPlanSet(box, { planSet: { configDigest: outcome.result.digest, plans: outcome.result.plans } }); box.insertBefore(el('p', 'The plan changed since you reviewed it. Review the new plan, then approve again.'), box.firstChild); return; }
            box.appendChild(el('p', outcome.result.error === 'PREVIEW_ALREADY_RUNNING' ? 'A preview is already running in this dashboard.' : (outcome.result.errors ? outcome.result.errors.join(' ') : 'The previews could not be started.')));
          })
          .catch(function () { approve.disabled = false; box.appendChild(el('p', 'The approval could not be sent. Check that the dashboard is still running.')); });
      });
      box.appendChild(approve);
    }
    function closeGuided() { if (panel.open) panel.close(); }
    openGuided(panel);
  }

  // A3: one status line from the real stage results (no percentages).
  function stageLine(stages) {
    if (!stages || !stages.length) return '';
    return stages.map(function (stage) { return stage.label + (stage.state === 'done' ? ' ✓' : stage.state === 'failed' ? ' ✗' : '…'); }).join(' · ');
  }
  // One row per application of a multi-application start: its own state, address, failure and Stop or Retry. A failed or
  // stopped application never changes what another application shows.
  var appsBox = document.getElementById('rtl-preview-apps');
  var appsOpen = false;
  if (appsBox) appsBox.addEventListener('toggle', function () { appsOpen = appsBox.open; });
  function appAction(path, application) {
    fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-rtl-session': cfg.secret }, body: JSON.stringify({ application: application }) })
      .then(function (response) { return response.json(); })
      .then(function (next) { if (next.state) apply(next); else refresh(); }, function () { setBar('The action could not be sent. Check that the dashboard is still running.'); });
  }
  var APP_STATE = { pending: ['Waiting', 'idle'], starting: ['Starting', 'idle'], ready: ['Running', 'ok'], failed: ['Failed', 'manual'], stopped: ['Stopped', 'neutral'] };
  function renderApplications(list) {
    if (!appsBox) return;
    if (!list || !list.length) { appsBox.hidden = true; appsBox.replaceChildren(); return; }
    appsBox.hidden = false;
    appsBox.replaceChildren();
    var running = list.filter(function (a) { return a.state === 'ready'; }).length;
    // The review screens cover the page, so this panel is fixed above them and stays reachable. A failure opens it.
    var broken = list.some(function (a) { return a.state === 'failed'; });
    appsBox.open = appsOpen || broken;
    appsBox.appendChild(el('summary', 'Applications · ' + running + ' of ' + list.length + ' running', 'rtl-apps-title'));
    var ul = el('ul', undefined, 'rtl-apps-list');
    list.forEach(function (a) {
      var li = el('li', undefined, 'rtl-apps-item');
      li.dataset.application = a.application;
      li.dataset.state = a.state;
      li.appendChild(el('strong', a.application));
      var label = APP_STATE[a.state] || [a.state, 'idle'];
      li.appendChild(el('span', label[0], 'rtl-guided-pill rtl-guided-pill-' + label[1]));
      if (a.origin) {
        var link = el('a', a.origin);
        link.href = a.origin;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        li.appendChild(link);
      }
      if (a.failure) li.appendChild(el('span', a.failure.message, 'rtl-apps-error'));
      if (a.state === 'ready') li.appendChild(button('Stop', false, function () { appAction('/preview/application/stop', a.application); }));
      if (a.state === 'failed' || a.state === 'stopped') li.appendChild(button('Retry', false, function () { appAction('/preview/application/retry', a.application); }));
      li.lastChild && li.lastChild.tagName === 'BUTTON' && li.lastChild.setAttribute('aria-label', li.lastChild.textContent + ' ' + a.application);
      ul.appendChild(li);
    });
    appsBox.appendChild(ul);
  }
  function apply(next) {
    state = next.state;
    renderApplications(next.applications);
    setStartCancel(state === 'starting');
    announce(next);
    if (state === 'starting') {
      // A3: the real stage results, in order. A step is shown as done only after its own check passed.
      setBar(stageLine(next.stages) || 'Starting live preview…');
      closeDialog();
      if (!poll) poll = setInterval(refresh, 1000);
      return;
    }
    if (poll) { clearInterval(poll); poll = null; }
    if (state === 'ready') {
      var all = next.applications || [];
      var runningNow = all.filter(function (a) { return a.state === 'ready'; }).length;
      setBar(all.length > 1 ? 'Live preview ready · ' + runningNow + ' of ' + all.length + ' applications running' : 'Live preview ready');
      closeDialog();
      if (all.length > 1 && !poll && all.some(function (a) { return a.state === 'starting'; })) poll = setInterval(refresh, 1000);
      return;
    }
    if (state === 'static') { setBar('Static report (live preview not running)'); closeDialog(); return; }
    if (state === 'ended') {
      setBar('Review ended. You can close this tab.');
      closeDialog();
      setActions([]);
      return;
    }
    if (state === 'unsupported') {
      renderGuided();
      // A report without a previewable route is not a failure and must not block review: the findings stay reviewable and
      // each one shows its own unavailable state. No modal dialog.
      setBar('Live preview unavailable for this report. Findings remain reviewable; static evidence is available.');
      if (dialog.open) dialog.close();
      setActions([]);
      return;
    }
    if (state === 'startup_failed' && (next.applications || []).some(function (a) { return a.state === 'ready'; })) {
      // Partial start: the applications that are running stay usable. Each failure is shown on its own row, with Retry.
      var runningPartial = next.applications.filter(function (a) { return a.state === 'ready'; }).length;
      setBar('Live preview partly ready · ' + runningPartial + ' of ' + next.applications.length + ' applications running');
      closeDialog();
      setActions([]);
      return;
    }
    if (state === 'startup_failed') {
      var diagnostic = next.failure && next.failure.diagnostic;
      var setup = next.failure && next.failure.code === 'PREVIEW_DEPENDENCIES_MISSING';
      var headline = diagnostic ? diagnostic.title : (setup ? 'Live Preview needs setup' : "Couldn't Start Live Preview");
      setBar(setup ? 'Live preview needs setup' : headline);
      title.textContent = headline;
      var stoppedAt = (next.stages || []).filter(function (stage) { return stage.state === 'failed'; })[0];
      if (stoppedAt) setBar('Stopped at: ' + stoppedAt.label);
      body.textContent = diagnostic
        ? diagnostic.explanation
        : (setup ? 'The project\'s dependencies are not installed. Install them, then choose Retry Preview. The static report is still available.' : 'The live preview did not start. The static report is still available.');
      renderRecovery(diagnostic);
      renderTechnical(diagnostic, next.failure);
      var buttons = [
        button('Retry Preview', true, function () { act('/preview/retry'); }),
        button('Continue with Report', false, function () { act('/preview/continue'); }),
        button('Cancel', false, function () { act('/preview/cancel'); }),
      ];
      if (diagnostic) buttons.push(button('Copy Diagnostics', false, function (event) { copyDiagnostics(event.currentTarget); }));
      setActions(buttons);
      openDialog();
    }
  }
  function openDialog() {
    if (!dialog.open) dialog.showModal();
    var first = actions.querySelector('button');
    if (first) first.focus();
  }
  function act(path) {
    request(path).then(apply, function (error) { setBar('Action failed: ' + error.message); });
  }
  function refresh() {
    fetch('/preview/status').then(function (response) { return response.json(); }).then(apply, function () {});
  }

  // Escape closes the modal the same way as Continue with Report: the report stays open and nothing is stopped.
  dialog.addEventListener('cancel', function (event) {
    event.preventDefault();
    if (state === 'unsupported' || state === 'startup_failed') act('/preview/continue');
  });
  document.getElementById('rtl-review-end').addEventListener('click', function () {
    // Ending the session stops the dashboard and its services; saved review progress is kept and can be resumed.
    if (!window.confirm('End this dashboard session? Your review progress is saved and can be resumed.')) return;
    // The page releases its own leases first (keepalive), then the session ends and releases the CLI's lease.
    window.dispatchEvent(new CustomEvent('rtl-review-end'));
    request('/preview/end').then(apply, function (error) { setBar('End Review failed: ' + error.message); });
  });
  document.getElementById('rtl-preview-cancel-start').addEventListener('click', function () { act('/preview/cancel'); });
  apply({ state: cfg.state, failure: cfg.failure });
  // A reloaded page learns the per-application states of a running set from the session.
  if (cfg.state === 'ready' || cfg.state === 'startup_failed') refresh();
})();`;

export const CONTROLS_MARKUP = String.raw`<div id="rtl-preview-bar" class="rtl-preview-bar" role="status" aria-live="polite">
  <span id="rtl-preview-status"></span>
  <button type="button" id="rtl-preview-cancel-start" class="rtl-preview-secondary" hidden>Cancel startup</button>
  <button type="button" id="rtl-review-end" class="rtl-preview-secondary">End Review</button>
</div>
<details id="rtl-preview-apps" class="rtl-preview-apps" aria-label="Application previews" hidden></details>
<dialog id="rtl-guided-setup" class="workflow-dialog rtl-guided-setup" aria-labelledby="rtl-guided-title"></dialog>
<dialog id="rtl-preview-dialog" class="workflow-dialog rtl-preview-dialog" aria-labelledby="rtl-preview-title" aria-describedby="rtl-preview-body">
  <h1 id="rtl-preview-title"></h1>
  <p id="rtl-preview-body"></p>
  <div id="rtl-preview-recovery" class="rtl-preview-recovery" hidden></div>
  <details class="rtl-preview-technical">
    <summary>Technical details</summary>
    <div id="rtl-preview-details"></div>
  </details>
  <div id="rtl-preview-actions" class="rtl-preview-actions"></div>
</dialog>
<style>
.rtl-preview-bar{display:flex;flex-wrap:wrap;justify-content:space-between;gap:10px;align-items:center;margin:8px 12px;padding:6px 12px;border:1px solid var(--line,#263c5d);border-radius:10px;background:var(--surface,#0e1a2e);color:var(--text,#f4f7ff);font-size:13px}
.rtl-preview-bar button,.rtl-preview-actions button,.rtl-preview-command button{border-radius:8px;padding:6px 12px;font:inherit;cursor:pointer;border:1px solid var(--line,#263c5d);background:var(--surface-hi,#14243c);color:var(--text,#f4f7ff)}
/* The bar and the application panel stay in page flow. The full-screen review screen starts below them (--rtl-bar-offset), so they are never covered and never cover review actions. */
.workflow-screen{top:var(--rtl-bar-offset,0px)!important}
.rtl-preview-apps{max-height:40vh;overflow:auto;margin:8px 12px;padding:8px 12px;border:1px solid var(--line,#263c5d);border-radius:10px;background:var(--surface,#0e1a2e);color:var(--text,#f4f7ff);font-size:13px}
.rtl-preview-apps .rtl-apps-title{font-size:14px;font-weight:600;cursor:pointer;margin:0 0 6px}
.rtl-preview-apps .rtl-apps-title:focus-visible{outline:2px solid var(--focus,#c9a9ff);outline-offset:2px}
.rtl-apps-list{list-style:none;margin:0;padding:0;display:grid;gap:6px}
.rtl-apps-item{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:0}
.rtl-apps-item a{color:var(--focus,#c9a9ff);overflow-wrap:anywhere}
.rtl-apps-error{color:var(--muted,#9aaac1);overflow-wrap:anywhere}
.rtl-apps-item button{border-radius:8px;padding:4px 10px;font:inherit;cursor:pointer;border:1px solid var(--line,#263c5d);background:var(--surface-hi,#14243c);color:var(--text,#f4f7ff)}
.rtl-apps-item button:focus-visible{outline:2px solid var(--focus,#c9a9ff);outline-offset:2px}
.rtl-preview-primary{background:var(--purple,#9a63ff)!important;border-color:var(--purple,#9a63ff)!important;color:#fff!important}
.rtl-preview-bar button:focus-visible,.rtl-preview-actions button:focus-visible,.rtl-preview-command button:focus-visible,.rtl-preview-dialog summary:focus-visible{outline:2px solid var(--focus,#c9a9ff);outline-offset:2px}
.rtl-preview-dialog{max-width:min(560px,calc(100vw - 32px));width:100%}
.rtl-preview-dialog h1{font-size:24px;margin:0 0 8px}
.rtl-preview-dialog p{color:var(--muted,#9aaac1)}
.rtl-preview-recovery{margin:12px 0 0}
.rtl-preview-recovery p{margin:0 0 6px}
.rtl-preview-command{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.rtl-preview-command code{padding:6px 8px;border-radius:6px;background:var(--surface,#0e1a2e);color:var(--text,#f4f7ff);font-size:13px}
.rtl-preview-technical{margin-top:12px}
.rtl-preview-technical summary{cursor:pointer;color:var(--text,#f4f7ff)}
.rtl-preview-facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 12px;margin:8px 0;font-size:12px}
.rtl-preview-facts dt{color:var(--muted,#9aaac1)}
.rtl-preview-facts dd{margin:0;overflow-wrap:anywhere;color:var(--text,#f4f7ff)}
.rtl-preview-output{max-height:200px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;padding:8px;border-radius:6px;background:var(--surface,#0e1a2e);color:var(--text,#f4f7ff);font-size:12px}
.rtl-guided-setup{max-width:min(640px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow:auto;margin:auto;padding:12px 14px;border:1px solid var(--line,#263c5d);border-radius:10px;background:var(--surface,#0e1a2e);color:var(--text,#f4f7ff);font-size:13px}
.rtl-guided-setup h2{font-size:18px;margin:0 0 6px}
.rtl-guided-setup h3{font-size:14px;margin:12px 0 6px}
.rtl-guided-setup ul{list-style:none;padding:0;margin:0}
.rtl-guided-setup li{margin:0 0 10px;padding:8px;border:1px solid var(--line,#263c5d);border-radius:8px}
.rtl-guided-meta{color:var(--muted,#9aaac1);font-size:12px;margin-top:4px}
.rtl-guided-blocker{color:var(--red,#ff4564);margin:6px 0 0}
.rtl-guided-field{display:block;margin:8px 0}
.rtl-guided-field input{display:block;width:100%;max-width:520px;margin-top:4px;padding:6px 8px;border-radius:6px;border:1px solid var(--line,#263c5d);background:var(--bg,var(--bg,#060d1a));color:var(--text,#f4f7ff);font:inherit}
.rtl-guided-setup button{margin-top:10px;border-radius:8px;padding:6px 12px;font:inherit;cursor:pointer}
.rtl-guided-status{margin:8px 0 0;color:var(--muted,#9aaac1)}
.rtl-guided-status li{border:none;padding:0;margin:0;color:var(--red,#ff4564)}
.rtl-guided-step{margin:14px 0 6px;padding-top:10px;border-top:1px solid var(--line,#263c5d)}
.rtl-guided-step-count{margin:0;font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--muted,#9aaac1)}
.rtl-guided-step h3{margin:2px 0 4px}
.rtl-guided-hint{margin:2px 0 0;color:var(--muted,#9aaac1);font-size:12px}
.rtl-guided-cards{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));margin-top:8px}
.rtl-guided-card{display:grid;gap:4px;padding:12px;border:1px solid var(--line,#263c5d);border-radius:10px;background:var(--bg,var(--bg,#060d1a));cursor:pointer;position:relative}
.rtl-guided-card input{position:absolute;top:12px;right:12px;margin:0;accent-color:var(--purple,#9a63ff)}
.rtl-guided-card:focus-within{outline:2px solid var(--purple,#9a63ff);outline-offset:2px}
.rtl-guided-card-selected{border-color:var(--purple,#9a63ff)}
.rtl-guided-card-off{opacity:.6;cursor:not-allowed}
.rtl-guided-card-name{font-size:14px;padding-right:24px}
.rtl-guided-card-path{color:var(--muted,#9aaac1);font-size:12px;overflow-wrap:anywhere}
.rtl-guided-card-facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:2px 8px;margin:4px 0 0;font-size:12px}
.rtl-guided-card-facts dt{color:var(--muted,#9aaac1)}
.rtl-guided-card-facts dd{margin:0;overflow-wrap:anywhere}
.rtl-guided-badge{justify-self:start;margin-top:4px;padding:2px 8px;border-radius:999px;font-size:11px;background:var(--purple-soft,color-mix(in srgb,var(--purple,#9a63ff) 18%,transparent));color:var(--text,#f4f7ff)}
.rtl-guided-badge-off{background:color-mix(in srgb,var(--red,#ff4564) 14%,transparent);color:var(--red,#ff4564)}
.rtl-guided-footer{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:12px}
.rtl-guided-footer button[disabled]{opacity:.6;cursor:progress}
.rtl-guided-field-label{display:block;font-weight:600;margin-top:10px}
.rtl-guided-error{margin:4px 0 0;color:var(--red,#ff4564);font-size:12px}
.rtl-guided-field input[aria-invalid="true"]{border-color:var(--red,#ff4564)}
.rtl-guided-setup{width:min(720px,calc(100vw - 32px));max-width:min(720px,calc(100vw - 32px))}
.rtl-guided-head{display:flex;align-items:flex-start;gap:12px;margin-bottom:10px}
.rtl-guided-head h2{margin:0;font-size:20px}
.rtl-guided-head p{margin:2px 0 0}
.rtl-guided-head-icon{display:inline-grid;place-items:center;width:40px;height:40px;border-radius:10px;background:color-mix(in srgb,var(--purple,#9a63ff) 18%,transparent);color:var(--purple,#a78bfa);font-size:18px;flex:none}
.rtl-guided-close{margin:0 0 0 auto;padding:2px 10px;background:transparent;border:none;color:var(--muted,#9aaac1);font-size:22px;line-height:1}
.rtl-guided-apps{display:grid;gap:10px;margin-top:8px}
.rtl-guided-row{border:1px solid var(--line,#263c5d);border-radius:10px;background:var(--bg,var(--bg,#060d1a));padding:10px 12px}
.rtl-guided-row-selected{border-color:var(--purple,#9a63ff)}
.rtl-guided-row-off{opacity:.65}
.rtl-guided-row-head{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.rtl-guided-row-head input[type=checkbox]{margin:0;width:16px;height:16px;accent-color:var(--purple,#9a63ff)}
.rtl-guided-row-name{display:grid;min-width:120px;flex:1 1 140px}
.rtl-guided-row-name strong{font-size:14px}
.rtl-guided-badges{display:flex;flex-wrap:wrap;gap:6px}
.rtl-guided-badge{padding:2px 8px;border-radius:6px;border:1px solid var(--line,#263c5d);font-size:11px;color:var(--muted,#9aaac1)}
.rtl-guided-pill-box{margin-left:auto}
.rtl-guided-pill{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;border:1px solid var(--line,#263c5d);color:var(--muted,#9aaac1)}
.rtl-guided-pill-ok{background:color-mix(in srgb,var(--green,#35d995) 14%,transparent);color:var(--green,#35d995);border-color:color-mix(in srgb,var(--green,#35d995) 45%,transparent)}
.rtl-guided-pill-manual{background:color-mix(in srgb,var(--amber,#f4b72f) 14%,transparent);color:var(--amber,#f4b72f);border-color:color-mix(in srgb,var(--amber,#f4b72f) 45%,transparent)}
.rtl-guided-pill-off{background:color-mix(in srgb,var(--red,#ff4564) 12%,transparent);color:var(--red,#ff4564);border-color:color-mix(in srgb,var(--red,#ff4564) 40%,transparent)}
.rtl-guided-pill-neutral{color:var(--text,#f4f7ff)}
.rtl-guided-toggle{flex:none;margin:0 0 0 4px;padding:2px 8px;background:transparent;border:none;color:var(--muted,#9aaac1);font-size:16px;cursor:pointer}
.rtl-guided-row-body{margin-top:10px;padding-top:10px;border-top:1px solid var(--line,#263c5d)}
.rtl-guided-row-body[hidden]{display:none}
.rtl-guided-detect-result{margin:8px 0 0;font-size:12px;color:var(--muted,#9aaac1)}
.rtl-guided-advanced{margin-top:12px;border:1px solid var(--line,#263c5d);border-radius:8px;padding:8px 10px}
.rtl-guided-advanced summary{cursor:pointer;color:var(--text,#f4f7ff);font-size:13px}
.rtl-guided-extra{display:block;width:100%;max-width:520px;margin-top:4px;padding:6px 8px;border-radius:6px;border:1px solid var(--line,#263c5d);background:var(--bg,var(--bg,#060d1a));color:var(--text,#f4f7ff);font:inherit}
.rtl-guided-footer-bar{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:14px;padding-top:12px;border-top:1px solid var(--line,#263c5d)}
.rtl-guided-note{margin:0 auto 0 0;font-size:12px;color:var(--muted,#9aaac1)}
.rtl-guided-footer-bar button{margin-top:0}
.rtl-guided-field-label{display:block;font-weight:600;margin-top:8px;font-size:13px}
.rtl-guided-hint{margin:2px 0 0;color:var(--muted,#9aaac1);font-size:12px}
.rtl-guided-plan{margin-top:10px}
/* Focus states: one shared ring from the Fix Studio focus token. */
.rtl-guided-setup :focus-visible,.rtl-preview-dialog :focus-visible{outline:2px solid var(--focus,#c9a9ff);outline-offset:2px}
.rtl-guided-setup input:focus-visible,.rtl-guided-setup textarea:focus-visible{outline:none;border-color:var(--focus,#c9a9ff);box-shadow:0 0 0 2px color-mix(in srgb,var(--focus,#c9a9ff) 25%,transparent)}
.rtl-guided-row-name strong{font-weight:600}
/* The Fix Studio dialog styles direct paragraphs as centred 16px text; the setup modal keeps its own compact text. */
.rtl-guided-setup>p{text-align:left;font-size:12px;margin:0 0 10px;color:var(--muted,#9aaac1)}
.rtl-guided-field-label{font-size:12px;letter-spacing:.01em}
.rtl-guided-toggle:focus-visible{border-radius:6px}
/* Reopen control: the status bar sits under the Fix Studio header, so this stays reachable after the modal closes. */
#rtl-guided-reopen{position:fixed;right:16px;bottom:16px;z-index:2147483000}
.rtl-guided-meta{margin:0 0 10px;color:var(--muted,#9aaac1);font-size:12px}
.rtl-guided-selectbar{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:12px 0 8px;padding:8px 12px;border:1px solid var(--line,#263c5d);border-radius:10px;background:var(--surface,#0e1a2e)}
.rtl-guided-selectbar-title{font-size:13px;font-weight:600;color:var(--text,#f4f7ff)}
.rtl-guided-selectall{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--muted,#9aaac1);cursor:pointer}
.rtl-guided-selectall input,.rtl-guided-row-head input[type=checkbox]{width:16px;height:16px;margin:0;accent-color:var(--purple,#9a63ff)}
.rtl-guided-summary{margin-top:10px;display:grid;gap:10px}
.rtl-guided-summary-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) minmax(0,1fr);gap:10px}
.rtl-guided-cell{min-width:0;padding:10px;border:1px solid var(--line,#263c5d);border-radius:8px;background:var(--surface,#0e1a2e)}
.rtl-guided-cell-label{display:block;font-size:11px;color:var(--muted,#9aaac1);margin-bottom:4px}
.rtl-guided-cell-value{display:block;font-size:13px;color:var(--text,#f4f7ff);overflow-wrap:anywhere}
.rtl-guided-chips{margin-top:6px}
.rtl-guided-chip{display:inline-block;padding:2px 8px;border-radius:6px;border:1px solid var(--line,#263c5d);font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--text,#f4f7ff)}
.rtl-guided-settings{list-style:none;margin:0;padding:0;display:grid;gap:3px;font-size:12px;color:var(--text,#f4f7ff)}
.rtl-guided-settings li{margin:0;padding:0}
.rtl-guided-settings.rtl-guided-settings-stale li{color:var(--muted,#9aaac1)}
.rtl-guided-settings.rtl-guided-settings-stale li::before{content:none}
.rtl-guided-settings li::before{content:"\2713";color:var(--green,#35d995);margin-right:6px}
.rtl-guided-verify-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.rtl-guided-verify-row .rtl-guided-cell-label{margin:0}
.rtl-guided-note-line{margin:0;font-size:12px;color:var(--muted,#9aaac1)}
.rtl-guided-helper{margin:0;font-size:12px;color:var(--muted,#9aaac1)}
.rtl-guided-summary .rtl-preview-secondary{justify-self:start;margin-top:0}
.rtl-guided-advanced{margin-top:12px;border:1px solid var(--line,#263c5d);border-radius:10px;padding:10px 12px;background:var(--surface,#0e1a2e)}
.rtl-guided-advanced[open]>summary{margin-bottom:6px}
.rtl-guided-advanced-title{cursor:pointer;font-size:13px;font-weight:600;color:var(--text,#f4f7ff)}
.rtl-guided-advanced .rtl-guided-field{margin:8px 0}
.rtl-guided-advanced .rtl-guided-field input{max-width:100%}
@media (max-width:640px){.rtl-guided-summary-grid{grid-template-columns:1fr}}
.rtl-preview-actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px}
</style>`;
