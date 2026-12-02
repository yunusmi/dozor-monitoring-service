import { describe, expect, it } from 'vitest';
import { PROBE_FAULT_CODES, judgesTarget } from './errors.ts';

// Every code a cloud checker can report, with the answer to: is this a failure of the monitored target?
// A new code must be added here; a code that is not listed fails the last test.
const CODES: Readonly<Record<string, boolean>> = {
  // connection
  ECONNREFUSED: true, ECONNRESET: true, ECONNABORTED: true, EPIPE: true, ETIMEDOUT: true, EHOSTUNREACH: true, ENETUNREACH: true, EHOSTDOWN: true,
  // resolution of the target's name
  ENOTFOUND: true, ENODATA: true, ESERVFAIL: true, EREFUSED: true, EBADRESP: true, EFORMERR: true, ENOTIMP: true, ECONNREFUSED_DNS: true, EBADNAME: true,
  EOF: true, ETIMEOUT: true,
  // HTTP of the target
  HPE_HEADER_OVERFLOW: true, HPE_INVALID_CONSTANT: true, HPE_INVALID_CHUNK_SIZE: true, HPE_INVALID_TRANSFER_ENCODING: true, HPE_UNEXPECTED_CONTENT_LENGTH: true,
  HPE_INVALID_STATUS: true, HPE_INVALID_HEADER_TOKEN: true, ERR_UNEXPECTED_UPGRADE: true, ERR_TOO_MANY_REDIRECTS: true, ERR_BAD_REDIRECT: true,
  ERR_CONTENT_DECODING: true, ERR_NO_CERTIFICATE: true,
  // TLS of the target
  CERT_HAS_EXPIRED: true, CERT_NOT_YET_VALID: true, DEPTH_ZERO_SELF_SIGNED_CERT: true, SELF_SIGNED_CERT_IN_CHAIN: true, UNABLE_TO_VERIFY_LEAF_SIGNATURE: true,
  CERT_SIGNATURE_FAILURE: true, ERR_TLS_CERT_ALTNAME_INVALID: true, ERR_TLS_CERT_ALTNAME_FORMAT: true, ERR_SSL_WRONG_VERSION_NUMBER: true, EPROTO: true,
  ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION: true, ERR_SSL_UNSUPPORTED_PROTOCOL: true,
  // the probe itself
  EMFILE: false, ENFILE: false, ENOBUFS: false, ENOMEM: false, EADDRINUSE: false, EADDRNOTAVAIL: false, EACCES: false, EPERM: false, ENETDOWN: false,
  EAFNOSUPPORT: false, ENOTINITIALIZED: false, EDESTRUCTION: false, ECANCELLED: false, ELOADIPHLPAPI: false, EADDRGETNETWORKPARAMS: false, EBADFLAGS: false,
  EBADFAMILY: false, EBADHINTS: false, EBADQUERY: false, EBADSTR: false, EFILE: false, ERR_UNEXPECTED_PEER: false, ERR_SECOND_RESOLUTION: false,
  ERR_HANDLER: false,
};

describe('which failures judge the target', () => {
  it.each(Object.entries(CODES))('%s: %s', (code, target) => {
    expect(judgesTarget(code)).toBe(target);
  });

  it('a timeout, an unknown code and a missing code judge the target: a doubt never hides an outage', () => {
    expect(judgesTarget(null)).toBe(true);
    expect(judgesTarget('E_SOMETHING_NEW')).toBe(true);
  });

  it('every probe code is in the table above', () => {
    expect([...PROBE_FAULT_CODES].filter((code) => !(code in CODES))).toEqual([]);
  });
});
