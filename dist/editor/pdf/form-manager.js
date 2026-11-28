// ============================================================================
// Form Field Manager for Interactive PDF Forms
// Supports checkboxes, text inputs, radio buttons, and dropdowns
// ============================================================================

/**
 * Manages all form fields for a PDF document
 */
class FormFieldManager {
  constructor() {
    // Store form fields by page: Map<pageIndex, FormField[]>
    this.fieldsByPage = new Map();

    // HTML overlay for interactive form elements
    this.formOverlay = null;

    // Currently selected field
    this.selectedField = null;
    this.selectedFieldWrapper = null;

    // Current tool mode
    this.currentTool = null; // 'checkbox', 'text', 'radio', 'dropdown'

    // Page info
    this.currentPageIndex = 0;
    this.pageHeight = 792;
    this.scale = 1;

    // Radio button group counter
    this.radioGroupCounter = 0;

    // Container reference
    this.container = null;
    this._activeEditor = null;
    this._activeDropdown = null;
  }

  /**
   * Initialize form layer for a page
   */
  initializeForPage(pageIndex, pageHeight, scale, container, offsetY = 0) {
    this.currentPageIndex = pageIndex;
    this.pageHeight = pageHeight;
    this.offsetY = offsetY;
    this.scale = scale;
    this.container = container;

    // Create or reattach the form overlay for the active page container.
    if (!this.formOverlay) {
      this.formOverlay = document.createElement('div');
      this.formOverlay.className = 'form-field-overlay';
      this.formOverlay.style.position = 'absolute';
      this.formOverlay.style.top = '0';
      this.formOverlay.style.left = '0';
      this.formOverlay.style.width = '100%';
      this.formOverlay.style.height = '100%';
      // Keep form widgets above the text-selection layer (z=25) so fields
      // remain interactive in regular viewer mode.
      this.formOverlay.style.zIndex = '35';
      // The CONTAINER must not capture pointer events — each field wrapper sets
      // its own pointer-events:auto (see createFieldWrapper). When it was 'auto'
      // an empty overlay (a page with no form fields) still covered the page at
      // z=35 and swallowed every pointerdown, so text selection / the highlight
      // tool stopped working the moment the annotation system initialized (i.e.
      // right after the first highlight). 'none' lets clicks fall through to the
      // text layer while real field wrappers stay interactive.
      this.formOverlay.style.pointerEvents = 'none';
    }
    if (this.formOverlay.parentElement !== container) {
      container.appendChild(this.formOverlay);
    }

    // Render form fields for this page
    this.renderFormFields();
  }

  /**
   * Get all form fields for a specific page
   */
  getFields(pageIndex) {
    return this.fieldsByPage.get(pageIndex) || [];
  }

  /**
   * Get all form fields across all pages
   */
  getAllFields() {
    const allFields = [];
    for (const fields of this.fieldsByPage.values()) {
      allFields.push(...fields);
    }
    return allFields;
  }

  /**
   * Add a new form field
   */
  addField(field) {
    const pageIndex = field.page || this.currentPageIndex;

    if (!this.fieldsByPage.has(pageIndex)) {
      this.fieldsByPage.set(pageIndex, []);
    }

    this.fieldsByPage.get(pageIndex).push(field);

    if (pageIndex === this.currentPageIndex) {
      this.renderFormFields();
    }

    // A user-created field is an unsaved change — reveal the Save button (the
    // toolbar only shows it in edit/redact mode or when this flag is set). Import
    // uses fieldsByPage.set() directly, so it doesn't trip this.
    if (typeof window !== 'undefined') {
      window.__pdfHasUnsavedStructuralChanges = true;
      if (typeof window.__pdfSyncEditModeButtons === 'function') {
        try { window.__pdfSyncEditModeButtons(); } catch (_) {}
      }
    }

    return field.id;
  }

  /**
   * Remove a form field by ID
   */
  removeField(fieldId) {
    for (const [pageIndex, fields] of this.fieldsByPage.entries()) {
      const index = fields.findIndex(f => f.id === fieldId);
      if (index !== -1) {
        fields.splice(index, 1);
        if (pageIndex === this.currentPageIndex) {
          this.renderFormFields();
        }
        return true;
      }
    }
    return false;
  }

  /**
   * Update an existing form field
   */
  updateField(fieldId, updates) {
    for (const fields of this.fieldsByPage.values()) {
      const field = fields.find(f => f.id === fieldId);
      if (field) {
        Object.assign(field, updates);
        this.renderFormFields();
        return true;
      }
    }
    return false;
  }

  /**
   * Create a checkbox field
   */
  createCheckbox(rect) {
    const field = {
      id: this.generateId(),
      type: 'checkbox',
      page: this.currentPageIndex,
      rect: rect,
      fieldName: `Checkbox_${Date.now()}`,
      value: false,
      exportValue: 'Yes',
      readOnly: false,
      required: false,
      created: new Date(),
      modified: new Date()
    };

    this.addField(field);
    return field.id;
  }

  /**
   * Create a text field
   */
  createTextField(rect, multiline = false) {
    const field = {
      id: this.generateId(),
      type: 'text',
      page: this.currentPageIndex,
      rect: rect,
      fieldName: `TextField_${Date.now()}`,
      value: '',
      multiline: multiline,
      maxLength: null,
      comb: false,
      readOnly: false,
      required: false,
      created: new Date(),
      modified: new Date()
    };

    this.addField(field);
    return field.id;
  }

  /**
   * Create a radio button
   */
  createRadioButton(rect, groupName = null) {
    if (!groupName) {
      groupName = `RadioGroup_${this.radioGroupCounter++}`;
    }

    const field = {
      id: this.generateId(),
      type: 'radio',
      page: this.currentPageIndex,
      rect: rect,
      fieldName: `RadioButton_${Date.now()}`,
      group: groupName,
      exportValue: `Option_${Date.now()}`,
      value: false,
      readOnly: false,
      required: false,
      created: new Date(),
      modified: new Date()
    };

    this.addField(field);
    return field.id;
  }

  /**
   * Create a dropdown field
   */
  createDropdown(rect, options = []) {
    const field = {
      id: this.generateId(),
      type: 'dropdown',
      page: this.currentPageIndex,
      rect: rect,
      fieldName: `Dropdown_${Date.now()}`,
      options: options.length > 0 ? options : [
        { display: 'Option 1', value: 'opt1' },
        { display: 'Option 2', value: 'opt2' },
        { display: 'Option 3', value: 'opt3' }
      ],
      value: null,
      readOnly: false,
      required: false,
      created: new Date(),
      modified: new Date()
    };

    this.addField(field);
    return field.id;
  }

