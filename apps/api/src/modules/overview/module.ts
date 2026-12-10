// The overview of the web A1 (T-342): GET /overview. It reads the services, environments and figures of the services module. See
// README.md.
import { Module } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { OverviewController } from './overview.controller.ts';

@Module({ controllers: [OverviewController] })
class OverviewModule {}

export const apiModule: ApiModuleDefinition = { name: 'overview', module: OverviewModule };
