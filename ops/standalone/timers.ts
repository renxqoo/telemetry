import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { nativeBuild } from './bundle.js';
import { save } from './runtime.js';
import type { Settings } from './settings.js';

export const home = '/opt/oneaster-telemetry';
export const jobs = ['maintain', 'backup'] as const;
export function unitFiles(config: Settings, job: (typeof jobs)[number]) {
  const schedule =
    job === 'maintain'
      ? `OnActiveSec=5min
OnUnitInactiveSec=${config.maintenance.interval}`
      : `OnCalendar=*-*-* ${config.backup.schedule}:00
Persistent=true`;
  const name = 'oneaster-telemetry-' + job;
  const common = `[Unit]
Description=OneAster Telemetry ${job}
`;
  return {
    name,
    enabled: job === 'maintain' || config.backup.enabled,
    service:
      common +
      `After=${nativeBuild ? '' : 'docker.service '}oneaster-telemetry-pg.service
StartLimitIntervalSec=300
StartLimitBurst=3
[Service]
Restart=on-failure
RestartSec=30
Type=oneshot
UMask=0077
ExecStart=${home}/current/telemetry ${job}
`,
    timer:
      common +
      `[Timer]
${schedule}
[Install]
WantedBy=timers.target
`,
  };
}
export function manageTimers(config: Settings, running: boolean) {
  const ctl = (...args: string[]) =>
    execFileSync('systemctl', args, { stdio: 'inherit', timeout: 60000 });
  const units = jobs.map((job) => unitFiles(config, job));
  for (const { name, timer, service } of units) {
    for (const [suffix, content] of Object.entries({ timer, service })) {
      const path = '/etc/systemd/system/' + name + '.' + suffix;
      if (
        existsSync(path) &&
        !readFileSync(path, 'utf8').startsWith(
          '[Unit]\nDescription=OneAster Telemetry ' +
            name.slice('oneaster-telemetry-'.length) +
            '\n',
        )
      )
        throw new Error('Unexpected unit: ' + name);
      save(path, content, 0o644);
    }
  }
  ctl('daemon-reload');
  for (const { name, enabled } of units) {
    if (enabled && running) {
      ctl('enable', name + '.timer');
      ctl('restart', name + '.timer');
    } else {
      ctl('disable', '--now', name + '.timer');
      ctl('stop', name + '.service');
    }
  }
}
