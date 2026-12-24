pub fn disable_legacy_task() {
    use std::{
        os::windows::process::CommandExt,
        path::PathBuf,
        process::{Command, Stdio},
    };

    let Some(root) = std::env::var_os("SystemRoot") else {
        return;
    };
    let legacy = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|dir| dir.join("OpenVUP-DD-Updater").join("config.json"));
    if !legacy.is_some_and(|path| path.is_file()) {
        return;
    }
    let command = r#"
        $ErrorActionPreference = 'Stop'
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $task = Get-ScheduledTask -TaskName ('OpenVUP DD Update ' + $sid) -ErrorAction SilentlyContinue
        if ($task -and $task.State -ne 'Disabled') {
            $task | Disable-ScheduledTask | Out-Null
        }
    "#;
    let _ =
        Command::new(PathBuf::from(root).join("System32/WindowsPowerShell/v1.0/powershell.exe"))
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                command,
            ])
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(|mut child| {
                std::thread::spawn(move || {
                    let _ = child.wait();
                })
            });
}
