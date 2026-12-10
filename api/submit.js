import { SECTIONS, GROUPS, MAX_PEOPLE, validate, summaryRows, peopleRecords, docSlots } from '../lib/schema.js';
import { buildInternalPdf, buildSubmissionPdf } from '../lib/pdf.js';
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const DRIVE_ID = /^[A-Za-z0-9_-]{20,80}$/;
const FORM_NAME = 'UAE e-Invoicing (PEPPOL) Declaration';
const safeFile = s => String(s).replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);

function makeRef() {
  const ymd = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `CA-SUP-${ymd}-${rand}`;
}

const uaeTime = iso => new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Dubai', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

// Short, professional email: headline, a few key facts, and the PDF does the rest.
function emailHtml({ origin, eyebrow, title, intro, facts, note, highlight }) {
  // Optional big highlighted box naming the company, so it is clear at a glance.
  const box = highlight ? `
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;background:#fff3ec;border:1px solid #f6b48f;border-left:6px solid #ef5a1e;border-radius:10px"><tr>
          <td style="padding:14px 18px"><div style="font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#ef5a1e">${esc(highlight.label)}</div>
          <div style="margin-top:4px;font-size:24px;line-height:1.25;font-weight:700;color:#141414">${esc(highlight.name)}</div></td>
        </tr></table>` : '';
  const factRows = facts.filter(([, v]) => v).map(([k, v]) => `
    <tr>
      <td style="padding:9px 0;border-bottom:1px solid #eeeae6;color:#7a7a7a;font-size:13px;width:42%;vertical-align:top">${esc(k)}</td>
      <td style="padding:9px 0;border-bottom:1px solid #eeeae6;color:#141414;font-size:13px;font-weight:600;vertical-align:top">${esc(v)}</td>
    </tr>`).join('');
  return `<!doctype html><html><body style="margin:0;background:#f6f5f3;font-family:Arial,Helvetica,sans-serif;color:#141414">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f5f3;padding:28px 12px"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;background:#ffffff;border:1px solid #e7e5e2;border-radius:14px;overflow:hidden">
      <tr><td style="height:4px;background:linear-gradient(90deg,#e2231a,#ef5a1e,#f9a51a);background-color:#ef5a1e"></td></tr>
      <tr><td style="padding:24px 28px 6px"><img src="${origin}/compuage-logo.png" alt="CompuAge Computers L.L.C." height="38" style="display:block;height:38px;width:auto"><div style="margin-top:6px;font-size:11.5px;font-weight:700;color:#7a7a7a">TRN: 100274488400003</div></td></tr>
      <tr><td style="padding:14px 28px 0">
        <p style="margin:0 0 6px;font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#ef5a1e">${esc(eyebrow)}</p>
        <h1 style="margin:0 0 10px;font-size:20px;line-height:1.3">${esc(title)}</h1>${box}
        <p style="margin:0;color:#4a4a4a;font-size:14px;line-height:1.6">${intro}</p>
      </td></tr>
      <tr><td style="padding:16px 28px 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${factRows}</table></td></tr>
      <tr><td style="padding:14px 28px 24px">
        <table role="presentation" cellpadding="0" cellspacing="0" style="background:#fff3ec;border:1px solid #fbd6c2;border-radius:10px;width:100%"><tr>
          <td style="padding:12px 14px;font-size:13px;color:#4a4a4a;line-height:1.55">&#128206;&nbsp; ${note}</td>
        </tr></table>
      </td></tr>
      <tr><td style="padding:14px 28px 20px;border-top:1px solid #eeeae6;font-size:11.5px;color:#7a7a7a">CompuAge Computers L.L.C. &middot; ${FORM_NAME}</td></tr>
    </table>
  </td></tr></table></body></html>`;
}

// All email now goes out from CompuAge's own Google Workspace mailbox, through the Apps Script web app
// attached to the onboarding Google Sheet. One call logs the submission and sends both emails.
async function postToSheet(payload) {
  const url = process.env.SHEET_WEBHOOK_URL;
  if (!url) throw new Error('SHEET_WEBHOOK_URL is not set');
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: process.env.SHEET_SECRET || '', ...payload }) });
  const text = await r.text().catch(() => '');
  let out = null;
  try { out = JSON.parse(text); } catch { /* not JSON */ }
  if (!r.ok || !out || !out.ok) throw new Error(`Sheet webhook failed (${r.status}): ${(out && out.error) || text.slice(0, 300)}`);
  return out;
}

