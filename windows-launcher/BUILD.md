# ViroLauncher (لانچر ویرو) — build

Go 1.23+, no CGO.

    GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -H windowsgui" -o ViroLauncher.exe .

Icon/manifest resource: `rsrc -ico assets/icon.ico -manifest assets/app.manifest -arch amd64 -o rsrc_windows_amd64.syso`.
Download: dist/ViroLauncher-v1.0.0.zip. Creator: سید صبا میری · https://viroai.ir
