// Resources a Terraform provider would manage (spec Q2: services, checks, environments, alert routes and channels, status pages,
// maintenance). Only operation ids are listed here: methods, paths and schemas always come from the contracts.
//
// The resource names are PROVISIONAL: the Go provider waits for owner question Q-119, and the mockup of Q2 shows type-specific
// names (`dozor_http_check`) next to `dozor_service`. The mapping is about WHICH operations a provider would call.
//
// `managed_by`: services.managed_by = 'terraform' (contract `ManagedBy`, `Service.managed_by`, nullable) is the marker a provider
// sets on the services it owns, so the panel and other clients can tell a service defined in code from one made by hand. It is a
// plain marker field of the contract: nothing in the API enforces it. Only the service has it; the document derives that from the
// request schemas (`managed_by_field`), it is not stated by hand.

export type TerraformRole = 'create' | 'read' | 'list' | 'update' | 'delete' | 'related';

export interface TerraformResource {
  readonly name: string;
  readonly description: string;
  /** Operation id -> what a provider does with it. */
  readonly operations: Readonly<Record<string, TerraformRole>>;
}

export const MANAGED_BY_FIELD = 'managed_by';

export const TERRAFORM_RESOURCES: readonly TerraformResource[] = [
  {
    name: 'dozor_service',
    description: 'A monitored service with its per-environment addresses and dependencies.',
    operations: {
      'services.create': 'create',
      'services.get': 'read',
      'services.list': 'list',
      'services.update': 'update',
      'services.delete': 'delete',
      'services.setEnv': 'related',
      'services.setDeps': 'related',
    },
  },
  {
    name: 'dozor_check',
    description: 'A check of a service. The contracts have no single-check read: a provider reads the checks of the service.',
    operations: {
      'checks.create': 'create',
      'checks.list': 'list',
      'checks.update': 'update',
      'checks.delete': 'delete',
    },
  },
  {
    name: 'dozor_environment',
    description: 'An environment of the company. The contracts have no update or delete yet.',
    operations: { 'environments.create': 'create', 'environments.list': 'list', 'environments.copy': 'related' },
  },
  {
    name: 'dozor_alert_route',
    description: 'The routing of alerts to channels (one document per company, replaced as a whole).',
    operations: { 'routes.get': 'read', 'routes.put': 'update' },
  },
  {
    name: 'dozor_channel',
    description: 'A notification channel. The contracts have no delete yet.',
    operations: { 'channels.create': 'create', 'channels.list': 'list', 'channels.update': 'update', 'channels.test': 'related' },
  },
  {
    name: 'dozor_status_page',
    description: 'A public status page. The contracts have no delete yet.',
    operations: {
      'statusPages.create': 'create',
      'statusPages.list': 'list',
      'statusPages.update': 'update',
      'statusPages.verifyDomain': 'related',
    },
  },
  {
    name: 'dozor_maintenance',
    description: 'A maintenance window. The contracts have no update or delete yet.',
    operations: { 'maintenance.create': 'create', 'maintenance.list': 'list' },
  },
];

const ROLES_OF_A_RESOURCE: readonly TerraformRole[] = ['create', 'read', 'update', 'delete'];

/** Operation id -> the resource and role it serves; an operation belongs to one resource. */
export function terraformIndex(resources: readonly TerraformResource[] = TERRAFORM_RESOURCES): ReadonlyMap<string, { readonly resource: string; readonly role: TerraformRole }> {
  const out = new Map<string, { resource: string; role: TerraformRole }>();
  for (const r of resources) {
    for (const [id, role] of Object.entries(r.operations)) {
      if (out.has(id)) throw new Error(`operation ${id} is mapped to two Terraform resources`);
      out.set(id, { resource: r.name, role });
    }
  }
  return out;
}

/** The CRUD roles a resource has no operation for (informational: a provider cannot implement them against this API yet). */
export function missingRoles(r: TerraformResource): readonly TerraformRole[] {
  const have = new Set<TerraformRole>(Object.values(r.operations));
  return ROLES_OF_A_RESOURCE.filter((role) => !have.has(role));
}
