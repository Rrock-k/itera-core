'use strict';

const path = require('node:path');
const boundaries = require('../definitions');
const { printCompletenessReport, scanArchitectureCompleteness } = require('../completeness');

const rootDir = path.resolve(__dirname, '../../..');
const report = scanArchitectureCompleteness(boundaries, { rootDir });
printCompletenessReport(report);
if (!report.ok) process.exitCode = 1;
