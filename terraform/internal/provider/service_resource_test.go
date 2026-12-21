package provider

import (
	"reflect"
	"strings"
	"testing"

	"github.com/yunusmi/dozor-monitoring-service/terraform/internal/client"
)

const (
	envProd    = "0190a5b0-0000-7000-8000-0000000000e1"
	envStaging = "0190a5b0-0000-7000-8000-0000000000e2"
	envDev     = "0190a5b0-0000-7000-8000-0000000000e3"
)

// seedService puts a service into the fake API as somebody made it in the panel.
func seedService(api *fakeAPI, name string, managedBy any) string {
	api.mu.Lock()
	defer api.mu.Unlock()
	id := api.id()
	api.services[id] = map[string]any{
		"id": id, "name": name, "type": "http", "owner_team": nil, "managed_by": managedBy,
		"envs": []any{}, "deps": []any{}, "created_at": "2026-12-01T00:00:00.000Z",
	}
	return id
}

func TestAServiceIsCreatedMarkedAsManagedByTerraformAndConverges(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	auth := seedService(api, "auth", nil)
	config := map[string]any{
		"name": "gateway", "type": "http", "owner_team": "Backend",
		"envs": map[string]any{
			envProd:    map[string]any{"base_url": "https://gateway.example"},
			envStaging: map[string]any{"base_url": "https://stage.gateway.example", "enabled": false},
		},
		"depends_on_services": []any{auth},
	}
	inst := h.create("dozor_service", config)

	writes := api.writes()
	if len(writes) != 2 || writes[0].Method != "POST" || writes[0].Path != "/api/v1/services" || writes[1].Path != "/api/v1/services/"+attrOf(inst.state, "id").(string)+"/deps" {
		t.Fatalf("writes %+v", writes)
	}
	body := writes[0].Body
	if body["managed_by"] != "terraform" || body["owner_team"] != "Backend" || body["type"] != "http" {
		t.Fatalf("create body %v", body)
	}
	envs := body["envs"].([]any)
	if len(envs) != 2 || envs[0].(map[string]any)["env_id"] != envProd || envs[0].(map[string]any)["enabled"] != true || envs[1].(map[string]any)["enabled"] != false {
		t.Fatalf("envs %v (sorted by id, enabled defaults to true)", envs)
	}
	if !reflect.DeepEqual(writes[1].List, []any{map[string]any{"depends_on_id": auth}}) {
		t.Fatalf("deps %v", writes[1].List)
	}
	if attrOf(inst.state, "managed_by") != "terraform" || attrOf(inst.state, "created_at") != "2026-12-20T12:00:00.000Z" {
		t.Fatalf("state %v", goValue(inst.state))
	}
	api.clearRequests()
	refreshed, diags := h.refresh(inst)
	if len(errorsOf(diags)) > 0 || !refreshed.state.Equal(inst.state) {
		t.Fatalf("refresh changed the state: %v %s", goValue(refreshed.state), describe(diags))
	}
	h.converged(refreshed, config)
	if len(api.writes()) != 0 {
		t.Fatalf("a refresh and an empty plan wrote %v", api.writes())
	}
}

func TestAServiceWithoutEnvironmentsOrDependenciesManagesNeither(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	config := map[string]any{"name": "gateway", "type": "http"}
	inst := h.create("dozor_service", config)
	if w := api.writes(); len(w) != 1 || len(w[0].Body["envs"].([]any)) != 0 {
		t.Fatalf("writes %+v", w)
	}
	if attrOf(inst.state, "envs") != nil || attrOf(inst.state, "depends_on_services") != nil || attrOf(inst.state, "owner_team") != nil {
		t.Fatalf("state %v", goValue(inst.state))
	}
	// Somebody adds an environment and a dependency in the panel: not managed here, so no change.
	id := attrOf(inst.state, "id").(string)
	other := seedService(api, "db", nil)
	api.mu.Lock()
	api.services[id]["envs"] = []any{map[string]any{"env_id": envDev, "base_url": nil, "enabled": true}}
	api.services[id]["deps"] = []any{map[string]any{"depends_on_id": other, "source": "manual", "confirmed": true}}
	api.mu.Unlock()
	refreshed, _ := h.refresh(inst)
	h.converged(refreshed, config)
}

