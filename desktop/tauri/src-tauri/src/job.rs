//! Windows: tie the Core sidecar to the shell with a job object (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).
//! When the shell process ends for any reason, including being killed from Task Manager, Windows
//! closes the job handle and ends Core with it. Only Core itself is in the job: processes Core starts
//! break away (JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK), so a sign-in terminal the user opened from Crane
//! is not closed by quitting the app. macOS and Linux have no equivalent; see desktop/tauri/README.md.

#[cfg(windows)]
pub fn bind_to_shell(child: &std::process::Child) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    };

    // One job for the life of the shell (Core restarts for phone access reuse it). The handle is
    // never closed on purpose: the OS closes it when this process ends, which is the whole point.
    static JOB: OnceLock<usize> = OnceLock::new();
    let job = *JOB.get_or_init(|| unsafe {
        let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if handle.is_null() {
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
        let ok = SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            &info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            windows_sys::Win32::Foundation::CloseHandle(handle);
            return 0;
        }
        handle as usize
    });
    if job == 0 {
        return Err(format!("CreateJobObject failed: {}", std::io::Error::last_os_error()));
    }
    let assigned = unsafe { AssignProcessToJobObject(job as windows_sys::Win32::Foundation::HANDLE, child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE) };
    if assigned == 0 {
        return Err(format!("AssignProcessToJobObject failed: {}", std::io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn bind_to_shell(_child: &std::process::Child) -> Result<(), String> {
    Ok(())
}
