//go:build !windows

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

// Non-Windows build exists only for testing the hub in the sandbox.

func platformName() string { return "test" }

func hideConsole(cmd *exec.Cmd) {}

func edgeCandidates() []string {
	return []string{os.Getenv("VIRO_TEST_EDGE"), "/usr/bin/microsoft-edge"}
}
func chromeCandidates() []string {
	return []string{os.Getenv("VIRO_TEST_CHROME"), "/usr/bin/google-chrome", "/usr/bin/chromium"}
}

type Shortcut struct {
	Name, Desc, Target, Args, WorkDir, Icon, Hotkey, Where string
}

func createShortcut(sc Shortcut) (string, error) {
	dir := os.Getenv("VIRO_TEST_DESKTOP")
	if dir == "" {
		dir = filepath.Join(os.TempDir(), "viro-desktop")
	}
	os.MkdirAll(dir, 0o755)
	p := filepath.Join(dir, safeFileName(sc.Name)+".lnk.json")
	b, _ := json.MarshalIndent(sc, "", "  ")
	return p, os.WriteFile(p, b, 0o644)
}

func openFolder(dir string) error { return nil }

func showError(msg string) { fmt.Fprintln(os.Stderr, "ERROR:", msg) }
