package provider

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/types"
)

func httpConfig(serviceID string) map[string]any {
	return map[string]any{
		"service_id": serviceID,
		"kind":       "http",
		"config":     `{"expect":{"json_path":"$.status","equals":"ok","status":200},"method":"GET","path":"/push-api/health"}`,
		"run_from":   []any{"fra", "hel", "msk"},
	}
}

func TestAnHTTPCheckIsCreatedWithTheDefaultsOfTheAPIAndConverges(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	service := seedService(api, "gateway", "terraform")
	config := httpConfig(service)
	inst := h.create("dozor_check", config)
	w := api.writes()
	if len(w) != 1 || w[0].Method != "POST" || w[0].Path != "/api/v1/services/"+service+"/checks" {
		t.Fatalf("writes %+v", w)
	}
	// Only what the configuration says, plus env_ids: null (every environment).
	keys := []string{}
	for k := range w[0].Body {
		keys = append(keys, k)
	}
	if len(keys) != 4 || w[0].Body["env_ids"] != nil || w[0].Body["kind"] != "http" || !reflect.DeepEqual(w[0].Body["run_from"], []any{"fra", "hel", "msk"}) {
		t.Fatalf("body %v", w[0].Body)
	}
	if _, ok := w[0].Body["env_ids"]; !ok {
		t.Fatal("env_ids must be sent")
	}
	state := goValue(inst.state).(map[string]any)
	if state["interval_s"] != int64(30) || state["timeout_ms"] != int64(5000) || state["severity"] != "critical" || state["flap_n"] != int64(2) || state["flap_m"] != int64(3) || state["min_locations"] != int64(2) {
		t.Fatalf("defaults of the API not in the state: %v", state)
	}
	if state["config"] != config["config"] || state["env_ids"] != nil {
		t.Fatalf("state %v", state)
	}
	api.clearRequests()
	refreshed, _ := h.refresh(inst)
	h.converged(refreshed, config)
	if len(api.writes()) != 0 {
		t.Fatal("wrote on refresh")
	}
}

func TestAReformattedConfigIsNoChangeAChangedOneIsSentWhole(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	service := seedService(api, "gateway", "terraform")
	config := httpConfig(service)
	inst := h.create("dozor_check", config)
	config["config"] = "{\n  \"method\": \"GET\", \"path\": \"/push-api/health\",\n  \"expect\": {\"status\": 200.0, \"equals\": \"ok\", \"json_path\": \"$.status\"}\n}"
	h.converged(inst, config)

	api.clearRequests()
	config["config"] = `{"method":"HEAD","path":"/push-api/health","expect":{"status":"2xx"}}`
	next, _ := h.update(inst, config)
	w := api.writes()
	if len(w) != 1 || w[0].Method != "PATCH" || w[0].Path != "/api/v1/checks/"+attrOf(inst.state, "id").(string) {
		t.Fatalf("writes %+v", w)
	}
	cfg := w[0].Body["config"].(map[string]any)
	if cfg["method"] != "HEAD" || len(cfg) != 3 || w[0].Body["kind"] != "http" || w[0].Body["interval_s"] != float64(30) {
		t.Fatalf("body %v", w[0].Body)
	}
	h.converged(next, config)
}