func TestAMarkRemovedByHandIsPutBack(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	config := map[string]any{"name": "gateway", "type": "http"}
	inst := h.create("dozor_service", config)
	id := attrOf(inst.state, "id").(string)
	api.mu.Lock()
	api.services[id]["managed_by"] = nil
	api.mu.Unlock()

	refreshed, _ := h.refresh(inst)
	if attrOf(refreshed.state, "managed_by") != nil {
		t.Fatalf("the refresh hides the drift: %v", attrOf(refreshed.state, "managed_by"))
	}
	p := h.plan("dozor_service", refreshed, config)
	if p.noChange || attrOf(p.planned, "managed_by") != "terraform" {
		t.Fatalf("the plan does not put the mark back: %v", goValue(p.planned))
	}
	api.clearRequests()
	next, _ := h.update(refreshed, config)
	w := api.writes()
	if len(w) != 1 || w[0].Method != "PATCH" || w[0].Body["managed_by"] != "terraform" || w[0].Body["name"] != "gateway" {
		t.Fatalf("writes %+v", w)
	}
	h.converged(next, config)
}

func TestAServerThatDoesNotKeepTheMarkFailsTheApply(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	config := map[string]any{"name": "gateway", "type": "http"}
	p := h.plan("dozor_service", nil, config)
	// The API answers the create but loses the mark (a release that drops the field): the provider must not own an unmarked service.
	inst, diags := h.apply("dozor_service", nil, config, withLostMark(api, p))
	if len(errorsOf(diags)) != 1 || !strings.Contains(describe(diags), "not marked as managed by Terraform") {
		t.Fatalf("diags %s", describe(diags))
	}
	// The id is in the state (tainted by Terraform), so nothing is orphaned.
	if inst == nil || attrOf(inst.state, "id") == nil {
		t.Fatalf("state %v", inst)
	}
}

// withLostMark makes the fake API drop managed_by of the next service it creates.
func withLostMark(api *fakeAPI, p plan) plan {
	api.mu.Lock()
	defer api.mu.Unlock()
	api.dropMark = true
	return p
}

func TestNameAndOwnerChangeInPlaceTheTypeReplaces(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	inst := h.create("dozor_service", map[string]any{"name": "gateway", "type": "http", "owner_team": "Backend"})
	api.clearRequests()
	next, _ := h.update(inst, map[string]any{"name": "edge", "type": "http"})
	w := api.writes()
	if len(w) != 1 || w[0].Method != "PATCH" || w[0].Body["name"] != "edge" || w[0].Body["owner_team"] != nil {
		t.Fatalf("writes %+v", w)
	}
	if _, sent := w[0].Body["owner_team"]; !sent {
		t.Fatal("owner_team removed must be sent as null")
	}
	p := h.plan("dozor_service", next, map[string]any{"name": "edge", "type": "postgres"})
	if len(p.replace) != 1 || !strings.Contains(p.replace[0].String(), "type") {
		t.Fatalf("replace %v", p.replace)
	}
}

func TestEnvironmentsChangeOneByOneAndARemovedOneIsSwitchedOff(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	inst := h.create("dozor_service", map[string]any{"name": "gateway", "type": "http", "envs": map[string]any{
		envProd: map[string]any{"base_url": "https://a.example"}, envStaging: map[string]any{"base_url": "https://b.example"},
	}})
	api.clearRequests()
	config := map[string]any{"name": "gateway", "type": "http", "envs": map[string]any{
		envProd: map[string]any{"base_url": "https://a.example"}, envDev: map[string]any{"base_url": nil, "enabled": false},
	}}
	next, diags := h.update(inst, config)
	w := api.writes()
	id := attrOf(inst.state, "id").(string)
	if len(w) != 2 {
		t.Fatalf("writes %+v", w)
	}
	if w[0].Method != "PUT" || w[0].Path != "/api/v1/services/"+id+"/envs/"+envDev || w[0].Body["enabled"] != false {
		t.Fatalf("new env %+v", w[0])
	}
	if w[1].Path != "/api/v1/services/"+id+"/envs/"+envStaging || w[1].Body["enabled"] != false || w[1].Body["base_url"] != "https://b.example" {
		t.Fatalf("removed env %+v: switched off with its address kept", w[1])
	}
	if !strings.Contains(describe(diags), "switched off") {
		t.Fatalf("no warning: %s", describe(diags))
	}
	envs := attrOf(next.state, "envs").(map[string]any)
	if len(envs) != 2 || envs[envStaging] != nil {
		t.Fatalf("envs %v", envs)
	}
	h.converged(next, config)
}

