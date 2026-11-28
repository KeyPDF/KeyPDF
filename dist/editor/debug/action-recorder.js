(function () {
  "use strict";

  var state = {
    recording: false,
    startedAt: 0,
    lastAt: 0,
    actions: [],
    sequence: 0,
    lastScrollAt: 0,
    lastPointerMoveAt: 0,
    flushScrollTimer: 0,
    pendingScroll: null
  };

  var RECORDER_BUTTON_ID = "debugActionRecorderBtn";

  function now() {
    return (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
  }

  function elapsed() {
    var t = now();
    return Math.round(t - state.startedAt);
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, function (ch) {
      return "\\" + ch.charCodeAt(0).toString(16) + " ";
    });
  }

  function shortText(node) {
    if (!node) return "";
    var text = "";
    if ("value" in node && typeof node.value === "string") text = node.value;
    else text = node.textContent || "";
    return String(text).replace(/\s+/g, " ").trim().slice(0, 120);
  }

  function stableSelector(node) {
    if (!node || node === document || node === window) return "";
    if (node.nodeType === 3) node = node.parentElement;
    if (!node || !node.tagName) return "";
    if (node.id) return "#" + cssEscape(node.id);
    var preferredAttrs = [
      "data-pdf-action",
      "data-menu-action",
      "data-cat",
      "data-source-index",
      "data-page-index",
      "aria-label",
      "name",
      "type",
      "role",
      "title"
    ];
    var parts = [];
    var current = node;
    while (current && current.nodeType === 1 && current !== document.body) {
      var tag = current.tagName.toLowerCase();
      var part = tag;
      if (current.id) {
        part += "#" + cssEscape(current.id);
        parts.unshift(part);
        break;
      }
      for (var i = 0; i < preferredAttrs.length; i++) {
        var attr = preferredAttrs[i];
        var value = current.getAttribute && current.getAttribute(attr);
        if (value) {
          part += "[" + attr + "=\"" + String(value).replace(/\\/g, "\\\\").replace(/"/g, "\\\"") + "\"]";
          break;
        }
      }
      if (!/\[/.test(part)) {
        var classList = Array.prototype.slice.call(current.classList || [])
          .filter(function (name) { return !/^active$|^hover$|^focus$/.test(name); })
          .slice(0, 2);
        if (classList.length) part += "." + classList.map(cssEscape).join(".");
      }
      var parent = current.parentElement;
      if (parent) {
        var siblings = Array.prototype.filter.call(parent.children || [], function (el) {
          return el.tagName === current.tagName;
        });
        if (siblings.length > 1 && siblings.indexOf(current) >= 0) {
          part += ":nth-of-type(" + (siblings.indexOf(current) + 1) + ")";
        }
      }
      parts.unshift(part);
      current = parent;
      if (parts.length >= 6) break;
    }
    return parts.join(" > ");
  }

  function isPrivateInput(node) {
    var type = String(node && node.type || "").toLowerCase();
    return type === "password" || type === "hidden";
  }

  function shouldIgnoreTarget(node) {
    if (!node) return false;
    if (node.nodeType === 3) node = node.parentElement;
    if (!node || !node.closest) return false;
    // Never record interactions with the recorder's own controls (the legacy
    // debug button, the Record category panel, or its rail icon) — otherwise
    // pressing Stop/Save would appear in the recording and replay would re-toggle
    // the recorder.
    return !!(node.closest("#" + RECORDER_BUTTON_ID) ||
      node.closest('.cat-pane[data-cat="record"]') ||
      node.closest('.cat-item[data-cat="record"]'));
  }

  function targetInfo(node, event) {
    if (node && node.nodeType === 3) node = node.parentElement;
    var rect = node && node.getBoundingClientRect ? node.getBoundingClientRect() : null;
    var out = {
      selector: stableSelector(node),
      tag: node && node.tagName ? node.tagName.toLowerCase() : "",
      text: shortText(node)
    };
    if (event && rect) {
      out.clientX = Math.round(event.clientX);
      out.clientY = Math.round(event.clientY);
      out.offsetX = Math.round((event.clientX - rect.left) * 100) / 100;
      out.offsetY = Math.round((event.clientY - rect.top) * 100) / 100;
    }
    return out;
  }

  function record(type, payload) {
    if (!state.recording) return;
    var t = elapsed();
    state.actions.push(Object.assign({
      n: ++state.sequence,
      t: t,
      dt: state.lastAt ? Math.max(0, t - state.lastAt) : 0,
      type: type
    }, payload || {}));
    state.lastAt = t;
    updateButton();
  }

  async function fileHash(bytes) {
    try {
      if (!(bytes instanceof Uint8Array) || !bytes.length || typeof crypto === "undefined" || !crypto.subtle) return "";
      var hash = await crypto.subtle.digest("SHA-256", bytes);
      return Array.prototype.map.call(new Uint8Array(hash), function (b) {
        return b.toString(16).padStart(2, "0");
      }).join("");
    } catch (_) {
      return "";
    }
  }

  async function currentDocumentInfo() {
    var bytes = window.__pdfFileBytes;
    var info = {
      href: location.href,
      title: document.title,
      viewport: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio || 1 },
      userAgent: navigator.userAgent
    };
    if (bytes instanceof Uint8Array && bytes.length) {
      info.pdf = {
        bytes: bytes.length,
        sha256: await fileHash(bytes),
        name: window.__pdfCurrentFileName || window.__currentPdfName || ""
      };
    }
    return info;
  }

  function buildRecording(extra) {
    return Object.assign({
      schema: "keypdf-action-recording/v1",
      createdAt: new Date().toISOString(),
      durationMs: elapsed(),
      actionCount: state.actions.length,
      document: extra || {},
      actions: state.actions.slice(),
      replay: {
        note: "Open KeyPDF with the same PDF, then run: await window.__keyPdfReplayActions(recording.actions || recording)",
        loader: "__keyPdfReplayActions is bundled in dist/editor/debug/action-recorder.js"
      }
    }, extra && extra.recordingMeta ? extra.recordingMeta : {});
  }

  function downloadJson(data) {
    var blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var name = "keypdf-actions-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
    var a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }

  function updateButton() {
    // Legacy debug button (may be absent now that Record is its own category).
    var btn = document.getElementById(RECORDER_BUTTON_ID);
    if (btn) {
      btn.classList.toggle("active", state.recording);
      btn.setAttribute("aria-pressed", state.recording ? "true" : "false");
      btn.title = state.recording ? "Stop debug action recording and download JSON" : "Record debug actions";
      var label = btn.querySelector("span");
      if (label) label.textContent = state.recording ? ("Stop " + state.actions.length) : "Record";
    }
    // Always refresh the Record panel — record() calls updateButton() per action,
    // so this is what drives the live count / list while recording.
    if (typeof updatePanel === "function") updatePanel();
  }

  async function start() {
    window.__keyPdfLoadedFileName = null; // a fresh capture is not "from a file"
    state.recording = true;
    state.startedAt = now();
    state.lastAt = 0;
    state.actions = [];
    state.sequence = 0;
    state.lastPointerMoveAt = 0;
    record("recording:start", { document: await currentDocumentInfo() });
    updateButton();
  }

  async function stop(options) {
    if (!state.recording) return null;
    record("recording:stop", {});
    flushPendingScroll();
    state.recording = false;
    var documentInfo = await currentDocumentInfo();
    var recording = buildRecording(documentInfo);
    window.__keyPdfLastActionRecording = recording;
    if (!options || options.download !== false) downloadJson(recording);
    updateButton();
    return recording;
  }

  function toggle() {
    if (state.recording) stop();
    else start();
  }

  function onPointerLike(event) {
    if (!state.recording || shouldIgnoreTarget(event.target)) return;
    if (event.type === "pointermove") {
      if (!event.buttons) return;
      var t = now();
      if (t - state.lastPointerMoveAt < 80) return;
      state.lastPointerMoveAt = t;
    }
    record(event.type, {
      target: targetInfo(event.target, event),
      button: event.button,
      buttons: event.buttons,
      pointerType: event.pointerType || "",
      altKey: !!event.altKey,
      ctrlKey: !!event.ctrlKey,
      shiftKey: !!event.shiftKey,
      metaKey: !!event.metaKey
    });
  }

  function onKey(event) {
    if (!state.recording || shouldIgnoreTarget(event.target)) return;
    record(event.type, {
      target: targetInfo(event.target),
      key: event.key,
      code: event.code,
      altKey: !!event.altKey,
      ctrlKey: !!event.ctrlKey,
      shiftKey: !!event.shiftKey,
      metaKey: !!event.metaKey
    });
  }

  function onInput(event) {
    if (!state.recording || shouldIgnoreTarget(event.target) || isPrivateInput(event.target)) return;
    var target = event.target;
    var payload = {
      target: targetInfo(target),
      inputType: event.inputType || "",
      value: "value" in target ? String(target.value || "") : undefined,
      textContent: target.isContentEditable ? String(target.textContent || "") : undefined,
      checked: typeof target.checked === "boolean" ? target.checked : undefined
    };
    if (target.files && target.files.length) {
      payload.files = Array.prototype.map.call(target.files, function (file) {
        return { name: file.name, size: file.size, type: file.type, lastModified: file.lastModified };
      });
    }
    record(event.type, payload);
  }

  function flushPendingScroll() {
    if (!state.pendingScroll) return;
    record("scroll", state.pendingScroll);
    state.pendingScroll = null;
  }

  function onScroll(event) {
    if (!state.recording) return;
    var target = event.target === document ? document.scrollingElement || document.documentElement : event.target;
    if (shouldIgnoreTarget(target)) return;
    state.pendingScroll = {
      target: targetInfo(target),
      scrollX: target === document.scrollingElement || target === document.documentElement ? window.scrollX : target.scrollLeft,
      scrollY: target === document.scrollingElement || target === document.documentElement ? window.scrollY : target.scrollTop
    };
    clearTimeout(state.flushScrollTimer);
    state.flushScrollTimer = setTimeout(flushPendingScroll, 200);
  }

  function resolveTarget(action) {
    var selector = action && action.target && action.target.selector;
    if (!selector) return null;
    try { return document.querySelector(selector); } catch (_) { return null; }
  }

  function wait(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // Selectors are captured against the LIVE DOM, so they embed transient state
  // classes (e.g. json-edit-textbox-active, selected, focus) that aren't present
  // yet at replay time — the box isn't active until the replayed click activates
  // it. Drop those so the structural selector still matches.
  function relaxSelector(sel) {
    return String(sel || "").replace(/\.[A-Za-z0-9_-]*(?:active|selected|focus|hover|dragging|editing)[A-Za-z0-9_-]*/g, "");
  }

  // Resolve an action's target, tolerating (a) transient state classes and (b)
  // DOM that is still being built (edit mode materialises its textbox layer
  // asynchronously after the click that enters it). Polls briefly before giving
  // up so a recorded delay that is shorter than the real build time doesn't drop
  // the action.
  async function resolveTargetResilient(action, maxWaitMs) {
    var sel = action && action.target && action.target.selector;
    var relaxed = sel ? relaxSelector(sel) : "";
    var x = action && action.target && action.target.clientX;
    var y = action && action.target && action.target.clientY;
    var deadline = now() + (maxWaitMs || 0);
    for (;;) {
      var el = null;
      if (sel) { try { el = document.querySelector(sel); } catch (_) {} }
      if (!el && relaxed && relaxed !== sel) { try { el = document.querySelector(relaxed); } catch (_) {} }
      if (!el && Number.isFinite(x) && Number.isFinite(y)) el = document.elementFromPoint(x, y);
      if (el) return el;
      if (now() >= deadline) return null;
      await wait(100);
    }
  }

  function isEditable(node) {
    return !!(node && (node.isContentEditable ||
      (node.closest && node.closest('[contenteditable="true"], .json-edit-textbox'))));
  }

  // Put a collapsed caret at the recorded click point inside a contenteditable,
  // so a following character insertion lands exactly where the user typed.
  function placeCaretAtPoint(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    var range = null;
    if (document.caretRangeFromPoint) range = document.caretRangeFromPoint(x, y);
    else if (document.caretPositionFromPoint) {
      var p = document.caretPositionFromPoint(x, y);
      if (p) { range = document.createRange(); range.setStart(p.offsetNode, p.offset); }
    }
    if (!range) return false;
    range.collapse(true);
    var sel = window.getSelection();
    if (!sel) return false;
    sel.removeAllRanges(); sel.addRange(range);
    return true;
  }

  // Place the caret inside a clicked element (its first text node). Preferred
  // over placeCaretAtPoint for replay because it is robust to a different
  // viewport / zoom than the recording — the recorded pixel coords would land the
  // caret in the wrong place, but the resolved element (e.g. the exact span the
  // user clicked) is correct regardless of layout.
  function placeCaretInElement(el, atEnd) {
    if (!el) return false;
    var textNode = null;
    if (el.nodeType === 3) textNode = el;
    else {
      var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
      textNode = walker.nextNode();
    }
    var range = document.createRange();
    if (textNode) {
      var off = atEnd ? (textNode.nodeValue || "").length : 0;
      range.setStart(textNode, off);
    } else {
      range.selectNodeContents(el); range.collapse(!atEnd);
    }
    range.collapse(true);
    var sel = window.getSelection();
    if (!sel) return false;
    sel.removeAllRanges(); sel.addRange(range);
    return true;
  }

  function selectionInside(node) {
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount || !node) return false;
    var a = sel.anchorNode;
    return !!(a && node.contains(a));
  }

  async function replayActions(recordingOrActions, options) {
    var actions = Array.isArray(recordingOrActions) ? recordingOrActions : recordingOrActions && recordingOrActions.actions;
    if (!Array.isArray(actions)) throw new Error("No action array supplied");
    options = options || {};
    var speed = Number(options.speed || 1);
    for (var i = 0; i < actions.length; i++) {
      var action = actions[i];
      if (/^recording:/.test(action.type)) continue;
      var delay = Math.min(Number(action.dt) || 0, Number(options.maxDelayMs || 1200));
      if (delay > 0 && options.noDelay !== true) await wait(delay / Math.max(0.05, speed));
      // Wait longer for the FIRST resolution of an edit-layer target: entering
      // edit mode rebuilds the DOM asynchronously and can take a second or two.
      var isEditLayer = action.target && /json-edit|json-page/.test(String(action.target.selector || ""));
      var target = await resolveTargetResilient(action, isEditLayer ? 5000 : 400);
      if (!target) continue;
      var cx = action.target && action.target.clientX;
      var cy = action.target && action.target.clientY;
      if (/^(pointerdown|pointermove|pointerup)$/.test(action.type)) {
        var mouseName = action.type.replace(/^pointer/, "mouse");
        var evOpts = {
          bubbles: true, cancelable: true, clientX: cx || 0, clientY: cy || 0,
          button: Number(action.button) || 0, buttons: Number(action.buttons) || 0,
          altKey: !!action.altKey, ctrlKey: !!action.ctrlKey, shiftKey: !!action.shiftKey, metaKey: !!action.metaKey
        };
        if (typeof PointerEvent === "function") {
          target.dispatchEvent(new PointerEvent(action.type, Object.assign({ pointerType: action.pointerType || "mouse" }, evOpts)));
        }
        // Also fire the compatibility mouse event. dispatchEvent of a PointerEvent
        // does NOT auto-generate the mouse event (browsers only do that for real
        // input), and much of the app — e.g. textbox activation — binds mousedown,
        // so without this the replayed click enters edit mode but never selects a
        // box, and the following keystroke has nowhere to type.
        target.dispatchEvent(new MouseEvent(mouseName, evOpts));
      } else if (/^(click|dblclick)$/.test(action.type)) {
        target.dispatchEvent(new MouseEvent(action.type, {
          bubbles: true, cancelable: true, clientX: cx || 0, clientY: cy || 0,
          button: Number(action.button) || 0, buttons: Number(action.buttons) || 0,
          altKey: !!action.altKey, ctrlKey: !!action.ctrlKey, shiftKey: !!action.shiftKey, metaKey: !!action.metaKey
        }));
      }
      // After a click that lands inside the editable text layer, reproduce the
      // caret at the click point so a following keystroke inserts in the right
      // place (the editor places its own caret from real clicks, but a synthetic
      // MouseEvent doesn't, so we set the selection explicitly).
      if (/^(pointerup|click)$/.test(action.type) && isEditable(target)) {
        // Prefer the resolved element (viewport-independent) over pixel coords.
        if (!placeCaretInElement(target)) placeCaretAtPoint(cx, cy);
      }
      if (action.type === "input" || action.type === "change") {
        // For a real editable, the character insertion is handled by the keydown
        // branch below via execCommand (which fires the native beforeinput/input
        // the JSON editor listens to). Setting textContent on the box here would
        // FLATTEN its positioned spans, so only touch form fields.
        if (isEditable(target)) continue;
        if (typeof action.value === "string" && "value" in target) target.value = action.value;
        if (typeof action.checked === "boolean" && "checked" in target) target.checked = action.checked;
        target.dispatchEvent(new Event(action.type, { bubbles: true, cancelable: true }));
      } else if (action.type === "keydown") {
        var key = action.key || "";
        var printable = key.length === 1 && !action.ctrlKey && !action.metaKey && !action.altKey;
        var editable = isEditable(target) || isEditable(document.activeElement);
        if (printable && editable) {
          // Actually insert the character the way real typing does. execCommand
          // fires native beforeinput -> DOM change -> input, driving the editor's
          // reflow/model update — a bare synthetic keydown inserts nothing.
          var host = isEditable(target) ? target : document.activeElement;
          if (host && host.focus) host.focus();
          if (!selectionInside(host) && !placeCaretInElement(target)) placeCaretAtPoint(cx, cy);
          var ok = false;
          try { ok = document.execCommand("insertText", false, key); } catch (_) {}
          if (!ok) {
            // Fallback: insert at the caret manually + fire input.
            try {
              var s = window.getSelection();
              if (s && s.rangeCount) {
                var r = s.getRangeAt(0); r.deleteContents();
                r.insertNode(document.createTextNode(key)); r.collapse(false);
                s.removeAllRanges(); s.addRange(r);
                host.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: key }));
              }
            } catch (__) {}
          }
        } else {
          // Non-printable (Backspace, Enter, arrows…): dispatch the key so the
          // editor's keydown handlers run.
          target.dispatchEvent(new KeyboardEvent("keydown", {
            bubbles: true, cancelable: true, key: key, code: action.code || "",
            altKey: !!action.altKey, ctrlKey: !!action.ctrlKey, shiftKey: !!action.shiftKey, metaKey: !!action.metaKey
          }));
        }
      } else if (action.type === "keyup") {
        // Typing insertion already happened on keydown; still emit keyup for any
        // handlers that watch it (harmless for the editable path).
        target.dispatchEvent(new KeyboardEvent("keyup", {
          bubbles: true, cancelable: true, key: action.key || "", code: action.code || "",
          altKey: !!action.altKey, ctrlKey: !!action.ctrlKey, shiftKey: !!action.shiftKey, metaKey: !!action.metaKey
        }));
      } else if (action.type === "scroll") {
        if (target === document.documentElement || target === document.body) window.scrollTo(action.scrollX || 0, action.scrollY || 0);
        else { target.scrollLeft = action.scrollX || 0; target.scrollTop = action.scrollY || 0; }
      }
    }
  }

  function installButton() {
    var btn = document.getElementById(RECORDER_BUTTON_ID);
    if (!btn) return;
    btn.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      toggle();
    });
    updateButton();
  }

  // Download the most recent finished recording (or, if still recording, a
  // snapshot of what has been captured so far). Explicit, user-driven Save — the
  // Record tab does NOT auto-download on Stop.
  function download() {
    var rec = state.recording
      ? buildRecording(null)
      : window.__keyPdfLastActionRecording;
    if (!rec || !(rec.actions && rec.actions.length)) return false;
    downloadJson(rec);
    return true;
  }

  // The Record side-tab: a first-class Record / Stop / Save / Replay / Clear
  // panel wired to the same engine as the debug button, so recording is a
  // normal user feature (capture a workflow, save it as JSON, replay it later).
  var panelPollTimer = 0;
  function panelEl(id) { return document.getElementById(id); }
  function updatePanel() {
    var toggleBtn = panelEl("recToggleBtn");
    var saveBtn = panelEl("recSaveBtn");
    var replayBtn = panelEl("recReplayBtn");
    var clearBtn = panelEl("recClearBtn");
    var status = panelEl("recStatus");
    var list = panelEl("recActionList");
    if (!toggleBtn) return;
    var count = state.actions.length;
    var hasSaved = !!(window.__keyPdfLastActionRecording &&
      window.__keyPdfLastActionRecording.actions &&
      window.__keyPdfLastActionRecording.actions.length);
    var toggleLabel = toggleBtn.querySelector("span");
    if (toggleLabel) toggleLabel.textContent = state.recording ? ("Stop (" + count + ")") : "Record";
    else toggleBtn.textContent = state.recording ? ("Stop (" + count + ")") : "Record";
    toggleBtn.classList.toggle("active", state.recording);
    toggleBtn.classList.toggle("recording", state.recording);
    var loadBtn = panelEl("recLoadBtn");
    if (saveBtn) saveBtn.disabled = !(state.recording ? count : hasSaved);
    if (replayBtn) replayBtn.disabled = state.recording || !hasSaved;
    if (clearBtn) clearBtn.disabled = state.recording || !hasSaved;
    if (loadBtn) loadBtn.disabled = state.recording;
    if (status) {
      if (state.recording) {
        status.innerHTML = "Recording… <b>" + count + "</b> action" + (count === 1 ? "" : "s") +
          " captured. Interact with your document, then press <b>Stop</b>.";
      } else if (hasSaved) {
        var n = window.__keyPdfLastActionRecording.actions.length;
        var from = window.__keyPdfLoadedFileName
          ? (" from <b>" + String(window.__keyPdfLoadedFileName).replace(/[<>&]/g, "") + "</b>")
          : "";
        status.innerHTML = "<b>" + n + "</b> action" + (n === 1 ? "" : "s") + " ready" + from +
          ". <b>Replay</b> to run it on this document, or <b>Save</b> to download the JSON.";
      } else {
        status.innerHTML = "Press <b>Record</b> and interact with your document (clicks, typing, edits " +
          "are captured), then <b>Save</b> the JSON — or <b>Load</b> a saved recording and <b>Replay</b> it.";
      }
    }
    if (list) {
      var actions = state.recording ? state.actions
        : (window.__keyPdfLastActionRecording && window.__keyPdfLastActionRecording.actions) || [];
      var tail = actions.slice(-40);
      list.innerHTML = "";
      tail.forEach(function (a) {
        var row = document.createElement("div");
        row.className = "side-list-item";
        row.style.cssText = "font-size:11px;padding:3px 8px;display:flex;justify-content:space-between;gap:8px;";
        var what = document.createElement("span");
        var lbl = a.target && (a.target.text || a.target.tag || a.target.selector) || "";
        if (lbl.length > 22) lbl = lbl.slice(0, 21) + "…";
        what.textContent = a.type + (lbl ? " · " + lbl : "");
        what.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
        var when = document.createElement("span");
        when.textContent = (a.t != null ? a.t : "") + "ms";
        when.style.cssText = "opacity:.5;flex:none;";
        row.appendChild(what); row.appendChild(when);
        list.appendChild(row);
      });
    }
  }
  function installPanel() {
    var toggleBtn = panelEl("recToggleBtn");
    if (!toggleBtn || toggleBtn.dataset.recBound === "1") return;
    toggleBtn.dataset.recBound = "1";
    toggleBtn.addEventListener("click", function () {
      if (state.recording) { stop({ download: false }).then(updatePanel); }
      else { start().then(updatePanel); }
      updatePanel();
    });
    var saveBtn = panelEl("recSaveBtn");
    if (saveBtn) saveBtn.addEventListener("click", function () { download(); });
    var replayBtn = panelEl("recReplayBtn");
    if (replayBtn) replayBtn.addEventListener("click", function () {
      if (window.__keyPdfLastActionRecording) replayActions(window.__keyPdfLastActionRecording);
    });
    var clearBtn = panelEl("recClearBtn");
    if (clearBtn) clearBtn.addEventListener("click", function () {
      window.__keyPdfLastActionRecording = null;
      window.__keyPdfLoadedFileName = null;
      updatePanel();
    });
    // Load a saved recording JSON from disk so it can be replayed. Accepts either
    // a full recording object ({schema, actions:[…]}) or a bare actions array.
    var loadBtn = panelEl("recLoadBtn");
    var loadInput = panelEl("recLoadInput");
    if (loadBtn && loadInput) {
      loadBtn.addEventListener("click", function () { if (!state.recording) loadInput.click(); });
      loadInput.addEventListener("change", function () {
        var file = loadInput.files && loadInput.files[0];
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
          try {
            var parsed = JSON.parse(String(reader.result || ""));
            var actions = Array.isArray(parsed) ? parsed : (parsed && parsed.actions);
            if (!Array.isArray(actions) || !actions.length) throw new Error("no actions in file");
            window.__keyPdfLastActionRecording = Array.isArray(parsed)
              ? { schema: "keypdf-action-recording/v1", actions: actions }
              : parsed;
            window.__keyPdfLoadedFileName = file.name;
            updatePanel();
          } catch (e) {
            window.alert("Could not load recording: " + (e && e.message ? e.message : "invalid JSON"));
          }
          loadInput.value = ""; // let the same file be chosen again
        };
        reader.onerror = function () { window.alert("Could not read the file."); loadInput.value = ""; };
        reader.readAsText(file);
      });
    }
    // Live count/status while recording (the engine only updates on start/stop).
    if (!panelPollTimer) panelPollTimer = setInterval(function () {
      if (document.querySelector('.cat-pane[data-cat="record"].active')) updatePanel();
    }, 500);
    updatePanel();
  }

  ["pointerdown", "pointermove", "pointerup", "click", "dblclick"].forEach(function (type) {
    document.addEventListener(type, onPointerLike, true);
  });
  ["keydown", "keyup"].forEach(function (type) {
    document.addEventListener(type, onKey, true);
  });
  ["input", "change"].forEach(function (type) {
    document.addEventListener(type, onInput, true);
  });
  document.addEventListener("scroll", onScroll, true);

  window.__keyPdfActionRecorder = {
    start: start,
    stop: stop,
    toggle: toggle,
    download: download,
    buildRecording: buildRecording,
    get actions() { return state.actions.slice(); },
    get recording() { return state.recording; }
  };
  window.__keyPdfReplayActions = replayActions;

  function installUi() { installButton(); installPanel(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", installUi);
  else installUi();
})();
