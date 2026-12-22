const router = require('express').Router();
const { apiLimiter } = require('../middleware/rateLimiter');
router.use(apiLimiter);
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { Op } = require('sequelize');
const rateLimit = require('express-rate-limit');
const { Policy, PolicyVersion, Asset, Reminder, Notification, User, Control, PolicyAcknowledgment, sequelize } = require('../models');
const { authenticate, requirePermission } = require('../middleware/auth');
const { onlyRoles } = require('../services/accessService');
const { auditFromReq } = require('../services/auditService');
const { uploadSubdir, POLICIES_SUBDIR } = require('../services/uploadStorage');
const { requestError } = require('../utils/httpError');

// Rate limiting for policy downloads to mitigate DoS (CWE-770)
const downloadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 60, // Limit each IP to 60 downloads per 5 minutes
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Zu viele Download-Anfragen. Bitte warten Sie 5 Minuten.' }
});

// Unter UPLOAD_DIR, nicht relativ zum Arbeitsverzeichnis. Bis 3.3.1 stand hier
// path.resolve('uploads/policies') — auf einer Bare-Installation lagen die
// Richtlinien dadurch ausserhalb von UPLOAD_DIR und fehlten in jeder Sicherung.
// Den Umzug der vorhandenen Dateien erledigt uploadStorage beim Start.
const POLICIES_DIR = uploadSubdir(POLICIES_SUBDIR);

// Was in file_url gespeichert wird: die bisherige relative Form. Gelesen wird
// ohnehin nur der Dateiname (safePolicyPath), und so stehen alte und neue
// Zeilen gleich da — ohne dass ein absoluter Serverpfad in Datenbank,
// API-Antworten und Sicherungen wandert.
const storedPolicyPath = (filename) => path.posix.join('uploads', POLICIES_SUBDIR, filename);
const ALLOWED_MIME_TYPES = ['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'];
const ALLOWED_EXTENSIONS = ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.txt'];
const MAX_UPLOAD_SIZE = 20 * 1024 * 1024; // 20 MB

// Server-side extension -> MIME map for inline rendering, mirrors documents.js.
// Only these types may be served with `Content-Disposition: inline`; everything
// else (e.g. Word/Excel) falls back to a forced download, since browsers can't
// render Office formats in an <iframe> anyway. MIME is derived from the
// (validated) extension, never trusted from client input.
const INLINE_MIME = {
  '.pdf': 'application/pdf',
};

const MAGIC_BYTES = {
  '.pdf':  [0x25, 0x50, 0x44, 0x46],
  '.docx': [0x50, 0x4B, 0x03, 0x04],
  '.xlsx': [0x50, 0x4B, 0x03, 0x04],
  '.doc':  [0xD0, 0xCF, 0x11, 0xE0],
  '.xls':  [0xD0, 0xCF, 0x11, 0xE0],
};

const checkMagicBytes = (filePath, ext) => {
  const expected = MAGIC_BYTES[ext];
  if (!expected) return true;
  try {
    const buf = Buffer.alloc(expected.length);
    const fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, expected.length, 0);
    fs.closeSync(fd);
    return Buffer.from(expected).equals(buf);
  } catch {
    return false;
  }
};

// Resolve an uploaded/stored policy file to an absolute path confined to
// POLICIES_DIR. Strips any directory component and rejects escapes so the value —
// which originates from the uploaded filename — can never be used to read/delete
// files outside the policies directory (CWE-22 path injection).
const safePolicyPath = (filePath) => {
  if (!filePath) return null;
  const resolved = path.resolve(POLICIES_DIR, path.basename(String(filePath)));
  if (resolved !== POLICIES_DIR && !resolved.startsWith(POLICIES_DIR + path.sep)) return null;
  return resolved;
};

// File metadata is derived server-side from the multer upload — never accept it
// from the request body. Both handlers spread the remaining body into the model,
// so without this a client could set file_url on a policy created without an
// upload and steer the download/delete handlers at an arbitrary stored file.
const stripFileMeta = ({ file_url: _u, original_filename: _n, file_hash: _h, ...rest }) => rest;

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, POLICIES_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, Date.now() + '-' + safeName + ext);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_SIZE },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) return cb(new Error('Nicht erlaubter Dateityp. Erlaubt: PDF, Word, Excel, Text.'));
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) return cb(new Error('Nicht erlaubter MIME-Typ.'));
    cb(null, true);
  },
});

