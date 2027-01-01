# The static error pages of Dozor (T-540; design_handoffs/design_handoff_dozor/ERRORS.md «Статичные страницы веб-сервера»). Included
# into the server blocks of dozor.conf (this file is not *.conf, so nginx does not load it at the http level by itself). The pages in
# _dozor_error/ are written by infra/prod/site/error-pages.mjs from packages/ui/src/error-page: never edit them by hand.
#
# A server block sends `error_page <code> /_dozor_error/<code>.html;` here; the language is $dozor_error_lang (dozor.conf: /en/ or
# ?lang=en in the address, else Accept-Language). The code stays the one of the failure (no `=` in error_page). The page runs no script
# and loads nothing: its own CSP forbids everything but the inline style. Not indexed; a 5xx is never cached, a 429 says when to retry.
# add_header here replaces every add_header of the server block, so HSTS and the other headers are repeated.
location ^~ /_dozor_error/ {
  internal;
  root /etc/nginx/sites/dozor;
  rewrite "^/_dozor_error/(?<dozor_error_code>[0-9]{3})\.html$" /_dozor_error/$dozor_error_code.$dozor_error_lang.html break;
  types { }
  default_type "text/html; charset=utf-8";
  add_header Strict-Transport-Security "max-age=31536000" always;
  add_header Content-Security-Policy "default-src 'none'; style-src 'unsafe-inline'" always;
  add_header X-Robots-Tag noindex always;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy no-referrer always;
  add_header X-Frame-Options DENY always;
  add_header Cache-Control $dozor_error_cache always;
  add_header Retry-After $dozor_error_retry always;
}
