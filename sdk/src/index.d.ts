// Type definitions for @keypdf/sdk
// Docs: https://enterprise.keypdf.net/docs.html

export type KeyPDFTool = 'edit' | 'annotate' | 'redact' | 'forms' | 'pages' | 'protect';
export type KeyPDFExportFormat = 'pdf' | 'txt' | 'md' | 'image';
export type KeyPDFImportFormat = 'pdf' | 'docx' | 'epub' | 'image' | 'md' | 'txt' | 'html' | 'canvas';

export interface KeyPDFTheme {
  /** Accent color for buttons/highlights, e.g. "#2f6fe4". */
  primaryColor?: string;
  /** Icon stroke/fill color on the toolbars. */
  iconColor?: string;
  /** Corner radius in px for controls. */
  cornerRadius?: number;
}

export interface KeyPDFLayout {
  /** false hides the built-in tool sidebar. */
  tools?: boolean;
  /** false hides the thumbnail rail. */
  thumbnails?: boolean;
}

/** Capability locks — hide/disable user-facing file capabilities.
 *  Your code (and widgets) keep full API access. */
export interface KeyPDFPermissions {
  /** false: users can't open/replace files (menu, drag-drop, Ctrl+O). */
  open?: boolean;
  /** false: no saving UI at all — a pure viewer/annotator. */
  save?: boolean;
  /** false: no Save As / export dialog. */
  saveAs?: boolean;
  /** false: no printing (menu + Ctrl+P). */
  print?: boolean;
  /** Restrict the Save As dialog to these formats. */
  exportFormats?: KeyPDFExportFormat[];
  /** Restrict which file kinds users may OPEN (picker accept + drag-drop gate).
   *  Programmatic load() is unaffected. */
  importFormats?: KeyPDFImportFormat[];
}

/** Where the edited PDF goes on save. */
export interface KeyPDFOutput {
  mode: 'download' | 'blob' | 'webhook';
  /** Webhook destination — your endpoint or a presigned upload URL. */
  url?: string;
  /** POST (default) or PUT (e.g. overwrite a stored file). */
  method?: 'POST' | 'PUT';
  /** Request body encoding. */
  as?: 'binary' | 'multipart' | 'base64-json';
  /** multipart form-field name (default "file"). */
  field?: string;
  filename?: string;
  /** Extra headers for your endpoint. No long-lived secrets. */
  headers?: Record<string, string>;
}

export interface KeyPDFConfig {
  /** Your KeyPDF API key (kp_live_…). Required on production domains. */
  apiKey?: string;
  theme?: KeyPDFTheme;
  /** Tool categories to show. Omit = all; [] = pure viewer. */
  features?: KeyPDFTool[];
  layout?: KeyPDFLayout;
  /** false hides the KeyPDF wordmark. */
  branding?: boolean;
  /** White-label: replace the KeyPDF wordmark with your product name (max 40 chars). */
  brandName?: string;
  /** false: Save hands your page a Blob instead of downloading. */
  download?: boolean;
  permissions?: KeyPDFPermissions;
  output?: KeyPDFOutput;
}

export interface KeyPDFLoadConfig extends KeyPDFConfig {
  /** Initial document: URL, File/Blob, ArrayBuffer, or Uint8Array. */
  document?: string | Blob | ArrayBuffer | Uint8Array;
  documentName?: string;
  /** @internal Editor URL override — KeyPDF internal tooling only. */
  src?: string;
}

