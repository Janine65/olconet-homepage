import { execFileSync } from 'node:child_process';

const environment = process.argv[2];
if (!['mac', 'synology'].includes(environment)) {
  throw new Error('Scan-Umgebung muss mac oder synology sein.');
}

const output = execFileSync('docker', [
  'compose', '--env-file', `.env.docker.${environment}`, '-f', 'compose.yaml',
  ...(environment === 'mac' ? ['-f', 'compose.mac.yaml'] : []),
  'config', '--images', 'homepage', 'admin', 'backend',
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const images = [...new Set(output.trim().split('\n').map(image => image.trim()).filter(Boolean))];
if (images.length !== 3) throw new Error('Compose muss drei unterschiedliche App-Images liefern.');

import fs from 'node:fs';
fs.mkdirSync('trivy_scans', { recursive: true });

for (const image of images) {
  console.log(`Trivy prueft ${image} auf CRITICAL-Schwachstellen.`);
  execFileSync('trivy', [
    'image', '--image-src', 'docker', '--scanners', 'vuln', '-f', 'json', '-o', `trivy_scans/${image.replace(/[:/]/g, '_')}.json`,
    '--severity', 'CRITICAL', '--exit-code', '1', '--disable-telemetry', image,
  ], { stdio: 'inherit' });
}
