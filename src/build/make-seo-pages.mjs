// SEO landing pages: one static page per tool, generated at build time into
// for-host/<slug>.html (Cloudflare Pages serves them as /<slug>). Each page is
// self-contained (inline CSS, no JS) with unique copy, HowTo + FAQPage +
// BreadcrumbList JSON-LD, and an internal-link mesh to every other tool page.
// Copy rules: only claim what the editor actually does; write like a person
// (contractions, varied sentence length, no AI-filler words).
import { writeFileSync } from 'node:fs';

const ORIGIN = 'https://keypdf.net';

export const TOOL_PAGES = [
  {
    slug: 'edit-pdf', name: 'Edit PDF text',
    title: 'Edit PDF Text Online Free, No Upload, No Watermark | KeyPDF',
    description: "Edit the text that's already in your PDF, right in the browser. Original fonts and layout stay put. Free, no signup, and your file never leaves your device.",
    h1: 'Edit PDF text online, free and private',
    lede: "Click into a paragraph and rewrite it. That's it. KeyPDF edits the text that's already in your PDF, with the original fonts, sizes and layout kept intact. And since everything runs in your browser, your file never gets uploaded anywhere.",
    steps: [
      ['Open your PDF', "Drag the file onto the page or pick it from the file dialog. It opens right away, on your device."],
      ['Click Edit and type', "Enter edit mode, click into any paragraph, start typing. Lines reflow. Fonts and layout don't budge."],
      ['Save', "Download the edited PDF. No watermark, no account, no limits."],
    ],
    features: [
      ['Real text editing', "You're rewriting the document's actual text, not sticking a text box on top of it."],
      ['Your fonts stay', "Embedded fonts get reused, subsets included. Type a character the font doesn't have? It falls back cleanly."],
      ['Images and pages too', 'Move, replace or delete images. Reorder pages. Undo and redo as much as you want.'],
      ['100% in your browser', "Parsing, editing, saving: all of it happens on your device. Nothing gets sent to a server."],
      ['Free, no watermark', 'No signup. No locked features. No page limits. No stamp on your output.'],
      ['Works offline', 'Once the page has loaded, you can pull the plug and keep working.'],
    ],
    faqs: [
      ['Can I really change the existing text, not just add new text on top?', "Yes. KeyPDF parses the PDF's content streams and lets you edit paragraphs in place, original fonts and layout preserved. Most free online editors can't do this. They only let you paste new text over the page. KeyPDF rewrites what's already there."],
      ['Is my PDF uploaded to a server?', "No. The whole editor runs in your browser. Your file gets opened, edited and saved on your own device, so nothing you work on goes anywhere."],
      ['Does editing add a watermark or require an account?', "No. It's free, with no signup, no watermark and no file limits."],
      ['What if my PDF is a scanned document?', 'KeyPDF spots scanned pages and runs OCR in the browser, so the recognized text becomes editable. Check the OCR PDF tool for details.'],
    ],
  },
  {
    slug: 'annotate-pdf', name: 'Annotate PDF',
    title: 'Annotate PDF Online Free, Highlight, Comment, Draw | KeyPDF',
    description: "Highlight text, drop comments, draw freehand, add shapes and text boxes. Free, in your browser, no upload, no watermark.",
    h1: 'Annotate PDF online: highlight, comment, draw',
    lede: "Mark up any PDF the way you'd mark up paper. Highlights, sticky comments, freehand drawing, shapes, text boxes. They're saved into the PDF itself, and the whole thing runs locally in your browser.",
    steps: [
      ['Open your PDF', "Drag and drop. The file opens on your device, nothing gets uploaded."],
      ['Pick a tool', 'Highlight a selection, drop a comment, sketch with the pen, or add shapes, lines and text boxes. Colors and stroke width are up to you.'],
      ['Save', 'Your markup is written into the PDF as real annotations, so other PDF viewers can read them.'],
    ],
    features: [
      ['Text highlighting', 'Select text, pick a color, done. Highlights stick to the text itself, not just a spot on the screen.'],
      ['Comments and notes', 'Drop a comment note anywhere on the page.'],
      ['Freehand drawing', 'A pen tool with adjustable color and width. Good for sketches and signatures.'],
      ['Shapes and text boxes', 'Rectangles, ellipses, triangles, lines, floating text boxes.'],
      ['Standard PDF annotations', 'Saved as native PDF annotation objects. Adobe Acrobat and other viewers show them fine.'],
      ['Private by design', 'Everything happens in your browser. The file stays on your device.'],
    ],
    faqs: [
      ['Will other PDF readers see my annotations?', "Yes. KeyPDF writes standard PDF annotation objects into the file, so your highlights, comments and drawings show up in Acrobat, browser viewers, whatever your colleagues use."],
      ['Can I change the highlight color?', "Sure. Highlights, drawings and shapes all get a full color picker, plus a stroke-width slider where it makes sense."],
      ['Is there a limit on file size or number of annotations?', "No. Big documents render progressively so they stay smooth, and you can annotate as much as you like. It's free either way."],
    ],
  },
  {
    slug: 'redact-pdf', name: 'Redact PDF',
    title: 'Redact PDF Free, Truly Remove Text, Not Just Hide It | KeyPDF',
    description: "Redact PDFs safely in your browser. The text gets deleted from the file itself, not hidden under a black box. Search-and-redact, area redaction, OCR for scans.",
    h1: 'Redact PDF: remove the text, not just cover it',
    lede: "Here's the dirty secret of most redaction tools: they draw a black rectangle and leave the text underneath, still selectable, still searchable. KeyPDF actually removes the redacted text from the PDF's content, then bakes the black box into the page. And your sensitive document never gets uploaded, because there's nothing to upload it to.",
    steps: [
      ['Open the PDF', "It opens locally. When a file is sensitive enough to redact, that matters."],
      ['Find what to redact', 'Search for a word or phrase and walk through the matches. Or drag an area box over any region.'],
      ['Apply and save', "The text is cut out of the file's content and a black box is drawn into the page. Copy-paste, search, text extraction: they all come up empty."],
    ],
    features: [
      ['True removal', "The glyphs get spliced out of the PDF content stream. Not hidden under an annotation someone can delete."],
      ['Search and redact', 'Type a term, see every match, redact them one by one or all at once.'],
      ['Area redaction', 'Drag a box over anything: stamps, images, handwriting.'],
      ['Scanned documents', 'Scanned pages get OCR-processed in the browser, so text on scans can be found and redacted too.'],
      ['No upload, ever', "A redaction tool that uploads your document defeats its own purpose. KeyPDF does everything on your device."],
      ['Check it yourself', "After saving, try to search or copy the redacted text in any viewer. It's gone."],
    ],
    faqs: [
      ['Is the redacted text really gone, or just covered?', "Gone. KeyPDF removes the text from the PDF content stream, then draws the black box into the page. Selecting, searching or extracting text from the saved file won't bring it back."],
      ['Is it safe to redact confidential documents online?', "With KeyPDF the document never actually goes online. All the processing runs in your browser, on your own device. You can even load the page, disconnect, and then open the file."],
      ['Can I redact a scanned PDF?', 'Yes. KeyPDF runs OCR on scanned pages locally, so you can find and redact text that only exists as an image.'],
    ],
  },
  {
    slug: 'fill-pdf-forms', name: 'Fill PDF forms',
    title: 'Fill & Create PDF Forms Online Free, No Upload | KeyPDF',
    description: "Fill out PDF forms or add your own fields: text, checkboxes, radio buttons, dropdowns. Saves as a standard PDF. Free and fully in-browser.",
    h1: 'Fill and create PDF forms online',
    lede: "Fill in existing form fields or add new ones: text inputs, checkboxes, radio buttons, dropdowns. They're saved as real AcroForm fields, so the form stays interactive in other PDF viewers. And it all happens locally, in your browser.",
    steps: [
      ['Open the form', 'Existing form fields get detected and become fillable right away.'],
      ['Fill or add fields', "Type into text fields, tick checkboxes, pick from dropdowns. Need a field that isn't there? Create it, colors and all."],
      ['Save', 'The filled form is written back as a standard PDF with working form fields.'],
    ],
    features: [
      ['All the usual field types', 'Text fields, checkboxes, radio groups, dropdowns.'],
      ['Create new fields', "Add fields to documents that were never built as forms in the first place."],
      ['Custom look', 'Field text color and fill color adapt to your document and your theme.'],
      ['Real AcroForm output', 'Saved fields stay interactive in Acrobat and other readers.'],
      ['Private', "Forms are usually full of personal data. Here, the file never leaves your device."],
      ['Free', 'No signup, no watermark, no per-document fees.'],
    ],
    faqs: [
      ['Will the filled form work in other PDF viewers?', 'Yes. KeyPDF writes standard AcroForm field objects, so the saved PDF opens with working, filled fields in Acrobat and other readers.'],
      ['Can I add form fields to a PDF that has none?', 'Yes. Place text fields, checkboxes, radio buttons or dropdowns anywhere on the page, then save.'],
      ['Is my personal data safe?', "The form gets filled and saved entirely in your browser. Nothing is transmitted, logged or stored on any server."],
    ],
  },
  {
    slug: 'merge-pdf', name: 'Merge PDF',
    title: 'Merge PDF Files Free, Combine PDFs in Your Browser | KeyPDF',
    description: "Combine two or more PDFs into one file, right in your browser. Append documents, reorder pages, save. Free, private, no watermark.",
    h1: 'Merge PDF files: combine documents in your browser',
    lede: "Append one PDF to another, put the pages in whatever order you want, save a single file. Done. No upload round-trip, so even huge confidential documents merge at local speed.",
    steps: [
      ['Open the first PDF', 'This becomes the base document.'],
      ['Append the others', 'Use Append PDF for each extra file. Its pages join the document. Reorder or delete pages in the page organizer.'],
      ['Save', 'Download the combined PDF. One file, original quality, no watermark.'],
    ],
    features: [
      ['No merge limits', 'Combine as many documents as you need. No page caps.'],
      ['Full page control', "Once merged, drag pages into any order or toss the ones you don't need."],
      ['Original quality', "Pages are carried over losslessly. No re-rendering, no compression surprises."],
      ['Fast on big files', 'No upload, no download, no waiting on someone else’s server.'],
      ['Keep editing', 'The merged file is a normal KeyPDF document. Edit text, annotate or password-protect it right after.'],
      ['Free and private', 'No signup, and the files stay on your device.'],
    ],
    faqs: [
      ['How do I combine multiple PDFs into one?', 'Open the first file in KeyPDF, then use Append PDF for each additional document. Reorder pages if you need to, save, and you’ve got a single merged PDF.'],
      ['Is there a size or page limit?', "No hard limits. KeyPDF stays responsive even on documents with thousands of pages."],
      ['Does merging reduce quality?', "No. Pages get copied into the combined file as-is. Text stays text, images aren't recompressed."],
    ],
  },
  {
    slug: 'organize-pdf', name: 'Organize pages',
    title: 'Organize PDF Pages Free, Reorder & Delete Pages | KeyPDF',
    description: "Reorder and delete PDF pages in a visual thumbnail grid, right in your browser. Free, no upload, no watermark.",
    h1: 'Organize PDF pages: reorder and delete visually',
    lede: "Every page as a thumbnail, in one grid. Drag them into a new order, delete the ones you don't need, save. It stays smooth even on documents with a thousand-plus pages.",
    steps: [
      ['Open your PDF', 'The document loads locally, with fast thumbnails for every page.'],
      ['Rearrange', 'In Organize Pages, drag thumbnails to reorder, select pages and delete them, or pull in pages from another PDF.'],
      ['Save', 'The reorganized document downloads as a standard PDF.'],
    ],
    features: [
      ['Visual grid', 'Every page as a crisp thumbnail. No guessing at page numbers.'],
      ['Drag to reorder', 'Move single pages or whole selections anywhere in the document.'],
      ['Delete pages', 'Select, delete, done.'],
      ['Append documents', 'Bring in pages from a second PDF and slot them wherever they belong.'],
      ['Built for long documents', 'Thumbnails render progressively, so 1000+ page files stay smooth.'],
      ['Private and free', 'All local. No signup, no watermark.'],
    ],
    faqs: [
      ['Can I delete pages from a PDF for free?', 'Yes. Open the file, open Organize Pages, select the pages, delete, save. Free, no watermark.'],
      ['Does it handle very long documents?', 'Yes. The organizer streams thumbnails progressively and stays responsive on documents with thousands of pages.'],
      ['Can I move pages between two PDFs?', 'Append the second PDF to the first, then reorder or delete until the document looks exactly how you want it.'],
    ],
  },
  {
    slug: 'protect-pdf', name: 'Protect PDF',
    title: 'Password Protect PDF Free, Encrypt in Your Browser | KeyPDF',
    description: "Encrypt a PDF with a password, or remove a password you know, entirely in your browser. The file and the password never leave your device.",
    h1: 'Password protect PDF: encrypt locally',
    lede: "Think about it: you're encrypting a file because it's confidential, and most online tools ask you to upload that file, password and all, to their server first. KeyPDF encrypts in your browser instead. The document and the password never go anywhere.",
    steps: [
      ['Open the PDF', 'The file loads on your device.'],
      ['Encrypt', "Pick Encrypt, set your password, done. Locally. Want to unlock a file you own? Open it with its password and choose Remove Encryption."],
      ['Save', 'Download the protected (or unlocked) PDF.'],
    ],
    features: [
      ['Standard PDF encryption', 'Password protection that Acrobat and every mainstream viewer understands.'],
      ['Remove known passwords', 'Unlock your own documents: open with the password, save without it.'],
      ['The password stays with you', 'Neither the file nor the password gets transmitted. Anywhere.'],
      ['Encrypt after editing', 'Edit text, redact or merge first, then protect the result in the same session.'],
      ['No signup', 'Free. No account, no watermark.'],
      ['Works offline', 'Encryption runs locally, connection optional.'],
    ],
    faqs: [
      ['Is it safe to password-protect a PDF online?', "With server-based tools you're handing the secret document plus its password to a stranger's server. KeyPDF encrypts in your browser: nothing gets uploaded, so there's nothing you have to trust."],
      ['Can KeyPDF remove a PDF password?', "Yes, if you know it. Open the file with its password and save a decrypted copy. KeyPDF doesn't crack or bypass passwords on files you can't open."],
      ['Will the protected PDF open in other viewers?', 'Yes. KeyPDF uses standard PDF encryption, so the file prompts for its password in Acrobat, browsers and other readers.'],
    ],
  },
  {
    slug: 'ocr-pdf', name: 'OCR scanned PDF',
    title: 'OCR PDF, Make Scanned PDFs Editable & Searchable | KeyPDF',
    description: "Run OCR on scanned PDFs entirely in your browser. Recognized text becomes editable and searchable. Free, works offline, no upload.",
    h1: 'OCR a scanned PDF: make it editable and searchable',
    lede: "KeyPDF spots scanned pages and reads their text right in your browser. And it's not some sidecar text file, either. The recognized words become editable text in the document itself. Already has an invisible OCR layer? KeyPDF reuses it instead of scanning again.",
    steps: [
      ['Open the scanned PDF', 'Image-only pages get detected automatically.'],
      ['Enter edit mode', 'OCR runs locally on the scanned pages. Recognized text shows up as editable paragraphs over the scan.'],
      ['Edit and save', 'Fix names and numbers, redact, search the document. Then save a normal PDF.'],
    ],
    features: [
      ['In-browser OCR', 'Recognition runs on your device (bundled Tesseract engine). No cloud OCR service ever sees your document.'],
      ['Editable, not just searchable', "You can edit the recognized text in place, using a font traced from the scan's own letterforms."],
      ['Reuses existing text layers', "If a scan already has an invisible OCR layer, KeyPDF uses it. No pointless re-recognition."],
      ['Search scans', 'Find text on scanned pages with the built-in full-text search.'],
      ['Redact scans', 'Pair it with the redaction tool to strip sensitive text out of scanned documents.'],
      ['Free, offline-capable', 'The OCR engine ships with the app and runs without a connection.'],
    ],
    faqs: [
      ['How do I make a scanned PDF searchable?', 'Open it in KeyPDF and enter edit mode. OCR runs automatically on scanned pages. Save, and the text is searchable in any viewer.'],
      ['Does OCR upload my scan to a server?', 'No. The recognition engine runs in your browser. The scan stays on your device.'],
      ['Which languages are supported?', 'The bundled engine targets Latin-script documents, and English works best. Recognition quality depends on scan resolution and clarity.'],
    ],
  },
  {
    slug: 'word-to-pdf', name: 'Word to PDF',
    title: 'Word to PDF Converter Free, DOCX to PDF, No Upload | KeyPDF',
    description: "Convert Word (DOCX) documents to PDF in your browser, then keep editing the result. Free, private, no signup or watermark.",
    h1: 'Convert Word to PDF, then keep editing it',
    lede: "Drop a DOCX into KeyPDF and it becomes a PDF on your device: layout, images, tables, the lot. But here's the difference from a plain converter: you land in a full PDF editor, so you can fix up the result before saving.",
    steps: [
      ['Open the DOCX', 'Drag the Word file onto KeyPDF. Conversion happens locally.'],
      ['Review and edit', "The converted document is a real PDF sitting in an editor. Fix text, move images, reorder pages if you want."],
      ['Save', 'Download the finished PDF. No watermark.'],
    ],
    features: [
      ['Local conversion', 'The DOCX gets parsed and laid out in your browser. Never uploaded.'],
      ['Editable result', 'Converted text is real, editable PDF text, not a picture of the page.'],
      ['Images and tables', 'Pictures, tables and formatting carry over.'],
      ['More formats too', 'EPUB, Markdown, HTML and plain text convert the same way.'],
      ['No signup, no watermark', 'Convert as many documents as you like. Free.'],
      ['Private', 'Contracts and reports stay on your machine.'],
    ],
    faqs: [
      ['How do I convert DOCX to PDF without uploading it?', 'Open the DOCX in KeyPDF. It converts to PDF in your browser, and then you can edit and save the result locally.'],
      ['Will the layout match Word?', "Standard documents convert closely: text, images and tables carry over. And since you land in a full editor, anything that needs a nudge gets fixed before you save."],
      ['Can I convert other formats?', 'Yes. EPUB, Markdown, HTML and plain text files all open and convert the same way.'],
    ],
  },
  {
    slug: 'epub-to-pdf', name: 'EPUB to PDF',
    title: 'EPUB to PDF Converter Online Free, No Upload | KeyPDF',
    description: "Convert EPUB ebooks to PDF in your browser. Chapters, images and formatting preserved, each chapter on its own page. Free and private.",
    h1: 'Convert EPUB to PDF in your browser',
    lede: "Open an EPUB in KeyPDF and you get a paginated PDF: chapters, images and formatting intact, each chapter starting on its own page. Conversion is local, so even a fat novel converts quickly. And privately.",
    steps: [
      ['Open the EPUB', 'Drag the .epub file in. It gets unpacked and laid out on your device.'],
      ['Review', 'The book renders as a paginated PDF, cover and chapter structure preserved. Edit anything you like.'],
      ['Save', 'Download the PDF for printing, annotating, or reading anywhere.'],
    ],
    features: [
      ['Whole-book conversion', 'The full spine converts, cover first, chapters page-aligned.'],
      ['Images preserved', 'Inline images and covers carry over into the PDF.'],
      ['Annotate or edit after', 'Highlight, comment or edit the converted book like any PDF.'],
      ['Fast first page', 'The cover shows up immediately while the rest of the book converts behind it.'],
      ['Free', 'No signup, no watermark, no book-length limits.'],
      ['Private', 'The ebook file stays on your device.'],
    ],
    faqs: [
      ['How do I turn an EPUB into a PDF?', 'Open the .epub in KeyPDF. It converts to a paginated PDF locally, and you save it like any other document.'],
      ['Do chapters and images survive conversion?', 'Yes. Chapters each start on their own page and inline images come along.'],
      ['Can I print an EPUB this way?', "Yes, and honestly it's the easiest way: convert to PDF and you get predictable pagination for printing."],
    ],
  },
  {
    slug: 'markdown-to-pdf', name: 'Markdown to PDF',
    title: 'Markdown to PDF Converter Online Free, No Upload | KeyPDF',
    description: "Convert Markdown files to clean, editable PDFs in your browser. Headings, tables, code blocks and images included. Free, no signup.",
    h1: 'Convert Markdown to PDF',
    lede: "Drop a .md file into KeyPDF, get a cleanly typeset PDF. Headings, lists, tables, code blocks, images: they all render properly. The output is real editable text, and the conversion never leaves your machine.",
    steps: [
      ['Open the .md file', 'Drag the Markdown file onto KeyPDF.'],
      ['Review the typeset PDF', 'Headings, tables, code blocks and images get laid out on pages. Edit anything in place.'],
      ['Save', 'Download a standard PDF, ready to share.'],
    ],
    features: [
      ['Full Markdown support', 'Headings, emphasis, lists, tables, code blocks, links, images.'],
      ['Reference images', 'Reference-style and data-URI images (Google Docs exports, for instance) resolve correctly.'],
      ['Editable output', 'The PDF contains real text you can keep editing. Not a screenshot.'],
      ['Great for docs', 'READMEs, notes and reports become shareable PDFs in seconds.'],
      ['Free', 'No signup, no watermark.'],
      ['Private', 'Conversion runs locally in the browser.'],
    ],
    faqs: [
      ['How do I convert a README.md to PDF?', 'Open the file in KeyPDF. It gets typeset into a PDF locally, headings, code blocks and tables intact. Then save.'],
      ['Are tables and code blocks rendered?', 'Yes. Tables get a proper grid layout and code blocks keep their monospaced formatting.'],
      ['Can I edit the PDF afterwards?', "Yes. The converted document is normal, editable PDF text sitting inside a full editor."],
    ],
  },
];

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const CSS = `*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;font-family:Inter,ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#e8eaee;color:#1f2937;line-height:1.6}
a{color:#2f6fe4}
.nav{position:sticky;top:0;z-index:10;display:flex;align-items:center;justify-content:space-between;padding:14px 24px;background:#e8eaee;border-bottom:1px solid #e7eaef}
.brand{font-weight:800;font-size:16px;letter-spacing:-.01em;color:#1f2937;text-decoration:none}.brand span{color:#2f6fe4}
.nav .open-app{background:#2f6fe4;color:#fff;text-decoration:none;font-weight:600;font-size:14px;padding:8px 16px;border-radius:8px}
.wrap{max-width:860px;margin:0 auto;padding:0 24px 96px}
.hero{padding:64px 0 40px;text-align:center}
h1{font-size:clamp(28px,5vw,42px);line-height:1.15;letter-spacing:-.02em;margin:0 0 16px}
.lede{font-size:17px;color:#3f4a5c;max-width:640px;margin:0 auto 28px}
.cta{display:inline-block;background:#2f6fe4;color:#fff;text-decoration:none;font-weight:700;font-size:17px;padding:14px 32px;border-radius:10px;box-shadow:0 4px 12px rgba(60,75,110,.10)}.cta:hover{background:#2563eb}
.trust{margin-top:14px;font-size:13px;color:#64748b}
h2{font-size:24px;letter-spacing:-.01em;margin:56px 0 20px}
.steps{list-style:none;counter-reset:s;padding:0;margin:0;display:grid;gap:14px}
.steps li{counter-increment:s;background:#f7f8fa;border:1px solid #d9dde3;border-radius:12px;padding:18px 20px 18px 64px;position:relative}
.steps li::before{content:counter(s);position:absolute;left:18px;top:18px;width:30px;height:30px;border-radius:50%;background:#2f6fe4;color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center}
.steps b{display:block;margin-bottom:2px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px}
.card{background:#f7f8fa;border:1px solid #d9dde3;border-radius:12px;padding:16px 18px}
.card b{display:block;margin-bottom:4px}.card p{margin:0;color:#3f4a5c;font-size:14px}
details{background:#f7f8fa;border:1px solid #d9dde3;border-radius:12px;padding:0 18px;margin-bottom:10px}
summary{cursor:pointer;font-weight:600;padding:14px 0}
details p{margin:0 0 14px;color:#3f4a5c}
.tools{display:flex;flex-wrap:wrap;gap:10px}
.tools a{background:#f7f8fa;border:1px solid #d9dde3;border-radius:999px;padding:8px 16px;text-decoration:none;font-size:14px;font-weight:600;color:#1f2937}.tools a:hover{border-color:#2f6fe4;color:#2f6fe4}
.footer{border-top:1px solid #e7eaef;margin-top:64px;padding-top:24px;font-size:13px;color:#64748b;display:flex;flex-wrap:wrap;gap:8px 22px}.footer a{color:#2f6fe4;text-decoration:none}`;

