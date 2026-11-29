import { runDoctor } from './doctor.js';
import { scanCodebaseFlags } from './stale-scanner.js';

async function main() {
  const cmd = process.argv[2] || 'doctor';
  if (cmd === 'doctor') {
    const report = await runDoctor();
    console.log(JSON.stringify(report, null, 2));
    if (report.overall === 'failing') process.exit(1);
    return;
  }
  if (cmd === 'scan') {
    const scan = await scanCodebaseFlags();
    console.log(JSON.stringify(scan, null, 2));
    return;
  }
  console.error(`Unknown DevKit command "${cmd}". Use "doctor" or "scan".`);
  process.exit(1);
}

main().catch((err) => {
  console.error('DEVKIT_ERROR:', err instanceof Error ? err.message : err);
  process.exit(1);
});
