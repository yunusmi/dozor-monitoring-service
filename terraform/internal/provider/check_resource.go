package provider

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/yunusmi/dozor-monitoring-service/terraform/internal/client"
)

// CheckKinds are CHECK_KINDS of @dozor/contracts/common.
var CheckKinds = []string{"http", "ssl", "dns", "tcp", "postgres", "redis", "rabbitmq", "kafka", "k8s", "node", "heartbeat"}

// Bounds of the checks contract: MIN/MAX_INTERVAL_S, TimeoutMs, Flap, MinLocations, MAX_RUN_FROM, MAX_CHECK_ENVS.
const (
	MinIntervalS    = 30
	MaxIntervalS    = 86_400
	MaxTimeoutMs    = 600_000
	MaxFlap         = 20
	MaxMinLocations = 10
	MaxRunFrom      = 20
)

// privateServerConfig keeps the config the API answered after the last apply or read. The API fills in the defaults of a kind
// (ssl port 443, warn_days 14, ...), so the config the user wrote and the stored one differ by design; only a change of the STORED
// config (somebody edited the check in the panel) is drift.
const privateServerConfig = "server_config"

// probeAttributes are the fields a heartbeat does not have.
var probeAttributes = []string{"interval_s", "timeout_ms", "run_from", "flap_n", "flap_m", "min_locations"}

type checkModel struct {
	ID           types.String `tfsdk:"id"`
	ServiceID    types.String `tfsdk:"service_id"`
	Kind         types.String `tfsdk:"kind"`
	Config       types.String `tfsdk:"config"`
	IntervalS    types.Int64  `tfsdk:"interval_s"`
	TimeoutMs    types.Int64  `tfsdk:"timeout_ms"`
	Severity     types.String `tfsdk:"severity"`
	RunFrom      types.Set    `tfsdk:"run_from"`
	EnvIDs       types.Set    `tfsdk:"env_ids"`
	FlapN        types.Int64  `tfsdk:"flap_n"`
	FlapM        types.Int64  `tfsdk:"flap_m"`
	MinLocations types.Int64  `tfsdk:"min_locations"`
	CreatedAt    types.String `tfsdk:"created_at"`
}

type checkResource struct{ client *client.Client }

func newCheckResource() resource.Resource { return &checkResource{} }

var (
	_ resource.ResourceWithConfigure      = (*checkResource)(nil)
	_ resource.ResourceWithImportState    = (*checkResource)(nil)
	_ resource.ResourceWithValidateConfig = (*checkResource)(nil)
)

func (r *checkResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_check"
}

func optionalComputedInt(description string, lo, hi int64) schema.Int64Attribute {
	return schema.Int64Attribute{
		Optional:      true,
		Computed:      true,
		Description:   description,
		Validators:    []validator.Int64{int64Range{min: lo, max: hi}},
		PlanModifiers: []planmodifier.Int64{int64planmodifier.UseStateForUnknown()},
	}
}

