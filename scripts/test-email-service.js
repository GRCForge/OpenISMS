#!/usr/bin/env node
/**
 * E-Mail-Versand (backend/src/services/emailService.js) gegen einen lokalen
 * SMTP-Server: Transportoptionen, Anmeldung, Envelope, Absender und Fehlerfall.
 *
 * Aufruf: node scripts/test-email-service.js
 */
const assert = require('assert');
const net = require('net');
const path = require('path');

process.env.JWT_SECRET ||= 'test-secret';
process.env.ENCRYPTION_KEY ||= 'test-encryption-key';

const src = path.join(__dirname, '..', 'backend', 'src');

// Einstellungen ohne Datenbank bereitstellen.
let stored = null;
const settingsPath = require.resolve(path.join(src, 'services', 'settingsService'));
require.cache[settingsPath] = {
  id: settingsPath,
  filename: settingsPath,
  loaded: true,
  exports: { getSetting: async () => stored },
};

const { encrypt } = require(path.join(src, 'services', 'cryptoService'));
const { sendEmail, testSmtp } = require(path.join(src, 'services', 'emailService'));

const session = { auth: null, from: null, to: [], data: '' };

function handle(socket) {
  let buffer = '';
  let inData = false;
  const reply = (line) => socket.write(`${line}\r\n`);
  socket.on('error', () => {});
  reply('220 test ESMTP');
  socket.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\r\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (inData) {
        if (line === '.') { inData = false; reply('250 queued'); } else session.data += `${line}\n`;
      } else if (/^(EHLO|HELO)/i.test(line)) reply('250-test\r\n250-AUTH PLAIN\r\n250 8BITMIME');
      else if (/^AUTH PLAIN /i.test(line)) {
        session.auth = Buffer.from(line.split(' ')[2], 'base64').toString().split('\0').slice(1);
        reply('235 ok');
      } else if (/^MAIL FROM:/i.test(line)) { session.from = line.match(/<(.*?)>/)[1]; reply('250 ok'); }
      else if (/^RCPT TO:/i.test(line)) { session.to.push(line.match(/<(.*?)>/)[1]); reply('250 ok'); }
      else if (/^DATA/i.test(line)) { inData = true; reply('354 go'); }
      else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
      else reply('250 ok');
    }
  });
}

async function main() {
  const server = net.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = { host: '127.0.0.1', port: String(server.address().port), secure: false };
  const mail = { to: 'user@example.com', subject: 'Prüfung', text: 'Text', html: '<p>HTML</p>' };
  const reset = () => Object.assign(session, { auth: null, from: null, to: [], data: '' });

  try {
    await assert.rejects(sendEmail(mail), /SMTP nicht konfiguriert/);

    // Gespeichertes Passwort wird entschlüsselt, Absender mit Anzeigename bleibt gültig.
    stored = JSON.stringify({
      ...base, user: 'mailer', password: `enc:${encrypt('dummy')}`, from: 'OpenISMS <noreply@example.com>',
    });
    await sendEmail(mail);
    assert.deepStrictEqual(session.auth, ['mailer', 'dummy']);
    assert.strictEqual(session.from, 'noreply@example.com');
    assert.deepStrictEqual(session.to, ['user@example.com']);
    assert.match(session.data, /^From: OpenISMS <noreply@example\.com>$/m);
    assert.match(session.data, /text\/plain/);
    assert.match(session.data, /text\/html/);

    // Ohne Benutzer keine Anmeldung; ohne "from" gilt der Standardabsender.
    reset();
    stored = JSON.stringify(base);
    await sendEmail(mail);
    assert.strictEqual(session.auth, null);
    assert.strictEqual(session.from, 'noreply@isms.local');

    // Verbindungstest: Erfolg, und "secure" (auch als Zeichenkette) erzwingt TLS.
    await testSmtp(base);
    await assert.rejects(testSmtp({ ...base, secure: 'true' }));
    await assert.rejects(testSmtp({ ...base, secure: true }));
  } finally {
    server.close();
  }
  console.log('test-email-service: alle Prüfungen bestanden');
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
