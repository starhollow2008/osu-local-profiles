// Command fake-app plays the app for test/launcher.test.ts: built to app/osu-local-profiles-app
// in a packaged folder in miniature, and started by the real tray launcher. What it does is
// named by the file `behaviour` in its folder, which the launcher makes its working directory.
package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

func log(line string) {
	f, err := os.OpenFile("events.log", os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		panic(err)
	}
	defer f.Close()
	fmt.Fprintln(f, line)
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "swapper" {
		// The swapper an update starts: busy for a while after the app has exited.
		time.Sleep(1500 * time.Millisecond)
		log("swap finished")
		return
	}
	behaviour, _ := os.ReadFile("behaviour")
	switch strings.TrimSpace(string(behaviour)) {
	case "update":
		// An update, as the app performs it: start the swapper, write its pid where the real one
		// goes, and exit 75 for the launcher to wait for it.
		log("app started (" + os.Getenv("OSU_LOCAL_PROFILES_LAUNCHER") + ")")
		if _, err := os.Stat("updated"); err == nil {
			return
		}
		must(os.WriteFile("updated", nil, 0o644))
		must(os.MkdirAll("data/update", 0o755))
		self, err := os.Executable()
		must(err)
		swapper := exec.Command(self, "swapper")
		must(swapper.Start())
		must(os.WriteFile("data/update/swapper.pid", []byte(strconv.Itoa(swapper.Process.Pid)), 0o644))
		os.Exit(75)
	case "wait":
		// Runs until the launcher's end of stdin closes.
		log("waiting")
		_, _ = io.Copy(io.Discard, os.Stdin)
		log("stdin closed")
	case "fail":
		fmt.Println("  No osu! installation found.")
		os.Exit(3)
	}
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}
