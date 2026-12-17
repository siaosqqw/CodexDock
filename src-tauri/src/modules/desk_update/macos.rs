//! Stage beside the running app so the filesystem can exchange both bundles atomically.
use crate::{
    commands::update::{macos_update_bundle, schedule_macos_relaunch},
    modules::desk_versions::prepare_update_handoff,
};
use flate2::read::GzDecoder;
use std::{ffi::CString, io, os::unix::ffi::OsStrExt, path::Path};

fn exchange(current: &Path, staged: &Path) -> io::Result<()> {
    let current = CString::new(current.as_os_str().as_bytes())?;
    let staged = CString::new(staged.as_os_str().as_bytes())?;
    // SAFETY: both paths are valid, NUL-terminated and live until renamex_np returns.
    if unsafe { libc::renamex_np(current.as_ptr(), staged.as_ptr(), libc::RENAME_SWAP) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn stage(bytes: &[u8], directory: &Path) -> io::Result<()> {
    let mut archive = tar::Archive::new(GzDecoder::new(bytes));
    for entry in archive.entries()? {
        let mut entry = entry?;
        let kind = entry.header().entry_type();
        if !(kind.is_file() || kind.is_dir())
            || !entry.path()?.starts_with("CodexDock.app")
            || !entry.unpack_in(directory)?
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "更新包包含无效路径或链接",
            ));
        }
    }
    Ok(())
}

pub(super) fn install(bytes: &[u8], version: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let current = macos_update_bundle(&exe)
        .ok_or("请从 CodexDock.app 启动后再更新")?
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let mut directory = tempfile::Builder::new()
        .prefix(".CodexDock-previous-")
        .tempdir_in(current.parent().ok_or("找不到应用目录")?)
        .map_err(|e| format!("无法在应用旁暂存更新，请手动安装：{e}"))?;
    stage(bytes, directory.path()).map_err(|e| format!("解压更新包失败：{e}"))?;
    let staged = directory.path().join("CodexDock.app");
    let (command, mut receipt) = prepare_update_handoff(&current, &staged, version)?;

    exchange(&current, &staged).map_err(|e| format!("无法安全替换应用，旧版未变更：{e}"))?;
    // The temporary directory now holds the user's original app. Never discard it on error.
    directory.disable_cleanup(true);
    let scheduled = schedule_macos_relaunch(command).and_then(|started| {
        started
            .then_some(())
            .ok_or_else(|| "已有版本切换正在进行".to_string())
    });
    if let Err(reason) = scheduled {
        exchange(&current, &staged).map_err(|e| {
            format!(
                "{reason}。无法复原安装路径：{e}。原版本保留在 {}",
                staged.display()
            )
        })?;
        directory.disable_cleanup(false);
        return Err(reason);
    }
    receipt.disable_cleanup(true);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn atomic_swap_preserves_the_previous_bundle_and_failed_swap_leaves_it_intact() {
        let root = tempfile::tempdir().unwrap();
        let current = root.path().join("CodexDock.app");
        let staged = root.path().join("staged/CodexDock.app");
        fs::create_dir(&current).unwrap();
        fs::write(current.join("version"), "old").unwrap();
        assert!(exchange(&current, &staged).is_err());
        assert_eq!(fs::read(current.join("version")).unwrap(), b"old");
        fs::create_dir_all(&staged).unwrap();
        fs::write(staged.join("version"), "new").unwrap();
        exchange(&current, &staged).unwrap();
        assert_eq!(fs::read(current.join("version")).unwrap(), b"new");
        assert_eq!(fs::read(staged.join("version")).unwrap(), b"old");
        exchange(&current, &staged).unwrap();
        assert_eq!(fs::read(current.join("version")).unwrap(), b"old");
    }

    #[test]
    fn stage_accepts_only_the_release_bundle_and_rejects_links() {
        let root = tempfile::tempdir().unwrap();
        for (path, kind, allowed) in [
            (
                "CodexDock.app/Contents/Info.plist",
                tar::EntryType::Regular,
                true,
            ),
            (
                "Different.app/Contents/Info.plist",
                tar::EntryType::Regular,
                false,
            ),
            ("CodexDock.app/link", tar::EntryType::Symlink, false),
        ] {
            let mut archive = tar::Builder::new(flate2::write::GzEncoder::new(
                Vec::new(),
                flate2::Compression::fast(),
            ));
            let mut header = tar::Header::new_gnu();
            header.set_size(0);
            header.set_mode(0o644);
            header.set_entry_type(kind);
            archive.append_data(&mut header, path, io::empty()).unwrap();
            let bytes = archive.into_inner().unwrap().finish().unwrap();
            assert_eq!(stage(&bytes, root.path()).is_ok(), allowed);
        }
    }
}
