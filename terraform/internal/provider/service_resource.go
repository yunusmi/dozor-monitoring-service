package provider

import (
	"context"
	"errors"
	"sort"

	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/yunusmi/dozor-monitoring-service/terraform/internal/client"
)

// ServiceTypes are SERVICE_TYPES of @dozor/contracts/common.
var ServiceTypes = []string{"http", "postgres", "redis", "rabbitmq", "kafka", "server", "cron", "k8s"}

// MaxEnvironments is LIMITS.environments; MaxDeps is MAX_DEPS of the services contract.
const (
	MaxEnvironments = 100
	MaxDeps         = 200
)

// privateImported marks a Read that follows an import: it takes every environment and manual dependency of the service, where a
// normal Read keeps to the ones the configuration declares.
const privateImported = "imported"

type serviceModel struct {
	ID                types.String `tfsdk:"id"`
	Name              types.String `tfsdk:"name"`
	Type              types.String `tfsdk:"type"`
	OwnerTeam         types.String `tfsdk:"owner_team"`
	ManagedBy         types.String `tfsdk:"managed_by"`
	Envs              types.Map    `tfsdk:"envs"`
	DependsOnServices types.Set    `tfsdk:"depends_on_services"`
	CreatedAt         types.String `tfsdk:"created_at"`
}

type envModel struct {
	BaseURL types.String `tfsdk:"base_url"`
	Enabled types.Bool   `tfsdk:"enabled"`
}

var envAttrTypes = map[string]attr.Type{"base_url": types.StringType, "enabled": types.BoolType}
var envObjectType = types.ObjectType{AttrTypes: envAttrTypes}

type serviceResource struct{ client *client.Client }

func newServiceResource() resource.Resource { return &serviceResource{} }

var (
	_ resource.ResourceWithConfigure   = (*serviceResource)(nil)
	_ resource.ResourceWithImportState = (*serviceResource)(nil)
)

func (r *serviceResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_service"
}

func (r *serviceResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A monitored service (services.create / get / update / delete, scope services:write). The provider marks every " +
			"service it owns with managed_by = \"terraform\", and puts the mark back when somebody removes it.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				Description:   "Id of the service.",
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"name": schema.StringAttribute{
				Required:    true,
				Description: "Name, unique in the company; 1 to 120 characters, not shaped like an id.",
				Validators:  []validator.String{serviceNameValidator()},
			},
			"type": schema.StringAttribute{
				Required:      true,
				Description:   "Type of the service; it cannot change (a new type replaces the service).",
				Validators:    []validator.String{oneOfValidator(ServiceTypes...)},
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"owner_team": schema.StringAttribute{
				Optional:    true,
				Description: "Team that owns the service, 1 to 80 characters.",
				Validators:  []validator.String{textValidator(1, 80)},
			},
			"managed_by": schema.StringAttribute{
				Computed: true,
				Description: "Always \"terraform\": the mark that code owns the service (the panel shows it). A service whose mark " +
					"was removed by hand shows a change back to \"terraform\" in the next plan.",
				PlanModifiers: []planmodifier.String{managedByPlan{}},
			},
			"envs": schema.MapNestedAttribute{
				Optional: true,
				Description: "Address and switch of the service per environment, keyed by environment id (services.setEnv). Only " +
					"the environments listed here are managed. Removing a key SWITCHES THE SERVICE OFF in that environment " +
					"(enabled = false, its base_url kept): the API cannot remove an environment from a service.",
				Validators: []validator.Map{mapKeysUUID{max: MaxEnvironments}},
				NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
					"base_url": schema.StringAttribute{
						Optional:    true,
						Description: "host[:port] or an http(s) URL without credentials; null for none.",
						Validators:  []validator.String{textValidator(1, 2048)},
					},
					"enabled": schema.BoolAttribute{
						Optional:    true,
						Computed:    true,
						Default:     booldefault.StaticBool(true),
						Description: "Whether the service is monitored in this environment. Default true.",
					},
				}},
			},
			"depends_on_services": schema.SetAttribute{
				Optional:    true,
				ElementType: types.StringType,
				Description: "Ids of the services this one depends on (manual edges, services.setDeps). Edges Dozor found by " +
					"traffic are kept as they are. Null: the dependencies are not managed here.",
				Validators: []validator.Set{setOfStrings{min: 0, max: MaxDeps, element: uuidElement, what: "service ids"}},
			},
			"created_at": schema.StringAttribute{
				Computed:      true,
				Description:   "When the service was created (RFC 3339).",
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
		},
	}
}

