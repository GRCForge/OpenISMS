const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Op } = require('sequelize');
const rateLimit = require('express-rate-limit');
const { Document, User, Asset, Incident, Vendor, PentestProject, Audit, AiSystem } = require('../models');
const { authenticate, requireWriteAccess, requirePermission, canViewAsset, hasRole } = require('../middleware/auth');
const { onlyRoles } = require('../services/accessService');
const { serverError, requestError } = require('../utils/httpError');
const { auditFromReq } = require('../services/auditService');

// Rate limiting for document download endpoint to mitigate DoS (CWE-770)
const downloadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 60, // Limit each IP to 60 downloads per 5 minutes
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Zu viele Download-Anfragen. Bitte warten Sie 5 Minuten.' }
});

// Rate limiting for document deletion endpoint to mitigate DoS (CWE-770)
const deleteLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 30, // Limit each IP to 30 deletions per 5 minutes
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Zu viele Lösch-Anfragen. Bitte warten Sie 5 Minuten.' }
});

const UPLOAD_DIR = require('../services/uploadStorage').uploadRoot();
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const getSafePath = (filename) => {
  if (!filename) return null;
  // Ensure we are only looking at the base name to prevent relative path injections
  const safeFilename = path.basename(filename);
  const fullPath = path.resolve(path.join(UPLOAD_DIR, safeFilename));
  // Double check that the resolved path is still within UPLOAD_DIR
  if (!fullPath.startsWith(UPLOAD_DIR + path.sep) && fullPath !== UPLOAD_DIR) return null;
  return fullPath;
};

const ALLOWED_EXT = ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.png', '.jpg', '.jpeg', '.zip'];

// Server-side extension -> MIME map for inline rendering. Only these types may be
// served with `Content-Disposition: inline`; everything else is forced to download.
// The MIME is derived here, never from the client-supplied upload header, to avoid
// content-type confusion (e.g. a .txt uploaded as text/html rendering as HTML).
const INLINE_MIME = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

// it-staff and viewer roles must not access contract documents (mirrors the list filter).
// IT staff and viewers do not see contracts; any other role of the user lifts that.
const canAccessContract = (user) => !onlyRoles(user, 'it-staff', 'viewer');

// Rollen, die Lieferanten-Details sehen (GET /api/vendors/:id, vendors.view_details).
const VENDOR_DETAIL_FALLBACK = ['admin', 'assessor', 'it-staff', 'dpo'];

const toId = (v) => {
  const n = Number.parseInt(String(v), 10);
  return Number.isInteger(n) && n > 0 && String(n) === String(v).trim() ? n : null;
};

/**
 * Darf der Aufrufer das Objekt sehen, an dem das Dokument haengt?
 *
 * Dokumente erben die Sichtbarkeit ihres Objekts. Bis hierher prueften die
 * Dokument-Routen nur die Modul-Berechtigung: Ein Benutzer, dem
 * GET /api/assets/:id mit 403 antwortet (fremdes Asset), konnte dessen Dokumente
 * trotzdem auflisten und herunterladen, die Rolle owner sie sogar loeschen; dpo
 * und it-staff kamen an Belege von Vorfaellen ausserhalb ihres Bereichs, jede
 * Rolle an Lieferanten-Dokumente ohne vendors.view_details. Die Kommentare am
 * Asset (routes/comments.js) hatten die Pruefung bereits.
 *
 * Pentests, Audits und KI-Systeme (3.12.0) kennen keine Sicht je Datensatz: Hier
 * gilt dieselbe Regel wie auf deren Routen, Leserecht und eingeschaltetes Modul.
 * Beides wird hier geprueft, weil Analyse, BSI-Nachweise und MCP nicht ueber
 * diese Routen laufen.
 */
const ALL_ROLES = ['admin', 'owner', 'assessor', 'viewer', 'it-staff', 'dpo', 'employee', 'management'];