func TestAnImportedServiceKeepsTheAddressesOfTheEnvironmentsTheConfigurationLeavesOut(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	id := seedService(api, "gateway", "terraform")
	api.mu.Lock()
	api.services[id]["envs"] = []any{
		map[string]any{"env_id": envProd, "base_url": "https://prod.example", "enabled": true},
		map[string]any{"env_id": envStaging, "base_url": "https://stage.example", "enabled": true},
		map[string]any{"env_id": envDev, "base_url": "dev.example:8080", "enabled": true},
	}
	api.mu.Unlock()
	inst, diags := h.importAndRead("dozor_service", id)
	if len(errorsOf(diags)) > 0 || len(attrOf(inst.state, "envs").(map[string]any)) != 3 {
		t.Fatalf("import %v %s", goValue(inst.state), describe(diags))
	}
	// The address of staging changed in the panel after the import: the switch-off keeps what the API holds now.
	api.mu.Lock()
	api.services[id]["envs"].([]any)[1].(map[string]any)["base_url"] = "https://stage2.example"
	api.mu.Unlock()
	config := map[string]any{"name": "gateway", "type": "http", "envs": map[string]any{envProd: map[string]any{"base_url": "https://prod.example"}}}
	api.clearRequests()
	next, diags := h.update(inst, config)
	if strings.Count(describe(diags), "was removed from envs") != 2 {
		t.Fatalf("warnings %s", describe(diags))
	}
	want := map[string]any{
		envProd:    map[string]any{"env_id": envProd, "base_url": "https://prod.example", "enabled": true},
		envStaging: map[string]any{"env_id": envStaging, "base_url": "https://stage2.example", "enabled": false},
		envDev:     map[string]any{"env_id": envDev, "base_url": "dev.example:8080", "enabled": false},
	}
	api.mu.Lock()
	for _, e := range api.services[id]["envs"].([]any) {
		row := e.(map[string]any)
		if !reflect.DeepEqual(row, want[row["env_id"].(string)]) {
			t.Errorf("env %v, want %v", row, want[row["env_id"].(string)])
		}
	}
	api.mu.Unlock()
	h.converged(next, config)
}

func TestDependenciesKeepTheEdgesFoundByTraffic(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	db := seedService(api, "db", nil)
	cache := seedService(api, "cache", nil)
	queue := seedService(api, "queue", nil)
	config := map[string]any{"name": "gateway", "type": "http", "depends_on_services": []any{db}}
	inst := h.create("dozor_service", config)
	id := attrOf(inst.state, "id").(string)
	// Dozor finds an edge by traffic.
	api.mu.Lock()
	api.services[id]["deps"] = append(api.services[id]["deps"].([]any), map[string]any{"depends_on_id": cache, "source": "traffic", "confirmed": false})
	api.mu.Unlock()
	refreshed, _ := h.refresh(inst)
	h.converged(refreshed, config)

	api.clearRequests()
	config["depends_on_services"] = []any{queue}
	next, _ := h.update(refreshed, config)
	w := api.writes()
	if len(w) != 1 || !reflect.DeepEqual(w[0].List, []any{map[string]any{"depends_on_id": queue}, map[string]any{"depends_on_id": cache}}) {
		t.Fatalf("writes %+v", w)
	}
	if got := attrOf(next.state, "depends_on_services"); !reflect.DeepEqual(got, []any{queue}) {
		t.Fatalf("depends_on_services %v", got)
	}
	h.converged(next, config)

	// A traffic edge the configuration names is kept as it is (still a traffic edge) and stays in the state.
	api.clearRequests()
	config["depends_on_services"] = []any{queue, cache}
	next, _ = h.update(next, config)
	if got := attrOf(next.state, "depends_on_services"); !reflect.DeepEqual(got, sortedAny(queue, cache)) {
		t.Fatalf("depends_on_services %v", got)
	}
	h.converged(next, config)

	// The attribute removed: the manual edges go, the traffic edge stays.
	api.clearRequests()
	delete(config, "depends_on_services")
	next, _ = h.update(next, config)
	w = api.writes()
	if len(w) != 1 || !reflect.DeepEqual(w[0].List, []any{map[string]any{"depends_on_id": cache}}) {
		t.Fatalf("writes %+v", w)
	}
	if attrOf(next.state, "depends_on_services") != nil {
		t.Fatalf("state %v", attrOf(next.state, "depends_on_services"))
	}
	h.converged(next, config)
}