  /**
   * Create a pushbutton field
   */
  createButton(rect, label = 'Button', action = null) {
    const field = {
      id: this.generateId(),
      type: 'button',
      page: this.currentPageIndex,
      rect: rect,
      fieldName: `Button_${Date.now()}`,
      qualifiedName: '',
      label: label,
      action,
      readOnly: false,
      required: false,
      created: new Date(),
      modified: new Date()
    };

    this.addField(field);
    return field.id;
  }

  /**
   * Replace imported fields for a page while preserving user-created ones.
   */
  setImportedFields(pageIndex, importedFields) {
    const existing = this.getFields(pageIndex).filter(field => !field.imported);
    this.fieldsByPage.set(pageIndex, existing.concat(importedFields || []));
    if (pageIndex === this.currentPageIndex) {
      this.renderFormFields();
    }
  }

  /**
   * Render all form fields as HTML overlays
   */
  renderFormFields() {
    if (!this.formOverlay) return;

    // Clear existing fields. Invalidate cached element refs so the JS
    // sandbox falls back to a re-render until the new ones are wired.
    this.formOverlay.innerHTML = '';
    for (const list of this.fieldsByPage.values()) {
      for (const f of list) { f.__renderedWrapper = null; f.__renderedEl = null; }
    }

    const fields = this.getFields(this.currentPageIndex);

    for (const field of fields) {
      const element = this.createFieldElement(field);
      if (element) {
        this.formOverlay.appendChild(element);
      }
    }
  }

  /**
   * Create HTML element for a form field
   */
  createFieldElement(field) {
    let element;

    switch (field.type) {
      case 'checkbox':
        element = this.createCheckboxElement(field);
        break;
      case 'text':
        element = this.createTextElement(field);
        break;
      case 'radio':
        element = this.createRadioElement(field);
        break;
      case 'dropdown':
        element = this.createDropdownElement(field);
        break;
      case 'button':
        element = this.createButtonElement(field);
        break;
      default:
        return null;
    }

    // Wrap field in a resizable container
    const wrapper = document.createElement('div');
    wrapper.className = 'pdf-form-field-wrapper';
    wrapper.dataset.fieldId = field.id;
    wrapper.dataset.fieldType = String(field.type || '');
    wrapper.dataset.fieldName = String(field.fieldName || '');
    wrapper.dataset.qualifiedName = String(field.qualifiedName || field.fieldName || '');
    wrapper.dataset.mappingName = String(field.mappingName || '');
    wrapper.dataset.annotationRef = String(field.sourceRef || '');
    wrapper.dataset.fieldRef = String(field.fieldRef || '');
    wrapper.style.position = 'absolute';
    wrapper.style.boxSizing = 'border-box';
    wrapper.style.pointerEvents = 'auto';
    wrapper.style.zIndex = '1';
    wrapper.style.background = 'transparent';
    wrapper.style.border = field.type === 'text' && field.borderWidth !== 0 ? '1px solid rgba(0, 0, 0, 0.85)' : 'none';

    // Position wrapper
    this.positionElement(wrapper, field.rect);

    // Style the input element to fill the wrapper
    element.style.position = 'absolute';
    element.style.width = '100%';
    element.style.height = '100%';
    element.style.left = '0';
    element.style.top = '0';
    element.style.boxSizing = 'border-box';
    element.dataset.fieldId = field.id;
    element.style.pointerEvents = 'auto';
    // Prevent page-level text-selection/pan handlers from hijacking clicks
    // intended for interactive form controls in viewer mode.
    const stopForFormControl = (ev) => {
      ev.stopPropagation();
    };
    element.addEventListener('pointerdown', stopForFormControl, true);
    element.addEventListener('mousedown', stopForFormControl, true);

    if (field.readOnly) {
      element.dataset.readonly = 'true';
      element.style.cursor = 'default';
      element.style.opacity = '0.92';
    }
    if (field.hidden) {
      wrapper.style.display = 'none';
    }

    wrapper.appendChild(element);
    // Cache element refs so the JS sandbox can update a single field without
    // a full re-render. Cleared whenever renderFormFields() rebuilds the layer.
    field.__renderedWrapper = wrapper;
    field.__renderedEl = element;

    // Wire PDF /AA JavaScript actions if present.
    if (field.__actions) {
      const dispatch = (trigger, extra) => {
        const sb = (typeof window !== 'undefined') ? window.__pdfJsSandbox : null;
        if (sb && typeof sb.dispatchFieldAction === 'function') {
          sb.dispatchFieldAction(field, trigger, extra);
        }
      };
      // Mouse / focus events
      wrapper.addEventListener('focusin', () => dispatch('Fo'));
      wrapper.addEventListener('focusout', () => dispatch('Bl'));
      wrapper.addEventListener('mousedown', () => dispatch('D'));
      wrapper.addEventListener('mouseup', () => { dispatch('U'); dispatch('A'); });
      wrapper.addEventListener('pointerenter', () => dispatch('E'));
      wrapper.addEventListener('pointerleave', () => dispatch('X'));
      // Keystroke / change for text + dropdown fields
      if (field.type === 'text' || field.type === 'dropdown') {
        wrapper.addEventListener('keydown', (e) => {
          dispatch('K', { change: e.key && e.key.length === 1 ? e.key : '', selStart: -1, selEnd: -1, willCommit: false });
        });
        wrapper.addEventListener('keyup', () => dispatch('V'));
      }
    }

    const setOutline = (on) => {
      if (typeof window !== 'undefined' && window.__pdfFormEditMode) {
        wrapper.style.outline = 'none';
        return;
      }
      wrapper.style.outline = 'none';
      if (field.type === 'text') {
        wrapper.style.border = field.borderWidth === 0 ? 'none' : (on ? '1px solid #f59e0b' : '1px solid rgba(0, 0, 0, 0.85)');
      } else {
        wrapper.style.border = 'none';
      }
    };
    wrapper.addEventListener('pointerenter', () => setOutline(true));
    wrapper.addEventListener('pointerleave', () => setOutline(false));
    wrapper.addEventListener('focusin', () => setOutline(true));
    wrapper.addEventListener('focusout', () => setOutline(false));

    // Add resize handles when in edit mode
    if (typeof window !== 'undefined' && window.__pdfFormEditMode) {
      this.addResizeHandles(wrapper, field);
    }

    // Add click handler to select field
    wrapper.addEventListener('mousedown', (e) => {
      if (e.target === wrapper || e.target.classList.contains('resize-handle')) {
        e.stopPropagation();
        this.selectField(field, wrapper);
      }
    });
    if (field.type === 'text') {
      wrapper.addEventListener('pointerup', (e) => {
        if (field.readOnly) return;
        if (typeof window !== 'undefined' && window.__pdfFormEditMode) return;
        if (e.target && e.target.classList && e.target.classList.contains('resize-handle')) return;
        e.preventDefault();
        e.stopPropagation();
        this.openTextEditor(field, wrapper, element);
      });
    }

    return wrapper;
  }

