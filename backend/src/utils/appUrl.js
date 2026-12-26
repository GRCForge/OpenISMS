'use strict';

/**
 * Public base URL of the application, without a trailing slash. APP_URL may be a
 * comma-separated list (CORS, passkeys); links and redirects need exactly one
 * URL, so the first entry counts - as for the MCP resource (mcp/oauthResource.js).
 */
const appUrl = (fallback = '') => {
  const first = String(process.env.APP_URL || '').split(',').map((s) => s.trim()).find(Boolean);
  return (first || fallback).replace(/\/+$/, '');
};

module.exports = { appUrl };
