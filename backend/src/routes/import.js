const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { readSheet } = require('read-excel-file/node');
const { Asset, User, Vendor, VendorContact, Risk } = require('../models');
const { abgleichen } = require('../services/discoverySync');
const datei = require('../services/integrations/datei');
const { authenticate, requirePermission, hasRole } = require('../middleware/auth');
const { serverError } = require('../utils/httpError');
const { auditFromReq } = require('../services/auditService');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const router = express.Router();
const { heavyLimiter } = require('../middleware/rateLimiter');
router.use(heavyLimiter);

const TYPE_MAP = {
  anwendung: 'application', application: 'application',
  software: 'software',
  hardware: 'hardware',
  dienst: 'service', service: 'service',
  daten: 'data', data: 'data',
  information: 'information',
  prozess: 'process', process: 'process',
  personal: 'personal',
  sonstiges: 'other', other: 'other',
};
const CLASS_MAP = {
  öffentlich: 'public', public: 'public',
  intern: 'internal', internal: 'internal',
  vertraulich: 'confidential', confidential: 'confidential',
  geheim: 'secret', secret: 'secret',
};
const HOSTING_MAP = {
  'on-premise': 'on-premise', 'on_premise': 'on-premise', 'onpremise': 'on-premise',
  cloud_public: 'cloud_public', 'cloud-public': 'cloud_public', 'cloud public': 'cloud_public',
  cloud_private: 'cloud_private', 'cloud-private': 'cloud_private', 'cloud private': 'cloud_private',
  hybrid: 'hybrid',
};
const LIFECYCLE_MAP = {
  evaluierung: 'evaluation', evaluation: 'evaluation',
  produktion: 'production', production: 'production',
  wartung: 'maintenance', maintenance: 'maintenance',
  archiviert: 'archived', archived: 'archived',
};
const PATCH_MAP = {
  'up-to-date': 'up-to-date', aktuell: 'up-to-date', konform: 'up-to-date',
  pending: 'pending', ausstehend: 'pending',
  critical: 'critical', kritisch: 'critical', veraltet: 'critical',
};
const STATUS_MAP = {
  aktiv: 'active', active: 'active',
  inaktiv: 'inactive', inactive: 'inactive',
  ausgemustert: 'decommissioned', decommissioned: 'decommissioned',
};
const VVT_MAP = {
  none: 'none', kein: 'none', 'nicht verzeichnet': 'none',
  pending: 'pending', 'in arbeit': 'pending',
  complete: 'complete', vollständig: 'complete',
};
const DATA_CAT_MAP = {
  none: 'none', unbekannt: 'none',
  normal: 'normal',
  special: 'special', besonders: 'special', 'art. 9': 'special',
};

const parseBool = (val) => {
  if (!val) return false;
  const v = val.toString().toLowerCase().trim();
  return v === 'true' || v === '1' || v === 'ja' || v === 'yes';
};

