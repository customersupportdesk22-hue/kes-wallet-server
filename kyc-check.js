// KYC photo checks, run BEFORE anything is uploaded or saved.
// Rejects: photos that are not a Kenyan ID, blurry/unreadable IDs, the same photo used in several slots,
// IDs whose number does not match what the customer typed, selfies with no face.
const crypto = require('crypto');
const { aiGenerate, aiConfigured, parseDataUrl } = require('./ai');

const MIN_BYTES = 25 * 1024;          // tiny files are thumbnails / screenshots of nothing
const MAX_AI_BYTES = 4.5 * 1024 * 1024; // vision APIs reject larger images

const SYSTEM = [
  'You are a strict document-screening assistant for a Kenyan lender. You are shown ONE photo submitted for KYC.',
  'Kenyan National ID (new card): FRONT shows "JAMHURI YA KENYA / REPUBLIC OF KENYA", serial number, ID number, full names,',
  'date of birth, sex, district of birth, place of issue, a portrait photo and a fingerprint box. BACK shows district/division/location/sub-location,',
  'a card number, a signature line and 3 lines of machine-readable text starting "IDKYA". Old-style IDs and Maisha Namba cards are also valid IDs.',
  'Posters, flyers, memes, screenshots, other countries\' IDs, driving licences, passports, receipts, random objects, photos of a screen, or photocopies are NOT valid.',
  'Judge only what is visible. Never guess text you cannot read.',
  'Reply with ONLY JSON: {"type":"id_front|id_back|selfie|other","readable":true|false,"blurry":true|false,"glare_or_cropped":true|false,',
  '"face_visible":true|false,"id_number":"digits or null","name":"as printed or null","confidence":0-1,"note":"max 12 words"}',
  '"readable" means every printed field could be read by a human clerk. "face_visible" is for a clear human face.'
].join(' ');

const KRA_SYSTEM = [
  'You are a strict document-screening assistant for a Kenyan lender. You are shown ONE photo submitted as a KRA PIN certificate.',
  'A genuine KRA PIN certificate shows "KENYA REVENUE AUTHORITY" (KRA logo), the title "PIN Certificate" / "Personal Identification Number", the taxpayer name and a PIN of one letter, nine digits and one letter (for example A123456789Z).',
  'Random photos, rooms, people, IDs, screenshots of chats, other documents or blank pages are NOT a KRA certificate.',
  'Judge only what is visible. Never guess text you cannot read.',
  'Reply with ONLY JSON: {"is_kra_certificate":true|false,"readable":true|false,"blurry":true|false,"pin":"as printed or null","confidence":0-1,"note":"max 12 words"}'
].join(' ');

async function inspectKra(img) {
  const raw = await aiGenerate({
    system: KRA_SYSTEM,
    messages: [{ role: 'user', content: 'Is this a clear KRA PIN certificate? Classify the photo.' }],
    images: [img], json: true, maxTokens: 250, vision: true
  });
  try { return JSON.parse(raw); } catch (_) { return null; }
}

async function inspectOne(img, expected) {
  const raw = await aiGenerate({
    system: SYSTEM,
    messages: [{ role: 'user', content: 'Slot the customer claims this is: ' + expected + '. Classify the photo.' }],
    images: [img], json: true, maxTokens: 300, vision: true
  });
  try { return JSON.parse(raw); } catch (_) { return null; }
}

const digits = (s) => String(s || '').replace(/\D/g, '');

/**
 * validateKycPhotos({ idFrontPhoto, idBackPhoto, selfiePhoto, idNumber, fullName })
 * -> { ok, status: 'passed'|'failed'|'unchecked', issues: [{ field, code, message }], extracted }
 * `issues` messages are written for the customer; show them in the app so they can retake.
 */
