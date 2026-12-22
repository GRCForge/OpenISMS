'use strict';

/**
 * Who may see which incident. Admin and assessor see every incident, the DPO
 * data breaches (GDPR), everyone else security incidents; with several roles the
 * scopes add up. Deleted incidents are visible to nobody.
 *
 * One place for every path to an incident: its own routes, its documents, the
 * MCP tools and the records that list linked incidents (asset, vendor, risk).
 */

const { Op } = require('sequelize');
const { rolesOf } = require('./accessService');

const incidentScope = (user) => {
  const scope = { all: false, security: false, gdpr: false };
  for (const r of rolesOf(user)) {
    if (r === 'admin' || r === 'assessor') scope.all = true;
    else if (r === 'dpo') scope.gdpr = true;
    else scope.security = true;
  }
  if (!scope.all && !scope.gdpr) scope.security = true;
  return scope;
};

/** where clause of the incidents the user may see. */
const incidentWhere = (user) => {
  const base = { deleted: false };
  const scope = incidentScope(user);
  if (scope.all) return base;
  if (scope.security && scope.gdpr) return { ...base, [Op.or]: [{ is_security_incident: true }, { is_gdpr_incident: true }] };
  if (scope.gdpr) return { ...base, is_gdpr_incident: true };
  return { ...base, is_security_incident: true };
};

const canAccessIncident = (user, incident) => {
  const scope = incidentScope(user);
  if (scope.all) return true;
  return (scope.security && !!incident.is_security_incident) || (scope.gdpr && !!incident.is_gdpr_incident);
};

// What other records show about a linked incident, plus the fields the scope
// check needs. The details stay with GET /api/incidents/:id.
const LINKED_INCIDENT_ATTRIBUTES = ['id', 'ref', 'title', 'severity', 'status', 'created_at', 'is_security_incident', 'is_gdpr_incident', 'deleted'];

/** The linked incidents the user may see. */
const visibleIncidents = (user, incidents) =>
  (incidents || []).filter((i) => !i.deleted && canAccessIncident(user, i));

module.exports = { incidentWhere, canAccessIncident, visibleIncidents, LINKED_INCIDENT_ATTRIBUTES };
