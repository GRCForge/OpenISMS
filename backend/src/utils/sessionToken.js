'use strict';

/**
 * Was this session token issued before the last password change or reset?
 *
 * Checked wherever a session JWT is accepted (REST: middleware/auth.js, MCP:
 * mcp/auth.js). One second of skew for the token minted by the change itself;
 * tokens without iat and users who never changed their password are unaffected.
 */
const predatesPasswordChange = (user, decoded) =>
  !!(user?.password_changed_at && decoded?.iat
    && decoded.iat * 1000 < new Date(user.password_changed_at).getTime() - 1000);

module.exports = { predatesPasswordChange };
