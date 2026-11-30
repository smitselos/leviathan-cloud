// lib/pdfClient.js
// Δημιουργία PDF ΣΤΗ ΣΥΣΚΕΥΗ ΤΟΥ ΧΡΗΣΤΗ (browser) — όχι στον server.
// Χρησιμοποιείται για:
//   • Εκτύπωση «Με ερωτ./απαντ.» (κείμενο + σελίδα ερωτήσεων)
//   • Συγχώνευση δικτύων (πολλά κείμενα + σελίδα ερωτήσεων → ανέβασμα στο Drive)
// Ο browser κατεβάζει τα αρχεία κατευθείαν από το Google Drive με το token του
// χρήστη και τα ενώνει με το pdf-lib. Ο server του Vercel καλείται ΜΟΝΟ για τη
// μετατροπή Word → PDF (μία φορά ανά έκδοση αρχείου, μέσω /api/pdf-copy) και για
// μια μικρή ενημέρωση του registry μετά τη συγχώνευση.

const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const CODE_ORDER = ['Α', 'Β1', 'Β2', 'Β3', 'Γ', 'Δ'];

const isOfficeName = (name) => /\.(docx?|pptx?|xlsx?)$/i.test(name || '');

// ── Βιβλιοθήκες: φορτώνονται μόνο όταν χρειαστούν (δεν βαραίνουν την αρχική σελίδα) ──
let _libs = null;
async function libs() {
  if (!_libs) {
    const [pdfLib, fk] = await Promise.all([import('pdf-lib'), import('@pdf-lib/fontkit')]);
    _libs = { PDFDocument: pdfLib.PDFDocument, rgb: pdfLib.rgb, fontkit: fk.default || fk };
  }
  return _libs;
}

// ── Γραμματοσειρές από /public/fonts (στατικά αρχεία — μένουν στην cache του browser) ──
const _fontCache = {};
async function fontBytes(file) {
  if (!_fontCache[file]) {
    _fontCache[file] = fetch('/fonts/' + file).then((r) => {
      if (!r.ok) throw new Error('Δεν φορτώθηκε η γραμματοσειρά ' + file);
      return r.arrayBuffer();
    }).catch((e) => { delete _fontCache[file]; throw e; });
  }
  return _fontCache[file];
}

// ── Λήψη ενός αρχείου του Drive ως PDF (bytes) ──
export async function getFileAsPdfBytes(fileId, token, hint = {}) {
  const H = { Authorization: 'Bearer ' + token };
  let { name, mimeType } = hint;
  if (!mimeType || !name) {
    const m = await fetch(`${DRIVE}/${fileId}?fields=mimeType,name`, { headers: H });
    if (m.ok) { const d = await m.json(); mimeType = mimeType || d.mimeType; name = name || d.name; }
  }
  mimeType = mimeType || '';

  // Google Docs/Slides/Sheets → export απευθείας από τον browser
  if (mimeType.startsWith('application/vnd.google-apps.')) {
    const r = await fetch(`${DRIVE}/${fileId}/export?mimeType=application/pdf`, { headers: H });
    if (!r.ok) throw new Error('Αποτυχία μετατροπής του «' + (name || 'αρχείου') + '»');
    return r.arrayBuffer();
  }

  // Word/PowerPoint/Excel → έτοιμο PDF αντίγραφο του «Live PDF» (ο server το φτιάχνει
  // μόνο αν δεν υπάρχει ή άλλαξε το αρχείο· αλλιώς απλώς επιστρέφει το id του)
  if (isOfficeName(name) || /officedocument|msword|ms-excel|ms-powerpoint/.test(mimeType)) {
    const r = await fetch('/api/pdf-copy', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: fileId, name: name || 'file.docx', mimeType }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.pdfId) throw new Error('Αποτυχία μετατροπής του «' + (name || 'αρχείου') + '» σε PDF');
    const p = await fetch(`${DRIVE}/${d.pdfId}?alt=media`, { headers: H });
    if (!p.ok) throw new Error('Αποτυχία λήψης του PDF για το «' + (name || 'αρχείο') + '»');
    return p.arrayBuffer();
  }

  // PDF (ή οτιδήποτε άλλο) → απευθείας λήψη
  const r = await fetch(`${DRIVE}/${fileId}?alt=media`, { headers: H });
  if (!r.ok) throw new Error('Αποτυχία λήψης του «' + (name || 'αρχείου') + '»');
  return r.arrayBuffer();
}

