//! /proc readings for the performance gate (the same readings the bench driver takes of the Tauri app).

use std::fs;

fn stat_fields(pid: u32, tid: Option<u32>) -> Option<Vec<String>> {
    let path = match tid {
        Some(t) => format!("/proc/{pid}/task/{t}/stat"),
        None => format!("/proc/{pid}/stat"),
    };
    let s = fs::read_to_string(path).ok()?;
    // Fields after "(comm)" start at field 3.
    Some(s.rsplit_once(')')?.1.split_whitespace().map(str::to_string).collect())
}

pub fn clk_tck() -> f64 {
    std::process::Command::new("getconf").arg("CLK_TCK").output().ok()
        .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse().ok()).unwrap_or(100.0)
}

/// utime + stime of a process (or one of its threads), in ms.
pub fn cpu_ms(pid: u32, tid: Option<u32>, tck: f64) -> Option<f64> {
    let f = stat_fields(pid, tid)?;
    let u: f64 = f.get(11)?.parse().ok()?;
    let s: f64 = f.get(12)?.parse().ok()?;
    Some((u + s) * 1000.0 / tck)
}

/// When the process started, as Unix ms (field 22 starttime + boot time). 1 / CLK_TCK resolution.
pub fn start_unix_ms(pid: u32, tck: f64) -> Option<f64> {
    let f = stat_fields(pid, None)?;
    let start: f64 = f.get(19)?.parse().ok()?;
    let btime: f64 = fs::read_to_string("/proc/stat").ok()?.lines().find_map(|l| l.strip_prefix("btime ").and_then(|v| v.trim().parse().ok()))?;
    Some(btime * 1000.0 + start * 1000.0 / tck)
}

fn kb(file: &str, key: &str) -> Option<u64> {
    fs::read_to_string(file).ok()?.lines().find_map(|l| l.strip_prefix(key).and_then(|v| v.trim().trim_end_matches("kB").trim().parse().ok()))
}

pub fn rss_kb(pid: u32) -> Option<u64> {
    kb(&format!("/proc/{pid}/status"), "VmRSS:")
}

pub fn hwm_kb(pid: u32) -> Option<u64> {
    kb(&format!("/proc/{pid}/status"), "VmHWM:")
}

pub fn pss_kb(pid: u32) -> Option<u64> {
    kb(&format!("/proc/{pid}/smaps_rollup"), "Pss:")
}

pub fn now_unix_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_this_process() {
        let me = std::process::id();
        let tck = clk_tck();
        assert!(cpu_ms(me, None, tck).is_some());
        assert!(cpu_ms(me, Some(me), tck).is_some());
        let start = start_unix_ms(me, tck).unwrap();
        assert!(start <= now_unix_ms() + 1000.0 && start > now_unix_ms() - 3_600_000.0);
        assert!(rss_kb(me).unwrap() > 0);
        assert!(pss_kb(me).is_some());
    }
}
