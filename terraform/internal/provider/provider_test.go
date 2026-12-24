package provider

import (
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-go/tfprotov6"
)

func TestTheProviderOffersExactlyTheTokenCallableResources(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	var names []string
	for name := range h.schemas {
		names = append(names, name)
	}
	sort.Strings(names)
	// The resources of the x-dozor-terraform map an API token can manage today; the others are documented gaps (README).
	if !reflect.DeepEqual(names, []string{"dozor_check", "dozor_service"}) {
		t.Fatalf("resources %v", names)
	}
	for _, a := range h.prov.Block.Attributes {
		if a.Name == "api_token" && !a.Sensitive {
			t.Fatal("api_token must be sensitive")
		}
		if a.Required {
			t.Fatalf("%s is required: the environment variables could not stand in", a.Name)
		}
	}
}

func TestConfiguration(t *testing.T) {
	api := newFakeAPI(t)
	cases := []struct {
		name   string
		env    map[string]string
		config map[string]any
		errAt  string // attribute of the expected error, "" for none
	}{
		{"attributes", nil, map[string]any{"endpoint": api.server.URL, "api_token": fakeToken}, ""},
		{"environment", map[string]string{EnvEndpoint: api.server.URL, EnvAPIToken: fakeToken}, map[string]any{}, ""},
		{"the attribute wins over the environment", map[string]string{EnvEndpoint: "http://dozor.example", EnvAPIToken: "x y"}, map[string]any{"endpoint": api.server.URL, "api_token": fakeToken}, ""},
		{"default endpoint", map[string]string{EnvAPIToken: fakeToken}, map[string]any{}, ""},
		{"no token", nil, map[string]any{"endpoint": api.server.URL}, "api_token"},
		{"empty token", nil, map[string]any{"endpoint": api.server.URL, "api_token": ""}, "api_token"},
		{"a token with a line break", nil, map[string]any{"endpoint": api.server.URL, "api_token": "dz_ci_x\r\nX-Evil: 1"}, "api_token"},
		{"plain http to another host", nil, map[string]any{"endpoint": "http://dozor.example", "api_token": fakeToken}, "endpoint"},
		{"a path", nil, map[string]any{"endpoint": "https://app.dozor.run/api/v1", "api_token": fakeToken}, "endpoint"},
		{"unknown endpoint", nil, map[string]any{"endpoint": unknown, "api_token": fakeToken}, "endpoint"},
		{"unknown token", nil, map[string]any{"endpoint": api.server.URL, "api_token": unknown}, "api_token"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, diags := newHarness(t, api, c.env, c.config)
			errs := errorsOf(diags)
			if c.errAt == "" {
				if len(errs) > 0 {
					t.Fatalf("unexpected: %s", describe(errs))
				}
				return
			}
			if len(errs) != 1 || errs[0].Attribute == nil || errs[0].Attribute.String() != `AttributeName("`+c.errAt+`")` {
				t.Fatalf("want one error at %s, got %s", c.errAt, describe(errs))
			}
			if strings.Contains(describe(errs), fakeToken) || strings.Contains(describe(errs), "X-Evil") {
				t.Fatalf("the error repeats the token: %s", describe(errs))
			}
		})
	}
}

func TestAResourceOfAProviderWithoutAClientFailsClearly(t *testing.T) {
	api := newFakeAPI(t)
	h, diags := newHarness(t, api, nil, map[string]any{"endpoint": api.server.URL})
	if len(errorsOf(diags)) != 1 {
		t.Fatalf("diags %s", describe(diags))
	}
	p := h.plan("dozor_service", nil, map[string]any{"name": "gateway", "type": "http"})
	if len(errorsOf(p.diags)) > 0 {
		t.Fatalf("a plan needs no client: %s", describe(p.diags))
	}
	_, applied := h.apply("dozor_service", nil, map[string]any{"name": "gateway", "type": "http"}, p)
	if len(errorsOf(applied)) != 1 || !strings.Contains(describe(applied), "Provider not configured") || len(api.requests) != 0 {
		t.Fatalf("diags %s, %d requests", describe(applied), len(api.requests))
	}
}

func hasErrorAt(diags []*tfprotov6.Diagnostic, attribute string) bool {
	for _, d := range errorsOf(diags) {
		if d.Attribute != nil && strings.Contains(d.Attribute.String(), `"`+attribute+`"`) {
			return true
		}
	}
	return false
}

func TestTheEnvironmentVariablesAreUsed(t *testing.T) {
	api := newFakeAPI(t)
	h, diags := newHarness(t, api, map[string]string{EnvEndpoint: api.server.URL, EnvAPIToken: fakeToken}, map[string]any{})
	if len(errorsOf(diags)) > 0 {
		t.Fatal(describe(diags))
	}
	h.create("dozor_service", map[string]any{"name": "gateway", "type": "http"})
	if len(api.writes()) != 1 {
		t.Fatalf("the endpoint and token of the environment were not used: %+v", api.requests)
	}
}