function pageHtml(t, buildStamp) {
  const url = `${ORIGIN}/${t.slug}`;
  const others = TOOL_PAGES.filter((o) => o.slug !== t.slug);
  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebPage', '@id': `${url}#page`, url, name: t.title, description: t.description,
        isPartOf: { '@id': `${ORIGIN}/#website` }, breadcrumb: { '@id': `${url}#crumbs` } },
      { '@type': 'BreadcrumbList', '@id': `${url}#crumbs`, itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'KeyPDF', item: `${ORIGIN}/` },
        { '@type': 'ListItem', position: 2, name: t.name, item: url },
      ] },
      { '@type': 'HowTo', name: t.h1, description: t.description, totalTime: 'PT1M',
        step: t.steps.map(([n, d], i) => ({ '@type': 'HowToStep', position: i + 1, name: n, text: d })) },
      { '@type': 'FAQPage', mainEntity: t.faqs.map(([q, a]) => ({
        '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    ],
  };
  return `<!DOCTYPE html>
<html lang="en"${buildStamp ? ` data-kp-build="${buildStamp}"` : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(t.title)}</title>
<meta name="description" content="${esc(t.description)}">
<link rel="canonical" href="${url}">
<link rel="icon" href="favicon.ico">
<link rel="apple-touch-icon" href="apple-touch-icon.png">
<meta property="og:type" content="website">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${esc(t.title)}">
<meta property="og:description" content="${esc(t.description)}">
<meta property="og:image" content="${ORIGIN}/logo.png">
<meta name="twitter:card" content="summary">
<meta name="twitter:site" content="@keypdf_official">
<meta name="twitter:title" content="${esc(t.title)}">
<meta name="twitter:description" content="${esc(t.description)}">
<script type="application/ld+json">${JSON.stringify(ld)}</script>
<style>${CSS}</style>
</head>
<body>
<nav class="nav"><a class="brand" href="./">Key<span>PDF</span></a><a class="open-app" href="./">Open the editor</a></nav>
<div class="wrap">
<header class="hero">
<h1>${esc(t.h1)}</h1>
<p class="lede">${esc(t.lede)}</p>
<a class="cta" href="./">${esc(t.name)} now - it's free</a>
<p class="trust">Free · No signup · No watermark · Files never leave your device</p>
</header>
<section>
<h2>How it works</h2>
<ol class="steps">
${t.steps.map(([n, d]) => `<li><b>${esc(n)}</b>${esc(d)}</li>`).join('\n')}
</ol>
</section>
<section>
<h2>Why KeyPDF</h2>
<div class="grid">
${t.features.map(([n, d]) => `<div class="card"><b>${esc(n)}</b><p>${esc(d)}</p></div>`).join('\n')}
</div>
</section>
<section>
<h2>Frequently asked questions</h2>
${t.faqs.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('\n')}
</section>
<section>
<h2>More KeyPDF tools</h2>
<div class="tools">
<a href="./">PDF Editor</a>
${others.map((o) => `<a href="${o.slug}">${esc(o.name)}</a>`).join('\n')}
</div>
</section>
<footer class="footer">
<span>© 2026 KeyPDF. All rights reserved.</span>
<a href="terms-of-service.html">Terms of Service</a>
<a href="privacy.html">Privacy Policy</a>
<a href="https://x.com/keypdf_official" rel="noopener">Follow on X</a>
<a href="mailto:hi@keypdf.net">hi@keypdf.net</a>
</footer>
</div>
</body>
</html>
`;
}

// Writes one page per tool into outDir; returns the slugs for the sitemap.
export function buildSeoPages(outDir, buildStamp) {
  for (const t of TOOL_PAGES) writeFileSync(`${outDir}/${t.slug}.html`, pageHtml(t, buildStamp));
  console.log('seo pages:', TOOL_PAGES.length, 'tool pages written');
  return TOOL_PAGES.map((t) => t.slug);
}
