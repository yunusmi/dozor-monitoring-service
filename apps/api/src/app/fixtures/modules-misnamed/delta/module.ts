// Fixture of modules.test.ts: a module whose name differs from its directory fails the start.
import { Module } from '@nestjs/common';

@Module({})
class DeltaModule {}

export const apiModule = { name: 'epsilon', module: DeltaModule };