const mayViewRecords = async (user, module, moduleKey) => {
  if (moduleKey) {
    const { getModules } = require('../middleware/modules');
    if (!(await getModules())[moduleKey]) return false;
  }
  const { decide } = require('../services/permissionService');
  return decide(user, module, 'view', ALL_ROLES);
};

// Every kind of record a document can belong to: column (Document.PARENT_FIELDS),
// route parameter, audit entity, and who may see the record.
const PARENTS = [
  {
    field: 'asset_id', param: 'assetId', entity: 'asset',
    load: (id) => Asset.findByPk(id, { attributes: ['id', 'owner_id', 'assessor_id'] }),
    allowed: (req, asset) => canViewAsset(req, asset),
  },
  {
    field: 'vendor_id', param: 'vendorId', entity: 'vendor',
    load: (id) => Vendor.findByPk(id, { attributes: ['id'] }),
    allowed: (req) => require('../services/permissionService').decide(req.user, 'vendors', 'view_details', VENDOR_DETAIL_FALLBACK),
  },
  {
    field: 'incident_id', param: 'incidentId', entity: 'incident',
    load: async (id) => {
      const incident = await Incident.findByPk(id, { attributes: ['id', 'deleted', 'is_security_incident', 'is_gdpr_incident'] });
      return incident && !incident.deleted ? incident : null;
    },
    allowed: (req, incident) => require('../services/incidentVisibility').canAccessIncident(req.user, incident),
  },
  {
    field: 'pentest_id', param: 'pentestId', entity: 'pentest_project',
    load: (id) => PentestProject.findByPk(id, { attributes: ['id'] }),
    allowed: (req) => mayViewRecords(req.user, 'pentests', 'pentest'),
  },
  {
    field: 'audit_id', param: 'auditId', entity: 'audit',
    load: (id) => Audit.findByPk(id, { attributes: ['id'] }),
    allowed: (req) => mayViewRecords(req.user, 'compliance_audits'),
  },
  {
    field: 'ai_system_id', param: 'aiSystemId', entity: 'ai_system',
    load: (id) => AiSystem.findByPk(id, { attributes: ['id'] }),
    allowed: (req) => mayViewRecords(req.user, 'ai_act', 'ai_act'),
  },
];

/** @returns {Promise<true|400|403|404>} */
const parentAccess = async (req, field, rawId) => {
  const parent = PARENTS.find((p) => p.field === field);
  const id = toId(rawId);
  if (!parent || !id) return 400;
  const record = await parent.load(id);
  if (!record) return 404;
  return (await parent.allowed(req, record)) ? true : 403;
};

const PARENT_ERRORS = {
  400: 'Gültige ID des zugehörigen Objekts erforderlich',
  403: 'Verboten',
  404: 'Nicht gefunden',
};

// Vor multer eingehaengt, damit ein abgewiesener Upload gar nicht erst auf die Platte kommt.
// Setzt req.docParent = { field, entity, id } fuer die Handler.
const requireParentAccess = async (req, res, next) => {
  try {
    const parent = PARENTS.find((p) => req.params[p.param] !== undefined);
    const verdict = parent ? await parentAccess(req, parent.field, req.params[parent.param]) : 400;
    if (verdict !== true) return res.status(verdict).json({ error: PARENT_ERRORS[verdict] });
    req.docParent = { field: parent.field, entity: parent.entity, id: toId(req.params[parent.param]) };
    return next();
  } catch (e) { serverError(res, e, 'documents'); }
};

/**
 * Sichtbarkeit anhand des gespeicherten Dokuments: Dokumentanalyse, BSI-Nachweise, MCP.
 *
 * Ein Dokument ohne Objektbezug (Objekt geloescht) erreichen nur Administratoren
 * und Assessoren; bis 3.11.1 galt dafuer allein die Modul-Berechtigung. Fehlt eine
 * der Spalten, weil die Abfrage sie nicht geladen hat, wird nachgeladen: Ein nicht
 * geladener Bezug darf nicht als "kein Bezug" gelten.
 */