func sortedAny(values ...string) []any {
	out := []any{}
	for _, v := range values {
		out = append(out, v)
	}
	for i := range out {
		for j := i + 1; j < len(out); j++ {
			if out[j].(string) < out[i].(string) {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out
}

func TestAServiceDeletedOutsideTerraformLeavesTheState(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	inst := h.create("dozor_service", map[string]any{"name": "gateway", "type": "http"})
	api.mu.Lock()
	delete(api.services, attrOf(inst.state, "id").(string))
	api.mu.Unlock()
	refreshed, diags := h.refresh(inst)
	if refreshed != nil || len(errorsOf(diags)) > 0 {
		t.Fatalf("refreshed %v %s", refreshed, describe(diags))
	}
}

func TestDestroyDeletesAndAServiceGoneAlreadyIsFine(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	inst := h.create("dozor_service", map[string]any{"name": "gateway", "type": "http"})
	if diags := h.destroy(inst); len(errorsOf(diags)) > 0 {
		t.Fatal(describe(diags))
	}
	if len(api.services) != 0 {
		t.Fatal("not deleted")
	}
	if diags := h.destroy(inst); len(errorsOf(diags)) > 0 {
		t.Fatalf("a second delete: %s", describe(diags))
	}
}

func TestImportTakesEverythingTheServiceHas(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	db := seedService(api, "db", nil)
	cache := seedService(api, "cache", nil)
	id := seedService(api, "gateway", nil)
	api.mu.Lock()
	api.services[id]["envs"] = []any{map[string]any{"env_id": envProd, "base_url": "https://g.example", "enabled": true}}
	api.services[id]["deps"] = []any{
		map[string]any{"depends_on_id": db, "source": "manual", "confirmed": true},
		map[string]any{"depends_on_id": cache, "source": "traffic", "confirmed": false},
	}
	api.mu.Unlock()
	inst, diags := h.importAndRead("dozor_service", id)
	if len(errorsOf(diags)) > 0 {
		t.Fatal(describe(diags))
	}
	envs := attrOf(inst.state, "envs").(map[string]any)
	if len(envs) != 1 || attrOf(inst.state, "managed_by") != nil || !reflect.DeepEqual(attrOf(inst.state, "depends_on_services"), []any{db}) {
		t.Fatalf("state %v", goValue(inst.state))
	}
	// The import marker is gone: the next refresh keeps to what the state manages.
	again, _ := h.refresh(inst)
	if !again.state.Equal(inst.state) {
		t.Fatalf("second read %v", goValue(again.state))
	}
	// The first apply of the configuration marks the imported service.
	config := map[string]any{"name": "gateway", "type": "http", "envs": map[string]any{envProd: map[string]any{"base_url": "https://g.example"}}, "depends_on_services": []any{db}}
	api.clearRequests()
	next, _ := h.update(again, config)
	if w := api.writes(); len(w) != 1 || w[0].Method != "PATCH" || w[0].Body["managed_by"] != "terraform" {
		t.Fatalf("writes %+v", w)
	}
	h.converged(next, config)

	for _, bad := range []string{"gateway", strings.ToUpper(id), ""} {
		if _, diags := h.importAndRead("dozor_service", bad); !strings.Contains(describe(diags), "Invalid import id") {
			t.Fatalf("%q: %s", bad, describe(diags))
		}
	}
}

func TestAnErrorOfTheAPIIsReportedWithItsCodeAndField(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	seedService(api, "gateway", nil)
	p := h.plan("dozor_service", nil, map[string]any{"name": "gateway", "type": "http"})
	inst, diags := h.apply("dozor_service", nil, map[string]any{"name": "gateway", "type": "http"}, p)
	d := describe(diags)
	if inst != nil || !strings.Contains(d, "conflict (HTTP 409)") || !strings.Contains(d, "field body.name") || strings.Contains(d, fakeToken) {
		t.Fatalf("diags %s", d)
	}
}

func TestAFailedDependencyStepAfterTheCreateKeepsTheId(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	db := seedService(api, "db", nil)
	config := map[string]any{"name": "gateway", "type": "http", "depends_on_services": []any{db}}
	p := h.plan("dozor_service", nil, config)
	api.mu.Lock()
	api.failNext["PUT /api/v1/services/"] = apiError{status: 400, code: "dependency_cycle", field: "body.0.depends_on_id"}
	api.mu.Unlock()
	inst, diags := h.apply("dozor_service", nil, config, p)
	if len(errorsOf(diags)) != 1 || !strings.Contains(describe(diags), "dependency_cycle") {
		t.Fatalf("diags %s", describe(diags))
	}
	if inst == nil || attrOf(inst.state, "id") == nil {
		t.Fatal("the created service is not in the state")
	}
}

func TestServiceValidation(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	cases := map[string]struct {
		config map[string]any
		at     string
	}{
		"empty name":             {map[string]any{"name": "", "type": "http"}, "name"},
		"blank name":             {map[string]any{"name": "   ", "type": "http"}, "name"},
		"name shaped like an id": {map[string]any{"name": "0190A5B0-0000-7000-8000-000000000001", "type": "http"}, "name"},
		"name too long":          {map[string]any{"name": strings.Repeat("a", 121), "type": "http"}, "name"},
		"unknown type":           {map[string]any{"name": "g", "type": "ftp"}, "type"},
		"owner too long":         {map[string]any{"name": "g", "type": "http", "owner_team": strings.Repeat("a", 81)}, "owner_team"},
		"env id in upper case":   {map[string]any{"name": "g", "type": "http", "envs": map[string]any{strings.ToUpper(envProd): map[string]any{}}}, "envs"},
		"env key not an id":      {map[string]any{"name": "g", "type": "http", "envs": map[string]any{"production": map[string]any{}}}, "envs"},
		"dependency not an id":   {map[string]any{"name": "g", "type": "http", "depends_on_services": []any{"db"}}, "depends_on_services"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			if diags := h.validate("dozor_service", c.config); !hasErrorAt(diags, c.at) {
				t.Fatalf("no error at %s: %s", c.at, describe(diags))
			}
		})
	}
	if diags := h.validate("dozor_service", map[string]any{"name": strings.Repeat("😀", 60), "type": "http"}); len(errorsOf(diags)) > 0 {
		t.Fatalf("exactly 120 UTF-16 units: %s", describe(diags))
	}
	if diags := h.validate("dozor_service", map[string]any{"name": strings.Repeat("😀", 61), "type": "http"}); !hasErrorAt(diags, "name") {
		t.Fatal("122 UTF-16 units accepted")
	}
	if diags := h.validate("dozor_service", map[string]any{"name": unknown, "type": unknown, "envs": unknown}); len(errorsOf(diags)) > 0 {
		t.Fatalf("unknown values are checked at apply: %s", describe(diags))
	}
}

func TestDepsBody(t *testing.T) {
	current := []client.ServiceDep{{DependsOnID: "b", Source: "traffic"}, {DependsOnID: "c", Source: "manual"}, {DependsOnID: "a", Source: "traffic"}}
	got := depsBody(current, []string{"a", "d", "d"})
	want := []client.SetDep{{DependsOnID: "a"}, {DependsOnID: "d"}, {DependsOnID: "b"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%v", got)
	}
	if got := depsBody(nil, nil); got == nil || len(got) != 0 {
		t.Fatalf("an empty body is [], got %#v", got)
	}
}