func (r *checkResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A check of a service, any kind (checks.create / get / update / delete, scope checks:write). `config` is the " +
			"config object of the kind exactly as the API takes it (DATA_MODEL checks.config), written with jsonencode; secrets are " +
			"referenced by name ({ secret = \"db-password\" }), never given as values. Fields left out take the defaults of the API; " +
			"removing a field later keeps the last value, so set it explicitly to change it back.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				Description:   "Id of the check.",
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"service_id": schema.StringAttribute{
				Required:      true,
				Description:   "Id of the service the check belongs to; a new one replaces the check.",
				Validators:    []validator.String{uuidValidator()},
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"kind": schema.StringAttribute{
				Required:      true,
				Description:   "Kind of the check; it cannot change (a new kind replaces the check).",
				Validators:    []validator.String{oneOfValidator(CheckKinds...)},
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"config": schema.StringAttribute{
				Required: true,
				Description: "Config of the kind as a JSON object, e.g. jsonencode({ method = \"GET\", path = \"/health\", " +
					"expect = { status = 200 } }) for http. The API checks it and fills in its defaults.",
				Validators:    []validator.String{configValidator()},
				PlanModifiers: []planmodifier.String{sameConfigPlan{}},
			},
			"interval_s":    optionalComputedInt("Seconds between runs, 30 to 86400 (default 30). Not for heartbeat.", MinIntervalS, MaxIntervalS),
			"timeout_ms":    optionalComputedInt("Timeout of one run in ms, 1 to 600000 (default 5000). Not for heartbeat.", 1, MaxTimeoutMs),
			"flap_n":        optionalComputedInt("Failures within the window that open an incident, 1 to 20 (default 2). Not for heartbeat.", 1, MaxFlap),
			"flap_m":        optionalComputedInt("Size of the flapping window, 1 to 20, not below flap_n (default 3). Not for heartbeat.", 1, MaxFlap),
			"min_locations": optionalComputedInt("Locations that must fail together, 1 to 10 (default 1). Not for heartbeat.", 1, MaxMinLocations),
			"severity": schema.StringAttribute{
				Optional:      true,
				Computed:      true,
				Description:   "warning or critical (default critical).",
				Validators:    []validator.String{oneOfValidator("warning", "critical")},
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"run_from": schema.SetAttribute{
				Optional:    true,
				ElementType: types.StringType,
				Description: "Where the check runs: cloud regions (fra, hel, msk) and agent:<agent id>; 1 to 20. Required for every " +
					"kind except heartbeat, which must not set it.",
				Validators: []validator.Set{setOfStrings{min: 1, max: MaxRunFrom, element: runFromElement, what: "locations"}},
			},
			"env_ids": schema.SetAttribute{
				Optional:    true,
				ElementType: types.StringType,
				Description: "Environments the check runs in; null: every environment of the service.",
				Validators:  []validator.Set{setOfStrings{min: 1, max: MaxEnvironments, element: uuidElement, what: "environment ids"}},
			},
			"created_at": schema.StringAttribute{
				Computed:      true,
				Description:   "When the check was created (RFC 3339).",
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
		},
	}
}

// sameConfigPlan keeps the config of the state when the configuration says the same in other words (key order, spacing), so a
// reformatted config is not a change.
type sameConfigPlan struct{}

func (sameConfigPlan) Description(context.Context) string {
	return "a config that means the same as the stored one is no change"
}
func (s sameConfigPlan) MarkdownDescription(ctx context.Context) string { return s.Description(ctx) }
func (sameConfigPlan) PlanModifyString(_ context.Context, req planmodifier.StringRequest, resp *planmodifier.StringResponse) {
	if req.StateValue.IsNull() || req.StateValue.IsUnknown() || req.PlanValue.IsNull() || req.PlanValue.IsUnknown() {
		return
	}
	if sameJSON([]byte(req.StateValue.ValueString()), []byte(req.PlanValue.ValueString())) {
		resp.PlanValue = req.StateValue
	}
}

// ValidateConfig: the fields of a heartbeat versus the other kinds, and flap_n <= flap_m. Unknown values pass (checked at apply).
func (r *checkResource) ValidateConfig(ctx context.Context, req resource.ValidateConfigRequest, resp *resource.ValidateConfigResponse) {
	var cfg checkModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() || cfg.Kind.IsUnknown() || cfg.Kind.IsNull() {
		return
	}
	set := map[string]attr.Value{
		"interval_s": cfg.IntervalS, "timeout_ms": cfg.TimeoutMs, "run_from": cfg.RunFrom,
		"flap_n": cfg.FlapN, "flap_m": cfg.FlapM, "min_locations": cfg.MinLocations,
	}
	if cfg.Kind.ValueString() == client.KindHeartbeat {
		for _, name := range probeAttributes {
			if !set[name].IsNull() {
				resp.Diagnostics.AddAttributeError(path.Root(name), "Not for a heartbeat",
					"A heartbeat check is pinged by its job: it has no "+name+".")
			}
		}
		return
	}
	if cfg.RunFrom.IsNull() {
		resp.Diagnostics.AddAttributeError(path.Root("run_from"), "Missing run_from", "A "+cfg.Kind.ValueString()+" check needs run_from (where it runs).")
	}
	if known(cfg.FlapN) && known(cfg.FlapM) && cfg.FlapN.ValueInt64() > cfg.FlapM.ValueInt64() {
		resp.Diagnostics.AddAttributeError(path.Root("flap_n"), "Invalid value", "flap_n must not exceed flap_m.")
	}
}

func known(v types.Int64) bool { return !v.IsNull() && !v.IsUnknown() }

func (r *checkResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.client = clientOf(req.ProviderData, &resp.Diagnostics)
}

func (r *checkResource) ready(diags *diag.Diagnostics) bool {
	if r.client == nil {
		diags.AddError("Provider not configured", "The Dozor provider has no client; configure it with an endpoint and an API token.")
		return false
	}
	return true
}

func (r *checkResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	if !r.ready(&resp.Diagnostics) {
		return
	}
	var plan checkModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body, err := checkRequest(plan)
	if err != nil {
		resp.Diagnostics.AddAttributeError(path.Root("config"), "Invalid config", err.Error())
		return
	}
	created, err := r.client.CreateCheck(ctx, plan.ServiceID.ValueString(), body)
	if err != nil {
		addAPIError(&resp.Diagnostics, "Cannot create the check", err)
		return
	}
	next, diags := checkState(created, plan.Config)
	resp.Diagnostics.Append(diags...)
	resp.Diagnostics.Append(resp.State.Set(ctx, &next)...)
	resp.Diagnostics.Append(resp.Private.SetKey(ctx, privateServerConfig, compactConfig(created.Config))...)
}

func (r *checkResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	if !r.ready(&resp.Diagnostics) {
		return
	}
	var state checkModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	stored, diags := req.Private.GetKey(ctx, privateServerConfig)
	resp.Diagnostics.Append(diags...)
	if resp.Diagnostics.HasError() {
		return
	}
	check, err := r.client.GetCheck(ctx, state.ID.ValueString())
	if client.IsNotFound(err) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		addAPIError(&resp.Diagnostics, "Cannot read the check", err)
		return
	}
	// The config of the state stays as the user wrote it while the stored config is the one the last apply left; otherwise the
	// stored config is the state (drift, or the first read after an import).
	config := state.Config
	if stored == nil || !sameJSON(stored, check.Config) || config.IsNull() {
		text, ok := canonicalJSON(check.Config)
		if !ok {
			resp.Diagnostics.AddError("Cannot read the check", "The API answered a config that is not JSON.")
			return
		}
		config = types.StringValue(text)
	}
	next, diags := checkState(check, config)
	resp.Diagnostics.Append(diags...)
	resp.Diagnostics.Append(resp.State.Set(ctx, &next)...)
	resp.Diagnostics.Append(resp.Private.SetKey(ctx, privateServerConfig, compactConfig(check.Config))...)
}

func (r *checkResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	if !r.ready(&resp.Diagnostics) {
		return
	}
	var plan, state checkModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body, err := checkRequest(plan)
	if err != nil {
		resp.Diagnostics.AddAttributeError(path.Root("config"), "Invalid config", err.Error())
		return
	}
	updated, err := r.client.UpdateCheck(ctx, state.ID.ValueString(), body)
	if err != nil {
		addAPIError(&resp.Diagnostics, "Cannot change the check", err)
		return
	}
	next, diags := checkState(updated, plan.Config)
	resp.Diagnostics.Append(diags...)
	resp.Diagnostics.Append(resp.State.Set(ctx, &next)...)
	resp.Diagnostics.Append(resp.Private.SetKey(ctx, privateServerConfig, compactConfig(updated.Config))...)
}

func (r *checkResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	if !r.ready(&resp.Diagnostics) {
		return
	}
	var state checkModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.client.DeleteCheck(ctx, state.ID.ValueString()); err != nil {
		addAPIError(&resp.Diagnostics, "Cannot delete the check", err)
	}
}

func (r *checkResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	if !isUUID(req.ID) {
		resp.Diagnostics.AddError("Invalid import id", "Import a check by its id in lower case.")
		return
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), req.ID)...)
}