const canAccessDocumentParent = async (req, doc) => {
  let row = doc;
  if (Document.PARENT_FIELDS.some((f) => doc[f] === undefined)) {
    row = doc.id ? await Document.findByPk(doc.id, { attributes: ['id', ...Document.PARENT_FIELDS] }) : null;
    if (!row) return false;
  }
  const refs = Document.PARENT_FIELDS.filter((f) => row[f] != null);
  if (!refs.length) return hasRole(req.user, 'admin', 'assessor');
  for (const f of refs) if ((await parentAccess(req, f, row[f])) !== true) return false;
  return true;
};

const MAGIC_BYTES = {
  '.pdf':  [0x25, 0x50, 0x44, 0x46],
  '.zip':  [0x50, 0x4B, 0x03, 0x04],
  '.docx': [0x50, 0x4B, 0x03, 0x04],
  '.xlsx': [0x50, 0x4B, 0x03, 0x04],
  '.pptx': [0x50, 0x4B, 0x03, 0x04],
  '.doc':  [0xD0, 0xCF, 0x11, 0xE0],
  '.xls':  [0xD0, 0xCF, 0x11, 0xE0],
  '.ppt':  [0xD0, 0xCF, 0x11, 0xE0],
  '.png':  [0x89, 0x50, 0x4E, 0x47],
  '.jpg':  [0xFF, 0xD8, 0xFF],
  '.jpeg': [0xFF, 0xD8, 0xFF],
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

const CATEGORIES = Document.getAttributes().category.values;

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const secureRandom = crypto.randomBytes(16).toString('hex');
    cb(null, `${Date.now()}-${secureRandom}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXT.includes(ext)) cb(null, true);
    else cb(new Error(`Dateityp nicht erlaubt. Erlaubt: ${ALLOWED_EXT.join(', ')}`));
  },
});

const router = express.Router({ mergeParams: true });
const { apiLimiter } = require('../middleware/rateLimiter');
router.use(apiLimiter);

router.get('/', authenticate, requirePermission('documents','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), requireParentAccess, async (req, res) => {
  try {
    const isRestricted = onlyRoles(req.user, 'it-staff', 'viewer');
    const where = { [req.docParent.field]: req.docParent.id };

    if (isRestricted) {
      where.category = { [Op.ne]: 'contract' };
    }

    const docs = await Document.findAll({
      where,
      include: [{ model: User, as: 'uploader', attributes: ['id', 'name'] }],
      order: [['created_at', 'DESC']],
    });
    res.json(docs);
  } catch (e) { serverError(res, e, 'documents'); }
});

router.post('/', authenticate, requirePermission('documents','upload','admin','owner','assessor','it-staff','dpo'), requireWriteAccess(), requireParentAccess, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Keine Datei hochgeladen' });

    const ext = path.extname(req.file.originalname).toLowerCase();
    const uploadedPath = getSafePath(req.file.filename);
    const category = req.body.category || 'other';
    if (!CATEGORIES.includes(category)) {
      if (uploadedPath) fs.unlink(uploadedPath, () => {});
      return res.status(400).json({ error: `Ungültige Dokumentkategorie. Erlaubt: ${CATEGORIES.join(', ')}` });
    }
    if (!checkMagicBytes(uploadedPath, ext)) {
      if (uploadedPath) fs.unlink(uploadedPath, () => {});
      return res.status(400).json({ error: 'Dateiinhalt stimmt nicht mit der Dateiendung überein' });
    }

    const fileHash = crypto.createHash('sha256').update(fs.readFileSync(uploadedPath)).digest('hex');

    const docData = {
      uploaded_by: req.user.id,
      filename: req.file.filename,
      original_name: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size,
      category,
      description: req.body.description || '',
      file_hash: fileHash,
      [req.docParent.field]: req.docParent.id,
    };

    const doc = await Document.create(docData);
    await auditFromReq(req, 'create', req.docParent.entity, req.docParent.id, req.file.originalname, {
      document_id: doc.id, category: doc.category, size: doc.size,
    });
    
    const withUploader = await Document.findByPk(doc.id, {
      include: [{ model: User, as: 'uploader', attributes: ['id', 'name'] }],
    });
    res.status(201).json(withUploader);
  } catch (e) {
    if (req.file) {
      const safe = getSafePath(req.file.filename);
      if (safe) fs.unlink(safe, () => {});
    }
    requestError(res, e, 'documents');
  }
});

router.get('/:docId/download', authenticate, requirePermission('documents','download','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), downloadLimiter, requireParentAccess, async (req, res) => {
  try {
    const doc = await Document.findByPk(toId(req.params.docId));
    if (!doc) return res.status(404).json({ error: 'Nicht gefunden' });

    if (doc[req.docParent.field] !== req.docParent.id) return res.status(403).json({ error: 'Verboten' });
    if (doc.category === 'contract' && !canAccessContract(req.user)) {
      return res.status(403).json({ error: 'Verboten' });
    }

    const filePath = getSafePath(doc.filename);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'Datei nicht gefunden' });

    if (doc.file_hash) {
      const computedHash = await new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('data', d => hash.update(d));
        stream.on('end', () => resolve(hash.digest('hex')));
        stream.on('error', reject);
      });
      if (computedHash !== doc.file_hash) {
        console.error(`[Security] Integrity check failed for document ${doc.id}`);
        return res.status(500).json({ error: 'Dateiintegrität konnte nicht verifiziert werden.' });
      }
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Content-SHA256', doc.file_hash || '');
    // Only render inline for an explicit server-side safe-type allowlist, with a
    // MIME derived from the (validated) extension — never from the client-supplied
    // upload header. Anything else is served as an attachment. This prevents a
    // .txt uploaded as text/html from being rendered as HTML (stored XSS).
    const ext = path.extname(doc.original_name || '').toLowerCase();
    const inlineMime = INLINE_MIME[ext];
    if (req.query.inline === 'true' && inlineMime) {
      res.setHeader('Content-Type', inlineMime);
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(doc.original_name)}"`);
      return res.sendFile(filePath);
    }

    res.download(filePath, doc.original_name);
  } catch (e) { serverError(res, e, 'documents'); }
});