  applyBaseWidgetStyle(element, field) {
    element.classList.add('pdf-form-widget');
    element.style.display = 'flex';
    element.style.alignItems = 'center';
    element.style.justifyContent = 'flex-start';
    const fontMap = {
      Helv: '"Helvetica Neue", Arial, sans-serif',
      Helvetica: '"Helvetica Neue", Arial, sans-serif',
      Arial: 'Arial, sans-serif',
      Cour: '"Courier New", Courier, monospace',
      Courier: '"Courier New", Courier, monospace',
      CourierNew: '"Courier New", Courier, monospace',
      Times: '"Times New Roman", Times, serif',
      TiRo: '"Times New Roman", Times, serif',
      Symbol: 'Symbol',
      ZaDb: 'ZapfDingbats',
      ZapfDingbats: 'ZapfDingbats',
    };
    const daFont = field && field.daFontName;
    element.style.fontFamily = (daFont && fontMap[daFont]) || (daFont ? `"${daFont}", monospace` : '"Helvetica Neue", Arial, sans-serif');
    const daSize = field && field.daFontSize;
    const fieldHeight = this.getFieldHeight(field);
    const denseTextWidget = this.isDenseTextWidget(field);
    // /DA size of 0 means auto-size to box height
    let pxSize = 12;
    if (typeof daSize === 'number' && daSize > 0) pxSize = daSize;
    else if ((daSize === 0 || denseTextWidget) && fieldHeight > 0) {
      pxSize = denseTextWidget ? Math.max(1, fieldHeight * 0.95) : Math.max(4, fieldHeight * 0.75);
    } else if (field && field.borderWidth === 0 && fieldHeight > 0 && fieldHeight <= 10) {
      pxSize = Math.max(1, fieldHeight * 0.8);
    }
    element.style.fontSize = pxSize + 'px';
    element.style.lineHeight = denseTextWidget && fieldHeight > 0 ? fieldHeight + 'px' : '1';
    // Per-field colours win; otherwise a theme-appropriate neutral default so a
    // newly-created field doesn't sit as a fixed off-white box on a dark theme.
    const dark = typeof document !== 'undefined' && document.documentElement.classList.contains('theme-dark');
    const explicitFill = field && field.fillColor;
    const explicitText = field && (field.textColor || field.daColor);
    const noBorder = field && field.borderWidth === 0;
    element.style.color = explicitText || (dark ? '#e8eaed' : '#111');
    element.style.background = explicitFill || (noBorder ? 'transparent' : (dark ? '#2a2d31' : '#ffffff'));
    element.style.border = noBorder ? 'none' : (dark ? '0.5px solid #5f6368' : '0.5px solid #d8d8d8');
    element.style.borderRadius = '1px';
    element.style.padding = denseTextWidget ? '0' : '0 2px';
    element.style.overflow = 'hidden';
    element.style.whiteSpace = 'nowrap';
    element.style.textOverflow = denseTextWidget ? 'clip' : 'ellipsis';
    element.style.userSelect = 'none';
    element.style.cursor = field.readOnly ? 'default' : 'text';
  }

  getFieldHeight(field) {
    if (!field || !Array.isArray(field.rect) || field.rect.length < 4) return 0;
    return Math.abs((Number(field.rect[3]) || 0) - (Number(field.rect[1]) || 0)) * (this.scale || 1);
  }

  isDenseTextWidget(field) {
    if (!field || field.type !== 'text') return false;
    const h = this.getFieldHeight(field);
    if (!(h > 0 && h <= 4)) return false;
    const name = String(field.qualifiedName || field.fieldName || '');
    return /^field_\d+$/.test(name);
  }

  closeTransientUi() {
    if (this._activeEditor) {
      if (this._activeEditor.el && this._activeEditor.el.parentNode) {
        this._activeEditor.el.parentNode.removeChild(this._activeEditor.el);
      }
      // Reveal the display widget again (it was hidden while its editor was open
      // to avoid the value rendering twice — div text under a transparent input).
      if (this._activeEditor.displayEl) this._activeEditor.displayEl.style.visibility = '';
    }
    this._activeEditor = null;
    if (this._activeDropdown && this._activeDropdown.menu && this._activeDropdown.menu.parentNode) {
      this._activeDropdown.menu.parentNode.removeChild(this._activeDropdown.menu);
    }
    if (this._activeDropdown && typeof this._activeDropdown.cleanup === 'function') {
      this._activeDropdown.cleanup();
    }
    this._activeDropdown = null;
  }