func TestDefaultsTheAPIFillsIntoTheConfigAreNoDriftAChangeInThePanelIs(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	service := seedService(api, "gateway", "terraform")
	config := map[string]any{"service_id": service, "kind": "ssl", "config": `{"host":"gateway.example"}`, "run_from": []any{"fra"}}
	inst := h.create("dozor_check", config)
	id := attrOf(inst.state, "id").(string)
	if got := api.checks[id]["config"].(map[string]any); got["port"] != 443 || got["warn_days"] != 14 {
		t.Fatalf("the fake API did not fill in the defaults: %v", got)
	}
	refreshed, _ := h.refresh(inst)
	if attrOf(refreshed.state, "config") != `{"host":"gateway.example"}` {
		t.Fatalf("the defaults of the API show as drift: %v", attrOf(refreshed.state, "config"))
	}
	h.converged(refreshed, config)

	// Somebody changes the check in the panel.
	api.mu.Lock()
	api.checks[id]["config"].(map[string]any)["warn_days"] = 30
	api.mu.Unlock()
	drifted, _ := h.refresh(refreshed)
	got := attrOf(drifted.state, "config").(string)
	if !strings.Contains(got, `"warn_days":30`) || !strings.Contains(got, `"port":443`) {
		t.Fatalf("the drift is hidden: %s", got)
	}
	api.clearRequests()
	back, _ := h.update(drifted, config)
	w := api.writes()
	if len(w) != 1 || !reflect.DeepEqual(w[0].Body["config"], map[string]any{"host": "gateway.example"}) {
		t.Fatalf("writes %+v", w)
	}
	again, _ := h.refresh(back)
	h.converged(again, config)
}

func TestAHeartbeatSendsNoProbeFields(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	service := seedService(api, "jobs", "terraform")
	config := map[string]any{"service_id": service, "kind": "heartbeat", "config": `{"cron":"0 3 * * *","tz":"Europe/Moscow"}`, "severity": "warning", "env_ids": []any{envProd}}
	inst := h.create("dozor_check", config)
	w := api.writes()
	if len(w) != 1 || len(w[0].Body) != 4 || !reflect.DeepEqual(w[0].Body["env_ids"], []any{envProd}) {
		t.Fatalf("body %v", w[0].Body)
	}
	state := goValue(inst.state).(map[string]any)
	for _, name := range probeAttributes {
		if state[name] != nil {
			t.Fatalf("%s = %v for a heartbeat", name, state[name])
		}
	}
	refreshed, _ := h.refresh(inst)
	h.converged(refreshed, config)
	api.clearRequests()
	config["severity"] = "critical"
	next, _ := h.update(refreshed, config)
	if w := api.writes(); len(w) != 1 || len(w[0].Body) != 4 || w[0].Body["severity"] != "critical" {
		t.Fatalf("writes %+v", w)
	}
	h.converged(next, config)
}

