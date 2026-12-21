// GET /api/v1/openapi.json (anyone) and GET /api/v1/openapi/full.json (a signed-in person). Both answer the document built when the
// module was created; nothing is read from the database or the request.
import { Controller, Inject } from '@nestjs/common';
import { Route } from '../../app/index.ts';
import { openapiFull, openapiGet } from './descriptors.ts';
import { OPENAPI_DOCUMENTS, type OpenApiDocuments } from './documents.ts';

@Controller()
export class OpenApiController {
  constructor(@Inject(OPENAPI_DOCUMENTS) private readonly documents: OpenApiDocuments) {}

  @Route(openapiGet)
  get(): unknown {
    return this.documents.public;
  }

  @Route(openapiFull)
  full(): unknown {
    return this.documents.all;
  }
}