// checkRequest is the body of a create or a change: every known value of the plan. A heartbeat sends only kind, config, severity
// and env_ids (the strict contract refuses the probe fields for it). env_ids is always sent: null is "every environment".
func checkRequest(plan checkModel) (client.CheckRequest, error) {
	cfg, err := parseConfig(plan.Config.ValueString())
	if err != nil {
		return client.CheckRequest{}, err
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		return client.CheckRequest{}, fmt.Errorf("the config cannot be encoded")
	}
	body := client.CheckRequest{
		Kind:     plan.Kind.ValueString(),
		Config:   raw,
		Severity: optionalString(plan.Severity),
		EnvIDs:   setStrings(plan.EnvIDs),
	}
	if !plan.EnvIDs.IsNull() && body.EnvIDs == nil {
		body.EnvIDs = []string{}
	}
	if body.Kind == client.KindHeartbeat {
		return body, nil
	}
	body.IntervalS = optionalInt(plan.IntervalS)
	body.TimeoutMs = optionalInt(plan.TimeoutMs)
	body.FlapN = optionalInt(plan.FlapN)
	body.FlapM = optionalInt(plan.FlapM)
	body.MinLocations = optionalInt(plan.MinLocations)
	body.RunFrom = setStrings(plan.RunFrom)
	return body, nil
}

