//go:build linux

// The launcher replaces itself so the application receives PID 1 signals.
package main

import (
	"fmt"
	"os"
	"strings"
	"syscall"
)

func main() {
	if len(os.Args) == 2 {
		switch os.Args[1] {
		case "dashboard":
			if os.Getenv("REQUIRE_POSTGRES") == "true" {
				url := os.Getenv("DATABASE_URL")
				if !(strings.HasPrefix(url, "postgres://") && len(url) > len("postgres://") ||
					strings.HasPrefix(url, "postgresql://") && len(url) > len("postgresql://")) {
					fmt.Fprintln(os.Stderr, "PostgreSQL requires DATABASE_URL from the configured Secret")
					os.Exit(78)
				}
			}
			syscall.Umask(0007)
			exec("/usr/bin/node", "/opt/app/cmd/dashboard/server.js")
		case "ingester":
			exec("/usr/local/bin/ingester")
		}
	}
	fmt.Fprintln(os.Stderr, "Usage: kube-startup-cpu-dashboard {dashboard|ingester}")
	os.Exit(64)
}

func exec(args ...string) {
	if err := syscall.Exec(args[0], args, os.Environ()); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(126)
	}
}
