// Fixture of modules.test.ts: a module found by its directory.
import { Module } from '@nestjs/common';

@Module({})
class AlphaModule {}

export const apiModule = { name: 'alpha', module: AlphaModule };