async function validateKycPhotos({ idFrontPhoto, idBackPhoto, selfiePhoto, idNumber, fullName, kraCertificate, kraPin }) {
  const issues = [];
  const slots = [
    { field: 'idFrontPhoto', label: 'ID front', expect: 'id_front', src: idFrontPhoto },
    { field: 'idBackPhoto', label: 'ID back', expect: 'id_back', src: idBackPhoto },
    { field: 'selfiePhoto', label: 'Selfie', expect: 'selfie', src: selfiePhoto }
  ];

  // 1) Basic file checks (no AI needed)
  const seen = new Map();
  for (const s of slots) {
    s.img = parseDataUrl(s.src);
    if (!s.img) { issues.push({ field: s.field, code: 'bad_file', message: s.label + ': please upload a JPG or PNG photo.' }); continue; }
    const bytes = Math.floor(s.img.data.length * 0.75);
    s.bytes = bytes;
    if (bytes < MIN_BYTES) issues.push({ field: s.field, code: 'too_small', message: s.label + ' is too small or low quality. Take a closer, clearer photo.' });
    const h = crypto.createHash('sha256').update(s.img.data).digest('hex');
    if (seen.has(h)) {
      issues.push({ field: s.field, code: 'duplicate', message: s.label + ' is the same photo as ' + seen.get(h) + '. Each slot needs its own photo.' });
    } else seen.set(h, s.label);
  }
  const kraImg = parseDataUrl(kraCertificate && kraCertificate.data);
  if (kraCertificate && kraCertificate.data && kraImg) {
    const kb = Math.floor(kraImg.data.length * 0.75);
    if (kb < MIN_BYTES) issues.push({ field: 'kraCertificate', code: 'too_small', message: 'KRA certificate is too small or low quality. Capture the whole certificate clearly.' });
    const kh = crypto.createHash('sha256').update(kraImg.data).digest('hex');
    if (seen.has(kh)) issues.push({ field: 'kraCertificate', code: 'duplicate', message: 'KRA certificate is the same photo as ' + seen.get(kh) + '. Use your real KRA PIN certificate.' });
  }
  if (issues.length) return { ok: false, status: 'failed', issues, extracted: {} };

  // 2) AI inspection
  if (!aiConfigured()) {
    return { ok: process.env.KYC_AI_STRICT !== 'true', status: 'unchecked', issues: [], extracted: {} };
  }
  const extracted = {};
  try {
    const kraPromise = (kraImg && Math.floor(kraImg.data.length * 0.75) <= MAX_AI_BYTES) ? inspectKra(kraImg).catch(() => null) : Promise.resolve(undefined);
    const results = await Promise.all(slots.map((s) => {
      if (s.bytes > MAX_AI_BYTES) return Promise.resolve({ tooBig: true });
      return inspectOne(s.img, s.label);
    }));
    slots.forEach((s, i) => {
      const r = results[i];
      if (!r) { issues.push({ field: s.field, code: 'unreadable_result', message: s.label + ' could not be checked. Please retake it.' }); return; }
      if (r.tooBig) return; // too large to scan; leave for the human reviewer
      if (s.expect === 'selfie') {
        if (r.type === 'id_front' || r.type === 'id_back') issues.push({ field: s.field, code: 'wrong_type', message: 'Selfie: this looks like an ID. Take a selfie of your face.' });
        else if (r.type === 'other' || !r.face_visible) issues.push({ field: s.field, code: 'no_face', message: 'Selfie: we cannot see your face. Take a clear selfie in good light.' });
        else if (r.blurry) issues.push({ field: s.field, code: 'blurry', message: 'Selfie is blurry. Hold still and retake.' });
        return;
      }
      if (r.type === 'other') {
        issues.push({ field: s.field, code: 'not_id', message: s.label + ': this is not a Kenyan ID. Upload a photo of your actual National ID card.' });
        return;
      }
      if (r.type !== s.expect) {
        const swapped = r.type === 'id_front' || r.type === 'id_back';
        issues.push({ field: s.field, code: swapped ? 'swapped' : 'wrong_type',
          message: swapped ? s.label + ': you uploaded the ' + (r.type === 'id_front' ? 'front' : 'back') + ' here. Swap the photos.' : s.label + ' does not look like the correct side of the ID.' });
        return;
      }
      if (r.blurry || r.readable === false) issues.push({ field: s.field, code: 'blurry', message: s.label + ' is blurry or unreadable. Place the ID flat in good light, fill the frame and retake.' });
      else if (r.glare_or_cropped) issues.push({ field: s.field, code: 'glare_or_cropped', message: s.label + ' has glare or is cut off. Show all four corners without reflection.' });
      if (s.expect === 'id_front') { extracted.id_number = digits(r.id_number) || null; extracted.name = r.name || null; }
    });

    const kr = await kraPromise;   // undefined = PDF / too big: left for the human reviewer
    if (kr === null) issues.push({ field: 'kraCertificate', code: 'unreadable_result', message: 'KRA certificate could not be checked. Please retake it.' });
    else if (kr) {
      if (!kr.is_kra_certificate) issues.push({ field: 'kraCertificate', code: 'not_kra', message: 'KRA certificate: this is not a KRA PIN certificate. Upload or capture your real KRA PIN certificate (it shows "Kenya Revenue Authority" and your PIN).' });
      else if (kr.blurry || kr.readable === false) issues.push({ field: 'kraCertificate', code: 'blurry', message: 'KRA certificate is blurry or unreadable. Place it flat in good light and retake it.' });
      else if (kr.pin && kraPin && String(kr.pin).replace(/\s/g, '').toUpperCase() !== String(kraPin).replace(/\s/g, '').toUpperCase()) {
        issues.push({ field: 'kraPin', code: 'pin_mismatch', message: 'The KRA PIN you typed does not match the PIN on the certificate. Check it and try again.' });
      }
    }

    // 3) Cross-check ID number and name typed by the customer vs the card (only when we could read it)
    if (!issues.length && extracted.id_number && digits(idNumber) && extracted.id_number !== digits(idNumber)) {
      issues.push({ field: 'idNumber', code: 'id_mismatch', message: 'The ID number you typed does not match the number on the ID photo. Check it and try again.' });
    }
    if (!issues.length && extracted.name && fullName) {
      const a = String(extracted.name).toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const b = String(fullName).toLowerCase();
      if (a.length && !a.some((w) => b.includes(w))) {
        issues.push({ field: 'fullName', code: 'name_mismatch', message: 'The name you entered does not match the name on the ID.' });
      }
    }
  } catch (e) {
    console.error('KYC AI check failed:', e.message);
    return { ok: process.env.KYC_AI_STRICT !== 'true', status: 'unchecked', issues: [], extracted: {} };
  }
  return { ok: !issues.length, status: issues.length ? 'failed' : 'passed', issues, extracted };
}

