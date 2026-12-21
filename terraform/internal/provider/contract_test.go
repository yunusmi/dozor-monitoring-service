//go:build contract

package provider

// The provider against the public OpenAPI document of the API (T-094, served at GET /api/v1/openapi.json): every call is a
// token-callable operation of the document, the bodies send only keys the strict request schemas know, the answers have what the
// provider reads, and the resources are the token-callable ones of the x-dozor-terraform map.
//
// Run (from the repository root, after pnpm install):
//
//	node --experimental-strip-types packages/openapi/src/write/cli.ts --audience public --out <dir>/openapi.json
//	cd terraform && DOZOR_OPENAPI_DOCUMENT=<dir>/openapi.json go test -tags contract ./...
//
// Without the variable the test fails: it never skips.

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/resource"

	"github.com/yunusmi/dozor-monitoring-service/terraform/internal/client"
)

type document map[string]any

func loadDocument(t *testing.T) document {
	t.Helper()
	file := os.Getenv("DOZOR_OPENAPI_DOCUMENT")
	if file == "" {
		t.Fatal("DOZOR_OPENAPI_DOCUMENT must name the public OpenAPI document (see the top of contract_test.go)")
	}
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var doc document
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func obj(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func (d document) operation(t *testing.T, op client.Operation) map[string]any {
	t.Helper()
	item := obj(obj(d["paths"])[op.Path])
	o := obj(item[strings.ToLower(op.Method)])
	if o == nil {
		t.Fatalf("%s %s is not in the public document", op.Method, op.Path)
	}
	return o
}

// resolve follows a $ref into components.schemas.
func (d document) resolve(schema map[string]any) map[string]any {
	for i := 0; i < 32; i++ {
		ref, ok := schema["$ref"].(string)
		if !ok {
			return schema
		}
		schema = obj(obj(obj(d["components"])["schemas"])[strings.TrimPrefix(ref, "#/components/schemas/")])
	}
	return schema
}

// properties of a schema: the union over allOf/anyOf/oneOf variants; required: the ones every variant requires.
func (d document) properties(schema map[string]any) (map[string]bool, map[string]bool) {
	schema = d.resolve(schema)
	props, required := map[string]bool{}, map[string]bool{}
	for name := range obj(schema["properties"]) {
		props[name] = true
	}
	for _, r := range listOf(schema["required"]) {
		required[r.(string)] = true
	}
	for _, key := range []string{"anyOf", "oneOf", "allOf"} {
		variants := listOf(schema[key])
		var common map[string]bool
		for _, v := range variants {
			p, r := d.properties(obj(v))
			for k := range p {
				props[k] = true
			}
			if key == "allOf" {
				for k := range r {
					required[k] = true
				}
				continue
			}
			if common == nil {
				common = r
				continue
			}
			for k := range common {
				if !r[k] {
					delete(common, k)
				}
			}
		}
		for k := range common {
			required[k] = true
		}
	}
	return props, required
}

func listOf(v any) []any {
	l, _ := v.([]any)
	return l
}

func (d document) requestSchema(t *testing.T, op client.Operation) map[string]any {
	t.Helper()
	s := obj(obj(obj(obj(d.operation(t, op)["requestBody"])["content"])["application/json"])["schema"])
	if s == nil {
		t.Fatalf("%s has no JSON request body", op.ID)
	}
	return d.resolve(s)
}

func (d document) responseSchema(t *testing.T, op client.Operation, status string) map[string]any {
	t.Helper()
	s := obj(obj(obj(obj(obj(d.operation(t, op)["responses"])[status])["content"])["application/json"])["schema"])
	if s == nil {
		t.Fatalf("%s has no JSON answer %s", op.ID, status)
	}
	return d.resolve(s)
}

// jsonKeys are the JSON names of the fields of a struct.
func jsonKeys(v any) []string {
	var out []string
	typ := reflect.TypeOf(v)
	for i := 0; i < typ.NumField(); i++ {
		name := strings.Split(typ.Field(i).Tag.Get("json"), ",")[0]
		if name != "" && name != "-" {
			out = append(out, name)
		}
	}
	sort.Strings(out)
	return out
}

func TestEveryCallIsATokenOperationOfThePublicDocument(t *testing.T) {
	doc := loadDocument(t)
	for _, op := range client.Operations {
		o := doc.operation(t, op)
		if o["operationId"] != op.ID {
			t.Errorf("%s %s is %v in the document", op.Method, op.Path, o["operationId"])
		}
		auth := listOf(o["x-dozor-auth"])
		if len(auth) != 1 || auth[0] != "api_token" {
			t.Errorf("%s: x-dozor-auth %v", op.ID, auth)
		}
		if op.Method == "POST" && o["x-dozor-idempotent"] != true {
			t.Errorf("%s: the provider sends an Idempotency-Key, the operation does not take one", op.ID)
		}
	}
}

func TestTheResourcesAreTheTokenCallableOnesOfTheMap(t *testing.T) {
	doc := loadDocument(t)
	tf := obj(doc["x-dozor-terraform"])
	var mapped []string
	for _, r := range listOf(tf["resources"]) {
		mapped = append(mapped, obj(r)["name"].(string))
	}
	sort.Strings(mapped)
	p := New("test")()
	var offered []string
	for _, f := range p.Resources(context.Background()) {
		resp := &resource.MetadataResponse{}
		f().Metadata(context.Background(), resource.MetadataRequest{ProviderTypeName: TypeName}, resp)
		offered = append(offered, resp.TypeName)
	}
	sort.Strings(offered)
	if !reflect.DeepEqual(mapped, offered) {
		t.Fatalf("token-callable resources of the map %v, offered %v", mapped, offered)
	}
	readme, err := os.ReadFile(filepath.Join("..", "..", "README.md"))
	if err != nil {
		t.Fatal(err)
	}
	gaps := listOf(tf["not_token_callable_yet"])
	if len(gaps) == 0 {
		t.Fatal("no gaps: update the README and this test")
	}
	for _, g := range gaps {
		if !strings.Contains(string(readme), "`"+g.(string)+"`") {
			t.Errorf("README.md does not document the gap of %v", g)
		}
	}
	mb := obj(tf["managed_by"])
	if mb["field"] != "managed_by" || !strings.Contains(mustJSON(mb["schema"]), `"`+client.ManagedByTerraform+`"`) {
		t.Fatalf("managed_by of the map: %v", mb)
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestTheBodiesSendOnlyKeysTheStrictRequestSchemasKnow(t *testing.T) {
	doc := loadDocument(t)
	cases := []struct {
		op   client.Operation
		body any
	}{
		{client.OpServicesCreate, client.CreateServiceRequest{}},
		{client.OpServicesUpdate, client.UpdateServiceRequest{}},
		{client.OpServicesSetEnv, client.SetServiceEnvRequest{}},
		{client.OpChecksCreate, client.CheckRequest{}},
		{client.OpChecksUpdate, client.CheckRequest{}},
	}
	for _, c := range cases {
		props, required := doc.properties(doc.requestSchema(t, c.op))
		sent := map[string]bool{}
		for _, k := range jsonKeys(c.body) {
			sent[k] = true
			if !props[k] {
				t.Errorf("%s: the provider sends %s, the schema does not know it", c.op.ID, k)
			}
		}
		for k := range required {
			if !sent[k] {
				t.Errorf("%s: %s is required by the schema, the provider never sends it", c.op.ID, k)
			}
		}
	}
	deps := doc.requestSchema(t, client.OpServicesDeps)
	if deps["type"] != "array" {
		t.Fatalf("services.setDeps body is %v", deps["type"])
	}
	props, _ := doc.properties(obj(deps["items"]))
	for _, k := range jsonKeys(client.SetDep{}) {
		if !props[k] {
			t.Errorf("services.setDeps: the provider sends %s", k)
		}
	}
}

func TestTheAnswersHaveWhatTheProviderReads(t *testing.T) {
	doc := loadDocument(t)
	cases := []struct {
		op     client.Operation
		status string
		answer any
	}{
		{client.OpServicesCreate, "201", client.Service{}},
		{client.OpServicesGet, "200", client.Service{}},
		{client.OpServicesUpdate, "200", client.Service{}},
		{client.OpServicesSetEnv, "200", client.ServiceEnv{}},
		{client.OpChecksCreate, "201", client.Check{}},
		{client.OpChecksGet, "200", client.Check{}},
		{client.OpChecksUpdate, "200", client.Check{}},
	}
	for _, c := range cases {
		props, _ := doc.properties(doc.responseSchema(t, c.op, c.status))
		for _, k := range jsonKeys(c.answer) {
			if !props[k] {
				t.Errorf("%s %s: the provider reads %s, the answer does not have it", c.op.ID, c.status, k)
			}
		}
	}
	service := doc.responseSchema(t, client.OpServicesGet, "200")
	for name, item := range map[string]any{"envs": client.ServiceEnv{}, "deps": client.ServiceDep{}} {
		props, _ := doc.properties(obj(doc.resolve(obj(obj(service["properties"])[name]))["items"]))
		for _, k := range jsonKeys(item) {
			if !props[k] {
				t.Errorf("services.get %s: the provider reads %s", name, k)
			}
		}
	}
	for _, op := range []client.Operation{client.OpServicesDelete, client.OpChecksDelete} {
		if obj(obj(doc.operation(t, op)["responses"])["204"]) == nil {
			t.Errorf("%s does not answer 204", op.ID)
		}
	}
}
