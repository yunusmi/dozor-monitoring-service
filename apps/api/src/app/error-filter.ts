// Every error of a request becomes `{error:{code,message,field?}}`. A fault of the server is logged: the error and the request summary
// are redacted in separate calls (logger.ts), and the summary has no URL, body or headers.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type ArgumentsHost, Catch, type ExceptionFilter, Inject } from '@nestjs/common';
import { callerKey } from './auth.ts';
import { mapError, type MappedError } from './errors.ts';
import type { Logger, RequestSummary } from './logger.ts';
import { stateOf } from './request-state.ts';
import { LOGGER } from './tokens.ts';

export function summaryOf(request: IncomingMessage, status?: number): RequestSummary {
  const state = stateOf(request);
  const principal = state.principal === undefined ? undefined : (callerKey(state.principal) ?? state.principal.kind);
  return {
    requestId: state.requestId,
    method: request.method ?? 'GET',
    endpoint: state.route?.endpoint.id ?? null,
    route: state.route?.endpoint.path ?? null,
    ...(principal === undefined ? {} : { principal }),
    ...(status === undefined ? {} : { status }),
    durationMs: Math.round(performance.now() - state.startedAt),
  };
}

export function sendError(response: ServerResponse, mapped: MappedError): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.statusCode = mapped.status;
  for (const [name, value] of Object.entries(mapped.headers)) response.setHeader(name, value);
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.end(JSON.stringify(mapped.body));
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  constructor(@Inject(LOGGER) private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<IncomingMessage>();
    const response = http.getResponse<ServerResponse>();
    const mapped = mapError(exception);
    if (mapped.logged) this.logger.error('request.failed', exception, summaryOf(request, mapped.status));
    sendError(response, mapped);
  }
}
