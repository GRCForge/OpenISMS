const router = require('express').Router();
const { heavyLimiter } = require('../middleware/rateLimiter');
router.use(heavyLimiter);
const path = require('path');
const fs = require('fs');
// archiver 8 hat die Schnittstelle geaendert: Das Modul exportiert keine
// aufrufbare Funktion mehr, sondern Klassen je Format. Der bisherige Aufruf
// archiver('zip', ...) endete deshalb seit dem Versionssprung in
// "TypeError: archiver is not a function" - und damit lief JEDER Backup-Export
// in einen HTTP 500, ohne dass es jemandem auffiel, weil der Fehler erst beim
// Herunterladen auftritt und nicht beim Start.
const { ZipArchive } = require('archiver');
const { PassThrough } = require('stream');
const AdmZip = require('adm-zip');
const multer = require('multer');
const { authenticate, requirePermission } = require('../middleware/auth');
const { sequelize, Document, Template, Policy, PolicyVersion } = require('../models');
const { auditFromReq } = require('../services/auditService');
const pg = require('../utils/pgSchema');
const { rebuild: graphRebuild, istVerfuegbar: graphVerfuegbar } = require('../services/graphService');

const {
  uploadRoot, sicherungsDateien, dateienEinspielen, verweisePruefen,
} = require('../services/uploadStorage');

const UPLOAD_DIR = uploadRoot();
const DATEI_MODELLE = { Document, Template, Policy, PolicyVersion };
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024 * 1024 } }); // 1 GB

// Read app version once at startup. The VERSION file sits at the repo root in dev
// (backend/src/routes/../../../VERSION) but next to the app root in the Docker image
// (/app/VERSION → ../../VERSION). Try both, then APP_VERSION, before giving up.
const ISMS_VERSION = (() => {
  if (process.env.APP_VERSION) return process.env.APP_VERSION;
  for (const p of [path.join(__dirname, '../../../VERSION'), path.join(__dirname, '../../VERSION')]) {
    try { const v = fs.readFileSync(p, 'utf8').trim(); if (v) return v; } catch { /* try next */ }
  }
  return 'unknown';
})();

// Max raw size for database.json before we even attempt JSON.parse (DoS guard)
const DB_JSON_MAX_BYTES = 512 * 1024 * 1024; // 512 MB

router.use(authenticate);


// Writes { "table": [ …rows… ], … } to a stream without ever holding more than one
// batch in memory. Rows are paged by primary key where there is a single-column
// one; tables without it (junction tables, and they are small) are read in one go,
// because LIMIT/OFFSET without a stable sort can skip or repeat rows.
const EXPORT_BATCH_SIZE = 500;

async function streamDatabaseJson(stream, tableNames, counts) {
  const write = (chunk) => new Promise((resolve, reject) => {
    if (stream.write(chunk)) return resolve();
    stream.once('drain', resolve);
    stream.once('error', reject);
  });

  try {
    await write('{');
    let firstTable = true;
    for (const tbl of tableNames) {
      await write(`${firstTable ? '' : ','}\n${JSON.stringify(tbl)}:[`);
      firstTable = false;

      // Nur ein EINSPALTIGER Primaerschluessel taugt zum Blaettern. Die
      // Verknuepfungstabellen haben zusammengesetzte - dort liefert die
      // Funktion null und die Tabelle wird am Stueck gelesen (sie sind klein).
      const pk = await pg.primaerschluessel(sequelize, tbl);

      let firstRow = true;
      const emit = async (rows) => {
        for (const row of rows) {
          await write((firstRow ? '' : ',') + JSON.stringify(row));
          firstRow = false;
        }
      };

      if (!pk || counts[tbl] <= EXPORT_BATCH_SIZE) {
        const [rows] = await sequelize.query(`SELECT * FROM ${pg.quote(tbl)}`); // NOSONAR(javascript:S3649) - tbl aus information_schema, zusaetzlich quotiert
        await emit(rows);
      } else {
        let after = null;
        for (;;) {
          const [rows] = await sequelize.query(
            after === null
              ? `SELECT * FROM ${pg.quote(tbl)} ORDER BY ${pg.quote(pk)} LIMIT ${EXPORT_BATCH_SIZE}` // NOSONAR(javascript:S3649) - Bezeichner aus dem Systemkatalog, zusaetzlich quotiert
              : `SELECT * FROM ${pg.quote(tbl)} WHERE ${pg.quote(pk)} > ? ORDER BY ${pg.quote(pk)} LIMIT ${EXPORT_BATCH_SIZE}`, // NOSONAR(javascript:S3649)
            after === null ? {} : { replacements: [after] }
          );
          if (!rows.length) break;
          await emit(rows);
          after = rows[rows.length - 1][pk];
          if (rows.length < EXPORT_BATCH_SIZE) break;
        }
      }
      await write(']');
    }
    await write('\n}');
    stream.end();
  } catch (e) {
    // Destroy rather than end: a truncated database.json must not look complete.
    stream.destroy(e);
    throw e;
  }
}