if (!fs.existsSync(POLICIES_DIR)) fs.mkdirSync(POLICIES_DIR, { recursive: true });

// Contracts are hidden from users who are only IT staff or viewers — in the list
// and on every path to the file itself.
const mayReadPolicy = (user, policy) => policy.category !== 'contract' || !onlyRoles(user, 'it-staff', 'viewer');

// List all policies
router.get('/', authenticate, requirePermission('policies','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), async (req, res) => {
  try {
    const isRestricted = onlyRoles(req.user, 'it-staff', 'viewer');
    const where = {};
    if (isRestricted) {
      where.category = { [Op.ne]: 'contract' };
    }

    const policies = await Policy.findAll({
      where,
      include: [
        { model: Asset, as: 'assets', attributes: ['id', 'name'] },
        { model: Control, as: 'controls', attributes: ['id', 'code', 'title'] },
        { model: PolicyVersion, as: 'history', attributes: ['id', 'version', 'created_at'] }
      ],
      order: [['title', 'ASC']]
    });
    res.json(policies);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Interner Serverfehler' }); }
});

// Create policy (Admin, Assessor or DPO)
router.post('/', authenticate, requirePermission('policies','create','admin','assessor','dpo'), upload.single('file'), async (req, res) => {
  try {
    const { asset_ids, control_ids, ...data } = stripFileMeta(req.body);
    
    // Sanitize dates
    if (data.valid_from === '' || data.valid_from === 'Invalid date') data.valid_from = null;
    if (data.valid_until === '' || data.valid_until === 'Invalid date') data.valid_until = null;

    if (req.file) {
      const ext = path.extname(req.file.originalname).toLowerCase();
      const filePath = safePolicyPath(req.file.path);
      if (!filePath) return res.status(400).json({ error: 'Ungültiger Dateipfad.' });
      if (!checkMagicBytes(filePath, ext)) {
        fs.unlink(filePath, () => {});
        return res.status(400).json({ error: 'Dateiinhalt stimmt nicht mit dem deklarierten Dateityp überein.' });
      }
      data.file_url = storedPolicyPath(req.file.filename);
      data.original_filename = req.file.originalname;
      data.file_hash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    }
    const policy = await Policy.create(data);
    
    if (asset_ids) {
      const ids = Array.isArray(asset_ids) ? asset_ids : JSON.parse(asset_ids);
      await policy.setAssets(ids);
    }
    if (control_ids) {
      const ids = Array.isArray(control_ids) ? control_ids : JSON.parse(control_ids);
      await policy.setControls(ids);
    }
    
    await auditFromReq(req, 'create', 'document', policy.id, policy.title, { version: policy.version });
    res.status(201).json(policy);
  } catch (e) { requestError(res, e, 'policies'); }
});

// Update policy (PUT) - Supports version updates and file replacement
router.put('/:id', authenticate, requirePermission('policies','edit','admin','assessor','dpo'), upload.single('file'), async (req, res) => {
  try {
    const policy = await Policy.findByPk(req.params.id);
    if (!policy) return res.status(404).json({ error: 'Dokument nicht gefunden' });

    const { asset_ids, control_ids, ...data } = stripFileMeta(req.body);

    // Sanitize dates
    if (data.valid_from === '' || data.valid_from === 'Invalid date') data.valid_from = null;
    if (data.valid_until === '' || data.valid_until === 'Invalid date') data.valid_until = null;

    const before = { title: policy.title, version: policy.version, status: policy.status, file_url: policy.file_url };

    if (req.file) {
      const ext = path.extname(req.file.originalname).toLowerCase();
      const filePath = safePolicyPath(req.file.path);
      if (!filePath) return res.status(400).json({ error: 'Ungültiger Dateipfad.' });
      if (!checkMagicBytes(filePath, ext)) {
        fs.unlink(filePath, () => {});
        return res.status(400).json({ error: 'Dateiinhalt stimmt nicht mit dem deklarierten Dateityp überein.' });
      }
      // Archive the old file as a version entry — only if the policy already had a file
      // (policy.file_url is null when created without a file; PolicyVersion.file_url is NOT NULL)
      if (policy.file_url) {
        await PolicyVersion.create({
          policy_id: policy.id,
          version: policy.version,
          file_url: policy.file_url,
          original_filename: policy.original_filename,
          file_hash: policy.file_hash,
          created_by: req.user.id,
          notes: `Automatische Archivierung bei Update auf v${data.version || '?'}`
        });
      }

      data.file_url = storedPolicyPath(req.file.filename);
      data.original_filename = req.file.originalname;
      data.file_hash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    }

    await policy.update(data);
    
    if (asset_ids) {
      const ids = Array.isArray(asset_ids) ? asset_ids : JSON.parse(asset_ids);
      await policy.setAssets(ids);

      // Workflow: If a contract or DPA is updated with a new file, trigger an assessment review
      if (req.file && (policy.category === 'contract' || policy.category === 'dpa')) {
        const assets = await Asset.findAll({ where: { id: ids } });
        const in7Days = new Date();
        in7Days.setDate(in7Days.getDate() + 7);
        const dueDateStr = in7Days.toISOString().split('T')[0];

        // Collect all payloads first, then bulk-insert in two queries
        const reminderPayloads = [];
        const notifPayloads = [];

        for (const asset of assets) {
          reminderPayloads.push({
            asset_id: asset.id,
            due_date: dueDateStr,
            status: 'pending',
            notes: `System-Erinnerung: Das verknüpfte Dokument "${policy.title}" wurde aktualisiert. Bitte prüfen Sie die Risikobewertung / Schutzbedarfsfeststellung des Assets.`
          });

          const notifyUsers = new Set([asset.owner_id, asset.assessor_id].filter(Boolean));
          for (const uid of notifyUsers) {
            notifPayloads.push({
              user_id: uid,
              actor_id: req.user.id,
              type: 'system',
              title: 'Dokument aktualisiert (Review erforderlich)',
              content: `Das verknüpfte Dokument "${policy.title}" wurde von ${req.user.name} aktualisiert. Eine Neubewertung von "${asset.name}" wird empfohlen.`,
              link: `/assets/${asset.id}`
            });
          }
        }

        if (reminderPayloads.length > 0) await Reminder.bulkCreate(reminderPayloads);
        if (notifPayloads.length > 0) await Notification.bulkCreate(notifPayloads);
      }
    }

    if (control_ids) {
      const ids = Array.isArray(control_ids) ? control_ids : JSON.parse(control_ids);
      await policy.setControls(ids);
    }

    await auditFromReq(req, 'update', 'document', policy.id, policy.title, { before, after: { title: policy.title, version: policy.version, status: policy.status } });
    res.json(policy);
  } catch (e) { requestError(res, e, 'policies'); }
});

const verifyFileHash = async (filePath, storedHash) => {
  if (!storedHash) return true;
  const computed = await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', d => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
  return computed === storedHash;
};

// Download old version
router.get('/:id/versions/:versionId/download', authenticate, requirePermission('policies','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), downloadLimiter, async (req, res) => {
  try {
    const version = await PolicyVersion.findOne({ where: { id: req.params.versionId, policy_id: req.params.id } });
    if (!version) return res.status(404).json({ error: 'Version nicht gefunden' });
    const parent = await Policy.findByPk(version.policy_id, { attributes: ['id', 'category'] });
    if (!parent || !mayReadPolicy(req.user, parent)) return res.status(403).json({ error: 'Verboten' });
    const filePath = safePolicyPath(version.file_url);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'Datei nicht vorhanden' });
    if (!await verifyFileHash(filePath, version.file_hash)) {
      console.error(`[Security] Integrity check failed for policy version ${version.id}`);
      return res.status(500).json({ error: 'Dateiintegrität konnte nicht verifiziert werden.' });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Content-SHA256', version.file_hash || '');
    const versionInlineMime = INLINE_MIME[path.extname(version.original_filename || '').toLowerCase()];
    if (req.query.inline === 'true' && versionInlineMime) {
      res.setHeader('Content-Type', versionInlineMime);
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(version.original_filename)}"`);
      return res.sendFile(filePath);
    }
    res.download(filePath, version.original_filename);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Interner Serverfehler' }); }
});

