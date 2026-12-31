use std::sync::OnceLock;

const KIB: usize = 1024;
const MIB: usize = 1024 * 1024;
const GIB: u64 = 1024 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryTier {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrepareCacheBudget {
    pub max_entries: usize,
    pub max_entry_bytes: usize,
    pub max_total_bytes: usize,
}

impl PrepareCacheBudget {
    pub const fn for_tier(tier: MemoryTier) -> Self {
        match tier {
            MemoryTier::Low => Self {
                max_entries: 6,
                max_entry_bytes: 8 * MIB,
                max_total_bytes: 16 * MIB,
            },
            MemoryTier::Medium => Self {
                max_entries: 12,
                max_entry_bytes: 16 * MIB,
                max_total_bytes: 32 * MIB,
            },
            MemoryTier::High => Self {
                max_entries: 24,
                max_entry_bytes: 32 * MIB,
                max_total_bytes: 64 * MIB,
            },
        }
    }

    pub const fn can_cache_entry(&self, byte_len: usize) -> bool {
        byte_len <= self.max_entry_bytes && byte_len <= self.max_total_bytes
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FontCacheBudget {
    pub max_entries: usize,
    pub max_total_bytes: usize,
}

impl FontCacheBudget {
    pub const fn for_tier(tier: MemoryTier) -> Self {
        match tier {
            MemoryTier::Low => Self {
                max_entries: 2,
                max_total_bytes: 4 * MIB,
            },
            MemoryTier::Medium => Self {
                max_entries: 4,
                max_total_bytes: 8 * MIB,
            },
            MemoryTier::High => Self {
                max_entries: 8,
                max_total_bytes: 16 * MIB,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IndexCacheBudget {
    pub max_entries: usize,
    pub max_entry_bytes: usize,
    pub max_total_bytes: usize,
}

impl IndexCacheBudget {
    pub const fn for_tier(tier: MemoryTier) -> Self {
        match tier {
            MemoryTier::Low => Self {
                max_entries: 4,
                max_entry_bytes: 2 * MIB,
                max_total_bytes: 8 * MIB,
            },
            MemoryTier::Medium => Self {
                max_entries: 8,
                max_entry_bytes: 2 * MIB,
                max_total_bytes: 16 * MIB,
            },
            MemoryTier::High => Self {
                max_entries: 16,
                max_entry_bytes: 2 * MIB,
                max_total_bytes: 32 * MIB,
            },
        }
    }

    pub const fn can_cache_entry(&self, byte_len: usize) -> bool {
        byte_len <= self.max_entry_bytes && byte_len <= self.max_total_bytes
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentCacheBudget {
    pub max_attachment_sessions: usize,
    pub max_attachment_entries_per_session: usize,
    pub max_attachment_session_bytes: usize,
    pub max_reference_entries: usize,
    pub max_reference_bytes: usize,
}

impl AgentCacheBudget {
    pub const fn for_tier(tier: MemoryTier) -> Self {
        match tier {
            MemoryTier::Low => Self {
                max_attachment_sessions: 16,
                max_attachment_entries_per_session: 16,
                max_attachment_session_bytes: 256 * KIB,
                max_reference_entries: 8,
                max_reference_bytes: 4 * MIB,
            },
            MemoryTier::Medium => Self {
                max_attachment_sessions: 32,
                max_attachment_entries_per_session: 32,
                max_attachment_session_bytes: 256 * KIB,
                max_reference_entries: 16,
                max_reference_bytes: 8 * MIB,
            },
            MemoryTier::High => Self {
                max_attachment_sessions: 64,
                max_attachment_entries_per_session: 64,
                max_attachment_session_bytes: 256 * KIB,
                max_reference_entries: 32,
                max_reference_bytes: 16 * MIB,
            },
        }
    }
}

/// Classifies physical system RAM into Low (<= 4 GiB), Medium (<= 8 GiB), or
/// High (> 8 GiB). Falls back to Medium when RAM cannot be queried.
pub const fn classify_memory_tier(total_ram_bytes: Option<u64>) -> MemoryTier {
    match total_ram_bytes {
        Some(bytes) if bytes <= 4 * GIB => MemoryTier::Low,
        Some(bytes) if bytes <= 8 * GIB => MemoryTier::Medium,
        Some(_) => MemoryTier::High,
        None => MemoryTier::Medium,
    }
}

pub fn current_memory_tier() -> MemoryTier {
    static TIER: OnceLock<MemoryTier> = OnceLock::new();
    *TIER.get_or_init(|| classify_memory_tier(detect_system_ram_bytes()))
}

#[cfg(target_os = "linux")]
pub fn detect_system_ram_bytes() -> Option<u64> {
    if let Ok(meminfo) = std::fs::read_to_string("/proc/meminfo") {
        if let Some(bytes) = parse_proc_meminfo_total_bytes(&meminfo) {
            return Some(bytes);
        }
    }
    // SAFETY: `sysconf` with `_SC_PHYS_PAGES` and `_SC_PAGESIZE` is thread-safe
    // and reads kernel constants without dereferencing caller memory.
    unsafe {
        let pages = libc::sysconf(libc::_SC_PHYS_PAGES);
        let page_size = libc::sysconf(libc::_SC_PAGESIZE);
        if pages > 0 && page_size > 0 {
            return (pages as u64).checked_mul(page_size as u64);
        }
    }
    None
}

#[cfg(target_os = "macos")]
pub fn detect_system_ram_bytes() -> Option<u64> {
    let mut memsize: u64 = 0;
    let mut len = std::mem::size_of::<u64>();
    let name = b"hw.memsize\0";
    // SAFETY: `sysctlbyname` writes at most `len` bytes into `memsize`.
    let rc = unsafe {
        libc::sysctlbyname(
            name.as_ptr().cast(),
            (&mut memsize as *mut u64).cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc == 0 && memsize > 0 {
        Some(memsize)
    } else {
        None
    }
}

#[cfg(windows)]
pub fn detect_system_ram_bytes() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    // SAFETY: `status` is properly initialized with `dwLength` set to its exact byte size.
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok != 0 && status.ullTotalPhys > 0 {
        Some(status.ullTotalPhys)
    } else {
        None
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub fn detect_system_ram_bytes() -> Option<u64> {
    None
}

#[cfg(any(target_os = "linux", test))]
fn parse_proc_meminfo_total_bytes(meminfo: &str) -> Option<u64> {
    for line in meminfo.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            let kb = rest.split_whitespace().next()?.parse::<u64>().ok()?;
            return kb.checked_mul(1024);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_ram_into_low_medium_and_high_tiers() {
        assert_eq!(classify_memory_tier(Some(2 * GIB)), MemoryTier::Low);
        assert_eq!(classify_memory_tier(Some(4 * GIB)), MemoryTier::Low);
        assert_eq!(classify_memory_tier(Some(6 * GIB)), MemoryTier::Medium);
        assert_eq!(classify_memory_tier(Some(8 * GIB)), MemoryTier::Medium);
        assert_eq!(classify_memory_tier(Some(16 * GIB)), MemoryTier::High);
        assert_eq!(classify_memory_tier(Some(32 * GIB)), MemoryTier::High);
        assert_eq!(classify_memory_tier(None), MemoryTier::Medium);
    }

    #[test]
    fn budgets_scale_monotonically_across_tiers() {
        let low_prepare = PrepareCacheBudget::for_tier(MemoryTier::Low);
        let med_prepare = PrepareCacheBudget::for_tier(MemoryTier::Medium);
        let high_prepare = PrepareCacheBudget::for_tier(MemoryTier::High);
        assert!(low_prepare.max_total_bytes < med_prepare.max_total_bytes);
        assert!(med_prepare.max_total_bytes < high_prepare.max_total_bytes);
        assert!(low_prepare.max_entries < med_prepare.max_entries);
        assert!(med_prepare.max_entries < high_prepare.max_entries);
        assert_eq!(high_prepare.max_total_bytes, 64 * MIB);

        let low_font = FontCacheBudget::for_tier(MemoryTier::Low);
        let med_font = FontCacheBudget::for_tier(MemoryTier::Medium);
        let high_font = FontCacheBudget::for_tier(MemoryTier::High);
        assert!(low_font.max_total_bytes < med_font.max_total_bytes);
        assert!(med_font.max_total_bytes < high_font.max_total_bytes);
        assert_eq!(high_font.max_total_bytes, 16 * MIB);

        let low_index = IndexCacheBudget::for_tier(MemoryTier::Low);
        let med_index = IndexCacheBudget::for_tier(MemoryTier::Medium);
        let high_index = IndexCacheBudget::for_tier(MemoryTier::High);
        assert_eq!(low_index.max_entries, 4);
        assert_eq!(low_index.max_total_bytes, 8 * MIB);
        assert_eq!(med_index.max_entries, 8);
        assert_eq!(med_index.max_total_bytes, 16 * MIB);
        assert_eq!(high_index.max_entries, 16);
        assert_eq!(high_index.max_total_bytes, 32 * MIB);
        assert_eq!(low_index.max_entry_bytes, 2 * MIB);
        assert!(low_index.can_cache_entry(2 * MIB));
        assert!(!low_index.can_cache_entry(2 * MIB + 1));

        let low_agent = AgentCacheBudget::for_tier(MemoryTier::Low);
        let med_agent = AgentCacheBudget::for_tier(MemoryTier::Medium);
        let high_agent = AgentCacheBudget::for_tier(MemoryTier::High);
        assert_eq!(low_agent.max_attachment_sessions, 16);
        assert_eq!(low_agent.max_attachment_entries_per_session, 16);
        assert_eq!(low_agent.max_attachment_session_bytes, 256 * KIB);
        assert_eq!(low_agent.max_reference_entries, 8);
        assert_eq!(low_agent.max_reference_bytes, 4 * MIB);
        assert_eq!(med_agent.max_attachment_sessions, 32);
        assert_eq!(med_agent.max_attachment_entries_per_session, 32);
        assert_eq!(med_agent.max_attachment_session_bytes, 256 * KIB);
        assert_eq!(med_agent.max_reference_entries, 16);
        assert_eq!(med_agent.max_reference_bytes, 8 * MIB);
        assert_eq!(high_agent.max_attachment_sessions, 64);
        assert_eq!(high_agent.max_attachment_entries_per_session, 64);
        assert_eq!(high_agent.max_attachment_session_bytes, 256 * KIB);
        assert_eq!(high_agent.max_reference_entries, 32);
        assert_eq!(high_agent.max_reference_bytes, 16 * MIB);
        assert!(low_agent.max_attachment_sessions < med_agent.max_attachment_sessions);
        assert!(med_agent.max_attachment_sessions < high_agent.max_attachment_sessions);
        assert!(low_agent.max_reference_entries < med_agent.max_reference_entries);
        assert!(med_agent.max_reference_entries < high_agent.max_reference_entries);
        assert!(low_agent.max_reference_bytes < med_agent.max_reference_bytes);
        assert!(med_agent.max_reference_bytes < high_agent.max_reference_bytes);
    }

    #[test]
    fn parses_linux_proc_meminfo_total_bytes() {
        let sample = "MemTotal:        8192000 kB\nMemFree:         2048000 kB\n";
        assert_eq!(
            parse_proc_meminfo_total_bytes(sample),
            Some(8_192_000 * 1024)
        );
        assert_eq!(parse_proc_meminfo_total_bytes("MemFree: 100 kB\n"), None);
    }

    #[test]
    fn detects_host_ram_on_supported_platforms() {
        let ram = detect_system_ram_bytes();
        assert!(ram.is_some_and(|bytes| bytes >= 64 * MIB as u64));
    }
}
