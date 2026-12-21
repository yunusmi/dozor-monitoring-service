package provider

// A small stand-in of Terraform core for the tests: the provider runs behind its real protocol server (providerserver), and the
// harness does what the terraform CLI would do around it (validate, proposed new state, plan, apply, refresh, import), so schemas,
// plan modifiers, defaults, private state and the CRUD code are exercised together without the terraform binary.

import (
	"context"
	"fmt"
	"math/big"
	"sort"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/hashicorp/terraform-plugin-go/tfprotov6"
	"github.com/hashicorp/terraform-plugin-go/tftypes"

	"github.com/yunusmi/dozor-monitoring-service/terraform/internal/client"
)

// unknown marks a value that is not known in a configuration.
type unknownValue struct{}

var unknown = unknownValue{}

type harness struct {
	t       *testing.T
	ctx     context.Context
	server  tfprotov6.ProviderServer
	schemas map[string]*tfprotov6.Schema
	prov    *tfprotov6.Schema
}

// instance is a resource in the state.
type instance struct {
	typeName string
	state    tftypes.Value
	private  []byte
}

func newHarness(t *testing.T, api *fakeAPI, env map[string]string, providerConfig map[string]any) (*harness, []*tfprotov6.Diagnostic) {
	t.Helper()
	p := &dozorProvider{
		version: "test",
		getenv:  func(k string) string { return env[k] },
		newClient: func(cfg client.Config) (*client.Client, error) {
			if api != nil {
				cfg.HTTPClient = api.server.Client()
			}
			cfg.MaxAttempts = 1
			return client.New(cfg)
		},
	}
	server, err := providerserver.NewProtocol6WithError(p)()
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{t: t, ctx: context.Background(), server: server, schemas: map[string]*tfprotov6.Schema{}}
	schemas, err := server.GetProviderSchema(h.ctx, &tfprotov6.GetProviderSchemaRequest{})
	if err != nil {
		t.Fatal(err)
	}
	if len(schemas.Diagnostics) > 0 {
		t.Fatalf("schema diagnostics: %s", describe(schemas.Diagnostics))
	}
	h.schemas = schemas.ResourceSchemas
	h.prov = schemas.Provider
	cfg := h.value(h.prov.ValueType(), providerConfig)
	configured, err := server.ConfigureProvider(h.ctx, &tfprotov6.ConfigureProviderRequest{TerraformVersion: "1.10.0", Config: h.dynamic(h.prov.ValueType(), cfg)})
	if err != nil {
		t.Fatal(err)
	}
	return h, configured.Diagnostics
}

// configured is a harness against the fake API with a working configuration.
func configured(t *testing.T, api *fakeAPI) *harness {
	t.Helper()
	h, diags := newHarness(t, api, nil, map[string]any{"endpoint": api.server.URL, "api_token": fakeToken})
	if len(diags) > 0 {
		t.Fatalf("configure: %s", describe(diags))
	}
	return h
}

func describe(diags []*tfprotov6.Diagnostic) string {
	var parts []string
	for _, d := range diags {
		where := ""
		if d.Attribute != nil {
			where = " at " + d.Attribute.String()
		}
		parts = append(parts, fmt.Sprintf("[%v] %s: %s%s", d.Severity, d.Summary, d.Detail, where))
	}
	return strings.Join(parts, "; ")
}

func errorsOf(diags []*tfprotov6.Diagnostic) []*tfprotov6.Diagnostic {
	var out []*tfprotov6.Diagnostic
	for _, d := range diags {
		if d.Severity == tfprotov6.DiagnosticSeverityError {
			out = append(out, d)
		}
	}
	return out
}

func (h *harness) dynamic(t tftypes.Type, v tftypes.Value) *tfprotov6.DynamicValue {
	h.t.Helper()
	dv, err := tfprotov6.NewDynamicValue(t, v)
	if err != nil {
		h.t.Fatal(err)
	}
	return &dv
}

func (h *harness) unmarshal(t tftypes.Type, dv *tfprotov6.DynamicValue) tftypes.Value {
	h.t.Helper()
	if dv == nil {
		return tftypes.NewValue(t, nil)
	}
	v, err := dv.Unmarshal(t)
	if err != nil {
		h.t.Fatal(err)
	}
	return v
}