const ENTITY_CONFIGS = {
  asset: {
    model: Asset,
    label: 'Assets',
    fields: [
      { key: 'name', label: 'Name', required: true, aliases: ['bezeichnung', 'asset'] },
      { key: 'type', label: 'Typ', map: TYPE_MAP, aliases: ['typ'] },
      { key: 'classification', label: 'Klassifizierung', map: CLASS_MAP, aliases: ['schutzbedarf'] },
      { key: 'description', label: 'Beschreibung' },
      { key: 'owner_email', label: 'Eigentümer-E-Mail', aliases: ['eigentümer', 'owner'] },
      { key: 'assessor_email', label: 'Bewerter-E-Mail', aliases: ['bewerter', 'assessor'] },
      { key: 'version', label: 'Version' },
      { key: 'vendor', label: 'Hersteller', aliases: ['vendor'] },
      { key: 'location', label: 'Standort', aliases: ['location'] },
      { key: 'frameworks', label: 'Frameworks (ISO, NIS2, GDPR)', type: 'array' },
      { key: 'hosting_type', label: 'Hosting', map: HOSTING_MAP },
      { key: 'lifecycle_status', label: 'Lifecycle', map: LIFECYCLE_MAP },
      { key: 'status', label: 'Status', map: STATUS_MAP },
      { key: 'nis2_relevant', label: 'NIS-2 relevant', type: 'bool' },
      { key: 'patch_status', label: 'Patch-Status', map: PATCH_MAP },
      { key: 'eol_date', label: 'EOL-Datum', type: 'date' },
      { key: 'tags', label: 'Tags', type: 'array' },
      { key: 'department', label: 'Abteilung', aliases: ['abteilung'] },
      // Der Schluessel, unter dem eine Zeile beim naechsten Import wiedererkannt
      // wird. Fehlt er, dient der Name als Schluessel — dann legt eine
      // Umbenennung in der Quelldatei einen zweiten Vorschlag an.
      { key: 'external_id', label: 'Inventarnummer / Schlüssel', aliases: ['inventarnummer', 'inventory number', 'schlüssel', 'key', 'external_id', 'asset-id', 'asset id'] },
    ]
  },
  user: {
    model: User,
    label: 'Benutzer',
    fields: [
      { key: 'name', label: 'Name', required: true },
      { key: 'email', label: 'E-Mail', required: true },
      { key: 'role', label: 'Rolle', aliases: ['role'], default: 'viewer' },
      { key: 'department', label: 'Abteilung', aliases: ['abteilung'] },
      { key: 'active', label: 'Aktiv', type: 'bool', default: true },
    ]
  },
  vendor: {
    model: Vendor,
    label: 'Dienstleister',
    fields: [
      { key: 'name', label: 'Firmenname', required: true, aliases: ['firma', 'hersteller', 'vendor'] },
      { key: 'type', label: 'Typ (it_provider, cloud_provider, etc.)', aliases: ['typ'] },
      { key: 'website', label: 'Webseite' },
      { key: 'address', label: 'Anschrift' },
      { key: 'notes', label: 'Notizen' },
      { key: 'data_processor', label: 'Auftragsverarbeiter', type: 'bool' },
      { key: 'dpa_signed', label: 'AVV unterzeichnet', type: 'bool' },
    ]
  },
  risk: {
    model: Risk,
    label: 'Risiken',
    fields: [
      { key: 'title', label: 'Titel', required: true },
      { key: 'description', label: 'Beschreibung' },
      { key: 'category', label: 'Kategorie' },
      { key: 'likelihood', label: 'Wahrscheinlichkeit', type: 'int', default: 3 },
      { key: 'impact', label: 'Auswirkung', type: 'int', default: 3 },
      { key: 'treatment', label: 'Behandlung', default: 'mitigate' },
      { key: 'status', label: 'Status', default: 'open' },
    ]
  },
  vendor_contact: {
    label: 'Firmen + Kontakte (Outlook)',
    fields: [
      { key: 'company_name', label: 'Unternehmen / Firma', required: true, aliases: ['company', 'organisation', 'firma', 'arbeitgeber'] },
      { key: 'contact_name', label: 'Name (Kontakt)', required: true, aliases: ['nachname', 'vorname', 'name', 'full name', 'display name'] },
      { key: 'email', label: 'E-Mail', aliases: ['e-mail-adresse', 'email address', 'e-mail'] },
      { key: 'phone', label: 'Telefon', aliases: ['geschäftlich', 'business phone', 'telefon geschäftlich'] },
      { key: 'role', label: 'Position / Rolle', aliases: ['job title', 'position', 'berufsgruppe'] },
      { key: 'website', label: 'Webseite (Firma)', aliases: ['web page', 'webseite', 'homepage'] },
      { key: 'address', label: 'Anschrift (Firma)', aliases: ['business address', 'straße geschäftlich', 'ort geschäftlich'] },
    ]
  }
};

// Prevent prototype pollution: block __proto__, constructor, prototype as property names
const safeHeader = (h) => {
  const k = String(h).trim();
  return (k === '__proto__' || k === 'constructor' || k === 'prototype') ? `_${k}` : k;
};

