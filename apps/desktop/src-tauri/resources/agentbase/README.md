# agentbase server package

The Linux desktop build puts the server package here before `tauri build`: run `npm run bundle:linux` in apps/desktop (it calls scripts/stage-desktop-linux.sh). The folder is empty in git, so `tauri dev` still works without it.