// ── Ερωτήσεις: ομαδοποίηση ανά κωδικό (ίδια λογική με τον παλιό server) ──
export function groupQuestions(list) {
  const filtered = (list || []).filter((q) => q && q.text && String(q.text).trim());
  const grouped = CODE_ORDER
    .map((code) => {
      const texts = filtered.filter((q) => q.code === code).map((q) => String(q.text).trim());
      return texts.length ? { code, text: texts.join('\n\n') } : null;
    })
    .filter(Boolean);
  filtered.filter((q) => !q.code || !CODE_ORDER.includes(q.code))
    .forEach((q) => grouped.push({ code: '', text: String(q.text).trim() }));
  return grouped;
}

// Ερωτήσεις κάρτας (JSON string ή απλό κείμενο) → ομαδοποιημένες
export function parseCardQuestions(raw) {
  if (!raw || !String(raw).trim()) return [];
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) return groupQuestions(arr);
  } catch {}
  return String(raw).trim().split(/\n+/).filter(Boolean).map((line) => ({ code: '', text: line }));
}

// ── Σχεδίαση σελίδας ερωτήσεων (ίδια μορφοποίηση με πριν: Carlito 12, πλήρης στοίχιση) ──
async function drawQuestionPages(doc, questions, { title, titleStyle }) {
  const { rgb } = await libs();
  const font = await doc.embedFont(await fontBytes('carlito.ttf'), { subset: true });
  const fontBold = await doc.embedFont(await fontBytes('carlito-bold.ttf'), { subset: true });
  let fontTitle = fontBold;
  if (titleStyle === 'impact') {
    try { fontTitle = await doc.embedFont(await fontBytes('impact.ttf'), { subset: true }); } catch {}
  }

  const pageWidth = 595, pageHeight = 842, margin = 71, lineHeight = 18;
  const maxWidth = pageWidth - margin * 2;
  let page = doc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  if (titleStyle === 'impact') {
    page.drawText(title, { x: margin, y, size: 24, font: fontTitle, color: rgb(0.2, 0.2, 0.2) });
  } else {
    page.drawText(title, { x: margin, y, size: 16, font: fontBold, color: rgb(0, 0, 0) });
  }
  y -= lineHeight * 2.5;

  const newPageIfNeeded = () => {
    if (y < margin + lineHeight) { page = doc.addPage([pageWidth, pageHeight]); y = pageHeight - margin; }
  };

  const drawJustifiedLine = (words, size, useFont, isLast, xStart, availWidth) => {
    const startX = xStart || margin;
    const lineWidth = availWidth || maxWidth;
    newPageIfNeeded();
    if (!words.length) return;
    if (isLast || words.length === 1) {
      page.drawText(words.join(' '), { x: startX, y, size, font: useFont, color: rgb(0, 0, 0) });
    } else {
      const total = words.reduce((s, w) => s + useFont.widthOfTextAtSize(w, size), 0);
      const extra = (lineWidth - total) / (words.length - 1);
      let cx = startX;
      for (const w of words) {
        page.drawText(w, { x: cx, y, size, font: useFont, color: rgb(0, 0, 0) });
        cx += useFont.widthOfTextAtSize(w, size) + extra;
      }
    }
    y -= lineHeight;
  };

  const drawWrappedJustified = (text, size, useFont) => {
    const paragraphs = String(text).split(/\n/);
    for (let pi = 0; pi < paragraphs.length; pi++) {
      const para = paragraphs[pi].trim();
      if (!para) { y -= lineHeight * 0.6; continue; }
      let lineWords = [];
      for (const word of para.split(/\s+/)) {
        const test = [...lineWords, word].join(' ');
        if (useFont.widthOfTextAtSize(test, size) > maxWidth && lineWords.length > 0) {
          drawJustifiedLine(lineWords, size, useFont, false);
          lineWords = [word];
        } else lineWords.push(word);
      }
      if (lineWords.length) drawJustifiedLine(lineWords, size, useFont, true);
      if (pi < paragraphs.length - 1) y -= lineHeight * 0.3;
    }
  };

  for (const q of questions) {
    if (q.code) {
      const prefix = `${q.code}. `;
      const prefixWidth = fontBold.widthOfTextAtSize(prefix, 12);
      newPageIfNeeded();
      page.drawText(prefix, { x: margin, y, size: 12, font: fontBold, color: rgb(0, 0, 0) });
      const remainingWidth = maxWidth - prefixWidth;
      const fullText = q.text || '';
      const nl = fullText.indexOf('\n');
      const firstPara = (nl === -1 ? fullText : fullText.slice(0, nl)).trim();
      const restText = nl === -1 ? '' : fullText.slice(nl + 1);
      const firstWords = firstPara.split(/\s+/).filter(Boolean);
      const firstLine = [];
      for (const word of firstWords) {
        if (font.widthOfTextAtSize([...firstLine, word].join(' '), 12) > remainingWidth && firstLine.length) break;
        firstLine.push(word);
      }
      const restWords = firstWords.slice(firstLine.length);
      const isLastLine = restWords.length === 0 && !restText.trim();
      if (firstLine.length) drawJustifiedLine(firstLine, 12, font, isLastLine, margin + prefixWidth, remainingWidth);
      else y -= lineHeight;
      if (restWords.length) drawWrappedJustified(restWords.join(' '), 12, font);
      if (restText.trim()) drawWrappedJustified(restText, 12, font);
    } else {
      drawWrappedJustified(q.text || '', 12, font);
    }
    y -= 8;
  }
}

