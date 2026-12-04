// API tokens of a company (T2, T-150): the endpoints under /orgs/{org}/api-tokens and the authenticator of the `api_token` way.
import { Module } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { ApiTokenAuthenticator } from './authenticator.ts';
import { TokensController } from './tokens.controller.ts';

@Module({ controllers: [TokensController], providers: [ApiTokenAuthenticator], exports: [ApiTokenAuthenticator] })
class TokensModule {}

export const apiModule: ApiModuleDefinition = { name: 'tokens', module: TokensModule, authenticators: [ApiTokenAuthenticator] };