// read-excel-file returns typed cell values (string | number | boolean | Date |
// null). Coerce to the trimmed string the mapping/parsing steps expect. Dates
// are rendered as DD.MM.YYYY (UTC) to match the format the 'date' field parser
// in /process consumes.
const cellText = (v) => {
  if (v == null) return '';
  if (v instanceof Date) {
    const d = String(v.getUTCDate()).padStart(2, '0');
    const m = String(v.getUTCMonth() + 1).padStart(2, '0');
    return `${d}.${m}.${v.getUTCFullYear()}`;
  }
  return String(v).trim();
};

const readRows = async (file) => {
  let headers = [];
  const rows = [];
  if (file.originalname.endsWith('.csv')) {
    const text = file.buffer.toString('utf-8').replace(/\r/g, '');
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length === 0) return { headers, rows };
    const sep = lines[0].includes(';') ? ';' : ',';
    headers = lines[0].split(sep).map(h => safeHeader(h.replace(/^"|"$/g, '').trim()));
    for (let i = 1; i < lines.length; i++) {
      const values = lines[i].split(sep).map(v => v.replace(/^"|"$/g, '').trim());
      const rowValues = headers.map((_, idx) => values[idx] || '');
      rows.push(rowValues);
    }
  } else {
    const sheet = await readSheet(file.buffer);
    if (sheet.length === 0) return { headers, rows };
    headers = sheet[0].map(h => safeHeader(cellText(h)));
    for (let i = 1; i < sheet.length; i++) {
      const rowValues = headers.map((_, idx) => cellText(sheet[i][idx]));
      rows.push(rowValues);
    }
  }
  return { headers, rows };
};

router.post('/preview', authenticate, requirePermission('import','access','admin','assessor','it-staff'), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Keine Datei hochgeladen' });
  const type = req.body.type || 'asset';
  const config = ENTITY_CONFIGS[type];
  if (!config) return res.status(400).json({ error: 'Ungültiger Import-Typ' });

  try {
    const { headers, rows } = await readRows(req.file);
    if (rows.length === 0) return res.status(400).json({ error: 'Datei ist leer' });
    
    // Intelligent mapping
    const mapping = {};
    config.fields.forEach(f => {
      const match = headers.find(h => {
        const lh = h.toLowerCase();
        return lh === f.key.toLowerCase() || lh === f.label.toLowerCase() || (f.aliases && f.aliases.includes(lh));
      });
      if (match) mapping[f.key] = match;
    });

    // Format preview rows as objects safely for the UI
    const preview = rows.slice(0, 5).map(rowValues => {
      const obj = {};
      headers.forEach((h, idx) => {
        if (typeof h === 'string' && /^[a-zA-Z0-9äöüÄÖÜß_\s.\-()\/]+$/.test(h) && h !== '__proto__' && h !== 'constructor' && h !== 'prototype') {
          obj[h] = rowValues[idx] || '';
        } else {
          obj[`col_${idx}`] = rowValues[idx] || '';
        }
      });
      return obj;
    });

    res.json({
      headers,
      preview,
      mapping,
      totalRows: rows.length,
      fields: config.fields.map(f => ({ key: f.key, label: f.label, required: f.required }))
    });
  } catch (e) { serverError(res, e, 'import'); }
});

