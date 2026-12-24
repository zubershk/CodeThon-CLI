const fs = require('fs');
const path = require('path');

const reportPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(__dirname, '..', 'apps', 'cli', 'test-results.json');

if (!fs.existsSync(reportPath)) {
  console.error(`Test report not found: ${reportPath}`);
  console.error('Run the test suite first, or pass a report path: node scripts/summarize-tests.js <path>');
  process.exit(2);
}

let report;
try {
  report = JSON.parse(fs.readFileSync(reportPath, 'utf-8'));
} catch (err) {
  console.error(`Failed to parse test report ${reportPath}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}

const suites = Array.isArray(report.testResults) ? report.testResults : [];
console.log(
  `Tests: ${report.numPassedTests ?? '?'} passed, ${report.numFailedTests ?? '?'} failed, ${report.numPendingTests ?? '?'} pending`,
);

for (const suite of suites) {
  if (suite.status === 'passed') continue;
  console.log('SUITE:', suite.name);
  for (const assertion of suite.assertionResults || []) {
    if (assertion.status === 'passed') continue;
    console.log('  TEST:', assertion.fullName);
    console.log('  MSG:', (assertion.failureMessages || []).join('\n').slice(0, 2000));
  }
}
