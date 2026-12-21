// Command terraform-provider-dozor is the Terraform provider of Dozor (T-324). See README.md.
package main

import (
	"context"
	"flag"
	"log"

	"github.com/hashicorp/terraform-plugin-framework/providerserver"

	"github.com/yunusmi/dozor-monitoring-service/terraform/internal/provider"
)

// version is set by the release build: go build -ldflags "-X main.version=1.2.3".
var version = "dev"

// Address is the source address of the provider. PROVISIONAL: the registry namespace is not decided (see README.md).
const Address = "registry.terraform.io/dozor/dozor"

func main() {
	var debug bool
	flag.BoolVar(&debug, "debug", false, "run the provider for a debugger (prints TF_REATTACH_PROVIDERS)")
	flag.Parse()
	err := providerserver.Serve(context.Background(), provider.New(version), providerserver.ServeOpts{Address: Address, Debug: debug})
	if err != nil {
		log.Fatal(err.Error())
	}
}
