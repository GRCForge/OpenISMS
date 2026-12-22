'use strict';

// Secrets that must never be sent to a client in any user payload.
const SENSITIVE_FIELDS = ['password_hash', 'totp_secret', 'totp_last_used', 'reset_password_token', 'reset_password_expires'];

const stripSensitive = (userJson) => {
  const out = { ...userJson };
  for (const f of SENSITIVE_FIELDS) delete out[f];
  return out;
};

module.exports = { SENSITIVE_FIELDS, stripSensitive };