// ── Εκτύπωση «Με ερωτ./απαντ.»: κείμενο + σελίδα ερωτήσεων → Blob ──
export async function buildPdfWithQuestions(file, questionsRaw, token) {
  const { PDFDocument, fontkit } = await libs();
  const bytes = await getFileAsPdfBytes(file.id, token, { name: file.name, mimeType: file.mimeType });
  const questions = parseCardQuestions(questionsRaw);
  if (!questions.length) return new Blob([bytes], { type: 'application/pdf' });
  const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const out = await PDFDocument.create();
  out.registerFontkit(fontkit);
  (await out.copyPages(src, src.getPageIndices())).forEach((p) => out.addPage(p));
  await drawQuestionPages(out, questions, { title: 'ΕΡΩΤΗΣΕΙΣ/ΑΠΑΝΤΗΣΕΙΣ', titleStyle: 'bold' });
  return new Blob([await out.save()], { type: 'application/pdf' });
}

// ── Ανέβασμα/ενημέρωση PDF στο Drive από τον browser ──
async function uploadPdf(bytes, { name, folderId, existingId }, token) {
  const H = { Authorization: 'Bearer ' + token };
  if (existingId) {
    const r = await fetch(`${UPLOAD}/${existingId}?uploadType=media&fields=id,name`, {
      method: 'PATCH', headers: { ...H, 'Content-Type': 'application/pdf' }, body: bytes,
    });
    if (r.ok) return await r.json(); // { id, name } — το name είναι το τρέχον (ίσως μετονομασμένο) όνομα
    // ξεπερασμένο/διαγραμμένο id → συνέχισε με δημιουργία νέου
  }
  const meta = { name, mimeType: 'application/pdf' };
  if (folderId) meta.parents = [folderId];
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }));
  form.append('file', new Blob([bytes], { type: 'application/pdf' }));
  const r = await fetch(`${UPLOAD}?uploadType=multipart&fields=id,name`, { method: 'POST', headers: H, body: form });
  if (!r.ok) throw new Error('Αποτυχία αποθήκευσης του PDF στο Drive');
  return await r.json(); // { id, name }
}

