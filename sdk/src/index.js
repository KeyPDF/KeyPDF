/*
 * @keypdf/sdk — programmatic entry point.
 *
 *   import { KeyPDF } from '@keypdf/sdk';
 *   const editor = await KeyPDF.load('#container', {
 *     apiKey: 'kp_live_…',
 *     document: '/files/contract.pdf',      // optional initial document
 *     features: ['edit', 'annotate'],
 *     permissions: { open: false }
 *   });
 *   const blob = await editor.save();
 *
 * Importing this module registers the <keypdf-editor> custom element, so the
 * declarative form works too. See https://enterprise.keypdf.net/docs.html
 */
import './keypdf-embed.js';

export const KeyPDF = {
  version: '1.0.0',

  /**
   * Mount a KeyPDF editor into a container (element or CSS selector), apply
   * the config, wait until it is ready, and (optionally) load an initial
   * document. Resolves with the <keypdf-editor> element — every method
   * (load/save/setTool/removePages/…) lives on it.
   * Rejects if the container is missing or the API key is blocked.
   */
  async load(container, config) {
    config = config || {};
    const host = typeof container === 'string' ? document.querySelector(container) : container;
    if (!host) throw new Error('KeyPDF.load: container not found');
    const editor = document.createElement('keypdf-editor');
    // `document`/`documentName`/`src` are load-time options, not editor config.
    const { document: initialDoc, documentName, src, ...editorCfg } = config;
    if (src) editor.setAttribute('src', src);
    if (Object.keys(editorCfg).length) editor.setAttribute('config', JSON.stringify(editorCfg));
    editor.style.display = 'block';
    editor.style.width = '100%';
    editor.style.height = '100%';
    host.appendChild(editor);
    await editor.ready();
    if (initialDoc) await editor.load(initialDoc, documentName);
    return editor;
  }
};

export default KeyPDF;
