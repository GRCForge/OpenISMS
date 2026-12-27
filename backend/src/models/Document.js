const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const Document = sequelize.define('Document', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  asset_id: { type: DataTypes.INTEGER, allowNull: true },
  vendor_id: { type: DataTypes.INTEGER, allowNull: true },
  incident_id: { type: DataTypes.INTEGER, allowNull: true },
  pentest_id: { type: DataTypes.INTEGER, allowNull: true },
  audit_id: { type: DataTypes.INTEGER, allowNull: true },
  ai_system_id: { type: DataTypes.INTEGER, allowNull: true },
  uploaded_by: { type: DataTypes.INTEGER, allowNull: false },
  filename: { type: DataTypes.STRING(255), allowNull: false },
  original_name: { type: DataTypes.STRING(255), allowNull: false },
  mimetype: { type: DataTypes.STRING(100) },
  size: { type: DataTypes.INTEGER },
  category: {
    type: DataTypes.ENUM('contract', 'dpa', 'policy', 'certificate', 'risk_report', 'risk_acceptance', 'pentest_report', 'audit_report', 'ai_documentation', 'other'),
    defaultValue: 'other',
  },
  description: { type: DataTypes.STRING(500) },
  file_hash: { type: DataTypes.STRING(64), allowNull: true },
}, { tableName: 'documents', timestamps: true, createdAt: 'created_at', updatedAt: false });

// The record a document belongs to: exactly one of these is set, none once the
// record has been deleted. Queries whose result goes through the visibility check
// (routes/documents.js canAccessDocumentParent) load all of them.
Document.PARENT_FIELDS = ['asset_id', 'vendor_id', 'incident_id', 'pentest_id', 'audit_id', 'ai_system_id'];

module.exports = Document;
