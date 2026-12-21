import libCoverage from 'istanbul-lib-coverage';
import libReport from 'istanbul-lib-report';
import reports, { type ReportType } from 'istanbul-reports';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { extraSourceFiles, instrument, isSource, snackagerRoot, sourceRoots } from './instrument';

const directory = path.join(snackagerRoot, 'coverage');

function runTests(formats: string[]): void {
  fs.mkdirSync(directory, { recursive: true });
  const input = fs.mkdtempSync(path.join(directory, 'istanbul-'));
  try {
    const { exitCode } = Bun.spawnSync([process.execPath, 'run', '--no-env-file', 'test'], {
      cwd: snackagerRoot,
      env: { ...process.env, SNACKAGER_COVERAGE: '1', SNACKAGER_COVERAGE_DIR: input },
      stdout: 'inherit',
      stderr: 'inherit',
    });
    process.exitCode = exitCode ?? 1;
    if (exitCode === 0) {
      report(input, formats);
    }
  } finally {
    fs.rmSync(input, { recursive: true, force: true });
  }
}

function report(input: string, formats: string[]): void {
  const map = libCoverage.createCoverageMap({});
  for (const file of fs.readdirSync(input)) {
    map.merge(JSON.parse(fs.readFileSync(path.join(input, file), 'utf8')));
  }
  const loaded = new Set(map.files());
  for (const root of sourceRoots) {
    for (const file of new Bun.Glob('**/*.ts').scanSync({
      cwd: root,
      absolute: true,
      dot: true,
    })) {
      if (isSource(file) && !loaded.has(file)) {
        map.addFileCoverage(instrument(file).coverage);
      }
    }
  }
  for (const file of extraSourceFiles) {
    if (!loaded.has(file)) {
      map.addFileCoverage(instrument(file).coverage);
    }
  }
  const context = libReport.createContext({ dir: directory, coverageMap: map });
  for (const name of formats.length ? formats : ['text', 'lcov']) {
    reports.create(name as ReportType).execute(context);
  }
}

const args = process.argv.slice(2);
if (args[0] === '--run') {
  runTests(args.slice(1));
} else {
  report(path.join(directory, 'istanbul'), args);
}
