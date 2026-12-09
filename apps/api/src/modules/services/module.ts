// Environments, services, their addresses per environment, dependencies, the graph and the history of a service (T-032, T-342). See
// README.md. The overview of the web A1 is the module `overview`.
import { Module } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { COUNT_SCAN, COUNT_SCAN_LIMIT } from '../checks/unverified.ts';
import { EnvironmentsController } from './environments.controller.ts';
import { GraphController } from './graph.controller.ts';
import { HistoryController } from './history.controller.ts';
import { ServicesController } from './services.controller.ts';

// GraphController first: `/services/graph` must be routed before `/services/{id}`.
@Module({
  controllers: [GraphController, EnvironmentsController, ServicesController, HistoryController],
  providers: [{ provide: COUNT_SCAN_LIMIT, useValue: COUNT_SCAN }],
})
class ServicesModule {}

export const apiModule: ApiModuleDefinition = { name: 'services', module: ServicesModule };
