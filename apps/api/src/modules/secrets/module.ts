// Secrets of a company (S6, T-033): GET/POST /secrets, PATCH/DELETE /secrets/{id}. Values are write-only and per environment.
import { Module } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { SecretsController } from './secrets.controller.ts';

@Module({ controllers: [SecretsController] })
class SecretsModule {}

export const apiModule: ApiModuleDefinition = { name: 'secrets', module: SecretsModule };