// GET /api/admin/backup/export  — streams a zip download
router.get('/export', requirePermission('backup','export','admin'), async (req, res) => {
  try {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="isms-backup-${timestamp}.zip"`);

    const archive = new ZipArchive({ zlib: { level: 6 } });
    archive.on('error', err => { if (!res.headersSent) res.status(500).end(); console.error('[Backup]', err); });
    archive.pipe(res);

    // Alle Tabellen roh auslesen - so kommen auch die Verknuepfungstabellen mit.
    // pg.tabellen() beschraenkt sich auf current_schema(): Die Knoten- und
    // Kantentabellen von Apache AGE liegen in eigenen Schemata und gehoeren
    // nicht ins Backup, sie werden beim Wiederherstellen aus den Tabellen neu
    // erzeugt.
    const tableNames = await pg.tabellen(sequelize);

    // Row counts up front: they belong in the metadata, and they let the export
    // below decide per table whether it needs to page at all.
    const counts = {};
    for (const tbl of tableNames) {
      const [[{ cnt }]] = await sequelize.query(`SELECT COUNT(*) AS cnt FROM ${pg.quote(tbl)}`); // NOSONAR(javascript:S3649) - tbl aus information_schema
      counts[tbl] = Number(cnt);
    }

    // Die Dateien vorab auflisten statt archive.directory(): So geht nichts
    // mit, was nicht in eine Sicherung gehoert (das einmalige Admin-Passwort),
    // und die Metadaten koennen sagen, was drin ist. Dazu die Gegenprobe, ob
    // jede Datei, auf die die Datenbank verweist, auch da ist — sonst ist eine
    // Sicherung unvollstaendig, ohne dass es irgendwo stuende.
    const dateien = sicherungsDateien();
    const dateiBytes = dateien.reduce((summe, d) => {
      try { return summe + fs.statSync(d.abs).size; } catch { return summe; }
    }, 0);
    const verweise = await verweisePruefen(DATEI_MODELLE);

    const meta = {
      isms_version: ISMS_VERSION,
      exported_at: new Date().toISOString(),
      tables: counts,
      files: {
        count: dateien.length,
        bytes: dateiBytes,
        referenced: verweise.geprueft,
        missing: verweise.fehlend,
        missing_by_type: verweise.je_art,
      },
    };

    archive.append(JSON.stringify(meta, null, 2), { name: 'backup-meta.json' });

    // database.json is streamed rather than built in memory. The previous version
    // held every row of every table in a single object and then ran
    // JSON.stringify over it, so peak memory was roughly twice the database —
    // enough to take the container down on an installation of any size, at the
    // exact moment an operator is trying to get their data out.
    const dbStream = new PassThrough();
    archive.append(dbStream, { name: 'database.json' });

    for (const d of dateien) archive.file(d.abs, { name: `uploads/${d.rel}` });

    await Promise.all([
      streamDatabaseJson(dbStream, tableNames, counts),
      archive.finalize(),
    ]);
    await auditFromReq(req, 'create', 'settings', null, 'Backup-Export', {
      tables: tableNames.length,
      rows: Object.values(counts).reduce((a, b) => a + b, 0),
      files: dateien.length,
      files_missing: verweise.fehlend,
    });
    if (verweise.fehlend) {
      console.warn(`[Backup export] ${verweise.fehlend} Datenbankeintrag/-eintraege verweisen auf Dateien, die fehlen — die Sicherung ist insoweit unvollstaendig.`);
    }
  } catch (e) {
    console.error('[Backup export]', e);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Export fehlgeschlagen. Details im Server-Log.' });
    } else {
      // The zip is already on the wire, so there is no status code left to send.
      // Tearing the connection down makes the download fail visibly instead of
      // handing the operator a truncated archive that looks complete.
      res.destroy(e);
    }
  }
});

// GET /api/admin/backup/info  — returns last export info + current DB stats
router.get('/info', requirePermission('backup','info','admin'), async (req, res) => {
  try {
    const tableNames = await pg.tabellen(sequelize);
    const counts = {};
    for (const tbl of tableNames) {
      const [[{ cnt }]] = await sequelize.query(`SELECT COUNT(*) AS cnt FROM ${pg.quote(tbl)}`); // NOSONAR(javascript:S3649) - tbl aus information_schema
      counts[tbl] = Number(cnt);
    }
    const uploadSizeBytes = await getDirSize(UPLOAD_DIR);
    res.json({ tables: counts, upload_size_bytes: uploadSizeBytes, isms_version: ISMS_VERSION });
  } catch (e) {
    console.error('[Backup info]', e);
    res.status(500).json({ error: 'Systeminfo konnte nicht geladen werden.' });
  }
});

// POST /api/admin/backup/preview  — returns metadata from a zip without restoring
const uploadPreview = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024 * 1024 } });
router.post('/preview', requirePermission('backup','restore','admin'), uploadPreview.single('backup'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Keine Datei' });
  try {
    const zip = new AdmZip(req.file.buffer);
    const metaEntry = zip.getEntry('backup-meta.json');
    if (!metaEntry) return res.status(400).json({ error: 'Ungültige Backup-Datei' });
    const meta = JSON.parse(metaEntry.getData().toString('utf8'));
    // Include version compatibility hint
    meta._current_version = ISMS_VERSION;
    res.json(meta);
  } catch (e) {
    console.error('[Backup preview]', e);
    res.status(400).json({ error: 'Backup-Datei konnte nicht gelesen werden.' });
  }
});

// POST /api/admin/backup/restore  — accepts zip, validates, restores
router.post('/restore', requirePermission('backup','restore','admin'), upload.single('backup'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Keine Backup-Datei übergeben.' });

  try {
    const zip = new AdmZip(req.file.buffer);

    const metaEntry = zip.getEntry('backup-meta.json');
    if (!metaEntry) return res.status(400).json({ error: 'Ungültige Backup-Datei: backup-meta.json fehlt.' });

    let meta;
    try {
      meta = JSON.parse(metaEntry.getData().toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'backup-meta.json ist kein gültiges JSON.' });
    }

    const dbEntry = zip.getEntry('database.json');
    if (!dbEntry) return res.status(400).json({ error: 'Ungültige Backup-Datei: database.json fehlt.' });

    // Guard against oversized payloads before JSON.parse (DoS protection)
    const rawDb = dbEntry.getData();
    if (rawDb.length > DB_JSON_MAX_BYTES) {
      return res.status(400).json({ error: `database.json überschreitet das Limit von 512 MB.` });
    }

    let dbDump;
    try {
      dbDump = JSON.parse(rawDb.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'database.json ist kein gültiges JSON.' });
    }

    if (typeof dbDump !== 'object' || dbDump === null || Array.isArray(dbDump)) {
      return res.status(400).json({ error: 'Ungültiges Backup-Format: database.json muss ein Objekt sein.' });
    }

    // Build whitelist of actual DB tables to prevent SQL injection via backup table names
    const allowedTables = new Set(await pg.tabellen(sequelize));

    const backupTables = Object.keys(dbDump);
    const unknownTables = backupTables.filter(t => !allowedTables.has(t));
    if (unknownTables.length) {
      return res.status(400).json({ error: `Unbekannte Tabellen im Backup: ${unknownTables.join(', ')}` });
    }

    // Tables this database has but the backup does not (an older backup restored
    // into a newer schema, typically). Restore only truncates what it is about to
    // refill, so those keep their current rows — which is the safe behaviour, but
    // it leaves the installation in a mixed state. Silence about it was the
    // problem: the operator had no way to tell. Their row counts go into the
    // response and the audit entry.
    const untouchedTables = {};
    for (const tbl of allowedTables) {
      if (backupTables.includes(tbl)) continue;
      const [[{ cnt }]] = await sequelize.query(`SELECT COUNT(*) AS cnt FROM ${pg.quote(tbl)}`); // NOSONAR(javascript:S3649) - tbl aus information_schema
      if (Number(cnt) > 0) untouchedTables[tbl] = Number(cnt);
    }

    // VORAB PRUEFEN, NICHT UNTERWEGS SCHEITERN
    //
    // Das Einspielen braucht session_replication_role = 'replica': Die Tabellen
    // kommen in der Reihenfolge des Backups, nicht in Abhaengigkeitsreihenfolge,
    // also verweist zwischendurch zwangslaeufig etwas ins Leere. Unter MySQL
    // hiess das SET FOREIGN_KEY_CHECKS = 0. Nebenbei legt es die Graph-Trigger
    // stille, was hier erwuenscht ist - der Graph wird danach am Stueck neu
    // aufgebaut statt zeilenweise.
    //
    // Die Pruefung steht VOR der eigentlichen Transaktion, und das ist der
    // Punkt: PostgreSQL bricht bei JEDEM Fehler die ganze Transaktion ab. Ein
    // fehlgeschlagenes SET innerhalb der Transaktion abzufangen und
    // weiterzumachen ist deshalb unmoeglich - jede Folgeanweisung beantwortet
    // die Datenbank nur noch mit "aktuelle Transaktion wurde abgebrochen", und
    // genau diese nichtssagende Meldung bekam der Betreiber zu sehen statt der
    // Ursache.
    //
    // Geprueft wird in einer eigenen, wegwerfbaren Transaktion.
    let darfTriggerStilllegen = false;
    try {
      await sequelize.transaction(async (probe) => {
        await sequelize.query("SET LOCAL session_replication_role = 'replica'", { transaction: probe });
      });
      darfTriggerStilllegen = true;
    } catch { /* fehlende Rechte - wird unten benannt */ }

    if (!darfTriggerStilllegen) {
      // Lieber gar nicht anfangen als auf halbem Weg abbrechen. Die Meldung
      // sagt, was fehlt, statt den Betreiber raten zu lassen.
      return res.status(412).json({
        error: 'Wiederherstellen nicht moeglich: Der Datenbankbenutzer darf '
          + '"session_replication_role" nicht setzen. Ohne das laesst sich die '
          + 'Fremdschluesselpruefung waehrend des Einspielens nicht aussetzen, und '
          + 'die Daten kaemen nur teilweise an. Im mitgelieferten Docker-Setup ist '
          + 'das gegeben; bei einer extern betriebenen Datenbank braucht der '
          + 'Benutzer dafuer Superuser-Rechte (oder die Wiederherstellung erfolgt '
          + 'ausserhalb der Anwendung, etwa mit pg_restore).',
      });
    }

    // Wiederherstellen in EINER Transaktion.
    await sequelize.transaction(async (t) => {
      await sequelize.query("SET LOCAL session_replication_role = 'replica'", { transaction: t });
      try {
        // Truncate all tables that are in the backup (tbl is allowlist-validated above)
        for (const tbl of backupTables) {
          await sequelize.query(`DELETE FROM ${pg.quote(tbl)}`, { transaction: t }); // NOSONAR(javascript:S3649) - tbl gegen die Tabellenliste der DB geprueft
        }

        // Re-insert all rows table by table in batches.
        // Column names are validated against the live DB schema to prevent injection
        // via a crafted backup file (defence-in-depth on top of the table allowlist).
        for (const [tbl, rows] of Object.entries(dbDump)) {
          if (!Array.isArray(rows) || !rows.length) continue;

          // Fetch actual column names AND types from the DB so we never use
          // backup-supplied identifiers raw, and so we can normalize values per type.
          const colTypes = await pg.spalten(sequelize, tbl, { transaction: t });
          const safeCols = Object.keys(colTypes);
          if (!safeCols.length) continue;

          const cols = safeCols.map(c => pg.quote(c)).join(', ');
          const safeRows = rows.map(row => {
            const normalized = {};
            for (const col of safeCols) {
              normalized[col] = normalizeValue(colTypes[col], row[col]);
            }
            return normalized;
          });

          const batchSize = 200;
          try {
            for (let i = 0; i < safeRows.length; i += batchSize) {
              const batch = safeRows.slice(i, i + batchSize);
              const placeholders = batch.map(() => `(${safeCols.map(() => '?').join(', ')})`).join(', ');
              const values = batch.flatMap(row => safeCols.map(col => row[col]));
              await sequelize.query(
                `INSERT INTO ${pg.quote(tbl)} (${cols}) VALUES ${placeholders}`,
                { replacements: values, transaction: t }
              );
            }
          } catch (err) {
            // Surface which table failed so a bad restore is diagnosable.
            throw new Error(`Restore in Tabelle '${tbl}' fehlgeschlagen: ${err.message}`);
          }
        }
      } catch (err) {
        // Weiterreichen, damit die Transaktion zurueckrollt. SET LOCAL endet
        // mit ihr, ein Zuruecksetzen von Hand waere ueberfluessig - und nach
        // einem Fehler sogar schaedlich, weil es in der bereits abgebrochenen
        // Transaktion selbst scheitern und die Ursache verdecken wuerde.
        throw err;
      }

      // Die Sequenzen nachziehen, SOLANGE die Transaktion noch offen ist.
      // Ohne das stuende jede id-Sequenz weiter auf ihrem alten Wert, und der
      // erste neu angelegte Datensatz liefe in einen Schluesselkonflikt -
      // nicht beim Wiederherstellen, sondern irgendwann danach.
      await pg.sequenzenAusgleichen(sequelize, { transaction: t });
    });

    // Der Graph wurde waehrend des Einspielens absichtlich nicht mitgefuehrt
    // (die Trigger lagen still). Jetzt aus den wiederhergestellten Tabellen
    // neu aufbauen - sie sind die fuehrende Quelle, der Graph ihre Projektion.
    if (graphVerfuegbar()) {
      try {
        const z = await graphRebuild();
        console.log(`[Backup restore] Graph neu aufgebaut: ${z.nodes} Knoten, ${z.edges} Kanten`);
      } catch (e) {
        console.error('[Backup restore] Graph konnte nicht neu aufgebaut werden:', e.message);
      }
    }

    // Dateien ueberlagernd einspielen — UPLOAD_DIR wird NICHT mehr geleert.
    // Eine Sicherung von vor 3.3.2 enthaelt keine Richtlinien; das fruehere
    // Leeren haette sie nach deren Umzug nach UPLOAD_DIR geloescht, waehrend
    // die Datenbank sie weiter fuehrt. Begruendung und Schutz gegen Pfad- und
    // Link-Ausbrueche: uploadStorage.dateienEinspielen.
    const eintraege = zip.getEntries()
      .filter(e => e.entryName.startsWith('uploads/') && !e.isDirectory)
      .map(e => ({ name: e.entryName, lesen: () => e.getData() }));
    const eingespielt = dateienEinspielen(eintraege);
    const verweise = await verweisePruefen(DATEI_MODELLE);
    if (verweise.fehlend) {
      console.warn(`[Backup restore] ${verweise.fehlend} Datenbankeintrag/-eintraege verweisen nach der Wiederherstellung auf fehlende Dateien.`);
    }

    await auditFromReq(req, 'update', 'settings', null, 'Backup-Restore', {
      source_version: meta.isms_version,
      exported_at: meta.exported_at,
      tables_restored: Object.keys(dbDump).length,
      files_restored: eingespielt.geschrieben,
      files_rejected: eingespielt.abgewiesen,
      files_missing: verweise.fehlend,
      tables_untouched: Object.keys(untouchedTables),
    });

    const warnungen = [];
    if (Object.keys(untouchedTables).length) {
      warnungen.push(`Das Backup enthält ${Object.keys(untouchedTables).length} Tabelle(n) nicht, die in dieser Datenbank Daten haben: `
        + `${Object.entries(untouchedTables).map(([t, c]) => `${t} (${c})`).join(', ')}. `
        + 'Deren Inhalt blieb unverändert — vermutlich stammt das Backup aus einer älteren Version.');
    }
    if (verweise.fehlend) {
      warnungen.push(`${verweise.fehlend} Datensatz/Datensätze verweisen auf ein Dokument, das weder in der Sicherung `
        + 'noch auf dem Server liegt. Die Einträge sind wiederhergestellt, die Dateien nicht — '
        + 'bitte aus einer anderen Quelle nachliefern.');
    }

    res.json({
      success: true,
      tables_restored: Object.keys(dbDump).length,
      files_restored: eingespielt.geschrieben,
      files_rejected: eingespielt.abgewiesen,
      // Datenbankeintraege, deren Datei weder in der Sicherung noch auf dem
      // Server liegt. Vor 3.3.2 blieb genau das unsichtbar.
      files_missing: verweise.fehlend,
      files_missing_examples: verweise.beispiele,
      // Non-empty means the database now holds a mix: everything from the backup,
      // plus whatever these tables had before. Usually a backup from a version
      // that did not have them yet.
      tables_untouched: untouchedTables,
      warning: warnungen.length ? warnungen.join(' ') : undefined,
      meta,
    });
  } catch (e) {
    console.error('[Backup restore]', e);
    // Admin-only endpoint — return the (controlled) error incl. the failing table
    // so the operator can act on it instead of guessing.
    res.status(500).json({ error: `Wiederherstellen fehlgeschlagen: ${e.message}` });
  }
});

// Einen Wert aus dem JSON-Abzug fuer das Einfuegen aufbereiten, anhand des Typs
// der Zielspalte. Die Typnamen sind die aus information_schema.columns, also
// "jsonb", "timestamp with time zone", "boolean" - nicht die von MySQL.
//
// json/jsonb: Der Treiber liefert beim Export ein Objekt bzw. Array. Ginge das
// so in die VALUES-Liste, entstuende daraus ungueltiges SQL. Genau daran
// scheiterte das Wiederherstellen frueher bei `settings` und `audit_logs`.
function normalizeValue(colType, val) {
  if (val === undefined || val === null) return null;
  const type = colType || '';

  if (type.startsWith('json')) {
    // Text is passed on when it is JSON itself (dumps of the MySQL versions carry
    // JSON columns as text). Any other text is a JSON string value, e.g. "" - as is
    // it would be invalid JSON and abort the whole restore.
    if (typeof val !== 'string') return JSON.stringify(val);
    try { JSON.parse(val); return val; } catch { return JSON.stringify(val); }
  }

  // "timestamp with time zone" / "timestamp without time zone"
  if (type.startsWith('timestamp')) {
    const d = new Date(val);
    return isNaN(d.getTime()) ? null : d;
  }

  if (type === 'date') {
    // DATEONLY — nur das Kalenderdatum behalten, damit keine Zeitzone es
    // um einen Tag verschiebt.
    return String(val).slice(0, 10);
  }

  // PostgreSQL nimmt fuer eine boolean-Spalte keine 0/1 entgegen. Ein Abzug aus
  // dieser Anwendung enthaelt zwar bereits true/false, aber ein von Hand
  // bearbeitetes Backup kann 0/1 enthalten - und der Fehler waere kryptisch.
  if (type === 'boolean') {
    if (typeof val === 'boolean') return val;
    if (val === 0 || val === '0' || val === 'false') return false;
    if (val === 1 || val === '1' || val === 'true') return true;
    return null;
  }

  // Vorsichtshalber: Ein Objekt oder Array in einer Nicht-JSON-Spalte wuerde
  // das INSERT zerlegen.
  if (typeof val === 'object') return JSON.stringify(val);
  return val;
}

async function getDirSize(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await getDirSize(full);
    else total += fs.statSync(full).size;
  }
  return total;
}

module.exports = router;
module.exports._normalizeValue = normalizeValue; // for the tests