// value builds a tftypes value of type t from Go: nil is null, `unknown` is unknown, objects and maps are map[string]any (an
// attribute left out of an object is null), sets and lists are []any, numbers are int.
func (h *harness) value(t tftypes.Type, v any) tftypes.Value {
	h.t.Helper()
	if v == nil {
		return tftypes.NewValue(t, nil)
	}
	if _, ok := v.(unknownValue); ok {
		return tftypes.NewValue(t, tftypes.UnknownValue)
	}
	switch typ := t.(type) {
	case tftypes.Object:
		m := v.(map[string]any)
		for k := range m {
			if _, ok := typ.AttributeTypes[k]; !ok {
				h.t.Fatalf("no attribute %q", k)
			}
		}
		vals := map[string]tftypes.Value{}
		for name, at := range typ.AttributeTypes {
			vals[name] = h.value(at, m[name])
		}
		return tftypes.NewValue(t, vals)
	case tftypes.Map:
		vals := map[string]tftypes.Value{}
		for k, e := range v.(map[string]any) {
			vals[k] = h.value(typ.ElementType, e)
		}
		return tftypes.NewValue(t, vals)
	case tftypes.Set:
		var vals []tftypes.Value
		for _, e := range v.([]any) {
			vals = append(vals, h.value(typ.ElementType, e))
		}
		return tftypes.NewValue(t, vals)
	case tftypes.List:
		var vals []tftypes.Value
		for _, e := range v.([]any) {
			vals = append(vals, h.value(typ.ElementType, e))
		}
		return tftypes.NewValue(t, vals)
	}
	switch {
	case t.Is(tftypes.String):
		return tftypes.NewValue(t, v.(string))
	case t.Is(tftypes.Bool):
		return tftypes.NewValue(t, v.(bool))
	case t.Is(tftypes.Number):
		return tftypes.NewValue(t, big.NewFloat(float64(v.(int))))
	}
	h.t.Fatalf("cannot build %v", t)
	return tftypes.Value{}
}

// goValue turns a value back into Go for assertions: null is nil, unknown is `unknown`, numbers are int64, sets are sorted.
func goValue(v tftypes.Value) any {
	if v.IsNull() {
		return nil
	}
	if !v.IsKnown() {
		return unknown
	}
	t := v.Type()
	switch {
	case t.Is(tftypes.Object{}), t.Is(tftypes.Map{}):
		var m map[string]tftypes.Value
		_ = v.As(&m)
		out := map[string]any{}
		for k, e := range m {
			out[k] = goValue(e)
		}
		return out
	case t.Is(tftypes.Set{}), t.Is(tftypes.List{}):
		var l []tftypes.Value
		_ = v.As(&l)
		out := []any{}
		for _, e := range l {
			out = append(out, goValue(e))
		}
		if t.Is(tftypes.Set{}) {
			sort.Slice(out, func(i, j int) bool { return fmt.Sprint(out[i]) < fmt.Sprint(out[j]) })
		}
		return out
	case t.Is(tftypes.String):
		var s string
		_ = v.As(&s)
		return s
	case t.Is(tftypes.Bool):
		var b bool
		_ = v.As(&b)
		return b
	case t.Is(tftypes.Number):
		var f big.Float
		_ = v.As(&f)
		n, _ := f.Int64()
		return n
	}
	return fmt.Sprintf("<%v>", t)
}

func attrOf(v tftypes.Value, name string) any {
	m, _ := goValue(v).(map[string]any)
	return m[name]
}

