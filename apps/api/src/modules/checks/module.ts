// Checks of services (T-166). WIP: the controllers are added in the next commit.
import { Module } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';

@Module({})
class ChecksModule {}

export const apiModule: ApiModuleDefinition = { name: 'checks', module: ChecksModule };
