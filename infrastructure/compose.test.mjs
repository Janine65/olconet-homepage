import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('Package-Scripts scannen gebaute Images vor Start oder Push und brechen bei Fehlern ab', t => {
  const directory = mkdtempSync(join(tmpdir(), 'olconet-docker-scripts-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const log = join(directory, 'commands.jsonl');
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
  const mock = `#!${process.execPath}
const fs = require('node:fs');
const { basename } = require('node:path');
const { spawnSync } = require('node:child_process');
const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
const scripts = ${JSON.stringify(scripts)};
if (tool === 'pnpm') {
  const name = args[0] === 'run' ? args[1] : args[0];
  if (name !== 'build') {
    if (!scripts[name]) throw new Error('Unknown script: ' + name);
    const result = spawnSync(scripts[name], { shell: true, stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exit(result.status ?? 1);
  }
}
fs.appendFileSync(process.env.DOCKER_SCRIPT_TEST_LOG, JSON.stringify([tool, ...args]) + '\\n');
const fail = process.env.DOCKER_SCRIPT_TEST_FAIL;
if (tool === 'trivy') {
  if (!args.includes('CRITICAL') || !args.includes('--exit-code') || !args.includes('1')) {
    throw new Error('Scan must block CRITICAL vulnerabilities');
  }
  if (fail === 'scan' || args.at(-1) === fail) process.exit(1);
} else if (args.includes(fail)) process.exit(9);
if (tool === 'docker' && args.includes('config')) {
  const tag = args.includes('.env.docker.mac') ? 'test' : 'latest';
  console.log(fail === 'empty-config' ? '' :
    ['homepage', 'frontend', 'backend'].map(name => 'registry.example/olconet-' + name + ':' + tag).join('\\n'));
}
`;
  for (const tool of ['docker', 'trivy', 'git', 'pnpm']) {
    writeFileSync(join(directory, tool), mock, { mode: 0o700 });
  }
  const run = (name, fail = '', path = directory + ':' + process.env.PATH) => {
    writeFileSync(log, '');
    const result = spawnSync('pnpm', ['run', name], { encoding: 'utf8', env: {
      ...process.env, PATH: path,
      DOCKER_SCRIPT_TEST_LOG: log, DOCKER_SCRIPT_TEST_FAIL: fail,
    } });
    const commands = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    return { result, commands };
  };
  const mac = ['docker', 'compose', '--env-file', '.env.docker.mac', '-f', 'compose.yaml', '-f', 'compose.mac.yaml'];
  const synology = ['docker', 'compose', '--env-file', '.env.docker.synology', '-f', 'compose.yaml'];
  const services = ['homepage', 'admin', 'backend'];
  const scan = (compose, tag) => [
    [...compose, 'config', '--images', ...services],
    ...['homepage', 'frontend', 'backend'].map(name => [
      'trivy', 'image', '--image-src', 'docker', '--scanners', 'vuln',
      '--severity', 'CRITICAL', '--exit-code', '1', '--disable-telemetry',
      `registry.example/olconet-${name}:${tag}`,
    ]),
  ];
  const macBuild = [['pnpm', 'build'], [...mac, 'build', ...services]];
  const macRun = [[...mac, 'run', '--rm', '--no-deps', 'migrate'], [...mac, 'up', '-d', '--wait', '--no-build', ...services]];
  const pushes = [['git', 'push'], ['git', 'push', '--tag']];
  for (const [name, expected] of [
    ['docker:build:mac', macBuild],
    ['docker:run:mac', macRun],
    ['docker:build:synology', [[...synology, 'build', ...services]]],
    ['docker:push:synology', [[...synology, 'push', ...services]]],
    ['postversion', [...pushes, ...macBuild, ...scan(mac, 'test'), ...macRun]],
    ['docker:prod', [[...synology, 'build', ...services], ...scan(synology, 'latest'), [...synology, 'push', ...services]]],
  ]) {
    const { result, commands } = run(name);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepEqual(commands, expected, name);
  }
  for (const [name, fail, expected] of [
    ['docker:run:mac', 'run', [macRun[0]]],
    ['docker:prod', 'build', [[...synology, 'build', ...services]]],
    ['postversion', 'build', [...pushes, ['pnpm', 'build']]],
    ['postversion', 'scan', [...pushes, ...macBuild, ...scan(mac, 'test').slice(0, 2)]],
    ['docker:prod', 'scan', [[...synology, 'build', ...services], ...scan(synology, 'latest').slice(0, 2)]],
    ['docker:prod', 'registry.example/olconet-backend:latest',
      [[...synology, 'build', ...services], ...scan(synology, 'latest')]],
    ['docker:prod', 'config', [[...synology, 'build', ...services], scan(synology, 'latest')[0]]],
    ['docker:prod', 'empty-config', [[...synology, 'build', ...services], scan(synology, 'latest')[0]]],
  ]) {
    const { result, commands } = run(name, fail);
    assert.notEqual(result.status, 0);
    assert.deepEqual(commands, expected, `${name}: ${fail} darf weder Start noch Push zulassen.`);
  }
  rmSync(join(directory, 'trivy'));
  symlinkSync(process.execPath, join(directory, 'node'));
  for (const [name, expected] of [
    ['postversion', [...pushes, ...macBuild, scan(mac, 'test')[0]]],
    ['docker:prod', [[...synology, 'build', ...services], scan(synology, 'latest')[0]]],
  ]) {
    const { result, commands } = run(name, '', directory);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ENOENT/);
    assert.deepEqual(commands, expected, 'Fehlendes Trivy darf weder Start noch Push zulassen.');
  }
});

function config(environment, standalone = false) {
  const result = spawnSync('docker', [
    'compose', '--env-file', `infrastructure/env.${environment}.example`,
    ...(standalone ? ['-f', 'infrastructure/compose.synology.standalone.yaml'] :
      ['-f', 'compose.yaml', '-f', `compose.${environment}.yaml`]),
    '--profile', 'tools', 'config', '--format', 'json',
  ], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('Mac und Synology verwenden die gewuenschten Image- und Containernamen', () => {
  for (const [environment, standalone] of [['mac', false], ['synology', false], ['synology', true]]) {
    const { services } = config(environment, standalone);
    const tag = environment === 'mac' ? 'test' : 'latest';
    for (const [service, name] of [
      ['backend', 'olconet-backend'], ['admin', 'olconet-frontend'], ['homepage', 'olconet-homepage'],
    ]) {
      assert.equal(services[service].container_name, name);
      assert.equal(services[service].image, `janine65/${name}:${tag}`);
    }
    for (const tool of ['migrate', 'create-admin']) {
      assert.equal(services[tool].image, services.backend.image);
      assert.equal(services[tool].container_name, undefined, 'CLI-Container duerfen den festen Backend-Namen nicht uebernehmen.');
    }
    assert.equal(services.admin.environment.API_PROXY_URL, 'http://backend:8080');
    assert.equal(services.homepage.environment.API_PROXY_URL, 'http://backend:8080');
  }
});

for (const environment of ['mac', 'synology']) {
  test(`${environment}: App-Ports sind hostlokal und Migrationen starten nur explizit`, () => {
    const { services, volumes } = config(environment);
    for (const [index, name] of ['homepage', 'admin', 'backend'].entries()) {
      assert.equal(services[name].ports.length, 1);
      assert.equal(services[name].ports[0].host_ip, '127.0.0.1');
      assert.equal(Number(services[name].ports[0].published), 18431 + index);
      assert.equal(services[name].ports[0].target, 8080);
      assert.equal(services[name].read_only, true);
      assert.deepEqual(services[name].cap_drop, ['ALL']);
      assert.equal(services[name].platform, environment === 'mac' ? 'linux/arm64' : 'linux/amd64');
      assert.ok(services[name].healthcheck);
    }
    assert.deepEqual(services.migrate.profiles, ['tools']);
    assert.equal(services.migrate.restart, 'no');
    assert.deepEqual(services.migrate.command.slice(-2), ['migrate', 'deploy']);
    assert.equal(services.migrate.environment.DATABASE_URL, services.backend.environment.DATABASE_URL);
    for (const secret of ['TURNSTILE_SECRET_KEY', 'SMTP_PASSWORD', 'VISITOR_PROXY_SECRET']) {
      assert.equal(services.migrate.environment[secret], undefined);
      assert.equal(services['create-admin'].environment[secret], undefined);
    }
    assert.equal(services.admin.environment.API_PROXY_URL, 'http://backend:8080');
    assert.equal(services.homepage.environment.API_PROXY_URL, 'http://backend:8080');
    assert.equal(services.homepage.environment.API_PROXY_PREFIX, '/api/public/');
    assert.equal(services.backend.environment.SITE_URL,
      environment === 'mac' ? 'http://localhost:18431' : 'https://www.example.com');
    assert.equal(services.backend.environment.ADMIN_ORIGIN,
      environment === 'mac' ? 'http://localhost:18432' : 'https://verwaltung.example.com');
    assert.equal(services.backend.environment.UPLOAD_DIR, '/data/uploads');
    assert.equal(services.backend.volumes.length, 2);
    assert.equal(services.backend.volumes[0].type, 'bind');
    assert.equal(services.backend.volumes[0].source,
      environment === 'mac' ? `${process.cwd()}/apps/backend/uploads` : '/volume1/server/olconet/uploads');
    assert.equal(services.backend.volumes[0].target, '/data/uploads');
    assert.equal(services.backend.volumes[0].read_only, undefined);
    assert.equal(services.backend.volumes[1].type, 'bind');
    assert.equal(services.backend.volumes[1].target, '/geoip');
    assert.equal(services.backend.volumes[1].read_only, true);
    assert.equal(services.backend.volumes[1].source,
      environment === 'mac' ? `${process.cwd()}/geoip` : '/volume1/server/olconet/geoip');
    if (environment === 'synology') assert.equal(volumes?.uploads, undefined);
    assert.deepEqual(services['create-admin'].profiles, ['tools']);
    assert.equal(services['create-admin'].environment.DATABASE_URL, services.backend.environment.DATABASE_URL);
  });
}

test('Mac verwendet Host-PostgreSQL und startet keinen DB-Container', () => {
  const { services } = config('mac');
  assert.equal(services.postgres, undefined);
  const url = new URL(services.backend.environment.DATABASE_URL);
  assert.equal(url.hostname, 'host.docker.internal');
  assert.equal(url.port, '5436');
  assert.equal(url.pathname, '/olconet');
  assert.equal(url.searchParams.get('schema'), 'webpage');
});

test('Synology verwendet vorhandenes PostgreSQL im externen back-tier-Netzwerk', () => {
  const { services, volumes, networks } = config('synology');
  assert.equal(services.postgres, undefined);
  assert.equal(volumes?.['postgres-data'], undefined);
  assert.equal(networks['back-tier'].external, true);
  assert.equal(networks['back-tier'].name, 'back-tier');
  assert.equal(services.backend.volumes[0].bind.create_host_path, false);
  const url = new URL(services.backend.environment.DATABASE_URL);
  assert.equal(url.hostname, 'postgres_server');
  assert.equal(url.port, '5432');
  assert.equal(url.pathname, '/olconet');
  assert.equal(url.searchParams.get('schema'), 'webpage');
  for (const name of ['backend', 'migrate', 'create-admin']) {
    assert.deepEqual(Object.keys(services[name].networks).sort(), ['back-tier', 'olconet']);
    assert.equal(services[name].depends_on, undefined);
  }
  for (const name of ['homepage', 'admin']) assert.deepEqual(Object.keys(services[name].networks), ['olconet']);
});

test('Eigenstaendige Synology-Datei entspricht der kombinierten Konfiguration ohne Build-Schritte', () => {
  const combined = config('synology');
  const standalone = config('synology', true);
  for (const service of Object.values(combined.services)) delete service.build;
  assert.equal(standalone.name, combined.name);
  assert.deepEqual(standalone.networks, combined.networks);
  assert.deepEqual(standalone.services, combined.services);
  assert.equal(standalone.volumes, combined.volumes);
  for (const service of Object.values(standalone.services)) assert.equal(service.build, undefined);
});