// managedByPlan plans "terraform" whatever the state says: the provider owns the mark.
type managedByPlan struct{}

func (managedByPlan) Description(context.Context) string         { return "always terraform" }
func (managedByPlan) MarkdownDescription(context.Context) string { return "always `terraform`" }
func (managedByPlan) PlanModifyString(_ context.Context, req planmodifier.StringRequest, resp *planmodifier.StringResponse) {
	if req.Plan.Raw.IsNull() {
		return // destroy
	}
	resp.PlanValue = types.StringValue(client.ManagedByTerraform)
}

func (r *serviceResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.client = clientOf(req.ProviderData, &resp.Diagnostics)
}

func (r *serviceResource) ready(diags *diag.Diagnostics) bool {
	if r.client == nil {
		diags.AddError("Provider not configured", "The Dozor provider has no client; configure it with an endpoint and an API token.")
		return false
	}
	return true
}

func (r *serviceResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	if !r.ready(&resp.Diagnostics) {
		return
	}
	var plan serviceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	envs, diags := envsOf(ctx, plan.Envs)
	resp.Diagnostics.Append(diags...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := client.CreateServiceRequest{
		Name:      plan.Name.ValueString(),
		Type:      plan.Type.ValueString(),
		OwnerTeam: optionalString(plan.OwnerTeam),
		ManagedBy: client.ManagedByTerraform,
		Envs:      []client.ServiceEnvInput{},
	}
	for _, id := range sortedKeys(envs) {
		body.Envs = append(body.Envs, client.ServiceEnvInput{EnvID: id, BaseURL: optionalString(envs[id].BaseURL), Enabled: envs[id].Enabled.ValueBool()})
	}
	created, err := r.client.CreateService(ctx, body)
	if err != nil {
		addAPIError(&resp.Diagnostics, "Cannot create the service", err)
		return
	}
	// The service exists from here on: its id goes into the state at once, so a failure below leaves a tainted resource that the
	// next apply replaces, never an object Terraform does not know about.
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), created.ID)...)
	if !plan.DependsOnServices.IsNull() && len(plan.DependsOnServices.Elements()) > 0 {
		if err := r.setDeps(ctx, created, plan.DependsOnServices); err != nil {
			addAPIError(&resp.Diagnostics, "The service was created but its dependencies could not be set", err)
			return
		}
	}
	r.readInto(ctx, created.ID, plan, false, &resp.State, &resp.Diagnostics)
}

func (r *serviceResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	if !r.ready(&resp.Diagnostics) {
		return
	}
	var state serviceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	imported, diags := req.Private.GetKey(ctx, privateImported)
	resp.Diagnostics.Append(diags...)
	if resp.Diagnostics.HasError() {
		return
	}
	service, err := r.client.GetService(ctx, state.ID.ValueString())
	if client.IsNotFound(err) {
		// Deleted outside Terraform (or no longer visible to the token): the next plan creates it again.
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		addAPIError(&resp.Diagnostics, "Cannot read the service", err)
		return
	}
	next, diags := serviceState(ctx, service, state, imported != nil)
	resp.Diagnostics.Append(diags...)
	if resp.Diagnostics.HasError() {
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &next)...)
	if imported != nil {
		resp.Diagnostics.Append(resp.Private.SetKey(ctx, privateImported, nil)...)
	}
}