func TestCheckValidation(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	service := seedService(api, "gateway", "terraform")
	base := func(changes map[string]any) map[string]any {
		c := httpConfig(service)
		for k, v := range changes {
			if v == nil {
				delete(c, k)
				continue
			}
			c[k] = v
		}
		return c
	}
	cases := map[string]struct {
		config map[string]any
		at     string
	}{
		"no run_from":                    {base(map[string]any{"run_from": nil}), "run_from"},
		"empty run_from":                 {base(map[string]any{"run_from": []any{}}), "run_from"},
		"a location that is no location": {base(map[string]any{"run_from": []any{"Frankfurt"}}), "run_from"},
		"an agent in upper case":         {base(map[string]any{"run_from": []any{"agent:0190A5B0-0000-7000-8000-000000000001"}}), "run_from"},
		"interval below 30":              {base(map[string]any{"interval_s": 29}), "interval_s"},
		"interval above a day":           {base(map[string]any{"interval_s": 86401}), "interval_s"},
		"timeout 0":                      {base(map[string]any{"timeout_ms": 0}), "timeout_ms"},
		"flap_n above flap_m":            {base(map[string]any{"flap_n": 4, "flap_m": 3}), "flap_n"},
		"min_locations 11":               {base(map[string]any{"min_locations": 11}), "min_locations"},
		"severity":                       {base(map[string]any{"severity": "fatal"}), "severity"},
		"kind":                           {base(map[string]any{"kind": "ping"}), "kind"},
		"service id":                     {base(map[string]any{"service_id": "gateway"}), "service_id"},
		"empty env_ids":                  {base(map[string]any{"env_ids": []any{}}), "env_ids"},
		"env id in upper case":           {base(map[string]any{"env_ids": []any{strings.ToUpper(envProd)}}), "env_ids"},
		"config not JSON":                {base(map[string]any{"config": "method = GET"}), "config"},
		"config an array":                {base(map[string]any{"config": `[{"method":"GET"}]`}), "config"},
		"config a string":                {base(map[string]any{"config": `"GET"`}), "config"},
		"config two objects":             {base(map[string]any{"config": `{"a":1} {"b":2}`}), "config"},
		"config too deep":                {base(map[string]any{"config": strings.Repeat(`{"a":`, 17) + "1" + strings.Repeat("}", 17)}), "config"},
		"config too large":               {base(map[string]any{"config": `{"a":"` + strings.Repeat("x", MaxConfigBytes) + `"}`}), "config"},
		"heartbeat with interval":        {map[string]any{"service_id": service, "kind": "heartbeat", "config": "{}", "interval_s": 60}, "interval_s"},
		"heartbeat with run_from":        {map[string]any{"service_id": service, "kind": "heartbeat", "config": "{}", "run_from": []any{"fra"}}, "run_from"},
		"heartbeat with flap_m":          {map[string]any{"service_id": service, "kind": "heartbeat", "config": "{}", "flap_m": 3}, "flap_m"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			if diags := h.validate("dozor_check", c.config); !hasErrorAt(diags, c.at) {
				t.Fatalf("no error at %s: %s", c.at, describe(diags))
			}
		})
	}
	ok := []map[string]any{
		base(map[string]any{"interval_s": 30, "timeout_ms": 600000, "flap_n": 3, "flap_m": 3, "min_locations": 10}),
		base(map[string]any{"interval_s": 86400, "run_from": []any{"agent:0190a5b0-0000-7000-8000-000000000001"}}),
		base(map[string]any{"config": strings.Repeat(`{"a":`, 16) + "1" + strings.Repeat("}", 16)}),
		base(map[string]any{"config": `{"path":"/{x}[y]"}`}),
		base(map[string]any{"kind": unknown, "interval_s": unknown, "run_from": unknown}),
		{"service_id": service, "kind": unknown, "config": "{}", "interval_s": 60},
	}
	for i, c := range ok {
		if diags := h.validate("dozor_check", c); len(errorsOf(diags)) > 0 {
			t.Fatalf("%d: %s", i, describe(diags))
		}
	}
}

func TestKindAndServiceReplaceTheCheck(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	service := seedService(api, "gateway", "terraform")
	other := seedService(api, "edge", "terraform")
	config := httpConfig(service)
	inst := h.create("dozor_check", config)
	for attribute, value := range map[string]any{"kind": "tcp", "service_id": other} {
		changed := httpConfig(service)
		changed[attribute] = value
		p := h.plan("dozor_check", inst, changed)
		if len(p.replace) != 1 || !strings.Contains(p.replace[0].String(), attribute) {
			t.Fatalf("%s: replace %v", attribute, p.replace)
		}
	}
}

func TestACheckDeletedOutsideTerraformAndImport(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	service := seedService(api, "gateway", "terraform")
	config := map[string]any{"service_id": service, "kind": "ssl", "config": `{"host":"gateway.example"}`, "run_from": []any{"fra"}, "env_ids": []any{envProd}}
	inst := h.create("dozor_check", config)
	id := attrOf(inst.state, "id").(string)

	imported, diags := h.importAndRead("dozor_check", id)
	if len(errorsOf(diags)) > 0 {
		t.Fatal(describe(diags))
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(attrOf(imported.state, "config").(string)), &got); err != nil || got["port"] != float64(443) {
		t.Fatalf("an import takes the stored config: %v %v", got, err)
	}
	// The configuration without the defaults: one change, then converged.
	api.clearRequests()
	next, _ := h.update(imported, config)
	if len(api.writes()) != 1 {
		t.Fatalf("writes %+v", api.writes())
	}
	again, _ := h.refresh(next)
	h.converged(again, config)

	api.mu.Lock()
	delete(api.checks, id)
	api.mu.Unlock()
	gone, diags := h.refresh(again)
	if gone != nil || len(errorsOf(diags)) > 0 {
		t.Fatalf("refresh %v %s", gone, describe(diags))
	}
	if diags := h.destroy(again); len(errorsOf(diags)) > 0 {
		t.Fatalf("destroy of a check that is gone: %s", describe(diags))
	}
}