export interface KeyPDFState {
  ready: boolean;
  hasDoc: boolean;
  page: number;
  pageCount: number;
  editMode: boolean;
  tool: KeyPDFTool | null;
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export interface KeyPDFSavedDetail {
  name: string;
  size: number;
  ts: number;
  /** The saved PDF (present when bytes were exported). */
  blob?: Blob;
  /** Object URL for `blob`. */
  url?: string;
}

export interface KeyPDFDeliveredDetail {
  ok: boolean;
  status: number;
  /** Your endpoint's parsed JSON (or text) response. */
  response?: unknown;
  filename?: string;
  url: string;
  error?: string;
}

export interface KeyPDFOpResult {
  pageCount?: number;
  /** New document bytes after a page operation. */
  bytes?: ArrayBuffer;
}

/** The <keypdf-editor> element — all SDK methods live on it. */
export interface KeyPDFEditorElement extends HTMLElement {
  /** Resolves when the editor accepts commands; rejects if the key was blocked. */
  ready(): Promise<void>;
  /** Load a PDF or convertible file (docx/md/epub/txt/html auto-convert). */
  load(input: string | Blob | ArrayBuffer | Uint8Array, name?: string): Promise<void>;
  /** Export the edited PDF as a Blob (no download). Metered + delivered to `output`. */
  save(opts?: { name?: string }): Promise<Blob>;
  /** Live theme/layout/feature/permission update — no reload. */
  applyConfig(config: KeyPDFConfig): Promise<void>;
  setTool(tool: KeyPDFTool): Promise<void>;
  goToPage(page: number): Promise<void>;
  getPageCount(): Promise<number>;
  getCurrentPage(): number;
  getState(): Promise<KeyPDFState>;
  undo(): Promise<KeyPDFState>;
  redo(): Promise<KeyPDFState>;
  /** Extract the document text (paragraph-aware). */
  exportText(opts?: object): Promise<string>;
  /** Render a page to an image. scale 1 ≈ 72dpi. */
  renderPage(page: number, opts?: { scale?: number; mime?: 'image/png' | 'image/jpeg'; quality?: number }):
    Promise<{ dataUrl: string; width: number; height: number }>;
  /** Headless PDF operations. spec: "1-3,5,8-" or number[]. */
  removePages(spec: string | number[]): Promise<KeyPDFOpResult>;
  extractPages(spec: string | number[]): Promise<KeyPDFOpResult>;
  reorderPages(order: number[]): Promise<KeyPDFOpResult>;
  merge(input: Blob | ArrayBuffer | Uint8Array, opts?: { before?: boolean }): Promise<KeyPDFOpResult>;
  encrypt(userPassword: string, ownerPassword?: string): Promise<Blob>;
  decrypt(password: string): Promise<KeyPDFOpResult>;
  /** Live-cached state (updated via keypdf-state events). */
  readonly state: KeyPDFState;
}

export declare const KeyPDF: {
  version: string;
  /** Mount an editor into a container, await readiness, optionally load a document. */
  load(container: string | Element, config?: KeyPDFLoadConfig): Promise<KeyPDFEditorElement>;
};
export default KeyPDF;

// ── React wrapper (@keypdf/sdk/react) ──
import * as React from 'react';

export interface KeyPDFEditorProps {
  apiKey?: string;
  config?: KeyPDFConfig;
  /** @internal Editor URL override — KeyPDF internal tooling only. */
  src?: string;
  className?: string;
  style?: React.CSSProperties;
  onReady?: (detail: undefined, e: CustomEvent) => void;
  onLoaded?: (detail: undefined, e: CustomEvent) => void;
  onStateChange?: (state: KeyPDFState, e: CustomEvent) => void;
  onPageChange?: (detail: { page: number; pageCount: number }, e: CustomEvent) => void;
  onDocument?: (state: KeyPDFState, e: CustomEvent) => void;
  onSaved?: (detail: KeyPDFSavedDetail, e: CustomEvent) => void;
  onDelivering?: (detail: { url: string; filename: string }, e: CustomEvent) => void;
  onDelivered?: (detail: KeyPDFDeliveredDetail, e: CustomEvent) => void;
  onError?: (detail: { reason: string; message: string }, e: CustomEvent) => void;
}

export declare const KeyPDFEditor: React.ForwardRefExoticComponent<
  KeyPDFEditorProps & React.RefAttributes<KeyPDFEditorElement>
>;

declare global {
  interface HTMLElementTagNameMap {
    'keypdf-editor': KeyPDFEditorElement;
  }
}