// checkState maps an answer of the API to the state, with the config text to keep.
func checkState(c *client.Check, config types.String) (checkModel, diag.Diagnostics) {
	var diags diag.Diagnostics
	out := checkModel{
		ID:           types.StringValue(c.ID),
		ServiceID:    types.StringValue(c.ServiceID),
		Kind:         types.StringValue(c.Kind),
		Config:       config,
		IntervalS:    types.Int64PointerValue(c.IntervalS),
		TimeoutMs:    types.Int64PointerValue(c.TimeoutMs),
		Severity:     types.StringValue(c.Severity),
		FlapN:        types.Int64PointerValue(c.FlapN),
		FlapM:        types.Int64PointerValue(c.FlapM),
		MinLocations: types.Int64PointerValue(c.MinLocations),
		CreatedAt:    types.StringValue(c.CreatedAt),
	}
	out.RunFrom = types.SetNull(types.StringType)
	if c.Kind != client.KindHeartbeat {
		var d diag.Diagnostics
		out.RunFrom, d = stringSet(c.RunFrom)
		diags.Append(d...)
	}
	out.EnvIDs = types.SetNull(types.StringType)
	if c.EnvIDs != nil {
		var d diag.Diagnostics
		out.EnvIDs, d = stringSet(c.EnvIDs)
		diags.Append(d...)
	}
	return out, diags
}

func stringSet(values []string) (types.Set, diag.Diagnostics) {
	elems := make([]attr.Value, 0, len(values))
	for _, v := range values {
		elems = append(elems, types.StringValue(v))
	}
	return types.SetValue(types.StringType, elems)
}

func optionalInt(v types.Int64) *int64 {
	if v.IsNull() || v.IsUnknown() {
		return nil
	}
	n := v.ValueInt64()
	return &n
}

// compactConfig is the stored config as private state (it must be JSON; an answer that is not is kept as null).
func compactConfig(raw json.RawMessage) []byte {
	if text, ok := canonicalJSON(raw); ok {
		return []byte(text)
	}
	return []byte("null")
}
