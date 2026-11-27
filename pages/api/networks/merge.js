// pages/api/networks/merge.js
// ΕΛΑΦΡΥ: η συγχώνευση των PDF γίνεται πλέον ΣΤΟΝ BROWSER (lib/pdfClient.js) και
// το PDF ανεβαίνει κατευθείαν στο Drive. Εδώ γίνεται ΜΟΝΟ η ενημέρωση του registry
// (σύνδεση δικτύου ↔ PDF, καταχώριση του PDF στη βιβλιοθήκη) — χωρίς επεξεργασία PDF.
//
// body: { networkId, networkName, folderId, pdfFileId, filename, questionsJson }
// response: { pdfFileId, pdfFilename }

import { getServerSession } from 'next-auth/next';
import { authOptions } from '../auth/[...nextauth]';
import { getDrive, loadRegistry, saveRegistry } from '../../../lib/drive';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const session = await getServerSession(req, res, authOptions);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });

  const { networkId, networkName, folderId, pdfFileId, filename, questionsJson } = req.body || {};
  if (!networkId || !pdfFileId || !filename) return res.status(400).json({ error: 'Missing data' });
  const targetFolder = folderId || null;

  const drive = getDrive(session.accessToken);
  try {
    // ── 4. Ενημέρωση registry ────────────────────────────────────────
    try {
      const reg = await loadRegistry(drive);

      // 4a. Ενημέρωση network metadata
      if (Array.isArray(reg.networks)) {
        const idx = reg.networks.findIndex((n) => n.id === networkId);
        if (idx >= 0) {
          reg.networks[idx].pdfFileId = pdfFileId;
          reg.networks[idx].pdfFilename = filename;
          reg.networks[idx].updatedAt = Date.now();
        }
      }

      // 4b. Καταχώρηση PDF στα αρχεία (ώστε να φαίνεται στον φάκελο)
      if (!reg.files) reg.files = [];
      const existingIdx = reg.files.findIndex((f) => f.id === pdfFileId);
      const fileEntry = {
        id: pdfFileId,
        name: filename,
        mimeType: 'application/pdf',
        networkId: networkId, // μόνιμη ταυτότητα: το αρχείο «ξέρει» το δίκτυό του
        folderId: targetFolder,
        tags: ['Δίκτυο'],
        comment: `Δίκτυο: ${networkName}`,
        info: '',
        questions: questionsJson || '',
        links: [],
        published: false,
        visibility: 'none',
        favorite: false,
        openCount: 0,
        openedAt: null,
        addedAt: Date.now(),
      };
      if (existingIdx >= 0) {
        // Ενημέρωση υπάρχοντος — κρατάμε tags/comment/info, ενημερώνουμε ερωτήσεις
        reg.files[existingIdx].name = filename;
        reg.files[existingIdx].mimeType = 'application/pdf';
        reg.files[existingIdx].networkId = networkId; // μόνιμη ταυτότητα
        reg.files[existingIdx].questions = questionsJson || '';
      } else {
        reg.files.push(fileEntry);
      }

      await saveRegistry(drive, reg);
    } catch (e) {
      // Μη κρίσιμο — το PDF δημιουργήθηκε, απλά δεν ενημερώθηκε το registry
      console.error('Registry update after merge:', e.message);
    }

    return res.status(200).json({ pdfFileId, pdfFilename: filename });
  } catch (e) {
    return res.status(500).json({ error: e.message || 'Registry update failed' });
  }
}