router.delete('/:docId', authenticate, requirePermission('documents','delete','admin','owner','assessor','it-staff','dpo'), requireWriteAccess(), deleteLimiter, requireParentAccess, async (req, res) => {
  try {
    const doc = await Document.findByPk(toId(req.params.docId));
    if (!doc) return res.status(404).json({ error: 'Nicht gefunden' });

    if (doc[req.docParent.field] !== req.docParent.id) return res.status(403).json({ error: 'Verboten' });
    if (doc.category === 'contract' && !canAccessContract(req.user)) {
      return res.status(403).json({ error: 'Verboten' });
    }

    const filePath = getSafePath(doc.filename);
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);

    await doc.destroy();
    await auditFromReq(req, 'delete', req.docParent.entity, req.docParent.id, doc.original_name, { document_id: doc.id, category: doc.category, file_hash: doc.file_hash });
    res.json({ message: 'Dokument gelöscht' });
  } catch (e) { serverError(res, e, 'documents'); }
});

module.exports = router;
// Additive export of the path-confinement helper so other modules (the document
// analysis engine) can resolve a Document's on-disk path without a second,
// potentially drifting copy of this security-sensitive confinement logic.
module.exports.getSafePath = getSafePath;
module.exports.canAccessDocumentParent = canAccessDocumentParent;
module.exports.parentAccess = parentAccess;
module.exports.PARENTS = PARENTS;