// Download policy file
router.get('/:id/download', authenticate, requirePermission('policies','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), downloadLimiter, async (req, res) => {
  try {
    const policy = await Policy.findByPk(req.params.id);
    if (!policy || !policy.file_url) return res.status(404).json({ error: 'Datei nicht gefunden' });
    if (!mayReadPolicy(req.user, policy)) return res.status(403).json({ error: 'Verboten' });
    const filePath = safePolicyPath(policy.file_url);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'Datei nicht vorhanden' });
    if (!await verifyFileHash(filePath, policy.file_hash)) {
      console.error(`[Security] Integrity check failed for policy ${policy.id}`);
      return res.status(500).json({ error: 'Dateiintegrität konnte nicht verifiziert werden.' });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Content-SHA256', policy.file_hash || '');
    const policyInlineMime = INLINE_MIME[path.extname(policy.original_filename || '').toLowerCase()];
    if (req.query.inline === 'true' && policyInlineMime) {
      res.setHeader('Content-Type', policyInlineMime);
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(policy.original_filename)}"`);
      return res.sendFile(filePath);
    }
    res.download(filePath, policy.original_filename);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Interner Serverfehler' }); }
});

// Delete policy
router.delete('/:id', authenticate, requirePermission('policies','delete','admin'), async (req, res) => {
  try {
    const policy = await Policy.findByPk(req.params.id);
    if (!policy) return res.status(404).json({ error: 'Not found' });
    
    // Order matters: the database rows go first, in one transaction, and the
    // files only after it commits. The other way round — which is what this did —
    // meant a failing DELETE left the policy in the library with its file already
    // gone from disk, so every download from then on 404s. A file left behind
    // after a successful delete is untidy; a policy row pointing at nothing is
    // broken, and in an ISMS it is broken evidence.
    const versions = await PolicyVersion.findAll({ where: { policy_id: policy.id } });

    await sequelize.transaction(async (t) => {
      await PolicyVersion.destroy({ where: { policy_id: policy.id }, transaction: t });
      await policy.destroy({ transaction: t });
    });

    for (const url of [policy.file_url, ...versions.map(v => v.file_url)]) {
      const p = safePolicyPath(url);
      try {
        if (p && fs.existsSync(p)) fs.unlinkSync(p);
      } catch (err) {
        // The record is already gone; a stuck file is a housekeeping matter, not
        // a reason to report the deletion as failed.
        console.error('[Policies] Datei konnte nicht entfernt werden:', p, err.message);
      }
    }
    await auditFromReq(req, 'delete', 'document', policy.id, policy.title, { version: policy.version, files: versions.length + (policy.file_url ? 1 : 0) });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Interner Serverfehler' }); }
});

// Policy acknowledgment endpoints — /acknowledgments/me must be before /:id/... routes
router.get('/acknowledgments/me', authenticate, async (req, res) => {
  try {
    const acks = await PolicyAcknowledgment.findAll({ where: { user_id: req.user.id } });
    res.json(acks);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Interner Serverfehler' }); }
});

router.post('/:id/acknowledge', authenticate, async (req, res) => {
  try {
    const policy = await Policy.findByPk(req.params.id);
    if (!policy) return res.status(404).json({ error: 'Richtlinie nicht gefunden' });
    const existing = await PolicyAcknowledgment.findOne({ where: { policy_id: req.params.id, user_id: req.user.id } });
    if (existing) {
      await existing.update({ acknowledged_at: new Date() });
      return res.json(existing);
    }
    const ack = await PolicyAcknowledgment.create({ policy_id: req.params.id, user_id: req.user.id, acknowledged_at: new Date() });
    await auditFromReq(req, 'acknowledge', 'policy', Number(req.params.id), policy.title, {});
    res.status(201).json(ack);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Interner Serverfehler' }); }
});

router.get('/:id/acknowledgments', authenticate, requirePermission('policies','acknowledgments','admin','assessor','dpo'), async (req, res) => {
  try {
    const acks = await PolicyAcknowledgment.findAll({
      where: { policy_id: req.params.id },
      include: [{ model: User, as: 'user', attributes: ['id', 'name', 'email'] }],
      order: [['acknowledged_at', 'DESC']],
    });
    res.json(acks);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Interner Serverfehler' }); }
});

module.exports = router;
// Additive export of the path-confinement helper so other modules (the document
// analysis engine) can resolve a Policy's on-disk path without a second,
// potentially drifting copy of this security-sensitive confinement logic.
module.exports.safePolicyPath = safePolicyPath;
module.exports.mayReadPolicy = mayReadPolicy;
