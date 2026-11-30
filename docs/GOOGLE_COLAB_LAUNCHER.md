# Google Colab GPU: `studio.sh --colab`

> **Change (2026-11-30):** the Colab notebook launchers
> (`SionnaRTStudio_Colab_Launcher.ipynb` and `SionnaRTStudio_Colab_Launcher_ZIP_ONLY.ipynb`)
> were removed. Use `./studio.sh --colab` instead. The notebooks remain in the git
> history if you need them for reference.

## Why the notebooks were removed

The notebooks ran the whole application inside a Colab runtime and opened the web
UI in a new browser tab through Colab's kernel port proxy, using
`google.colab.output.serve_kernel_port_as_window`. That approach no longer works
reliably:

- **Colab has deprecated the function.** Its own source
  ([`google/colab/output/_util.py`](https://github.com/googlecolab/colabtools/blob/main/google/colab/output/_util.py))
  documents it as *"DEPRECATED; Browser security updates have broken this
  feature. Use `serve_kernel_port_as_iframe` instead."* and refers to Chrome's
  [storage partitioning](https://developer.chrome.com/en/docs/privacy-sandbox/storage-partitioning/).
  Every call prints *"Warning: This function may stop working due to changes in
  browser security."*
- **The replacement is not practical for this app.** `serve_kernel_port_as_iframe`
  shows the server only inside a notebook output cell (400 px high by default),
  which is too small for a full-screen 3D workspace.
- **The proxy has known transport limits.** The open Colab issue
  [#4270 "Proxy server broken"](https://github.com/googlecolab/colabtools/issues/4270)
  (January 2024, triaged, no fix yet) reports that WebSockets do not work through
  the proxy and that large file downloads are limited.

## What replaces them

`studio.sh --colab` keeps the browser part on your own machine and uses Colab only
for the GPU:

- The official [Google Colab CLI](https://github.com/googlecolab/google-colab-cli)
  allocates a GPU runtime (T4 by default) from the terminal. No notebook is involved.
- `backend/` is copied to the VM over SSH (`colab ssh --proxy-mode`). Sionna RT is
  installed there and the FastAPI backend runs there.
- An SSH tunnel maps the backend port to `localhost`. A runtime accepts only
  **one** SSH connection, so the tunnel and every remote command share that
  connection (OpenSSH ControlMaster).
- The 3D frontend (Vite, Three.js) runs locally, so rendering uses your own GPU.
  It opens in a dedicated browser window that the launcher closes on exit.
- Experiment history and imported scenes are stored locally in `./data`. A new VM
  is seeded from that folder, and the VM's state is copied back every 60 s and on exit.
- Ctrl+C, or closing the terminal, saves the data, closes the tunnel and the
  browser window, and stops the Colab VM.

## Usage

```bash
uv tool install google-colab-cli                 # once; sign in on first use
ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -N "" # once, if you have no ed25519/ecdsa key
./studio.sh --colab                              # start; Ctrl+C stops everything
```

| Option | Effect |
|---|---|
| `--gpu L4\|A100` | Another accelerator (availability depends on your Colab plan) |
| `--keep` | Leave the VM running on exit, for a faster next start |
| `--logs` / `--status` / `--stop` | Follow the backend log, show status, or stop the VM (another terminal is fine) |
| `--no-browser` / `--system-browser` | Open no browser, or open your normal browser instead of the managed window |

Requirements: Linux or macOS (Colab CLI), OpenSSH, Node 20+. No local Python
environment or GPU is needed. See `./studio.sh --colab --help` and the README
section *Local frontend + Google Colab GPU*.

## Notes

- Colab Terms of Service apply. The runtime is used through Google's official CLI.
  The backend listens only on the VM's loopback interface, and the frontend only
  on `127.0.0.1`.
- Optional NR PHY dependencies (`backend/requirements-phy.txt`) are not installed
  on the VM by default.
