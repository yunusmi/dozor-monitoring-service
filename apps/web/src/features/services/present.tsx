import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { Database } from '@phosphor-icons/react/dist/ssr/Database';
import { Globe } from '@phosphor-icons/react/dist/ssr/Globe';
import { HardDrives } from '@phosphor-icons/react/dist/ssr/HardDrives';
import { Heartbeat } from '@phosphor-icons/react/dist/ssr/Heartbeat';
import { Lightning } from '@phosphor-icons/react/dist/ssr/Lightning';
import { Stack } from '@phosphor-icons/react/dist/ssr/Stack';
import { Tray } from '@phosphor-icons/react/dist/ssr/Tray';
import type { ReactNode } from 'react';
import type { messages } from './messages';
import type { DotKind } from './logic';

type Key = Parameters<ReturnType<typeof messages.useT>>[0];

/** The types of the wizard in the order of the mockup (S5). */
export const WIZARD_TYPES = ['http', 'postgres', 'redis', 'rabbitmq', 'kafka', 'server', 'cron', 'k8s'] as const;

const TYPE_LABEL: Readonly<Record<string, Key>> = {
  http: 'typeHttp',
  postgres: 'typePostgres',
  redis: 'typeRedis',
  rabbitmq: 'typeRabbitmq',
  kafka: 'typeKafka',
  server: 'typeServer',
  cron: 'typeCron',
  k8s: 'typeK8s',
};

const TYPE_HINT: Readonly<Record<string, Key>> = {
  http: 'typeHttpHint',
  postgres: 'typePostgresHint',
  redis: 'typeRedisHint',
  rabbitmq: 'typeRabbitmqHint',
  kafka: 'typeKafkaHint',
  server: 'typeServerHint',
  cron: 'typeCronHint',
  k8s: 'typeK8sHint',
};

export const typeLabelKey = (type: string): Key => TYPE_LABEL[type] ?? 'typeOther';
export const typeHintKey = (type: string): Key => TYPE_HINT[type] ?? 'typeOther';

export function typeIcon(type: string, size = 20): ReactNode {
  switch (type) {
    case 'postgres': return <Database size={size} aria-hidden="true" />;
    case 'redis': return <Lightning size={size} aria-hidden="true" />;
    case 'rabbitmq': return <Tray size={size} aria-hidden="true" />;
    case 'kafka': return <Stack size={size} aria-hidden="true" />;
    case 'server': return <HardDrives size={size} aria-hidden="true" />;
    case 'cron': return <Heartbeat size={size} aria-hidden="true" />;
    case 'k8s': return <Cube size={size} aria-hidden="true" />;
    default: return <Globe size={size} aria-hidden="true" />;
  }
}

const KIND_LABEL: Readonly<Record<string, Key>> = {
  http: 'kindHttp',
  ssl: 'kindSsl',
  dns: 'kindDns',
  tcp: 'kindTcp',
  postgres: 'kindPostgres',
  redis: 'kindRedis',
  rabbitmq: 'kindRabbitmq',
  kafka: 'kindKafka',
  k8s: 'kindK8s',
  node: 'kindNode',
  heartbeat: 'kindHeartbeat',
};

export const kindLabelKey = (kind: string): Key => KIND_LABEL[kind] ?? 'kindOther';

export const DOT_LABEL: Readonly<Record<DotKind, Key>> = {
  healthy: 'stateOk',
  degraded: 'stateWarning',
  problem: 'stateCritical',
  unknown: 'stateNoData',
};
