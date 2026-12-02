// Test code only: a scrape written by hand after the names and labels of node-exporter.
export interface ScrapeValues {
  readonly disks?: readonly (readonly [mountpoint: string, size: string, avail: string, fstype?: string])[];
  readonly memory?: readonly [total: string, available: string] | null;
  /** Per core: `[user, idle]` seconds. */
  readonly cpu?: readonly (readonly [string, string])[];
  readonly boot?: string | null;
}

export function scrape(values: ScrapeValues = {}): string {
  const disks = values.disks ?? [['/', '1000', '500']];
  const memory = values.memory === undefined ? (['1000', '500'] as const) : values.memory;
  const cpu = values.cpu ?? [['100', '900']];
  const boot = values.boot === undefined ? '1.7e+09' : values.boot;
  const lines = ['# HELP go_goroutines Number of goroutines that currently exist.', '# TYPE go_goroutines gauge', 'go_goroutines 8'];
  for (const [mountpoint, size, avail, fstype = 'ext4'] of disks) {
    const labels = `{device="/dev/sda1",fstype="${fstype}",mountpoint="${mountpoint}"}`;
    lines.push(`node_filesystem_size_bytes${labels} ${size}`, `node_filesystem_avail_bytes${labels} ${avail}`);
  }
  if (memory !== null) lines.push(`node_memory_MemTotal_bytes ${memory[0]}`, `node_memory_MemAvailable_bytes ${memory[1]}`);
  cpu.forEach(([user, idle], i) => {
    lines.push(`node_cpu_seconds_total{cpu="${i}",mode="user"} ${user}`, `node_cpu_seconds_total{cpu="${i}",mode="idle"} ${idle}`);
  });
  if (boot !== null) lines.push(`node_boot_time_seconds ${boot}`);
  return `${lines.join('\n')}\n`;
}

export const NODE_SAMPLE = { url: 'http://10.0.0.7:9100/metrics', disk: [80, 95], mem: [85, 95], cpu: [90, 98] };
