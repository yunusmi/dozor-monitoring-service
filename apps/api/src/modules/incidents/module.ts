// Incidents (T-055): reads filtered by the visible environments (Q-51), ack / resolve / manual escalation as the worker writes them,
// notes, postmortem. See README.md.
import { Module } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { IncidentsController } from './incidents.controller.ts';

@Module({ controllers: [IncidentsController] })
class IncidentsModule {}

export const apiModule: ApiModuleDefinition = { name: 'incidents', module: IncidentsModule };