func (r *serviceResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	if !r.ready(&resp.Diagnostics) {
		return
	}
	var plan, state serviceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	planned, diags := envsOf(ctx, plan.Envs)
	resp.Diagnostics.Append(diags...)
	stored, diags := envsOf(ctx, state.Envs)
	resp.Diagnostics.Append(diags...)
	if resp.Diagnostics.HasError() {
		return
	}
	id := state.ID.ValueString()

	if !plan.Name.Equal(state.Name) || !plan.OwnerTeam.Equal(state.OwnerTeam) || state.ManagedBy.ValueString() != client.ManagedByTerraform {
		_, err := r.client.UpdateService(ctx, id, client.UpdateServiceRequest{
			Name:      plan.Name.ValueString(),
			OwnerTeam: optionalString(plan.OwnerTeam),
			ManagedBy: client.ManagedByTerraform,
		})
		if err != nil {
			addAPIError(&resp.Diagnostics, "Cannot change the service", err)
			return
		}
	}

	// An environment the plan no longer names is switched off with the address the API holds NOW (read once, only then).
	current := map[string]*string{}
	for envID := range stored {
		if _, kept := planned[envID]; kept {
			continue
		}
		service, err := r.client.GetService(ctx, id)
		if err != nil {
			addAPIError(&resp.Diagnostics, "Cannot read the service", err)
			return
		}
		for _, e := range service.Envs {
			current[e.EnvID] = e.BaseURL
		}
		break
	}
	for _, change := range envChanges(stored, planned, current) {
		if _, err := r.client.SetServiceEnv(ctx, id, change.envID, change.body); err != nil {
			addAPIError(&resp.Diagnostics, "Cannot set the service in an environment", err)
			return
		}
		if change.removed {
			resp.Diagnostics.AddWarning("Environment switched off, not removed",
				"The environment "+change.envID+" was removed from envs: the API cannot remove an environment from a service, so "+
					"the service is switched off there (enabled = false); its base_url is kept.")
		}
	}

	if !plan.DependsOnServices.Equal(state.DependsOnServices) {
		current, err := r.client.GetService(ctx, id)
		if err != nil {
			addAPIError(&resp.Diagnostics, "Cannot read the service", err)
			return
		}
		if err := r.setDeps(ctx, current, plan.DependsOnServices); err != nil {
			addAPIError(&resp.Diagnostics, "Cannot set the dependencies of the service", err)
			return
		}
	}
	r.readInto(ctx, id, plan, false, &resp.State, &resp.Diagnostics)
}

func (r *serviceResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	if !r.ready(&resp.Diagnostics) {
		return
	}
	var state serviceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.client.DeleteService(ctx, state.ID.ValueString()); err != nil {
		addAPIError(&resp.Diagnostics, "Cannot delete the service", err)
	}
}

func (r *serviceResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	if !isUUID(req.ID) {
		resp.Diagnostics.AddError("Invalid import id", "Import a service by its id in lower case.")
		return
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), req.ID)...)
	resp.Diagnostics.Append(resp.Private.SetKey(ctx, privateImported, []byte("true"))...)
}

// readInto reads the service after a change and writes the state the plan asked for (the plan decides which environments and
// dependencies are managed). A mark the server did not keep is an error: the provider must not own an unmarked service.
func (r *serviceResource) readInto(ctx context.Context, id string, plan serviceModel, imported bool, state interface {
	Set(context.Context, any) diag.Diagnostics
}, diags *diag.Diagnostics) {
	service, err := r.client.GetService(ctx, id)
	if err != nil {
		addAPIError(diags, "Cannot read the service after the change", err)
		return
	}
	if service.ManagedBy == nil || *service.ManagedBy != client.ManagedByTerraform {
		diags.AddError("The service is not marked as managed by Terraform",
			"The API answered the service without managed_by = \"terraform\" after the provider set it.")
		return
	}
	next, d := serviceState(ctx, service, plan, imported)
	diags.Append(d...)
	if diags.HasError() {
		return
	}
	diags.Append(state.Set(ctx, &next)...)
}

// setDeps replaces the dependencies with the wanted manual edges plus every edge Dozor found by traffic (kept as it is, its
// confirmation untouched). wanted null: no manual edge is kept (the attribute was removed).
func (r *serviceResource) setDeps(ctx context.Context, current *client.Service, wanted types.Set) error {
	body := depsBody(current.Deps, setStrings(wanted))
	if len(body) > MaxDeps {
		return errors.New("more than 200 dependencies with the ones found by traffic")
	}
	_, err := r.client.SetServiceDeps(ctx, current.ID, body)
	return err
}

func depsBody(current []client.ServiceDep, wanted []string) []client.SetDep {
	seen := map[string]bool{}
	body := []client.SetDep{}
	for _, id := range wanted {
		if !seen[id] {
			seen[id] = true
			body = append(body, client.SetDep{DependsOnID: id})
		}
	}
	for _, dep := range current {
		if dep.Source == "traffic" && !seen[dep.DependsOnID] {
			seen[dep.DependsOnID] = true
			body = append(body, client.SetDep{DependsOnID: dep.DependsOnID})
		}
	}
	return body
}