router.post('/process', authenticate, requirePermission('import','access','admin','assessor','it-staff'), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Keine Datei hochgeladen' });
  const type = req.body.type || 'asset';
  const mapping = JSON.parse(req.body.mapping || '{}');
  const config = ENTITY_CONFIGS[type];
  if (!config) return res.status(400).json({ error: 'Ungültiger Import-Typ' });
  // Creating users (which carry a role/active flag) is a privilege boundary —
  // restrict it to admins so a non-admin importer cannot provision admin accounts.
  if (type === 'user' && !hasRole(req.user, 'admin')) {
    return res.status(403).json({ error: 'Nur Administratoren dürfen Benutzer importieren.' });
  }

  try {
    const { headers, rows } = await readRows(req.file);
    const results = { created: 0, errors: [] };

    // Assets entstehen hier nicht. Eine Tabelle ist eine Quelle wie das
    // Monitoring: Sie schlaegt vor, das Staging sammelt, die Freigabe
    // entscheidet. Bis 3.0.0 war dieser Weg die einzige Moeglichkeit, an der
    // dokumentierten Freigabe vorbei ins Inventar zu kommen — eine Datei aus
    // einem Postfach genuegte.
    const assetVorschlaege = [];

    for (let i = 0; i < rows.length; i++) {
      const rowValues = rows[i];
      try {
        const data = {};
        for (const field of config.fields) {
          const colName = mapping[field.key];
          const colIdx = headers.indexOf(colName);
          let val = colIdx !== -1 ? rowValues[colIdx] : field.default;
          
          if (field.required && !val) throw new Error(`${field.label} fehlt`);
          
          if (field.map && val) val = field.map[val.toLowerCase()] || field.default || val;
          if (field.type === 'int') val = parseInt(val) || field.default || 0;
          if (field.type === 'bool') val = parseBool(val);
          if (field.type === 'array') val = (val || '').split(',').map(v => v.trim()).filter(Boolean);
          if (field.type === 'date' && val) {
            const d = new Date(val.split('.').reverse().join('-')); // DD.MM.YYYY to YYYY-MM-DD
            val = isNaN(d.getTime()) ? null : d;
          }

          data[field.key] = val;
        }

        // Special handling for foreign keys or complex entity types
        if (type === 'vendor_contact') {
          // 1. Find or create vendor
          // String() am Sink statt implizitem Vertrauen auf readRows(): Sequelize
          // wuerde ein Objekt als Operator-Ausdruck interpretieren (Op-Injection).
          // Die Werte sind hier bereits Strings, die Zusicherung soll aber lokal
          // an der Query stehen und nicht drei Funktionen weiter oben.
          let vendor = await Vendor.findOne({ where: { name: String(data.company_name) } });
          if (!vendor) {
            vendor = await Vendor.create({
              name: data.company_name,
              website: data.website || '',
              address: data.address || '',
              type: 'other'
            });
          }

          // 2. Create contact
          await VendorContact.create({
            vendor_id: vendor.id,
            name: data.contact_name,
            email: data.email || '',
            phone: data.phone || '',
            role: data.role || ''
          });
        } else if (type === 'asset') {
          data.owner_id = req.user.id;
          if (data.owner_email) {
            const owner = await User.findOne({ where: { email: String(data.owner_email), active: true } });
            if (owner) data.owner_id = owner.id;
          }
          data.assessor_id = data.owner_id;
          if (data.assessor_email) {
            const assessor = await User.findOne({ where: { email: String(data.assessor_email), active: true } });
            if (assessor) data.assessor_id = assessor.id;
          }

          // Asset hat keine Spalte "department". Bis hierher wurde die Angabe
          // stillschweigend verworfen: Sequelize ignoriert unbekannte
          // Attribute beim create, und das Asset entstand ja — nur ohne die
          // Abteilung, die jemand extra gepflegt hatte. Sie wird jetzt als Tag
          // gefuehrt, damit sie filterbar bleibt und nicht verschwindet.
          if (data.department) {
            data.tags = [...(Array.isArray(data.tags) ? data.tags : []), `abteilung:${data.department}`];
          }
          delete data.department;

          // Der Schluessel, unter dem die Zeile beim naechsten Import
          // wiedererkannt wird. Ohne eigene Inventarnummer der Name — dann ist
          // eine Umbenennung in der Datei ein neuer Vorschlag, kein Update.
          const schluessel = String(data.external_id || data.name).trim();
          const { name, type: assetTyp, version, vendor, location, ...rest } = data;
          assetVorschlaege.push({
            external_id: schluessel,
            name,
            // Der Standort aus einer Tabelle ist "Rack 2" oder "Serverraum",
            // keine Adresse. In die IP-Spalte gehoert er nicht — die
            // Netzwerk-Erkennung zeigt sie als IP an. Er faehrt in der payload
            // mit und wird bei der Freigabe zum Standort des Assets.
            ip: null,
            os: `Aus Datei "${req.file.originalname}", Zeile ${i + 2}`,
            vendor: vendor || null,
            version: version || null,
            asset_type: assetTyp || 'software',
            payload: datei.payloadFiltern({ ...rest, type: assetTyp, location }),
          });
          continue;
        }

        // Akzeptiert wird ein Risiko nur ueber die Freigabe mit Akzeptanzbefugnis
        // (services/riskService.js), nicht ueber eine Spalte in einer Datei.
        // Skala und Stufe prueft bzw. berechnet der Hook am Modell nach der
        // aktiven Risikomethodik.
        if (type === 'risk') {
          if (data.status === 'accepted') throw new Error('Status "accepted" nur über die Freigabe (Sign-off), nicht per Import.');
          delete data.methodology_id;
          delete data.accepted_by_id;
          delete data.accepted_at;
          delete data.accepted_until;
          // Category: key or label of an entry of the risk category list;
          // unknown values fail the row instead of creating entries.
          if (Object.prototype.hasOwnProperty.call(data, 'category')) {
            data.category = await require('../services/riskCategoryService').resolveImportValue(data.category);
          }
        }

        // Roles reach users only through groups (v3.10.0): the role column puts
        // the imported user into the group that carries that role.
        if (type === 'user') {
          const access = require('../services/accessService');
          const role = String(data.role || '').trim();
          if (role && !access.isBuiltinRole(role)) throw new Error(`Unbekannte Rolle "${role}"`);
          const created = await config.model.create({
            ...data, role: 'none',
            // The file carries no password: nobody knows this one, the user sets
            // their own through "forgot password" (or logs in with SSO).
            password_hash: await User.hashPassword(crypto.randomBytes(24).toString('hex')),
          });
          if (role) {
            const group = await access.groupForSystemRole(role);
            await require('../models').GroupMember.findOrCreate({
              where: { group_id: group.id, user_id: created.id }, defaults: { source: 'manual' },
            });
            await access.syncUserRoles([created.id]);
          }
          results.created++;
          continue;
        }

        await config.model.create(data);
        results.created++;
      } catch (e) {
        results.errors.push({ row: i + 2, error: e.message });
      }
    }

    if (type === 'asset') {
      // Doppelte Schluessel innerhalb einer Datei: der letzte gewinnt, und die
      // Zeile wird benannt. Ohne diesen Schritt liefen zwei Zeilen mit
      // demselben Schluessel nacheinander in denselben Staging-Eintrag — das
      // Ergebnis waere richtig, aber die erste Zeile waere spurlos weg.
      const nachSchluessel = new Map();
      for (const v of assetVorschlaege) {
        if (nachSchluessel.has(v.external_id)) {
          results.errors.push({
            row: '—',
            error: `Schlüssel "${v.external_id}" kommt mehrfach vor. Nur der letzte Eintrag wurde übernommen.`,
          });
        }
        nachSchluessel.set(v.external_id, v);
      }

      const abgleich = await abgleichen({
        source: datei.id,
        records: [...nachSchluessel.values()],
        zaehltBestandVollstaendig: datei.zaehltBestandVollstaendig,
      });
      results.staged = abgleich.staging_created;
      results.staged_updated = abgleich.staging_updated;
      results.assets_updated = abgleich.assets_updated;
      results.skipped_ignored = abgleich.skipped_ignored;
      results.needs_approval = true;
    }

    await auditFromReq(req, 'create', type, null, `Bulk-Import (${results.created} ${config.label})`, {
      filename: req.file.originalname,
      created: results.created,
      staged: results.staged ?? 0,
      errors: results.errors.length,
    });
    res.json(results);
  } catch (e) { serverError(res, e, 'import'); }
});

router.get('/template', authenticate, (req, res) => {
  const type = req.query.type || 'asset';
  const config = ENTITY_CONFIGS[type];
  if (!config) return res.status(400).json({ error: 'Invalid type' });

  const headers = config.fields.map(f => f.key).join(';');
  res.setHeader('Content-Type', 'text/csv;charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="isms-${type}-vorlage.csv"`);
  res.send('﻿' + headers + '\n');
});

module.exports = router;