// proposedNew is what Terraform proposes: the configuration, with the prior value of every computed attribute the configuration
// leaves null (nested map objects element by element).
func proposedNew(attrs []*tfprotov6.SchemaAttribute, prior, config tftypes.Value) tftypes.Value {
	if config.IsNull() || !config.IsKnown() {
		return config
	}
	var cfg map[string]tftypes.Value
	_ = config.As(&cfg)
	priorVals := map[string]tftypes.Value{}
	if !prior.IsNull() && prior.IsKnown() {
		_ = prior.As(&priorVals)
	}
	out := map[string]tftypes.Value{}
	for _, a := range attrs {
		cv := cfg[a.Name]
		pv, hasPrior := priorVals[a.Name]
		switch {
		case a.NestedType != nil && a.NestedType.Nesting == tfprotov6.SchemaObjectNestingModeMap && !cv.IsNull() && cv.IsKnown():
			var cm, pm map[string]tftypes.Value
			_ = cv.As(&cm)
			if hasPrior && !pv.IsNull() && pv.IsKnown() {
				_ = pv.As(&pm)
			}
			elems := map[string]tftypes.Value{}
			for k, ce := range cm {
				pe, ok := pm[k]
				if !ok {
					pe = tftypes.NewValue(ce.Type(), nil)
				}
				elems[k] = proposedNew(a.NestedType.Attributes, pe, ce)
			}
			out[a.Name] = tftypes.NewValue(cv.Type(), elems)
		case a.Computed && cv.IsNull() && hasPrior:
			out[a.Name] = pv
		default:
			out[a.Name] = cv
		}
	}
	return tftypes.NewValue(config.Type(), out)
}

func (h *harness) schemaOf(typeName string) *tfprotov6.Schema {
	s, ok := h.schemas[typeName]
	if !ok {
		h.t.Fatalf("no resource %s", typeName)
	}
	return s
}

// validate runs ValidateResourceConfig.
func (h *harness) validate(typeName string, config map[string]any) []*tfprotov6.Diagnostic {
	h.t.Helper()
	s := h.schemaOf(typeName)
	cfg := h.value(s.ValueType(), config)
	resp, err := h.server.ValidateResourceConfig(h.ctx, &tfprotov6.ValidateResourceConfigRequest{TypeName: typeName, Config: h.dynamic(s.ValueType(), cfg)})
	if err != nil {
		h.t.Fatal(err)
	}
	return resp.Diagnostics
}

type plan struct {
	planned  tftypes.Value
	private  []byte
	replace  []*tftypes.AttributePath
	diags    []*tfprotov6.Diagnostic
	noChange bool
}

// plan validates and plans a configuration against an instance (nil: a new resource).
func (h *harness) plan(typeName string, current *instance, config map[string]any) plan {
	h.t.Helper()
	s := h.schemaOf(typeName)
	typ := s.ValueType()
	if diags := h.validate(typeName, config); len(errorsOf(diags)) > 0 {
		return plan{diags: diags}
	}
	cfg := h.value(typ, config)
	prior := tftypes.NewValue(typ, nil)
	var priorPrivate []byte
	if current != nil {
		prior, priorPrivate = current.state, current.private
	}
	resp, err := h.server.PlanResourceChange(h.ctx, &tfprotov6.PlanResourceChangeRequest{
		TypeName: typeName, PriorState: h.dynamic(typ, prior), ProposedNewState: h.dynamic(typ, proposedNew(s.Block.Attributes, prior, cfg)),
		Config: h.dynamic(typ, cfg), PriorPrivate: priorPrivate,
	})
	if err != nil {
		h.t.Fatal(err)
	}
	planned := h.unmarshal(typ, resp.PlannedState)
	return plan{planned: planned, private: resp.PlannedPrivate, replace: resp.RequiresReplace, diags: resp.Diagnostics, noChange: current != nil && planned.Equal(prior)}
}

// apply applies a plan; the result is the new instance (nil after a destroy) and the diagnostics.
func (h *harness) apply(typeName string, current *instance, config map[string]any, p plan) (*instance, []*tfprotov6.Diagnostic) {
	h.t.Helper()
	s := h.schemaOf(typeName)
	typ := s.ValueType()
	prior := tftypes.NewValue(typ, nil)
	if current != nil {
		prior = current.state
	}
	cfg := tftypes.NewValue(typ, nil)
	if config != nil {
		cfg = h.value(typ, config)
	}
	resp, err := h.server.ApplyResourceChange(h.ctx, &tfprotov6.ApplyResourceChangeRequest{
		TypeName: typeName, PriorState: h.dynamic(typ, prior), PlannedState: h.dynamic(typ, p.planned), Config: h.dynamic(typ, cfg), PlannedPrivate: p.private,
	})
	if err != nil {
		h.t.Fatal(err)
	}
	next := h.unmarshal(typ, resp.NewState)
	if next.IsNull() {
		return nil, resp.Diagnostics
	}
	return &instance{typeName: typeName, state: next, private: resp.Private}, resp.Diagnostics
}

