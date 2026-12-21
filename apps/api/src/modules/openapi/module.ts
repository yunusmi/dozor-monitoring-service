// The OpenAPI documents of the API (T-324): the public one (API-token endpoints, the x-dozor-terraform map of the provider in
// terraform/) for anyone, the whole one for a signed-in person. See README.md here.
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { OpenApiController } from './openapi.controller.ts';
import { OPENAPI_DOCUMENTS, type OpenApiDocuments, buildDocuments, documentOrigin } from './documents.ts';

/** The module with given documents (tests) or, by default, the ones built for the origin of PUBLIC_URL when Nest creates it. */
export function openapiModule(documents?: OpenApiDocuments): Type<unknown> {
  @Module({
    controllers: [OpenApiController],
    providers: [
      documents === undefined
        ? { provide: OPENAPI_DOCUMENTS, useFactory: (): OpenApiDocuments => buildDocuments(documentOrigin(process.env)) }
        : { provide: OPENAPI_DOCUMENTS, useValue: documents },
    ],
  })
  class OpenApiModule {}
  return OpenApiModule;
}

export const apiModule: ApiModuleDefinition = { name: 'openapi', module: openapiModule() };
