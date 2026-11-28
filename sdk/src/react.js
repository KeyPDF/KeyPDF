/*
 * @keypdf/sdk/react — React wrapper for <keypdf-editor>.
 *
 *   import { KeyPDFEditor } from '@keypdf/sdk/react';
 *
 *   <KeyPDFEditor
 *     apiKey="kp_live_…"
 *     config={{ features: ['edit', 'annotate'], permissions: { open: false } }}
 *     onReady={() => …}
 *     onSaved={({ blob }) => …}
 *     onStateChange={(state) => …}
 *     ref={editorRef}                     // ref.current = the element (save(), load(), …)
 *     style={{ height: '80vh' }}
 *   />
 *
 * Written without JSX so it needs no build tooling of its own.
 */
import * as React from 'react';
import './index.js';

const EVENT_PROPS = [
  ['keypdf-ready', 'onReady'],
  ['keypdf-loaded', 'onLoaded'],
  ['keypdf-state', 'onStateChange'],
  ['keypdf-page', 'onPageChange'],
  ['keypdf-doc', 'onDocument'],
  ['keypdf-saved', 'onSaved'],
  ['keypdf-delivering', 'onDelivering'],
  ['keypdf-delivered', 'onDelivered'],
  ['keypdf-error', 'onError']
];

export const KeyPDFEditor = React.forwardRef(function KeyPDFEditor(props, ref) {
  const elRef = React.useRef(null);
  React.useImperativeHandle(ref, () => elRef.current);

  // Wire keypdf-* events to the on* callback props.
  React.useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    const subs = [];
    EVENT_PROPS.forEach(([type, prop]) => {
      const cb = props[prop];
      if (typeof cb !== 'function') return;
      const handler = (e) => cb(e.detail, e);
      el.addEventListener(type, handler);
      subs.push([type, handler]);
    });
    return () => subs.forEach(([type, handler]) => el.removeEventListener(type, handler));
  });

  // Live-update the running editor when the config prop changes (no reload).
  const cfgJson = props.config ? JSON.stringify(props.config) : '';
  const lastCfg = React.useRef(cfgJson);
  React.useEffect(() => {
    const el = elRef.current;
    if (!el || cfgJson === lastCfg.current) return;
    lastCfg.current = cfgJson;
    if (typeof el.applyConfig === 'function') el.applyConfig(props.config || {});
  }, [cfgJson]);

  return React.createElement('keypdf-editor', {
    ref: elRef,
    'api-key': props.apiKey || undefined,
    src: props.src || undefined,
    config: cfgJson || undefined,
    className: props.className,
    style: Object.assign({ display: 'block', width: '100%', height: '100%' }, props.style || {})
  });
});

export default KeyPDFEditor;