  openTextEditor(field, wrapper, displayEl) {
    if (!wrapper || field.readOnly) return;
    if (typeof window !== 'undefined' && window.__pdfFormEditMode) return;
    this.closeTransientUi();
    const editor = document.createElement(field.multiline ? 'textarea' : 'input');
    editor.value = field.value || '';
    editor.style.position = 'absolute';
    editor.style.left = '0';
    editor.style.top = '0';
    editor.style.width = '100%';
    editor.style.height = '100%';
    editor.style.boxSizing = 'border-box';
    editor.style.fontFamily = '"Helvetica Neue", Arial, sans-serif';
    editor.style.fontSize = '12px';
    editor.style.lineHeight = '1.2';
    editor.style.color = '#111';
    editor.style.background = 'transparent';
    editor.style.border = 'none';
    editor.style.outline = 'none';
    editor.style.padding = '0 2px';
    editor.style.resize = 'none';
    editor.style.overflow = 'hidden';
    editor.style.zIndex = '50';
    editor.spellcheck = false;
    if (!field.multiline) {
      editor.type = 'text';
    }
    if (Number.isFinite(field.maxLength) && field.maxLength > 0) {
      editor.maxLength = field.maxLength;
    }
    if (!field.multiline) {
      editor.style.whiteSpace = 'nowrap';
      if (field.comb) {
        editor.style.letterSpacing = '0.22em';
      }
    }

    const commit = () => {
      const next = editor.value || '';
      field.value = next;
      field.modified = new Date();
      if (displayEl && typeof displayEl.__pdfSync === 'function') {
        displayEl.__pdfSync();
      }
      this.closeTransientUi();
    };
    const cancel = () => {
      this.closeTransientUi();
    };
    const dispatchPdfAction = (trigger, extra) => {
      if (!field.__actions) return;
      const sb = (typeof window !== 'undefined') ? window.__pdfJsSandbox : null;
      if (sb && typeof sb.dispatchFieldAction === 'function') {
        sb.dispatchFieldAction(field, trigger, extra);
      }
    };
    editor.addEventListener('keydown', (e) => {
      if (e.key && e.key.length === 1) {
        dispatchPdfAction('K', { change: e.key, selStart: editor.selectionStart, selEnd: editor.selectionEnd, willCommit: false });
      }
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
        return;
      }
      if (!field.multiline && e.key === 'Enter') {
        e.preventDefault();
        commit();
      }
    });
    editor.addEventListener('input', () => {
      // Realtime sync while typing.
      field.value = editor.value || '';
      field.modified = new Date();
      if (displayEl && typeof displayEl.__pdfSync === 'function') {
        displayEl.__pdfSync();
      }
    });
    editor.addEventListener('blur', commit);
    editor.addEventListener('pointerdown', (e) => e.stopPropagation(), true);
    // Hide the underlying display widget so the typed value shows ONLY in the
    // input (the input is transparent and sits on top; __pdfSync keeps updating
    // the div behind it, which otherwise doubles the text).
    if (displayEl) displayEl.style.visibility = 'hidden';
    wrapper.appendChild(editor);
    this._activeEditor = { el: editor, field, displayEl };
    requestAnimationFrame(() => {
      if (!editor.isConnected) return;
      try {
        editor.focus({ preventScroll: true });
      } catch (_) {
        editor.focus();
      }
      editor.setSelectionRange(editor.value.length, editor.value.length);
    });
  }

  openDropdownMenu(field, wrapper, displayEl) {
    if (!wrapper || field.readOnly) return;
    if (typeof window !== 'undefined' && window.__pdfFormEditMode) return;
    this.closeTransientUi();
    const menu = document.createElement('div');
    menu.style.position = 'fixed';
    menu.style.minWidth = Math.max(120, Math.round(wrapper.getBoundingClientRect().width)) + 'px';
    menu.style.maxWidth = '320px';
    menu.style.maxHeight = '220px';
    menu.style.overflowY = 'auto';
    menu.style.background = '#fff';
    menu.style.border = '1px solid rgba(40,40,40,0.75)';
    menu.style.boxShadow = '0 10px 24px rgba(0,0,0,0.2)';
    menu.style.zIndex = '99999';
    menu.style.fontFamily = '"Helvetica Neue", Arial, sans-serif';
    menu.style.fontSize = '12px';
    const r = wrapper.getBoundingClientRect();
    menu.style.left = Math.round(r.left) + 'px';
    menu.style.top = Math.round(r.bottom + 2) + 'px';
    const opts = [];
    if (!field.required) opts.push({ display: ' ', value: '' });
    (field.options || []).forEach((o) => {
      opts.push({ display: o.display, value: o.value });
    });
    for (const opt of opts) {
      const item = document.createElement('div');
      item.textContent = String(opt.display ?? opt.value ?? '');
      item.style.padding = '4px 8px';
      item.style.cursor = 'pointer';
      if ((field.value || '') === (opt.value || '')) {
        item.style.background = 'rgba(37,99,235,0.12)';
      }
      item.addEventListener('mouseenter', () => { item.style.background = 'rgba(37,99,235,0.08)'; });
      item.addEventListener('mouseleave', () => {
        item.style.background = ((field.value || '') === (opt.value || '')) ? 'rgba(37,99,235,0.12)' : 'transparent';
      });
      item.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        field.value = opt.value || '';
        field.modified = new Date();
        if (displayEl && typeof displayEl.__pdfSync === 'function') {
          displayEl.__pdfSync();
        }
        this.closeTransientUi();
      });
      menu.appendChild(item);
    }
    const onGlobalDown = (ev) => {
      if (menu.contains(ev.target)) return;
      this.closeTransientUi();
    };
    document.addEventListener('pointerdown', onGlobalDown, true);
    document.body.appendChild(menu);
    this._activeDropdown = {
      menu,
      cleanup: () => document.removeEventListener('pointerdown', onGlobalDown, true)
    };
  }

  /**
   * Create checkbox element
   */
  createCheckboxElement(field) {
    const box = document.createElement('div');
    this.applyBaseWidgetStyle(box, field);
    box.style.justifyContent = 'center';
    box.style.cursor = field.readOnly ? 'default' : 'pointer';
    box.__pdfSync = () => {
      box.textContent = field.value ? '■' : '';
      box.style.fontSize = '11px';
    };
    box.__pdfSync();
    const onToggle = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (field.readOnly) return;
      if (typeof window !== 'undefined' && window.__pdfFormEditMode) return;
      field.value = !field.value;
      field.modified = new Date();
      box.__pdfSync();
    };
    box.addEventListener('pointerup', onToggle);
    return box;
  }

  /**
   * Create text input element
   */
  createTextElement(field) {
    const text = document.createElement('div');
    this.applyBaseWidgetStyle(text, field);
    const denseTextWidget = this.isDenseTextWidget(field);
    text.style.whiteSpace = field.multiline ? 'pre-wrap' : 'nowrap';
    text.style.alignItems = field.multiline ? 'flex-start' : 'center';
    text.style.cursor = field.readOnly ? 'default' : 'text';
    text.style.padding = field.comb || denseTextWidget ? '0' : '1px 3px';
    if (denseTextWidget) {
      text.style.fontFamily = 'Arial, sans-serif';
      text.style.letterSpacing = '0';
      text.style.textOverflow = 'clip';
      text.style.justifyContent = 'flex-start';
      text.style.display = 'block';
    }
    if (field.comb) {
      // Let the underlying PDF comb boxes remain visible; do not draw a
      // synthetic HTML field above them.
      text.style.pointerEvents = 'none';
      text.style.justifyContent = 'center';
      text.style.textAlign = 'center';
    }
    const pdfColorToCss = (c) => {
      if (!Array.isArray(c) || !c.length) return null;
      const t = c[0];
      if (t === 'T') return 'transparent';
      if (t === 'G') { const v = Math.round((+c[1] || 0) * 255); return `rgb(${v},${v},${v})`; }
      if (t === 'RGB') { const r = Math.round((+c[1] || 0) * 255), g = Math.round((+c[2] || 0) * 255), b = Math.round((+c[3] || 0) * 255); return `rgb(${r},${g},${b})`; }
      if (t === 'CMYK') {
        const cy = +c[1] || 0, m = +c[2] || 0, y = +c[3] || 0, k = +c[4] || 0;
        const r = Math.round(255 * (1 - cy) * (1 - k));
        const g = Math.round(255 * (1 - m) * (1 - k));
        const b = Math.round(255 * (1 - y) * (1 - k));
        return `rgb(${r},${g},${b})`;
      }
      return null;
    };
    let denseContent = null;
    if (denseTextWidget) {
      denseContent = document.createElement('span');
      denseContent.style.display = 'inline-block';
      denseContent.style.whiteSpace = 'pre';
      denseContent.style.transformOrigin = 'left center';
      denseContent.style.lineHeight = text.style.lineHeight || '1';
      denseContent.style.fontFamily = text.style.fontFamily;
      denseContent.style.fontSize = text.style.fontSize;
    }
    const fitDenseContent = () => {
      if (!denseContent || !denseContent.isConnected) return;
      denseContent.style.transform = 'scaleX(1)';
      const targetWidth = text.clientWidth || Math.abs((field.rect[2] || 0) - (field.rect[0] || 0)) * (this.scale || 1);
      const naturalWidth = denseContent.scrollWidth || denseContent.getBoundingClientRect().width;
      if (targetWidth > 0 && naturalWidth > 0) {
        denseContent.style.transform = `scaleX(${targetWidth / naturalWidth})`;
      }
    };
    text.__pdfSync = () => {
      const value = field.value || '';
      const tc = pdfColorToCss(field.textColor) || field.daColor || '#111';
      const bc = pdfColorToCss(field.fillColor);
      if (bc) text.style.background = bc;
      if (denseContent) {
        if (!denseContent.parentNode) text.appendChild(denseContent);
        denseContent.textContent = value.length ? value : '';
        denseContent.style.color = value.length ? tc : 'rgba(0,0,0,0.55)';
        const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
        raf(fitDenseContent);
      } else if (field.comb && Number.isFinite(field.maxLength) && field.maxLength > 0) {
        text.textContent = String(value).slice(0, field.maxLength);
        text.style.letterSpacing = '0.22em';
        text.style.color = tc;
      } else {
        text.textContent = value.length ? value : '';
        text.style.letterSpacing = 'normal';
        text.style.color = value.length ? tc : 'rgba(0,0,0,0.55)';
      }
    };
    text.__pdfSync();
    return text;
  }

  /**
   * Create radio button element
   */
  createRadioElement(field) {
    const radio = document.createElement('div');
    this.applyBaseWidgetStyle(radio, field);
    radio.style.justifyContent = 'center';
    radio.style.borderRadius = '999px';
    radio.style.cursor = field.readOnly ? 'default' : 'pointer';
    radio.__pdfSync = () => {
      radio.textContent = field.value ? '●' : '';
      radio.style.fontSize = '10px';
    };
    radio.__pdfSync();
    const onSelectRadio = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (field.readOnly) return;
      if (typeof window !== 'undefined' && window.__pdfFormEditMode) return;
      const fields = this.getFields(this.currentPageIndex);
      for (const f of fields) {
        if (f.type === 'radio' && f.group === field.group) {
          f.value = false;
        }
      }
      field.value = true;
      field.modified = new Date();
      this.renderFormFields();
    };
    radio.addEventListener('pointerup', onSelectRadio);
    return radio;
  }

  /**
   * Create dropdown element
   */
  createDropdownElement(field) {
    const drop = document.createElement('div');
    this.applyBaseWidgetStyle(drop, field);
    drop.style.justifyContent = 'space-between';
    drop.style.cursor = field.readOnly ? 'default' : 'pointer';
    const label = document.createElement('span');
    label.style.flex = '1 1 auto';
    label.style.overflow = 'hidden';
    label.style.textOverflow = 'ellipsis';
    const chevron = document.createElement('span');
    chevron.textContent = '▾';
    chevron.style.flex = '0 0 auto';
    chevron.style.marginLeft = '6px';
    chevron.style.opacity = '0.8';
    drop.__pdfSync = () => {
      const options = Array.isArray(field.options) ? field.options : [];
      const found = options.find((o) => (o && o.value) === field.value);
      const text = found ? (found.display || found.value) : (field.value || '');
      label.textContent = text || '';
      const dark = typeof document !== 'undefined' && document.documentElement.classList.contains('theme-dark');
      const setColor = field.textColor || field.daColor || (dark ? '#e8eaed' : '#111');
      const placeholder = dark ? 'rgba(232,234,237,0.55)' : 'rgba(0,0,0,0.55)';
      label.style.color = text ? setColor : placeholder;
    };
    drop.__pdfSync();
    drop.appendChild(label);
    drop.appendChild(chevron);
    const onOpenDropdown = (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openDropdownMenu(field, drop.parentElement, drop);
    };
    drop.addEventListener('pointerup', onOpenDropdown);
    drop.addEventListener('click', onOpenDropdown);
    return drop;
  }

  /**
   * Create pushbutton element
   */
  createButtonElement(field) {
    const button = document.createElement('div');
    this.applyBaseWidgetStyle(button, field);
    button.style.justifyContent = 'center';
    button.style.cursor = 'pointer';
    button.style.background = 'linear-gradient(180deg, #f7f7f7 0%, #ececec 100%)';
    button.textContent = field.label || field.altName || field.fieldName || 'Button';
    button.onclick = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof window !== 'undefined' && window.__pdfFormEditMode) return;
      field.modified = new Date();
      if (typeof field.onActivate === 'function') {
        await field.onActivate({ field, event: e });
      }
    };
    return button;
  }

  /**
   * Position an element based on PDF coordinates
   */
  positionElement(element, pdfRect) {
    // Convert PDF coordinates to screen coordinates
    const [x0, y0, x1, y1] = pdfRect;

    // PDF Y-axis is bottom-to-top, screen is top-to-bottom
    // offsetY accounts for non-zero mediaBox[1] (page origin not at y=0)
    const screenX = x0 * this.scale;
    const screenY = (this.pageHeight + this.offsetY - y1) * this.scale;
    const width = (x1 - x0) * this.scale;
    const height = (y1 - y0) * this.scale;

    element.style.position = 'absolute';
    element.style.left = screenX + 'px';
    element.style.top = screenY + 'px';
    element.style.width = width + 'px';
    element.style.height = height + 'px';
    element.style.boxSizing = 'border-box';
  }

  /**
   * Set current tool
   */
  setTool(tool) {
    this.currentTool = tool;
  }

  /**
   * Get current tool
   */
  getTool() {
    return this.currentTool;
  }

  /**
   * Generate a unique ID
   */
  generateId() {
    return `field_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Clear all form fields
   */
  clearAll() {
    this.fieldsByPage.clear();
    if (this.formOverlay) {
      this.formOverlay.innerHTML = '';
    }
  }

  /**
   * Get field by ID
   */
  getFieldById(fieldId) {
    for (const fields of this.fieldsByPage.values()) {
      const field = fields.find(f => f.id === fieldId);
      if (field) return field;
    }
    return null;
  }

  /**
   * Get all fields in a radio button group
   */
  getRadioGroup(groupName) {
    const groupFields = [];
    for (const fields of this.fieldsByPage.values()) {
      for (const field of fields) {
        if (field.type === 'radio' && field.group === groupName) {
          groupFields.push(field);
        }
      }
    }
    return groupFields;
  }

  /**
   * Validate all required fields
   */
  validateRequiredFields() {
    const errors = [];

    for (const [pageIndex, fields] of this.fieldsByPage.entries()) {
      for (const field of fields) {
        if (field.required) {
          if (field.type === 'checkbox' && !field.value) {
            errors.push({ page: pageIndex, field: field.fieldName, message: 'Checkbox must be checked' });
          } else if (field.type === 'text' && !field.value) {
            errors.push({ page: pageIndex, field: field.fieldName, message: 'Text field is required' });
          } else if (field.type === 'dropdown' && !field.value) {
            errors.push({ page: pageIndex, field: field.fieldName, message: 'Selection is required' });
          } else if (field.type === 'radio') {
            const groupFields = this.getRadioGroup(field.group);
            const anyChecked = groupFields.some(f => f.value);
            if (!anyChecked) {
              errors.push({ page: pageIndex, field: field.group, message: 'One option must be selected' });
            }
          }
        }
      }
    }

    return errors;
  }

  /**
   * Add resize handles to field wrapper
   */
  addResizeHandles(wrapper, field) {
    // Remove old handles if they exist
    wrapper.querySelectorAll('.resize-handle').forEach(h => h.remove());

    // Add border to show selection
    wrapper.style.border = '1px solid #2196f3';
    wrapper.style.outline = '1px dashed #2196f3';

    const handles = ['nw', 'ne', 'sw', 'se'];
    for (const pos of handles) {
      const handle = document.createElement('div');
      handle.className = 'resize-handle resize-handle-' + pos;
      handle.style.position = 'absolute';
      handle.style.width = '8px';
      handle.style.height = '8px';
      handle.style.background = '#2196f3';
      handle.style.border = '1px solid white';
      handle.style.cursor = pos + '-resize';
      handle.style.zIndex = '1000';
      handle.dataset.handle = pos;

      // Position handles at corners
      if (pos === 'nw') {
        handle.style.top = '-4px';
        handle.style.left = '-4px';
      } else if (pos === 'ne') {
        handle.style.top = '-4px';
        handle.style.right = '-4px';
      } else if (pos === 'sw') {
        handle.style.bottom = '-4px';
        handle.style.left = '-4px';
      } else if (pos === 'se') {
        handle.style.bottom = '-4px';
        handle.style.right = '-4px';
      }

      handle.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.startResize(e, field, wrapper, pos);
      });

      wrapper.appendChild(handle);
    }
  }

  /**
   * Select a field and show resize handles
   */
  selectField(field, wrapper) {
    // Deselect previous field
    if (this.selectedField && this.selectedFieldWrapper) {
      this.selectedFieldWrapper.style.border = 'none';
      this.selectedFieldWrapper.style.outline = 'none';
      this.selectedFieldWrapper.querySelectorAll('.resize-handle').forEach(h => h.remove());
    }
    this.closeFieldProperties();

    this.selectedField = field;
    this.selectedFieldWrapper = wrapper;

    // Add resize handles + the properties toolbar if in edit mode
    if (typeof window !== 'undefined' && window.__pdfFormEditMode) {
      this.addResizeHandles(wrapper, field);
      this.openFieldProperties(field, wrapper);
    }
  }

  // Refresh a field's fill/text colours on its live DOM node without a full
  // re-render (a full re-render would tear down the selection + the open colour
  // picker). Persisted to the PDF at save time from field.fillColor/textColor.
  applyFieldColorsLive(field, wrapper) {
    const el = wrapper && wrapper.querySelector('[data-field-id]');
    if (!el) return;
    const dark = typeof document !== 'undefined' && document.documentElement.classList.contains('theme-dark');
    const noBorder = field.borderWidth === 0;
    el.style.background = field.fillColor || (noBorder ? 'transparent' : (dark ? '#2a2d31' : '#ffffff'));
    el.style.color = field.textColor || field.daColor || (dark ? '#e8eaed' : '#111');
    if (typeof el.__pdfSync === 'function') el.__pdfSync();
  }

  closeFieldProperties() {
    if (this._fieldPropsPanel && this._fieldPropsPanel.parentNode) {
      this._fieldPropsPanel.parentNode.removeChild(this._fieldPropsPanel);
    }
    this._fieldPropsPanel = null;
    if (window.__kpColorPicker && typeof window.__kpColorPicker.close === 'function') {
      try { window.__kpColorPicker.close(); } catch (_) {}
    }
  }

  // A compact floating toolbar shown above a selected field: fill colour, text
  // colour, and (for dropdowns) an options editor.
  openFieldProperties(field, wrapper) {
    this.closeFieldProperties();
    if (!wrapper || !wrapper.parentElement) return;
    const dark = typeof document !== 'undefined' && document.documentElement.classList.contains('theme-dark');
    const panel = document.createElement('div');
    panel.className = 'pdf-form-props';
    Object.assign(panel.style, {
      position: 'absolute', zIndex: '1003', display: 'flex', gap: '6px', alignItems: 'center',
      padding: '5px 7px', borderRadius: '8px', font: '12px/1.2 system-ui, -apple-system, sans-serif',
      background: dark ? '#2a2d31' : '#ffffff', color: dark ? '#e8eaed' : '#202124',
      border: '1px solid ' + (dark ? '#5f6368' : '#d8d8d8'), boxShadow: '0 4px 14px rgba(0,0,0,0.28)',
      whiteSpace: 'nowrap', pointerEvents: 'auto', userSelect: 'none'
    });
    const wrapLeft = parseFloat(wrapper.style.left) || 0;
    const wrapTop = parseFloat(wrapper.style.top) || 0;
    panel.style.left = wrapLeft + 'px';
    panel.style.top = Math.max(0, wrapTop - 40) + 'px';
    panel.addEventListener('mousedown', (e) => e.stopPropagation());
    panel.addEventListener('pointerdown', (e) => e.stopPropagation());

    const makeSwatch = (labelText, getColor, onPick) => {
      const btn = document.createElement('button');
      Object.assign(btn.style, {
        display: 'flex', alignItems: 'center', gap: '5px', cursor: 'pointer',
        background: 'transparent', border: 'none', color: 'inherit', font: 'inherit', padding: '2px'
      });
      const chip = document.createElement('span');
      Object.assign(chip.style, {
        width: '16px', height: '16px', borderRadius: '4px', display: 'inline-block',
        border: '1px solid ' + (dark ? '#8a8d91' : '#b0b0b0')
      });
      const setChip = () => {
        const c = getColor();
        chip.style.background = (c === 'transparent') ? 'repeating-conic-gradient(#ccc 0% 25%, #fff 0% 50%) 50%/8px 8px' : c;
      };
      setChip();
      const txt = document.createElement('span'); txt.textContent = labelText;
      btn.appendChild(chip); btn.appendChild(txt);
      btn.onclick = () => {
        if (!window.__kpColorPicker) return;
        window.__kpColorPicker.open({
          anchor: btn,
          color: (getColor() && getColor() !== 'transparent') ? getColor() : '#ffffff',
          onPick: (hex) => { onPick(hex); setChip(); }
        });
      };
      return btn;
    };

    panel.appendChild(makeSwatch('Fill',
      () => field.fillColor || (dark ? '#2a2d31' : '#ffffff'),
      (hex) => { field.fillColor = hex; field.modified = new Date(); this.applyFieldColorsLive(field, wrapper); }));
    const sep = () => { const s = document.createElement('span'); s.style.cssText = 'width:1px;height:18px;background:' + (dark ? '#5f6368' : '#e0e0e0'); return s; };
    panel.appendChild(sep());
    panel.appendChild(makeSwatch('Text',
      () => field.textColor || field.daColor || (dark ? '#e8eaed' : '#111'),
      (hex) => { field.textColor = hex; field.modified = new Date(); this.applyFieldColorsLive(field, wrapper); }));

    if (field.type === 'dropdown' || field.type === 'listbox') {
      panel.appendChild(sep());
      const optBtn = document.createElement('button');
      Object.assign(optBtn.style, { cursor: 'pointer', background: 'transparent', border: 'none', color: 'inherit', font: 'inherit', padding: '2px 4px' });
      optBtn.textContent = '☰ Options';
      optBtn.onclick = (e) => { e.stopPropagation(); this.openOptionsEditor(field, panel, wrapper); };
      panel.appendChild(optBtn);
    }

    wrapper.parentElement.appendChild(panel);
    this._fieldPropsPanel = panel;
  }

  // Editor for a choice field's option list: add / rename / set value / delete /
  // reorder, and pick the default selected option.
  openOptionsEditor(field, anchorPanel, wrapper) {
    const existing = anchorPanel.parentElement.querySelector('.pdf-form-opts');
    if (existing) { existing.remove(); return; }
    const dark = typeof document !== 'undefined' && document.documentElement.classList.contains('theme-dark');
    const editor = document.createElement('div');
    editor.className = 'pdf-form-opts';
    Object.assign(editor.style, {
      position: 'absolute', zIndex: '1004', minWidth: '260px', padding: '8px',
      borderRadius: '8px', font: '12px/1.3 system-ui, -apple-system, sans-serif',
      background: dark ? '#26292d' : '#ffffff', color: dark ? '#e8eaed' : '#202124',
      border: '1px solid ' + (dark ? '#5f6368' : '#d8d8d8'), boxShadow: '0 6px 20px rgba(0,0,0,0.3)',
      left: (parseFloat(anchorPanel.style.left) || 0) + 'px',
      top: ((parseFloat(anchorPanel.style.top) || 0) + 34) + 'px', pointerEvents: 'auto'
    });
    editor.addEventListener('mousedown', (e) => e.stopPropagation());
    editor.addEventListener('pointerdown', (e) => e.stopPropagation());
    if (!Array.isArray(field.options)) field.options = [];

    const rebuildLive = () => {
      const el = wrapper && wrapper.querySelector('[data-field-id]');
      if (el && typeof el.__pdfSync === 'function') el.__pdfSync();
    };
    const render = () => {
      editor.innerHTML = '';
      const title = document.createElement('div');
      title.textContent = 'Dropdown options';
      title.style.cssText = 'font-weight:600;margin-bottom:6px;';
      editor.appendChild(title);
      field.options.forEach((opt, i) => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:4px;margin-bottom:4px;';
        const def = document.createElement('input');
        def.type = 'radio'; def.name = 'kp-opt-default-' + field.id;
        def.checked = field.value === (opt.value != null ? opt.value : opt.display);
        def.title = 'Default selected';
        def.onchange = () => { field.value = opt.value != null ? opt.value : opt.display; rebuildLive(); };
        const inp = document.createElement('input');
        inp.type = 'text'; inp.value = opt.display != null ? opt.display : (opt.value || '');
        Object.assign(inp.style, { flex: '1 1 auto', minWidth: '0', padding: '3px 5px', borderRadius: '4px',
          border: '1px solid ' + (dark ? '#5f6368' : '#ccc'), background: dark ? '#1f2225' : '#fff', color: 'inherit' });
        inp.oninput = () => {
          const wasDefault = field.value === (opt.value != null ? opt.value : opt.display);
          opt.display = inp.value; opt.value = inp.value;
          if (wasDefault) field.value = inp.value;
          rebuildLive();
        };
        const up = document.createElement('button'); up.textContent = '↑';
        up.style.cssText = 'cursor:pointer;background:transparent;border:none;color:inherit;padding:2px;';
        up.onclick = () => { if (i > 0) { const t = field.options[i - 1]; field.options[i - 1] = opt; field.options[i] = t; render(); rebuildLive(); } };
        const del = document.createElement('button'); del.textContent = '✕';
        del.style.cssText = 'cursor:pointer;background:transparent;border:none;color:' + (dark ? '#f28b82' : '#c5221f') + ';padding:2px;';
        del.onclick = () => { field.options.splice(i, 1); render(); rebuildLive(); };
        row.appendChild(def); row.appendChild(inp); row.appendChild(up); row.appendChild(del);
        editor.appendChild(row);
      });
      const add = document.createElement('button');
      add.textContent = '+ Add option';
      add.style.cssText = 'cursor:pointer;margin-top:4px;padding:4px 8px;border-radius:5px;border:1px solid ' + (dark ? '#5f6368' : '#ccc') + ';background:' + (dark ? '#33373b' : '#f5f5f5') + ';color:inherit;';
      add.onclick = () => {
        const n = field.options.length + 1;
        field.options.push({ display: 'Option ' + n, value: 'Option ' + n });
        render();
      };
      editor.appendChild(add);
    };
    render();
    anchorPanel.parentElement.appendChild(editor);
  }

  // Clear the current field selection (chrome + handles + any open editor). Used
  // when another tool (e.g. redaction) takes over so a stale field isn't left
  // selected.
  deselectField() {
    if (this.selectedFieldWrapper) {
      this.selectedFieldWrapper.style.border = 'none';
      this.selectedFieldWrapper.style.outline = 'none';
      this.selectedFieldWrapper.querySelectorAll('.resize-handle').forEach((h) => h.remove());
    }
    this.selectedField = null;
    this.selectedFieldWrapper = null;
    this.closeFieldProperties();
    this.closeTransientUi();
  }

  /**
   * Start resizing a field
   */
  startResize(e, field, wrapper, handlePos) {
    const startX = e.clientX;
    const startY = e.clientY;
    const startRect = [...field.rect]; // [x0, y0, x1, y1]
    const scale = this.scale || 1;
    const pageHeight = this.pageHeight;

    const onMouseMove = (e) => {
      const dx = (e.clientX - startX) / scale;
      const dy = (e.clientY - startY) / scale;

      let [x0, y0, x1, y1] = startRect;

      // Update rect based on which handle is being dragged
      if (handlePos.includes('n')) {
        // Top edge - Y decreases downward in screen coords
        y1 = startRect[3] + dy;
      }
      if (handlePos.includes('s')) {
        // Bottom edge
        y0 = startRect[1] + dy;
      }
      if (handlePos.includes('w')) {
        // Left edge
        x0 = startRect[0] + dx;
      }
      if (handlePos.includes('e')) {
        // Right edge
        x1 = startRect[2] + dx;
      }

      // Enforce minimum size
      const minSize = 20;
      if (x1 - x0 < minSize) {
        if (handlePos.includes('e')) x1 = x0 + minSize;
        if (handlePos.includes('w')) x0 = x1 - minSize;
      }
      if (y1 - y0 < minSize) {
        if (handlePos.includes('n')) y1 = y0 + minSize;
        if (handlePos.includes('s')) y0 = y1 - minSize;
      }

      // Update field rect
      field.rect = [x0, y0, x1, y1];
      field.modified = new Date();

      // Update wrapper position
      this.positionElement(wrapper, field.rect);
    };

    const onMouseUp = () => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      console.log('[FormFieldManager] Resized field to', field.rect);
    };

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }

  /**
   * Enable form edit mode (show resize handles)
   */
  enableEditMode() {
    if (typeof window !== 'undefined') {
      window.__pdfFormEditMode = true;
    }
    this.renderFormFields(); // Re-render to add resize handles
    console.log('[FormFieldManager] Edit mode enabled');
  }

  /**
   * Disable form edit mode (hide resize handles)
   */
  disableEditMode() {
    if (typeof window !== 'undefined') {
      window.__pdfFormEditMode = false;
    }
    // Deselect field
    if (this.selectedFieldWrapper) {
      this.selectedFieldWrapper.style.border = 'none';
      this.selectedFieldWrapper.style.outline = 'none';
      this.selectedFieldWrapper.querySelectorAll('.resize-handle').forEach(h => h.remove());
    }
    this.selectedField = null;
    this.selectedFieldWrapper = null;
    this.renderFormFields(); // Re-render to remove resize handles
    console.log('[FormFieldManager] Edit mode disabled');
  }
}

/**
 * Form Field Creation Tool
 * Handles click-and-drag to create form fields
 */
class FormFieldCreationTool {
  constructor(formFieldManager) {
    this.formFieldManager = formFieldManager;
    this.isCreating = false;
    this.startPoint = null;
    this.previewRect = null;
    this.previewElement = null;
  }

  /**
   * Start creating a field
   */
  startCreating(canvasX, canvasY) {
    this.isCreating = true;

    const scale = this.formFieldManager.scale;
    const pageHeight = this.formFieldManager.pageHeight;

    const pdfX = canvasX / scale;
    const pdfY = pageHeight - (canvasY / scale);

    this.startPoint = { pdfX, pdfY };
    this.showPreview();
  }

  /**
   * Update preview while dragging
   */
  updatePreview(canvasX, canvasY) {
    if (!this.isCreating) return;

    const scale = this.formFieldManager.scale;
    const pageHeight = this.formFieldManager.pageHeight;

    const pdfX = canvasX / scale;
    const pdfY = pageHeight - (canvasY / scale);

    const x0 = Math.min(this.startPoint.pdfX, pdfX);
    const y0 = Math.min(this.startPoint.pdfY, pdfY);
    const x1 = Math.max(this.startPoint.pdfX, pdfX);
    const y1 = Math.max(this.startPoint.pdfY, pdfY);

    this.previewRect = [x0, y0, x1, y1];

    if (this.previewElement) {
      this.formFieldManager.positionElement(this.previewElement, this.previewRect);
    }
  }

  /**
   * Finish creating and add the field
   */
  finishCreating() {
    if (!this.isCreating || !this.previewRect) {
      this.cancelCreating();
      return null;
    }

    this.isCreating = false;

    // Minimum size check
    const [x0, y0, x1, y1] = this.previewRect;
    const width = x1 - x0;
    const height = y1 - y0;

    if (width < 10 || height < 10) {
      this.hidePreview();
      return null;
    }

    let fieldId = null;
    const toolType = this.formFieldManager.getTool();

    switch (toolType) {
      case 'checkbox':
        fieldId = this.formFieldManager.createCheckbox(this.previewRect);
        break;
      case 'text':
        fieldId = this.formFieldManager.createTextField(this.previewRect, false);
        break;
      case 'textarea':
        fieldId = this.formFieldManager.createTextField(this.previewRect, true);
        break;
      case 'radio':
        fieldId = this.formFieldManager.createRadioButton(this.previewRect);
        break;
      case 'dropdown':
        fieldId = this.formFieldManager.createDropdown(this.previewRect);
        break;
    }

    this.hidePreview();
    return fieldId;
  }

  /**
   * Cancel creating
   */
  cancelCreating() {
    this.isCreating = false;
    this.startPoint = null;
    this.previewRect = null;
    this.hidePreview();
  }

  /**
   * Show preview overlay
   */
  showPreview() {
    if (!this.previewElement) {
      this.previewElement = document.createElement('div');
      this.previewElement.className = 'form-field-preview';
      this.previewElement.style.position = 'absolute';
      this.previewElement.style.border = '2px dashed #2196f3';
      this.previewElement.style.backgroundColor = 'rgba(33, 150, 243, 0.1)';
      this.previewElement.style.pointerEvents = 'none';
      this.previewElement.style.zIndex = '25';

      this.formFieldManager.formOverlay.appendChild(this.previewElement);
    }
  }

  /**
   * Hide preview overlay
   */
  hidePreview() {
    if (this.previewElement) {
      this.previewElement.remove();
      this.previewElement = null;
    }
  }
}

if (typeof window !== 'undefined') {
  window.FormFieldManager = FormFieldManager;
  window.FormFieldCreationTool = FormFieldCreationTool;
}

// Export for use in other modules
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { FormFieldManager, FormFieldCreationTool };
}
