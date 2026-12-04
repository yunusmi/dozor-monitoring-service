// Audit log, usage and data export of a company (X2, X3, T-150).
import { Module } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { AuditController } from './audit.controller.ts';

@Module({ controllers: [AuditController] })
class AuditModule {}

export const apiModule: ApiModuleDefinition = { name: 'audit', module: AuditModule };
