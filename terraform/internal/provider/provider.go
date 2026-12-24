// Package provider is the Terraform provider of Dozor (spec Q2): the resources of the x-dozor-terraform map of the public OpenAPI
// document that an API token can manage today. See ../../README.md for what is not token-callable yet.
package provider

import (
	"context"
	"os"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/yunusmi/dozor-monitoring-service/terraform/internal/client"
)

// Names of the environment variables the provider reads when the attribute is not set.
const (
	EnvEndpoint = "DOZOR_ENDPOINT"
	EnvAPIToken = "DOZOR_API_TOKEN"
)

// DefaultEndpoint is the origin of the API when neither the attribute nor DOZOR_ENDPOINT is set.
const DefaultEndpoint = "https://app.dozor.run"

// TypeName is the prefix of every resource (`dozor_service`).
const TypeName = "dozor"

// New returns the provider factory of a version (set by the build: -ldflags "-X main.version=...").
func New(version string) func() provider.Provider {
	return func() provider.Provider { return &dozorProvider{version: version, getenv: os.Getenv} }
}

type dozorProvider struct {
	version string
	getenv  func(string) string
	// newClient is replaced by tests (an httptest server with a stand-in API); nil means client.New.
	newClient func(client.Config) (*client.Client, error)
}

type providerModel struct {
	Endpoint types.String `tfsdk:"endpoint"`
	APIToken types.String `tfsdk:"api_token"`
}

func (p *dozorProvider) Metadata(_ context.Context, _ provider.MetadataRequest, resp *provider.MetadataResponse) {
	resp.TypeName = TypeName
	resp.Version = p.version
}

func (p *dozorProvider) Schema(_ context.Context, _ provider.SchemaRequest, resp *provider.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manages Dozor services and checks with an API token of the company (scopes services:write and checks:write).",
		Attributes: map[string]schema.Attribute{
			"endpoint": schema.StringAttribute{
				Optional: true,
				Description: "Origin of the API of the region of the company, without a path (https://app.dozor.run). https, or http on " +
					"a loopback host. Default: the environment variable " + EnvEndpoint + ", else " + DefaultEndpoint + ".",
			},
			"api_token": schema.StringAttribute{
				Optional:  true,
				Sensitive: true,
				Description: "API token of the company (dz_ci_...), made in the panel under API tokens. Default: the environment " +
					"variable " + EnvAPIToken + ". Prefer the variable: a value in the configuration ends up in plans.",
			},
		},
	}
}

func (p *dozorProvider) Configure(ctx context.Context, req provider.ConfigureRequest, resp *provider.ConfigureResponse) {
	var cfg providerModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if cfg.Endpoint.IsUnknown() {
		resp.Diagnostics.AddAttributeError(path.Root("endpoint"), "Unknown endpoint", "The endpoint must be known when the provider is configured.")
	}
	if cfg.APIToken.IsUnknown() {
		resp.Diagnostics.AddAttributeError(path.Root("api_token"), "Unknown API token", "The API token must be known when the provider is configured.")
	}
	if resp.Diagnostics.HasError() {
		return
	}
	endpoint := cfg.Endpoint.ValueString()
	if cfg.Endpoint.IsNull() {
		endpoint = p.getenv(EnvEndpoint)
	}
	if endpoint == "" {
		endpoint = DefaultEndpoint
	}
	token := cfg.APIToken.ValueString()
	if cfg.APIToken.IsNull() {
		token = p.getenv(EnvAPIToken)
	}
	if _, err := client.ParseEndpoint(endpoint); err != nil {
		resp.Diagnostics.AddAttributeError(path.Root("endpoint"), "Invalid endpoint", err.Error())
	}
	if token == "" {
		resp.Diagnostics.AddAttributeError(path.Root("api_token"), "Missing API token",
			"Set api_token or the environment variable "+EnvAPIToken+" to an API token of the company.")
	} else if err := client.CheckToken(token); err != nil {
		resp.Diagnostics.AddAttributeError(path.Root("api_token"), "Invalid API token", err.Error())
	}
	if resp.Diagnostics.HasError() {
		return
	}
	newClient := p.newClient
	if newClient == nil {
		newClient = client.New
	}
	c, err := newClient(client.Config{Endpoint: endpoint, Token: token, UserAgent: "terraform-provider-dozor/" + p.version})
	if err != nil {
		resp.Diagnostics.AddError("Cannot configure the Dozor provider", err.Error())
		return
	}
	resp.ResourceData = c
	resp.DataSourceData = c
}

func (p *dozorProvider) Resources(context.Context) []func() resource.Resource {
	return []func() resource.Resource{newServiceResource, newCheckResource}
}

func (p *dozorProvider) DataSources(context.Context) []func() datasource.DataSource {
	return nil
}

// clientOf takes the client the provider configured; nil while the provider is not configured yet (validation of a plan).
func clientOf(data any, diags interface{ AddError(string, string) }) *client.Client {
	if data == nil {
		return nil
	}
	c, ok := data.(*client.Client)
	if !ok {
		diags.AddError("Unexpected provider data", "The provider gave the resource something that is not a Dozor client.")
		return nil
	}
	return c
}