/**
 * precheckPhoto(dataUrl, expect)  expect: 'id_front' | 'id_back' | 'selfie'
 * Quick single-photo check used by the live camera. FAILS OPEN: if AI is off, busy, slow or unsure,
 * the photo is accepted (the full check still runs on submit). Returns { ok, message }.
 */
async function precheckPhoto(dataUrl, expect) {
  if (!aiConfigured()) return { ok: true, checked: false };
  const img = parseDataUrl(dataUrl);
  if (!img || Math.floor(img.data.length * 0.75) > MAX_AI_BYTES) return { ok: true, checked: false };
  const label = expect === 'id_back' ? 'ID back' : expect === 'selfie' ? 'Selfie' : 'ID front';
  let r = null;
  try { r = await inspectOne(img, label); } catch (e) { return { ok: true, checked: false }; }
  if (!r || typeof r !== 'object') return { ok: true, checked: false };
  const conf = Number(r.confidence);
  if (expect === 'selfie') {
    if (r.type === 'id_front' || r.type === 'id_back') return { ok: false, checked: true, message: 'This looks like an ID. Take a selfie of your face.' };
    if (r.type === 'other' || r.face_visible === false) return { ok: false, checked: true, message: 'We cannot see your face. Look at the camera in good light.' };
    return { ok: true, checked: true };
  }
  if (r.type === 'other' && !(conf < 0.5)) return { ok: false, checked: true, message: 'This is not a Kenyan ID card. Point the camera at your ID.' };
  if ((r.type === 'id_front' || r.type === 'id_back') && r.type !== expect) {
    return { ok: false, checked: true, message: 'This is the ' + (r.type === 'id_front' ? 'front' : 'back') + ' of the ID. Show the ' + (expect === 'id_front' ? 'front' : 'back') + ' instead.' };
  }
  if (r.type === expect && (r.readable === false || r.blurry)) return { ok: false, checked: true, message: 'The ID text is not readable. Hold steady in good light.' };
  if (r.type === expect && r.glare_or_cropped) return { ok: false, checked: true, message: 'Glare or cut-off corners. Show all four corners without reflection.' };
  return { ok: true, checked: true };
}

module.exports = { validateKycPhotos, precheckPhoto };
