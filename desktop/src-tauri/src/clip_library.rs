use super::*;
use dd_clipper::library;
use serde_json::json;
use std::path::PathBuf;

pub fn default_dir(app: &AppHandle) -> io::Result<PathBuf> {
    if let Some(dir) = std::env::var_os("DD_CLIP_OUTPUT") {
        return Ok(dir.into());
    }
    #[cfg(windows)]
    {
        let _ = app;
        Ok(std::env::current_exe()?.with_file_name("Clips"))
    }
    #[cfg(not(windows))]
    Ok(app
        .path()
        .home_dir()
        .map_err(io::Error::other)?
        .join(if cfg!(target_os = "macos") {
            "Movies"
        } else {
            "Videos"
        })
        .join("OpenVUP DD"))
}

#[tauri::command]
pub async fn dd_clip_library(
    window: WebviewWindow,
    app: AppHandle,
    operation: String,
    job_id: Option<String>,
    index: Option<usize>,
) -> Result<Value, String> {
    require_workbench(&window)?;
    let data = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    let default = default_dir(&app).map_err(|e| e.to_string())?;
    let legacy = app
        .path()
        .home_dir()
        .map_err(|e| e.to_string())?
        .join("Videos")
        .join("OpenVUP DD");
    let access = |e: io::Error| format!("无法访问导出目录，请检查磁盘或重新选择目录。{e}");
    match operation.as_str() {
        "list" => (),
        "reset" => library::select(&data, None).map_err(access)?,
        #[cfg(any(windows, target_os = "macos"))]
        "choose" => {
            use tauri_plugin_dialog::DialogExt;
            let selected = app
                .dialog()
                .file()
                .set_parent(&window)
                .set_title("选择切片导出目录")
                .blocking_pick_folder();
            if let Some(folder) = selected {
                let dir = folder.into_path().map_err(|e| e.to_string())?;
                library::select(&data, Some(&dir)).map_err(access)?;
            }
        }
        "open" | "folder" => {
            let entries = library::history(&data).map_err(access)?;
            let entry = entries
                .iter()
                .find(|v| Some(&v.job_id) == job_id.as_ref())
                .ok_or("找不到导出记录")?;
            let path = if operation == "open" {
                entry
                    .media(index.ok_or("请选择视频")?)
                    .map_err(|_| "视频不存在或已移动")?
            } else {
                if !entry.directory.is_dir() {
                    return Err("成片目录不存在或已移动".into());
                }
                entry.directory.clone()
            };
            open::that_detached(path).map_err(access)?;
            return Ok(Value::Null);
        }
        "destination" | "legacy" => {
            let dir = if operation == "legacy" {
                legacy.clone()
            } else {
                let dir = library::destination(&data, &default).map_err(access)?;
                std::fs::create_dir_all(&dir).map_err(access)?;
                dir
            };
            if !dir.is_dir() {
                return Err("导出目录不存在".into());
            }
            open::that_detached(dir).map_err(access)?;
            return Ok(Value::Null);
        }
        _ => return Err("不支持的导出操作".into()),
    }
    let dir = library::destination(&data, &default).map_err(access)?;
    let history = library::history(&data);
    Ok(
        json!({"directory":dir,"defaultDirectory":default,"hasLegacy":cfg!(windows) && legacy!=dir && legacy.is_dir(),"historyError":history.is_err(),"history":history.unwrap_or_default()}),
    )
}