// serviceState maps an answer of the API to the state. `prior` (the plan or the state before) decides what is managed: the
// environments named in it and, when it has dependencies, the manual edges plus the traffic edges it names. After an import
// everything the service has is taken.
func serviceState(ctx context.Context, s *client.Service, prior serviceModel, imported bool) (serviceModel, diag.Diagnostics) {
	var diags diag.Diagnostics
	out := serviceModel{
		ID:        types.StringValue(s.ID),
		Name:      types.StringValue(s.Name),
		Type:      types.StringValue(s.Type),
		OwnerTeam: types.StringPointerValue(s.OwnerTeam),
		ManagedBy: types.StringPointerValue(s.ManagedBy),
		CreatedAt: types.StringValue(s.CreatedAt),
	}

	managedEnvs := map[string]bool{}
	if !prior.Envs.IsNull() && !prior.Envs.IsUnknown() {
		for k := range prior.Envs.Elements() {
			managedEnvs[k] = true
		}
	}
	envs := map[string]attr.Value{}
	for _, e := range s.Envs {
		if !imported && !managedEnvs[e.EnvID] {
			continue
		}
		obj, d := types.ObjectValue(envAttrTypes, map[string]attr.Value{"base_url": types.StringPointerValue(e.BaseURL), "enabled": types.BoolValue(e.Enabled)})
		diags.Append(d...)
		envs[e.EnvID] = obj
	}
	switch {
	case imported && len(envs) == 0, !imported && (prior.Envs.IsNull() || prior.Envs.IsUnknown()):
		out.Envs = types.MapNull(envObjectType)
	default:
		m, d := types.MapValue(envObjectType, envs)
		diags.Append(d...)
		out.Envs = m
	}

	named := map[string]bool{}
	for _, id := range setStrings(prior.DependsOnServices) {
		named[id] = true
	}
	var deps []string
	for _, d := range s.Deps {
		if d.Source == "manual" || named[d.DependsOnID] {
			deps = append(deps, d.DependsOnID)
		}
	}
	switch {
	case imported && len(deps) == 0, !imported && (prior.DependsOnServices.IsNull() || prior.DependsOnServices.IsUnknown()):
		out.DependsOnServices = types.SetNull(types.StringType)
	default:
		values := make([]attr.Value, 0, len(deps))
		for _, id := range deps {
			values = append(values, types.StringValue(id))
		}
		set, d := types.SetValue(types.StringType, values)
		diags.Append(d...)
		out.DependsOnServices = set
	}
	return out, diags
}

type envChange struct {
	envID   string
	body    client.SetServiceEnvRequest
	removed bool
}

// envChanges: one setEnv per environment that is new or changed in the plan, and one that switches off each environment the plan
// no longer names. Switching off keeps the address: `current` has the base_url the API holds now (an environment missing there
// keeps the one of the state). Sorted by environment id, so the calls are the same on every run.
func envChanges(stored, planned map[string]envModel, current map[string]*string) []envChange {
	var out []envChange
	for _, id := range sortedKeys(planned) {
		p := planned[id]
		if s, ok := stored[id]; ok && s.BaseURL.Equal(p.BaseURL) && s.Enabled.Equal(p.Enabled) {
			continue
		}
		out = append(out, envChange{envID: id, body: client.SetServiceEnvRequest{BaseURL: optionalString(p.BaseURL), Enabled: p.Enabled.ValueBool()}})
	}
	for _, id := range sortedKeys(stored) {
		if _, ok := planned[id]; !ok {
			baseURL, known := current[id]
			if !known {
				baseURL = optionalString(stored[id].BaseURL)
			}
			out = append(out, envChange{envID: id, body: client.SetServiceEnvRequest{BaseURL: baseURL, Enabled: false}, removed: true})
		}
	}
	return out
}

func envsOf(ctx context.Context, m types.Map) (map[string]envModel, diag.Diagnostics) {
	out := map[string]envModel{}
	if m.IsNull() || m.IsUnknown() {
		return out, nil
	}
	diags := m.ElementsAs(ctx, &out, false)
	return out, diags
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// setStrings: the known string elements of a set, sorted.
func setStrings(s types.Set) []string {
	if s.IsNull() || s.IsUnknown() {
		return nil
	}
	var out []string
	for _, e := range s.Elements() {
		if v, ok := stringOf(e); ok {
			out = append(out, v)
		}
	}
	sort.Strings(out)
	return out
}

func optionalString(s types.String) *string {
	if s.IsNull() || s.IsUnknown() {
		return nil
	}
	v := s.ValueString()
	return &v
}

// addAPIError reports an error of a call: the code, message and field of the API (its messages never carry request values) or the
// transport error. The token is never part of an error.
func addAPIError(diags *diag.Diagnostics, summary string, err error) {
	diags.AddError(summary, err.Error())
}