// ── Συγχώνευση δικτύου στον browser ──
// network: { id, name, folderId, pdfFileId?, items:[{ fileId, name, questions:[{code,text,selected}] }] }
// Επιστρέφει { ok, d:{ pdfFileId, pdfFilename } | { error } } — ίδιο σχήμα με την παλιά απάντηση του server
export async function mergeNetworkInBrowser(network, token) {
  try {
    const { PDFDocument, fontkit } = await libs();
    const out = await PDFDocument.create();
    out.registerFontkit(fontkit);
    const failed = [];

    for (const item of network.items || []) {
      try {
        const bytes = await getFileAsPdfBytes(item.fileId, token, { name: item.name });
        const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
        (await out.copyPages(src, src.getPageIndices())).forEach((p) => out.addPage(p));
      } catch (e) {
        failed.push(item.name || item.fileId);
      }
    }

    const rawQs = (network.items || []).flatMap((it) => it.questions || []).filter((q) => q.text && String(q.text).trim());
    const hasSel = rawQs.some((q) => typeof q.selected === 'boolean');
    const questions = groupQuestions(hasSel ? rawQs.filter((q) => q.selected === true) : rawQs);
    if (questions.length) await drawQuestionPages(out, questions, { title: 'ΕΡΩΤΗΣΕΙΣ', titleStyle: 'impact' });

    if (out.getPageCount() === 0) return { ok: false, d: { error: 'Κανένα κείμενο δεν μπόρεσε να φορτωθεί' } };

    // Νέο PDF → «{όνομα δικτύου}.pdf»· σε ανανέωση κρατιέται το τρέχον όνομα στο Drive
    // (ώστε να μη χάνεται μια μετονομασία του χρήστη)
    const up = await uploadPdf(await out.save(), {
      name: `${network.name}.pdf`, folderId: network.folderId || null, existingId: network.pdfFileId || null,
    }, token);
    const pdfFileId = up.id;
    const filename = up.name || `${network.name}.pdf`;

    // Μικρή ενημέρωση registry στον server (χωρίς επεξεργασία PDF)
    try {
      await fetch('/api/networks/merge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          networkId: network.id, folderId: network.folderId || null, networkName: network.name,
          pdfFileId, filename, questionsJson: questions.length ? JSON.stringify(questions) : '',
        }),
      });
    } catch {}

    return { ok: true, d: { pdfFileId, pdfFilename: filename, failed } };
  } catch (e) {
    return { ok: false, d: { error: e.message || 'Σφάλμα συγχώνευσης' } };
  }
}

// ── Προβολή αρχείου στον browser (χωρίς τον server) ──
// Επιστρέφει Blob έτοιμο για <iframe>/νέα καρτέλα:
//   Google Docs → PDF (export από τον browser) · Word → έτοιμο PDF «Live PDF»
//   PDF/εικόνες → απευθείας από το Drive. Για HTML επιστρέφει null (ο server
//   χρειάζεται για την ένεση του κουμπιού εκτύπωσης) — ο καλών χρησιμοποιεί /api/file.
export function isHtmlName(name, mimeType) {
  return /\.html?$/i.test(name || '') || mimeType === 'text/html';
}
export async function fetchViewBlob(fileId, token, hint = {}) {
  if (!token) throw new Error('no token');
  const H = { Authorization: 'Bearer ' + token };
  let { name, mimeType } = hint;
  if (!mimeType || !name) {
    const m = await fetch(`${DRIVE}/${fileId}?fields=mimeType,name`, { headers: H });
    if (!m.ok) throw new Error('meta ' + m.status);
    const d = await m.json(); mimeType = mimeType || d.mimeType || ''; name = name || d.name || '';
  }
  if (isHtmlName(name, mimeType)) return null;
  if ((mimeType || '').startsWith('application/vnd.google-apps.') || isOfficeName(name) || /officedocument|msword|ms-excel|ms-powerpoint/.test(mimeType || '')) {
    const bytes = await getFileAsPdfBytes(fileId, token, { name, mimeType });
    return new Blob([bytes], { type: 'application/pdf' });
  }
  const r = await fetch(`${DRIVE}/${fileId}?alt=media`, { headers: H });
  if (!r.ok) throw new Error('media ' + r.status);
  const b = await r.blob();
  return b.type ? b : new Blob([b], { type: mimeType || 'application/octet-stream' });
}
