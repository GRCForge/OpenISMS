'use strict';

/**
 * Personal API tokens and the password of their owner.
 *
 * A session token ends with the password (users.password_changed_at, see
 * utils/sessionToken.js); an API token does not. Whoever resets a password
 * because an account is compromised expects the tokens to be gone as well.
 * Every reset - reset link, administrator, MCP - therefore revokes all of them.
 * A voluntary change (POST /auth/change-password) keeps them, because running
 * integrations depend on them, and reports how many are still valid.
 */

const { Op } = require('sequelize');

/** Revoke every API token of a user. Returns the number of revoked tokens. */
const revokeAllTokens = async (userId, { transaction } = {}) => {
  const { ApiToken } = require('../models');
  return ApiToken.destroy({ where: { user_id: userId }, transaction });
};

/** Number of API tokens of a user that have not expired. */
const countValidTokens = async (userId) => {
  const { ApiToken } = require('../models');
  return ApiToken.count({
    where: { user_id: userId, [Op.or]: [{ expires_at: null }, { expires_at: { [Op.gt]: new Date() } }] },
  });
};

module.exports = { revokeAllTokens, countValidTokens };
