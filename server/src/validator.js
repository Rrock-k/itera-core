'use strict';

const { ChangeValidator: CoreChangeValidator } = require('../../packages/core/src/index.js');
const { CANONICAL_PROJECT_ID } = require('./config');

class ChangeValidator extends CoreChangeValidator {
  constructor(options = {}) {
    super({ canonicalProjectId: CANONICAL_PROJECT_ID, ...options });
  }
}

module.exports = { ChangeValidator };