// Gmail accepts up to 25 MB of attachments per email (base64 counted). Bigger PDFs are shared as a link instead.
const ATTACH_LIMIT = 17 * 1024 * 1024;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });
  const { values: raw = {}, files = [], hp, invite, folderId } = req.body || {};
  // Hidden anti-spam box. Browsers can auto-fill it for real people, so never throw a submission away:
  // just note it. The required signature, declaration and documents already stop bots.
  if (hp) console.warn('Hidden anti-spam box was filled; processing normally:', String(hp).slice(0, 80));

  // Server-side validation mirrors the browser. Documents are judged only by what was actually uploaded.
  const uploads = (Array.isArray(files) ? files : []).filter(f => f && typeof f.field === 'string');
  for (const up of uploads) {
    if (!DRIVE_ID.test(String(up.id))) return res.status(400).json({ ok: false, error: 'Invalid document reference.' });
  }
  const values = { ...raw };
  for (const g of GROUPS()) values[g.name] = (Array.isArray(raw[g.name]) ? raw[g.name] : []).filter(x => x && typeof x === 'object').slice(0, MAX_PEOPLE);
  values.declaration = raw.declaration === true;
  if (String(values.signature || '').length > 800000) return res.status(400).json({ ok: false, error: 'The signature image is too large. Please clear it and sign again.' });
  const rawDocs = raw.docs && typeof raw.docs === 'object' ? raw.docs : {};
  values.docs = {};
  for (const slot of docSlots(values)) {
    const mine = uploads.filter(u => u.field === slot.key).sort((x, y) => (x.n || 0) - (y.n || 0)).slice(0, slot.max || 1);
    const d = rawDocs[slot.key] || {};
    values.docs[slot.key] = { files: mine, na: !!(slot.allowNA && d.na && !mine.length) };
  }
  const errors = validate(values);
  if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Some required details are missing. Please review the form.', errors });

  const ref = makeRef();
  const submittedAt = new Date().toISOString();
  const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
  const rows = summaryRows(values);
  const legalName = String(values.legalName).trim();
  const val = name => (rows.find(r => r.name === name) || {}).value || '';

  // Download the uploaded documents once; they go inside the PDF as annexes.
  const documents = [];
  for (const slot of docSlots(values)) {
    const d = values.docs[slot.key];
    const label = `${slot.group}: ${slot.label}`;
    // Sheet column: same for every company (no person names), e.g. "Owner / Partner 1: Passport copy".
    const col = `${String(slot.group).replace(/^(.*?\d+):.*$/, '$1')}: ${slot.label}`;
    if (d.na) { documents.push({ field: slot.key, label, col, name: `Not applicable: ${slot.naLabel || ''}`, na: true }); continue; }
    if (!d.files.length) { if (!slot.required) documents.push({ field: slot.key, label, col, name: 'Not provided (optional)', na: true }); continue; }
    for (const [n, up] of d.files.entries()) {
      const contentType = /pdf/.test(up.contentType) ? 'application/pdf' : /png/.test(up.contentType) ? 'image/png' : 'image/jpeg';
      const ext = contentType === 'application/pdf' ? 'pdf' : contentType === 'image/png' ? 'png' : 'jpg';
      documents.push({ field: slot.key, col: n ? `${col} (${n + 1})` : col, label: d.files.length > 1 ? `${label} (${n + 1} of ${d.files.length})` : label, name: up.name || `${slot.label}.${ext}`, driveId: up.id, ext, contentType, bytes: null });
    }
  }
  // Fetch the documents back from Google Drive (a few at a time); they go inside the PDF as annexes.
  const toFetch = documents.filter(d => d.driveId);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, toFetch.length) }, async () => {
    while (next < toFetch.length) {
      const d = toFetch[next++];
      try {
        const f = await postToSheet({ action: 'file', id: d.driveId });
        d.bytes = new Uint8Array(Buffer.from(f.base64, 'base64'));
        if (f.mimeType) d.contentType = f.mimeType;
      } catch (e) { console.error('Document download failed', d.field, e.message); }
    }
  }));
  if (toFetch.some(d => !d.bytes)) return res.status(502).json({ ok: false, error: 'We could not read one of your documents. Please try again.' });
  // Build the PDFs. If anything goes wrong here, the email still goes out with the original documents.
  const baseName = safeFile(`${legalName} - ${FORM_NAME} - ${ref}`);
  let internal = null, supplierPdf = null;
  try {
    internal = await buildInternalPdf({ ref, submittedAt, values, rows, documents });
  } catch (e) { console.error('Internal PDF failed', e); }
  try {
    supplierPdf = (await buildSubmissionPdf({ ref, submittedAt, values, rows, documents: documents.map(({ label, name, na }) => ({ label, name, na })), mode: 'supplier' })).bytes;
  } catch (e) { console.error('Supplier PDF failed', e); }

  const driveUrl = id => `https://drive.google.com/file/d/${id}/view`;
  const attachments = [];
  // The Google script saves the full PDF into the company's Drive folder; small ones are also attached to the email.
  const bigPdf = !!internal && internal.bytes.length > ATTACH_LIMIT;
  // Any document that could not be merged into the PDF (or every document, if the PDF failed) is attached as is.
  let attachedBytes = internal && !bigPdf ? internal.bytes.length : 0;
  const looseLinks = [];
  documents.forEach((d, i) => {
    const merged = d.na || (internal && internal.documents[i] && !/separately/.test(internal.documents[i].note));
    if (merged || !d.bytes) return;
    if (attachedBytes + d.bytes.length > ATTACH_LIMIT) { looseLinks.push(d); return; }
    attachedBytes += d.bytes.length;
    attachments.push({ name: safeFile(`${legalName} - ${d.label}.${d.ext}`), mimeType: d.contentType, base64: Buffer.from(d.bytes).toString('base64') });
  });

  const to = (process.env.MAIL_TO || 'admin@compuagedubai.com').split(',').map(s => s.trim()).filter(Boolean);
  const senderName = process.env.MAIL_SENDER_NAME || 'CompuAge Computers L.L.C.';
  const facts = [
    ['Reference', ref],
    ['Submitted', `${uaeTime(submittedAt)} (UAE)`],
    ['Filling this form as', val('party')],
    ['Registered in', [val('city'), val('emirate') || val('state'), val('country')].filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(', ')],
    ['Free Zone', val('freeZoneUae')],
    ['UAE VAT TRN', val('trn') || `Not registered (${val('vatRegistered')})`],
    ['e-Invoicing phase', val('phase')],
    ['Authorised signatory', (values.signatories || []).map(x => `${x.fullName}, ${x.designation}`).join('; ')],
    ['Primary contact', [val('contactName'), val('designation')].filter(Boolean).join(', ')],
    ['Form filled by', [val('filledByName'), val('filledByPosition')].filter(Boolean).join(', ')],
    ['Documents', `${documents.filter(d => !d.na).length} files attached${documents.some(d => d.na) ? `, ${documents.filter(d => d.na).length} not applicable or not provided` : ''}`],
    ['Company email / mobile', [val('companyEmail'), val('mobile')].filter(Boolean).join('  |  ')],
    ['Primary contact email', val('email')],
  ];

  const linkNote = bigPdf
    ? `The full submission PDF is larger than an email can carry, so it is saved in Google Drive: <a href="{{PDF_URL}}">${esc(baseName)}.pdf</a>. It contains every answer, the signed declaration and the supporting documents as annexes.`
    : internal
      ? `The full submission is attached as one PDF: <b>${esc(baseName)}.pdf</b>. It contains every answer, the signed declaration and the supporting documents as annexes.`
      : 'The supporting documents are attached. The summary PDF could not be generated this time, so please refer to the details above.';
  const extraLinks = looseLinks.length ? `<br><br>Documents too large to attach: ${looseLinks.map(d => `<a href="${driveUrl(d.driveId)}">${esc(d.label)}</a>`).join(', ')}` : '';
  // Contact email is optional: fall back to the company email, then to whoever filled in the form.
  const replyEmail = [values.email, values.companyEmail, values.filledByEmail].map(x => String(x || '').trim()).find(Boolean) || '';
  const emails = [{
    to: to.join(','), name: senderName, replyTo: replyEmail,
    subject: `${legalName} | ${FORM_NAME} (${ref})`,
    html: emailHtml({ origin, eyebrow: 'New customer / supplier submission', title: legalName, facts,
      intro: `A customer / supplier has completed the ${FORM_NAME}. The key details are below.`, note: linkNote + extraLinks }),
    attachments,
    attachPdf: !!internal && !bigPdf,
    required: true,
  }];
  if (process.env.SEND_SUPPLIER_COPY !== 'false') {
    emails.push({
      to: replyEmail, name: senderName, replyTo: to[0],
      subject: `Received: ${FORM_NAME} for ${legalName} (${ref})`,
      html: emailHtml({ origin, eyebrow: 'Submission received', title: 'Thank you, we have received your details', highlight: { label: 'Submission received for', name: legalName },
        intro: `Dear ${esc(values.contactName || values.filledByName)}, thank you for completing the ${FORM_NAME} for <b>${esc(legalName)}</b>. Our team will review the information and update your Customer / Supplier record.`,
        facts: [['Reference', ref], ['Submitted', `${uaeTime(submittedAt)} (UAE)`], ['Company', legalName]],
        note: supplierPdf ? 'A copy of your answers is attached as a PDF for your records. If anything changes, please reply to this email.' : 'If anything changes, please reply to this email.' }),
      attachments: supplierPdf ? [{ name: `${baseName}.pdf`, mimeType: 'application/pdf', base64: Buffer.from(supplierPdf).toString('base64') }] : [],
    });
  }

  const record = { Reference: ref, 'Submitted at (UAE)': new Date(submittedAt).toLocaleString('en-GB', { timeZone: 'Asia/Dubai' }) };
  for (const s of SECTIONS) for (const f of s.fields) {
    if (f.type === 'group' || f.type === 'docs' || f.type === 'signature') continue;
    // Some labels repeat across UAE and non-UAE variants of a question: keep whichever was answered.
    const row = rows.find(r => r.name === f.name);
    if (!record[f.label]) record[f.label] = row ? row.value : '';
  }
  const { cells, people } = peopleRecords(values);
  Object.assign(record, cells);
  // Clickable links in the sheet: the full PDF first, then one column per document.
  const link = (url, text) => `=HYPERLINK("${String(url).replace(/"/g, '%22')}","${text}")`;
  record['Full submission PDF'] = '{{PDF_CELL}}';     // filled in by the Google script once the PDF is saved
  record['Documents folder'] = '{{FOLDER_CELL}}';
  for (const d of documents) record[`Doc: ${d.col}`] = d.na ? d.name : link(driveUrl(d.driveId), 'Open file');
  record['Declaration accepted'] = 'Yes';
  record['Signed'] = values.signature ? 'Yes (drawn signature in the PDF)' : '';
  const peopleRows = people.map(p => ({ Reference: ref, Company: legalName, ...p }));
  const match = {
    invite: String(invite || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 40),
    emails: [values.email, values.companyEmail, values.filledByEmail].map(x => String(x || '').trim().toLowerCase()).filter(Boolean),
    ref, company: legalName,
  };

  try {
    await postToSheet({ record, people: peopleRows, emails, match,
      folder: { name: safeFile(`${legalName} - ${ref}`), folderId: DRIVE_ID.test(String(folderId || '')) ? folderId : '', ids: documents.filter(d => d.driveId).map(d => d.driveId) },
      pdf: internal ? { name: `${baseName}.pdf`, base64: Buffer.from(internal.bytes).toString('base64') } : null });
    console.log('Submission logged and emailed', ref);
  } catch (e) {
    console.error(e.message);
    return res.status(502).json({ ok: false, error: 'We could not send your submission right now. Please try again in a minute.' });
  }

  return res.status(200).json({ ok: true, ref });
}