func TestAnErrorOfTheAPIOnACheck(t *testing.T) {
	api := newFakeAPI(t)
	h := configured(t, api)
	service := seedService(api, "gateway", "terraform")
	config := httpConfig(service)
	p := h.plan("dozor_check", nil, config)
	api.mu.Lock()
	api.failNext["POST /api/v1/services/"] = apiError{status: 403, code: "insufficient_scope"}
	api.mu.Unlock()
	inst, diags := h.apply("dozor_check", nil, config, p)
	if inst != nil || !strings.Contains(describe(diags), "insufficient_scope (HTTP 403)") {
		t.Fatalf("%v %s", inst, describe(diags))
	}
}

func TestSameJSON(t *testing.T) {
	same := [][2]string{
		{`{"a":1,"b":[1,2]}`, `{"b":[1,2],"a":1}`},
		{`{"a":1}`, `{"a":1.0}`},
		{`{"a":1e2}`, `{"a":100}`},
		{` {"a" : null} `, `{"a":null}`},
		{`{"a":{"b":true}}`, `{"a":{"b":true}}`},
	}
	for _, c := range same {
		if !sameJSON([]byte(c[0]), []byte(c[1])) {
			t.Errorf("%s vs %s", c[0], c[1])
		}
	}
	differ := [][2]string{
		{`{"a":1}`, `{"a":2}`},
		{`{"a":1}`, `{"a":"1"}`},
		{`{"a":[1,2]}`, `{"a":[2,1]}`},
		{`{"a":1}`, `{"a":1,"b":null}`},
		{`{"a":true}`, `{"a":1}`},
		{`{"a":null}`, `{"a":false}`},
		{`{"a":1}`, `not json`},
		{`{"a":1}{"b":1}`, `{"a":1}`},
		{`{"a":1e400}`, `{"a":2e400}`},
	}
	for _, c := range differ {
		if sameJSON([]byte(c[0]), []byte(c[1])) {
			t.Errorf("%s vs %s", c[0], c[1])
		}
	}
	if !sameJSON([]byte(`{"a":1e400}`), []byte(`{"a":1e400}`)) {
		t.Error("the same overflowing number")
	}
	if text, ok := canonicalJSON([]byte(` {"b":1,"a":{"d":[1, 2],"c":"x"}} `)); !ok || text != `{"a":{"c":"x","d":[1,2]},"b":1}` {
		t.Errorf("canonical %q", text)
	}
}

func TestDepthOfIgnoresBracketsInStrings(t *testing.T) {
	cases := map[string]int{`{}`: 1, `{"a":[{}]}`: 3, `{"a":"[[[[{{{{"}`: 1, `{"a":"\"[[["}`: 1, `"{"`: 0, `[[]]`: 2}
	for in, want := range cases {
		if got := depthOf(in); got != want {
			t.Errorf("%s: %d, want %d", in, got, want)
		}
	}
}

func TestCheckRequestOfAHeartbeatNeverCarriesProbeFieldsAndEmptyEnvIDsStayAList(t *testing.T) {
	n := types.Int64Value(60)
	runFrom, _ := stringSet([]string{"fra"})
	empty, _ := stringSet(nil)
	body, err := checkRequest(checkModel{
		Kind: types.StringValue("heartbeat"), Config: types.StringValue(`{"cron":"* * * * *"}`),
		IntervalS: n, TimeoutMs: n, FlapN: n, FlapM: n, MinLocations: n, RunFrom: runFrom, EnvIDs: empty, Severity: types.StringUnknown(),
	})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(body)
	// env_ids [] is never turned into null, which would mean "every environment".
	if string(raw) != `{"kind":"heartbeat","config":{"cron":"* * * * *"},"env_ids":[]}` {
		t.Fatalf("%s", raw)
	}
	if _, err := checkRequest(checkModel{Kind: types.StringValue("http"), Config: types.StringValue(`[1]`)}); err == nil {
		t.Fatal("a config that is not an object")
	}
}