// create plans and applies a new resource and fails the test on any error.
func (h *harness) create(typeName string, config map[string]any) *instance {
	h.t.Helper()
	p := h.plan(typeName, nil, config)
	if len(errorsOf(p.diags)) > 0 {
		h.t.Fatalf("plan: %s", describe(p.diags))
	}
	inst, diags := h.apply(typeName, nil, config, p)
	if len(errorsOf(diags)) > 0 {
		h.t.Fatalf("apply: %s", describe(diags))
	}
	return inst
}

// update plans and applies a changed configuration; it returns the warnings.
func (h *harness) update(current *instance, config map[string]any) (*instance, []*tfprotov6.Diagnostic) {
	h.t.Helper()
	p := h.plan(current.typeName, current, config)
	if len(errorsOf(p.diags)) > 0 {
		h.t.Fatalf("plan: %s", describe(p.diags))
	}
	if len(p.replace) > 0 {
		h.t.Fatalf("update planned a replacement: %v", p.replace)
	}
	inst, diags := h.apply(current.typeName, current, config, p)
	if len(errorsOf(diags)) > 0 {
		h.t.Fatalf("apply: %s", describe(diags))
	}
	return inst, diags
}

func (h *harness) destroy(current *instance) []*tfprotov6.Diagnostic {
	h.t.Helper()
	typ := h.schemaOf(current.typeName).ValueType()
	_, diags := h.apply(current.typeName, current, nil, plan{planned: tftypes.NewValue(typ, nil)})
	return diags
}

// refresh reads an instance; nil when the provider removed it from the state.
func (h *harness) refresh(current *instance) (*instance, []*tfprotov6.Diagnostic) {
	h.t.Helper()
	typ := h.schemaOf(current.typeName).ValueType()
	resp, err := h.server.ReadResource(h.ctx, &tfprotov6.ReadResourceRequest{TypeName: current.typeName, CurrentState: h.dynamic(typ, current.state), Private: current.private})
	if err != nil {
		h.t.Fatal(err)
	}
	next := h.unmarshal(typ, resp.NewState)
	if next.IsNull() {
		return nil, resp.Diagnostics
	}
	return &instance{typeName: current.typeName, state: next, private: resp.Private}, resp.Diagnostics
}

// importAndRead is `terraform import`: ImportResourceState, then a read.
func (h *harness) importAndRead(typeName, id string) (*instance, []*tfprotov6.Diagnostic) {
	h.t.Helper()
	typ := h.schemaOf(typeName).ValueType()
	resp, err := h.server.ImportResourceState(h.ctx, &tfprotov6.ImportResourceStateRequest{TypeName: typeName, ID: id})
	if err != nil {
		h.t.Fatal(err)
	}
	if len(errorsOf(resp.Diagnostics)) > 0 {
		return nil, resp.Diagnostics
	}
	if len(resp.ImportedResources) != 1 {
		h.t.Fatalf("%d imported resources", len(resp.ImportedResources))
	}
	imported := resp.ImportedResources[0]
	return h.refresh(&instance{typeName: typeName, state: h.unmarshal(typ, imported.State), private: imported.Private})
}

// converged fails the test when a plan of the same configuration is not empty.
func (h *harness) converged(current *instance, config map[string]any) {
	h.t.Helper()
	p := h.plan(current.typeName, current, config)
	if len(errorsOf(p.diags)) > 0 {
		h.t.Fatalf("plan: %s", describe(p.diags))
	}
	if !p.noChange {
		h.t.Fatalf("the plan is not empty:\nstate   %v\nplanned %v", goValue(current.state), goValue(p.planned))
	}
}
