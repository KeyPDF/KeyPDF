// ============================================================================
// PDF JavaScript Sandbox — minimal Acrobat JS API for embedded PDF scripts.
// Implements app, Doc, Field, event, util, color, console + AFSimple_Calculate
// and a sandboxed eval. Hooks form-manager for field value reads/writes and
// dispatches /AA action events.
// ============================================================================
(function () {
  'use strict';

  const state = {
    initialized: false,
    intervals: new Map(),
    timeouts: new Map(),
    nextHandle: 1,
    fieldProxies: new Map(),
    doc: null,
    pendingScripts: [],
    docInitScripts: [],
    runningEvent: null,
    suppressErrors: false,
  };

  function fm() {
    return (typeof window !== 'undefined') ? window.__pdfFormFieldManager : null;
  }

  function logErr(stage, err) {
    if (state.suppressErrors) return;
    try {
      console.warn('[pdfjs-sandbox] ' + stage + ':', err && err.message ? err.message : err);
    } catch (_) {}
  }

  // ---------------- Field proxy ----------------
  function getFieldByName(name) {
    const mgr = fm();
    if (!mgr) return null;
    const key = String(name == null ? '' : name);
    if (!key) return null;
    const all = (typeof mgr.getAllFields === 'function') ? mgr.getAllFields() : [];
    for (const f of all) {
      if (!f) continue;
      if (f.qualifiedName === key) return f;
      if (f.fieldName === key) return f;
      if (f.mappingName === key) return f;
      if (f.group === key) return f;
    }
    return null;
  }

  function syncFieldDom(field) {
    if (!field) return;
    const el = field.__renderedEl;
    if (el && typeof el.__pdfSync === 'function') {
      try { el.__pdfSync(); } catch (e) { logErr('sync', e); }
      return;
    }
    // Fallback: re-render entire page (slow). Schedule a debounced re-render.
    const mgr = fm();
    if (mgr && typeof mgr.renderFormFields === 'function') {
      if (!state._renderQueued) {
        state._renderQueued = true;
        Promise.resolve().then(() => {
          state._renderQueued = false;
          try { mgr.renderFormFields(); } catch (e) { logErr('rerender', e); }
        });
      }
    }
  }

  function makeFieldProxy(field) {
    if (!field) return null;
    if (state.fieldProxies.has(field)) return state.fieldProxies.get(field);
    const proxy = {
      get name() { return field.qualifiedName || field.fieldName || ''; },
      get type() {
        switch (field.type) {
          case 'text': return 'text';
          case 'checkbox': return 'checkbox';
          case 'radio': return 'radiobutton';
          case 'dropdown': return 'combobox';
          case 'button': return 'button';
          default: return field.type || 'text';
        }
      },
      get rect() { return Array.isArray(field.rect) ? field.rect.slice() : [0, 0, 0, 0]; },
      set rect(r) { if (Array.isArray(r) && r.length >= 4) { field.rect = r.slice(0, 4); syncFieldDom(field); } },
      get page() { return Number.isInteger(field.page) ? field.page : 0; },
      get readonly() { return !!field.readOnly; },
      set readonly(v) { field.readOnly = !!v; syncFieldDom(field); },
      get required() { return !!field.required; },
      set required(v) { field.required = !!v; },
      get hidden() { return !!field.hidden; },
      set hidden(v) {
        field.hidden = !!v;
        const el = field.__renderedWrapper;
        if (el) el.style.display = field.hidden ? 'none' : '';
      },
      get display() {
        // 0=visible, 1=hidden, 2=noPrint, 3=noView
        if (field.hidden) return 1;
        return 0;
      },
      set display(v) {
        const n = Number(v);
        const hide = (n === 1 || n === 3);
        this.hidden = hide;
      },
      get value() {
        if (field.type === 'checkbox' || field.type === 'radio') {
          return field.value ? (field.exportValue || 'Yes') : 'Off';
        }
        return field.value == null ? '' : String(field.value);
      },
      set value(v) {
        if (field.type === 'checkbox') {
          field.value = (v !== false && v !== 'Off' && v !== '' && v != null);
        } else if (field.type === 'radio') {
          const expected = field.exportValue || 'Yes';
          const on = (String(v) === expected);
          field.value = on;
          if (on) {
            const mgr = fm();
            if (mgr && typeof mgr.getAllFields === 'function') {
              for (const f of mgr.getAllFields()) {
                if (f !== field && f.type === 'radio' && f.group === field.group) {
                  f.value = false;
                  syncFieldDom(f);
                }
              }
            }
          }
        } else {
          field.value = v == null ? '' : String(v);
        }
        field.modified = new Date();
        syncFieldDom(field);
        // Trigger /AA/C (calculate) on dependent fields? Acrobat would run the
        // calculation order; we leave that to the script itself for now.
      },
      get valueAsString() { return this.value == null ? '' : String(this.value); },
      get borderStyle() { return field.borderStyle || 'solid'; },
      set borderStyle(v) { field.borderStyle = String(v); },
      get fillColor() { return field.fillColor || ['T']; },
      set fillColor(v) { field.fillColor = v; syncFieldDom(field); },
      get textColor() { return field.textColor || ['G', 0]; },
      set textColor(v) { field.textColor = v; syncFieldDom(field); },
      get strokeColor() { return field.strokeColor || ['G', 0]; },
      set strokeColor(v) { field.strokeColor = v; },
      get textSize() { return Number.isFinite(field.fontSize) ? field.fontSize : 0; },
      set textSize(v) { field.fontSize = Number(v) || 0; },
      get charLimit() { return field.maxLength || 0; },
      set charLimit(v) { field.maxLength = Number(v) || null; },
      get multiline() { return !!field.multiline; },
      set multiline(v) { field.multiline = !!v; },
      get exportValues() { return field.exportValue ? [field.exportValue] : []; },
      get numItems() { return Array.isArray(field.options) ? field.options.length : 0; },
      getItemAt: function (n, exportValue) {
        const opts = Array.isArray(field.options) ? field.options : [];
        const idx = (n === -1) ? opts.length - 1 : Number(n);
        const o = opts[idx];
        if (!o) return undefined;
        return exportValue === false ? (o.display || o.value) : (o.value || o.display);
      },
      setAction: function (trigger, script) {
        field.__actions = field.__actions || {};
        field.__actions[trigger] = { actionType: 'JavaScript', script: String(script || '') };
      },
      setFocus: function () {
        const el = field.__renderedEl;
        if (el && typeof el.focus === 'function') { try { el.focus(); } catch (_) {} }
      },
      checkThisBox: function (_widget, on) {
        if (field.type === 'checkbox' || field.type === 'radio') {
          this.value = (on === false) ? 'Off' : (field.exportValue || 'Yes');
        }
      },
      isBoxChecked: function () {
        return !!field.value;
      },
      __field: field,
    };
    state.fieldProxies.set(field, proxy);
    return proxy;
  }

  // ---------------- Doc ----------------
  function buildDoc() {
    if (state.doc) return state.doc;
    const doc = {
      get numFields() {
        const mgr = fm();
        return mgr && typeof mgr.getAllFields === 'function' ? mgr.getAllFields().length : 0;
      },
      get numPages() {
        return (typeof window !== 'undefined' && Array.isArray(window.__pdfPages)) ? window.__pdfPages.length : 1;
      },
      get pageNum() {
        return (typeof window !== 'undefined' && Number.isInteger(window.__currentPageIndex)) ? window.__currentPageIndex : 0;
      },
      set pageNum(v) {
        const n = Number(v);
        if (!Number.isFinite(n)) return;
        if (typeof window !== 'undefined' && typeof window.__pdfGoToPage === 'function') {
          try { window.__pdfGoToPage(n); } catch (_) {}
        }
      },
      get info() { return { Title: '', Author: '', Subject: '', Producer: 'Keypdf' }; },
      get URL() { return (typeof location !== 'undefined') ? location.href : ''; },
      get path() { return ''; },
      get documentFileName() { return ''; },
      getField: function (name) {
        const f = getFieldByName(name);
        return f ? makeFieldProxy(f) : null;
      },
      getNthFieldName: function (n) {
        const mgr = fm();
        const all = mgr && typeof mgr.getAllFields === 'function' ? mgr.getAllFields() : [];
        const f = all[Number(n) | 0];
        return f ? (f.qualifiedName || f.fieldName || '') : '';
      },
      resetForm: function () {
        const mgr = fm();
        if (!mgr) return;
        for (const f of mgr.getAllFields()) {
          if (f.type === 'text' || f.type === 'dropdown') f.value = f.defaultValue || '';
          else if (f.type === 'checkbox' || f.type === 'radio') f.value = false;
          syncFieldDom(f);
        }
      },
      calculateNow: function () { /* no-op: scripts drive their own loop */ },
      mailDoc: function () { /* unsupported */ },
      print: function () {
        if (typeof window !== 'undefined' && typeof window.print === 'function') window.print();
      },
      submitForm: function (_opts) { /* unsupported */ },
      getAnnots: function () { return []; },
      getPageNumWords: function () { return 0; },
      getPageNthWord: function () { return ''; },
      addField: function () { return null; },
      removeField: function () {},
      closeDoc: function () {},
      saveAs: function () {},
      syncAnnotScan: function () {},
      gotoNamedDest: function () {},
      bookmarkRoot: { children: [] },
    };
    state.doc = doc;
    return doc;
  }

  // ---------------- app ----------------
  const app = {
    viewerType: 'Reader',
    viewerVersion: 11.0,
    language: 'ENU',
    platform: 'WIN',
    alert: function (msg) {
      const text = (msg && typeof msg === 'object' && 'cMsg' in msg) ? msg.cMsg : msg;
      try {
        if (typeof window !== 'undefined' && typeof window.alert === 'function') {
          window.alert(String(text));
        } else {
          console.log('[app.alert]', text);
        }
      } catch (_) {}
      return 1;
    },
    beep: function () {},
    response: function (msg, _title, defaultValue) {
      try {
        return window.prompt(String(msg || ''), String(defaultValue || ''));
      } catch (_) { return ''; }
    },
    setInterval: function (codeOrFn, ms) {
      const handle = state.nextHandle++;
      const period = Math.max(4, Number(ms) || 0);
      const fn = (typeof codeOrFn === 'function')
        ? codeOrFn
        : () => runScript(String(codeOrFn), { source: 'app.setInterval' });
      const id = setInterval(fn, period);
      state.intervals.set(handle, id);
      return { __h: handle };
    },
    setTimeOut: function (codeOrFn, ms) { return app.setTimeout(codeOrFn, ms); },
    setTimeout: function (codeOrFn, ms) {
      const handle = state.nextHandle++;
      const period = Math.max(0, Number(ms) || 0);
      const fn = (typeof codeOrFn === 'function')
        ? codeOrFn
        : () => runScript(String(codeOrFn), { source: 'app.setTimeout' });
      const id = setTimeout(fn, period);
      state.timeouts.set(handle, id);
      return { __h: handle };
    },
    clearInterval: function (h) {
      const handle = h && h.__h;
      if (!handle) return;
      const id = state.intervals.get(handle);
      if (id != null) { clearInterval(id); state.intervals.delete(handle); }
    },
    clearTimeOut: function (h) { app.clearTimeout(h); },
    clearTimeout: function (h) {
      const handle = h && h.__h;
      if (!handle) return;
      const id = state.timeouts.get(handle);
      if (id != null) { clearTimeout(id); state.timeouts.delete(handle); }
    },
    execMenuItem: function (_name) {},
    launchURL: function (url) { try { window.open(String(url), '_blank', 'noopener'); } catch (_) {} },
    newDoc: function () {},
    openDoc: function () {},
    mailMsg: function () {},
    addToolButton: function () {},
    removeToolButton: function () {},
    addMenuItem: function () {},
    listMenuItems: function () { return []; },
    fs: { isFullScreen: false },
    constants: {
      align: { left: 0, center: 1, right: 2 },
    },
    media: {},
    runtimeHighlight: false,
    focusRect: true,
    formsVersion: 11.0,
    trustedFunction: function (fn) { return fn; },
    trustPropagatorFunction: function (fn) { return fn; },
  };

  // ---------------- util ----------------
  const util = {
    printf: function (fmt) {
      const args = Array.prototype.slice.call(arguments, 1);
      let i = 0;
      return String(fmt || '').replace(/%([0-9.]*)([dfsx])/g, function (_m, _spec, type) {
        const v = args[i++];
        if (type === 'd') return String(parseInt(v, 10) || 0);
        if (type === 'f') return Number(v).toFixed(2);
        if (type === 'x') return (parseInt(v, 10) || 0).toString(16);
        return String(v == null ? '' : v);
      });
    },
    printd: function (_fmt, date) { try { return new Date(date || Date.now()).toISOString(); } catch (_) { return ''; } },
    printx: function (mask, str) { return String(str == null ? '' : str); },
    scand: function (_fmt, str) { return new Date(str); },
    stringFromStream: function () { return ''; },
    streamFromString: function (s) { return String(s || ''); },
    iconStreamFromIcon: function () { return null; },
    crackURL: function (u) { return { url: String(u || '') }; },
    spansToXML: function () { return ''; },
    xmlToSpans: function () { return []; },
    byteToChar: function (n) { return String.fromCharCode(n & 0xff); },
  };

  const color = {
    transparent: ['T'], black: ['G', 0], white: ['G', 1], red: ['RGB', 1, 0, 0],
    green: ['RGB', 0, 1, 0], blue: ['RGB', 0, 0, 1], cyan: ['CMYK', 1, 0, 0, 0],
    magenta: ['CMYK', 0, 1, 0, 0], yellow: ['CMYK', 0, 0, 1, 0], dkGray: ['G', 0.25],
    gray: ['G', 0.5], ltGray: ['G', 0.75],
    convert: function (c) { return c; },
    equal: function (a, b) { try { return JSON.stringify(a) === JSON.stringify(b); } catch (_) { return false; } },
  };

  const consoleObj = {
    println: function () { try { console.log.apply(console, arguments); } catch (_) {} },
    clear: function () {},
    show: function () {},
    hide: function () {},
  };

  // Acrobat form-field helper functions (minimal subset)
  function AFSimple_Calculate(op, fieldsList) {
    const names = String(fieldsList || '').split(',').map(s => s.trim()).filter(Boolean);
    const values = names.map(n => {
      const f = getFieldByName(n);
      if (!f) return 0;
      const num = parseFloat(String(f.value).replace(/[^\d.+-eE]/g, ''));
      return Number.isFinite(num) ? num : 0;
    });
    let result = 0;
    switch (String(op || '').toUpperCase()) {
      case 'SUM': result = values.reduce((a, b) => a + b, 0); break;
      case 'PRD': result = values.reduce((a, b) => a * b, 1); break;
      case 'AVG': result = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0; break;
      case 'MIN': result = values.length ? Math.min.apply(null, values) : 0; break;
      case 'MAX': result = values.length ? Math.max.apply(null, values) : 0; break;
      default: result = 0;
    }
    if (state.runningEvent) state.runningEvent.value = String(result);
  }
  function AFNumber_Format() {}
  function AFNumber_Keystroke() {}
  function AFPercent_Format() {}
  function AFPercent_Keystroke() {}
  function AFDate_Format() {}
  function AFDate_Keystroke() {}
  function AFTime_Format() {}
  function AFTime_Keystroke() {}
  function AFSpecial_Format() {}
  function AFSpecial_Keystroke() {}
  function AFRange_Validate() {}
  function AFMergeChange(e) { return e && e.value != null ? e.value : ''; }
  function AFParseDateEx(str) { return new Date(str); }
  function AFExtractNums(str) { const m = String(str || '').match(/[\d.]+/g); return m || []; }
  function AFMakeNumber(str) { const n = parseFloat(str); return Number.isFinite(n) ? n : 0; }

  // ---------------- The sandbox eval ----------------
  // We need a SINGLE persistent lexical scope so that top-level `function`
  // and `var` declarations in one script (e.g. OpenAction defining
  // `function key_down()`) remain visible to later script invocations
  // (button mouseUp actions, intervals, /AA events, etc.). Acrobat behaves
  // this way: document-level scripts populate a shared global.
  //
  // We build an evaluator by creating a closure whose locals expose all
  // Acrobat globals, then call direct eval() inside that closure. Direct
  // eval introduces new bindings into that closure's scope, so subsequent
  // calls to evaluator(code) see them.
  function buildEvaluator(thisDoc) {
    // Use a hidden iframe as a persistent global scope. Indirect eval via
    // the iframe's window evaluates code in the iframe's global scope, so
    // top-level `function foo(){}` and `var x = ...` become properties of
    // the iframe window and remain visible to subsequent eval() calls.
    if (typeof document === 'undefined') {
      // Headless fallback — no persistence.
      return { setEvent: function () {}, run: function (c) { return (0, eval)(String(c)); } };
    }
    const iframe = document.createElement('iframe');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden;';
    (document.body || document.documentElement).appendChild(iframe);
    const w = iframe.contentWindow;
    // Install Acrobat globals onto the iframe window.
    w.app = app; w.util = util; w.color = color; w.console = consoleObj;
    w.doc = thisDoc; w.global = thisDoc;
    w.AFSimple_Calculate = AFSimple_Calculate;
    w.AFNumber_Format = AFNumber_Format; w.AFNumber_Keystroke = AFNumber_Keystroke;
    w.AFPercent_Format = AFPercent_Format; w.AFPercent_Keystroke = AFPercent_Keystroke;
    w.AFDate_Format = AFDate_Format; w.AFDate_Keystroke = AFDate_Keystroke;
    w.AFTime_Format = AFTime_Format; w.AFTime_Keystroke = AFTime_Keystroke;
    w.AFSpecial_Format = AFSpecial_Format; w.AFSpecial_Keystroke = AFSpecial_Keystroke;
    w.AFRange_Validate = AFRange_Validate; w.AFMergeChange = AFMergeChange;
    w.AFParseDateEx = AFParseDateEx; w.AFExtractNums = AFExtractNums;
    w.AFMakeNumber = AFMakeNumber;
    w.ADBE = {}; w.identity = {}; w.security = {};
    w.event = null;
    // Expose Doc methods directly as globals — Acrobat scripts often call
    // `getField(...)` or `this.getField(...)` at top level. Top-level `this`
    // in indirect-eval mode is the iframe's window, so callers that reach
    // `this.getField` get a function lookup that delegates to doc.
    const docMethodNames = ['getField', 'getNthFieldName', 'resetForm', 'calculateNow',
      'mailDoc', 'print', 'submitForm', 'getAnnots', 'gotoNamedDest', 'closeDoc'];
    for (const name of docMethodNames) {
      if (typeof thisDoc[name] === 'function') {
        w[name] = thisDoc[name].bind(thisDoc);
      }
    }
    // Doc accessors as window getters.
    try {
      Object.defineProperty(w, 'numFields', { get: () => thisDoc.numFields });
      Object.defineProperty(w, 'numPages', { get: () => thisDoc.numPages });
      Object.defineProperty(w, 'pageNum', {
        get: () => thisDoc.pageNum,
        set: (v) => { thisDoc.pageNum = v; },
      });
    } catch (_) {}
    return {
      setEvent: function (e) { w.event = e; },
      // w.eval is INDIRECT eval — runs in iframe's global scope. Declarations
      // become persistent globals on w.
      run: function (code) { return w.eval(String(code)); },
      window: w,
    };
  }

  function getEvaluator() {
    if (!state.evaluator) {
      state.evaluator = buildEvaluator(buildDoc());
    }
    return state.evaluator;
  }

  function runScript(code, opts) {
    if (!code) return;
    const thisDoc = buildDoc();
    const eventObj = (opts && opts.event) ? opts.event : {
      target: opts && opts.targetProxy ? opts.targetProxy : thisDoc,
      source: opts && opts.targetProxy ? opts.targetProxy : thisDoc,
      name: (opts && opts.name) || 'DocOpen',
      type: 'Doc',
      value: opts && opts.targetProxy ? opts.targetProxy.value : '',
      rc: true, willCommit: false, change: '', changeEx: '',
      selStart: -1, selEnd: -1, modifier: false, shift: false,
    };
    const prevEvent = state.runningEvent;
    state.runningEvent = eventObj;
    try {
      const ev = getEvaluator();
      ev.setEvent(eventObj);
      ev.run(String(code));
      return eventObj;
    } catch (err) {
      logErr('runScript[' + ((opts && opts.source) || 'inline') + ']', err);
      return eventObj;
    } finally {
      state.runningEvent = prevEvent;
    }
  }

  function dispatchFieldAction(field, trigger, extra) {
    if (!field || !field.__actions) return;
    const act = field.__actions[trigger];
    if (!act || act.actionType !== 'JavaScript' || !act.script) return;
    const proxy = makeFieldProxy(field);
    const eventObj = Object.assign({
      target: proxy, source: proxy, name: trigger, type: 'Field',
      value: proxy.value, rc: true, willCommit: trigger === 'F',
      change: '', changeEx: '', selStart: -1, selEnd: -1,
    }, extra || {});
    runScript(act.script, { event: eventObj, targetProxy: proxy, source: 'field.' + trigger });
    // Keystroke events may set event.rc=false to reject; not enforced here.
  }

  // ---------------- Public API ----------------
  const sandbox = {
    runScript,
    dispatchFieldAction,
    queueDocInitScript: function (code) { if (code) state.docInitScripts.push(String(code)); },
    runDocInitScripts: function () {
      const scripts = state.docInitScripts.slice();
      state.docInitScripts.length = 0;
      for (const s of scripts) runScript(s, { source: 'docInit' });
    },
    getDoc: buildDoc,
    getFieldProxy: function (nameOrField) {
      const f = (nameOrField && typeof nameOrField === 'object' && 'fieldName' in nameOrField)
        ? nameOrField : getFieldByName(nameOrField);
      return f ? makeFieldProxy(f) : null;
    },
    reset: function () {
      for (const id of state.intervals.values()) clearInterval(id);
      for (const id of state.timeouts.values()) clearTimeout(id);
      state.intervals.clear();
      state.timeouts.clear();
      state.fieldProxies = new Map();
      state.doc = null;
      state.evaluator = null;
      state.docInitScripts.length = 0;
    },
  };

  if (typeof window !== 'undefined') {
    window.__pdfJsSandbox = sandbox;
  }
})();
