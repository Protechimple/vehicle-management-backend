const ComplianceDocument = require('../models/ComplianceDocument');

// The compliance columns shared by every asset import (vehicles, machinery): the same five documents
// the create forms offer. Field format: see vehicleImportFields.js.
const COMPLIANCE_IMPORT_FIELDS = Object.freeze([
  { key: 'roadTaxType', header: 'Road tax type', path: 'compliance.roadTax.roadTaxType', kind: 'enum', required: false, options: ComplianceDocument.ROAD_TAX_TYPES, help: `Optional. ${ComplianceDocument.ROAD_TAX_TYPES.join(', ')}.` },
  { key: 'roadTaxExpiry', header: 'Road tax expiry date', path: 'compliance.roadTax.expiryDate', kind: 'date', required: false, help: 'Needed only when Road tax type is OTHER. YYYY-MM-DD.' },
  { key: 'roadTaxNumber', header: 'Road tax number', path: 'compliance.roadTax.documentNumber', kind: 'text', required: false, max: 64, help: 'Optional.' },

  { key: 'nationalPermitExpiry', header: 'National permit expiry date', path: 'compliance.nationalPermit.expiryDate', kind: 'date', required: false, help: 'Optional. YYYY-MM-DD.' },
  { key: 'nationalPermitNumber', header: 'National permit number', path: 'compliance.nationalPermit.documentNumber', kind: 'text', required: false, max: 64, help: 'Optional.' },

  { key: 'insuranceStart', header: 'Insurance start date', path: 'compliance.insurance.startDate', kind: 'date', required: false, help: 'Optional. Give start and end together.' },
  { key: 'insuranceEnd', header: 'Insurance end date', path: 'compliance.insurance.expiryDate', kind: 'date', required: false, help: 'Optional. After the start date.' },
  { key: 'insuranceNumber', header: 'Insurance policy number', path: 'compliance.insurance.documentNumber', kind: 'text', required: false, max: 64, help: 'Optional.' },

  { key: 'statePermitStart', header: 'State permit start date', path: 'compliance.statePermit.startDate', kind: 'date', required: false, help: 'Optional. Give start and end together.' },
  { key: 'statePermitEnd', header: 'State permit end date', path: 'compliance.statePermit.expiryDate', kind: 'date', required: false, help: 'Optional. After the start date.' },
  { key: 'statePermitNumber', header: 'State permit number', path: 'compliance.statePermit.documentNumber', kind: 'text', required: false, max: 64, help: 'Optional.' },

  { key: 'fitnessStart', header: 'Fitness start date', path: 'compliance.fitness.startDate', kind: 'date', required: false, help: 'Optional. Give start and end together.' },
  { key: 'fitnessEnd', header: 'Fitness end date', path: 'compliance.fitness.expiryDate', kind: 'date', required: false, help: 'Optional. After the start date.' },
  { key: 'fitnessNumber', header: 'Fitness certificate number', path: 'compliance.fitness.documentNumber', kind: 'text', required: false, max: 64, help: 'Optional.' },
]);

module.exports = { COMPLIANCE_IMPORT_FIELDS };
