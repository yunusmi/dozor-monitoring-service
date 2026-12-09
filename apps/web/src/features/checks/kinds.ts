// Icons and names of the kinds of checks and of the cloud locations: one copy for K1 (the form) and G1 (the list).
import { At } from '@phosphor-icons/react/dist/ssr/At';
import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { Database } from '@phosphor-icons/react/dist/ssr/Database';
import { Globe } from '@phosphor-icons/react/dist/ssr/Globe';
import { HardDrives } from '@phosphor-icons/react/dist/ssr/HardDrives';
import { Heartbeat } from '@phosphor-icons/react/dist/ssr/Heartbeat';
import { Lightning } from '@phosphor-icons/react/dist/ssr/Lightning';
import { Lock } from '@phosphor-icons/react/dist/ssr/Lock';
import { Plug } from '@phosphor-icons/react/dist/ssr/Plug';
import { Stack } from '@phosphor-icons/react/dist/ssr/Stack';
import { Tray } from '@phosphor-icons/react/dist/ssr/Tray';
import type { ComponentType } from 'react';
import type { CheckKind } from './contract';
import type { MessageKey } from './model';

export const KIND_ICON: Readonly<Record<CheckKind, ComponentType<{ size?: number; 'aria-hidden'?: boolean }>>> = {
  http: Globe,
  ssl: Lock,
  dns: At,
  tcp: Plug,
  postgres: Database,
  redis: Lightning,
  rabbitmq: Tray,
  kafka: Stack,
  k8s: Cube,
  node: HardDrives,
  heartbeat: Heartbeat,
};

export const KIND_LABEL: Readonly<Record<CheckKind, MessageKey>> = {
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

export const REGION_LABEL: Readonly<Record<string, MessageKey>> = { fra: 'regionFra', hel: 'regionHel', msk: 'regionMsk' };
