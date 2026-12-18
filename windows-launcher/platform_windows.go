//go:build windows

package main

import (
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

const createNoWindow = 0x08000000

func platformName() string { return "windows" }

func hideConsole(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
}

func env(k string) string { return os.Getenv(k) }

func edgeCandidates() []string {
	rel := filepath.Join("Microsoft", "Edge", "Application", "msedge.exe")
	return []string{
		filepath.Join(env("ProgramFiles(x86)"), rel),
		filepath.Join(env("ProgramFiles"), rel),
		filepath.Join(env("LOCALAPPDATA"), rel),
		`C:\Program Files (x86)\` + rel,
		`C:\Program Files\` + rel,
	}
}

func chromeCandidates() []string {
	rel := filepath.Join("Google", "Chrome", "Application", "chrome.exe")
	return []string{
		filepath.Join(env("ProgramFiles"), rel),
		filepath.Join(env("ProgramFiles(x86)"), rel),
		filepath.Join(env("LOCALAPPDATA"), rel),
		`C:\Program Files\` + rel,
	}
}

type Shortcut struct {
	Name, Desc, Target, Args, WorkDir, Icon, Hotkey, Where string
}

func psq(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }

func createShortcut(sc Shortcut) (string, error) {
	folder := "Desktop"
	if sc.Where == "startmenu" {
		folder = "Programs"
	}
	icon := sc.Icon
	if icon == "" {
		icon = sc.Target
	}
	var b strings.Builder
	b.WriteString("$ErrorActionPreference='Stop'\n")
	b.WriteString("$dir=[Environment]::GetFolderPath('" + folder + "')\n")
	b.WriteString("$p=Join-Path $dir " + psq(safeFileName(sc.Name)+".lnk") + "\n")
	b.WriteString("$ws=New-Object -ComObject WScript.Shell\n$s=$ws.CreateShortcut($p)\n")
	b.WriteString("$s.TargetPath=" + psq(sc.Target) + "\n")
	b.WriteString("$s.Arguments=" + psq(sc.Args) + "\n")
	b.WriteString("$s.WorkingDirectory=" + psq(sc.WorkDir) + "\n")
	b.WriteString("$s.IconLocation=" + psq(icon+",0") + "\n")
	if sc.Desc != "" {
		b.WriteString("$s.Description=" + psq(sc.Desc) + "\n")
	}
	if sc.Hotkey != "" {
		b.WriteString("try { $s.Hotkey=" + psq(sc.Hotkey) + " } catch {}\n")
	}
	b.WriteString("$s.Save()\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\nWrite-Output $p\n")
	u := utf16.Encode([]rune(b.String()))
	raw := make([]byte, len(u)*2)
	for i, c := range u {
		raw[i*2] = byte(c)
		raw[i*2+1] = byte(c >> 8)
	}
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
		"-EncodedCommand", base64.StdEncoding.EncodeToString(raw))
	hideConsole(cmd)
	out, err := cmd.CombinedOutput()
	msg := strings.TrimSpace(string(out))
	if err != nil {
		if msg == "" {
			msg = err.Error()
		}
		return "", errors.New(msg)
	}
	lines := strings.Split(msg, "\n")
	return strings.TrimSpace(lines[len(lines)-1]), nil
}

func openFolder(dir string) error {
	cmd := exec.Command("explorer.exe", dir)
	return cmd.Start()
}

func showError(msg string) {
	user32 := syscall.NewLazyDLL("user32.dll")
	box := user32.NewProc("MessageBoxW")
	t, _ := syscall.UTF16PtrFromString(msg)
	c, _ := syscall.UTF16PtrFromString("لانچر ویرو")
	const mbIconError, mbRTL, mbRTLReading = 0x10, 0x80000, 0x100000
	box.Call(0, uintptr(unsafe.Pointer(t)), uintptr(unsafe.Pointer(c)), mbIconError|mbRTL|mbRTLReading)
}
