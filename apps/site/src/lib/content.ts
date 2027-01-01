import type { MessageKey } from '../i18n';

export const PUBLIC_ENDPOINTS: readonly { path: string; note: MessageKey }[] = [
  { path: '/public/v1/{page}/status', note: 'docs.ep.status' },
  { path: '/public/v1/{page}/components', note: 'docs.ep.components' },
  { path: '/public/v1/{page}/incidents', note: 'docs.ep.incidents' },
  { path: '/public/v1/{page}/badge.svg', note: 'docs.ep.badge' },
];

// Code samples are not translated. The Terraform sample is the one drawn in mockup Q2; the curl line calls the first public method.
export const TERRAFORM_SAMPLE = `resource "dozor_service" "gateway" {
  name  = "gateway"
  owner = "Backend"

  base_url = {
    production = "https://gateway.example.com"
    staging    = "https://stage.gateway.example.com"
  }

  depends_on_services = [dozor_service.auth.id]
}

resource "dozor_http_check" "push_health" {
  service  = dozor_service.gateway.id
  method   = "GET"
  path     = "/push-api/health"
  interval = "30s"

  expect {
    status    = 200
    json_path = "$.status"
    equals    = "ok"
  }
}`;

export const CURL_SAMPLE = 'curl https://app.dozor.run/public/v1/acme/status';
