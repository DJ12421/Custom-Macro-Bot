use std::ffi::c_void;
use std::io::{self, Write};
use std::path::Path;
use std::ptr::null_mut;

type Handle = isize;

#[repr(C)]
#[derive(Default)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
#[derive(Default)]
struct BitmapInfo {
    size: u32,
    width: i32,
    height: i32,
    planes: u16,
    depth: u16,
    compression: u32,
    image_size: u32,
    x_resolution: i32,
    y_resolution: i32,
    colors: u32,
    important_colors: u32,
    palette: u32,
}

#[link(name = "user32")]
unsafe extern "system" {
    fn SetThreadDpiAwarenessContext(context: Handle) -> Handle;
    fn EnumWindows(callback: extern "system" fn(Handle, isize) -> i32, data: isize) -> i32;
    fn IsWindowVisible(window: Handle) -> i32;
    fn IsIconic(window: Handle) -> i32;
    fn ShowWindowAsync(window: Handle, command: i32) -> i32;
    fn GetForegroundWindow() -> Handle;
    fn GetWindowTextLengthW(window: Handle) -> i32;
    fn GetWindowTextW(window: Handle, text: *mut u16, length: i32) -> i32;
    fn GetWindowRect(window: Handle, rect: *mut Rect) -> i32;
    fn GetWindowThreadProcessId(window: Handle, pid: *mut u32) -> u32;
    fn GetSystemMetrics(index: i32) -> i32;
    fn GetDC(window: Handle) -> Handle;
    fn ReleaseDC(window: Handle, dc: Handle) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn QueryFullProcessImageNameW(
        process: Handle,
        flags: u32,
        name: *mut u16,
        size: *mut u32,
    ) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
}

#[link(name = "dwmapi")]
unsafe extern "system" {
    fn DwmGetWindowAttribute(window: Handle, attribute: u32, value: *mut u32, size: u32) -> i32;
}

#[link(name = "gdi32")]
unsafe extern "system" {
    fn CreateCompatibleDC(dc: Handle) -> Handle;
    fn CreateDIBSection(
        dc: Handle,
        info: *const BitmapInfo,
        usage: u32,
        pixels: *mut *mut c_void,
        section: Handle,
        offset: u32,
    ) -> Handle;
    fn SelectObject(dc: Handle, object: Handle) -> Handle;
    fn BitBlt(
        dc: Handle,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        source: Handle,
        source_x: i32,
        source_y: i32,
        operation: u32,
    ) -> i32;
    fn GdiFlush() -> i32;
    fn DeleteObject(object: Handle) -> i32;
    fn DeleteDC(dc: Handle) -> i32;
}

fn process_name(pid: u32) -> Option<String> {
    let mut name = vec![0u16; 32768];
    let mut length = name.len() as u32;
    unsafe {
        let process = OpenProcess(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if process == 0 {
            return None;
        }
        let ok = QueryFullProcessImageNameW(process, 0, name.as_mut_ptr(), &mut length);
        CloseHandle(process);
        if ok == 0 {
            return None;
        }
    }
    let path = String::from_utf16_lossy(&name[..length as usize]);
    Some(Path::new(&path).file_name()?.to_string_lossy().into_owned())
}

fn json_string(text: &str) -> String {
    let mut escaped = String::from("\"");
    for ch in text.chars() {
        match ch {
            '"' => escaped.push_str("\\\""),
            '\\' => escaped.push_str("\\\\"),
            ch if ch.is_control() => escaped.push_str(&format!("\\u{:04x}", ch as u32)),
            ch => escaped.push(ch),
        }
    }
    escaped.push('"');
    escaped
}

fn window_info(window: Handle) -> Option<String> {
    let mut rect = Rect::default();
    let mut cloaked = 0;
    unsafe {
        if IsWindowVisible(window) == 0 || GetWindowRect(window, &mut rect) == 0 {
            return None;
        }
        if DwmGetWindowAttribute(window, 14, &mut cloaked, 4) >= 0 && cloaked != 0 {
            return None;
        }
        let mut title = vec![0u16; (GetWindowTextLengthW(window) + 1) as usize];
        let n = GetWindowTextW(window, title.as_mut_ptr(), title.len() as i32);
        if n == 0 {
            return None;
        }
        let mut pid = 0;
        GetWindowThreadProcessId(window, &mut pid);
        Some(format!(
            r#"{{"id":{},"title":{},"processName":{},"processId":{},"bounds":{{"x":{},"y":{},"width":{},"height":{}}},"minimized":{},"foreground":{}}}"#,
            window,
            json_string(&String::from_utf16_lossy(&title[..n as usize])),
            json_string(&process_name(pid)?),
            pid,
            rect.left,
            rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
            IsIconic(window) != 0,
            GetForegroundWindow() == window,
        ))
    }
}

extern "system" fn collect_window(window: Handle, data: isize) -> i32 {
    if let Some(info) = window_info(window) {
        unsafe { (*(data as *mut Vec<String>)).push(info) };
    }
    1
}

fn capture(args: &[String], clip: bool, out: &mut impl Write) -> io::Result<()> {
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Capture area is outside the desktop",
        )
    };
    let [left, top, width, height] =
        unsafe { [76, 77, 78, 79].map(|index| GetSystemMetrics(index)) };
    let [mut x, mut y, mut w, mut h] = if args.is_empty() {
        [left, top, width, height]
    } else {
        let values: Vec<i32> = args
            .iter()
            .map(|value| value.parse())
            .collect::<Result<_, _>>()
            .map_err(|_| invalid())?;
        values.try_into().map_err(|_| invalid())?
    };
    if clip {
        let right = x.saturating_add(w).min(left.saturating_add(width));
        let bottom = y.saturating_add(h).min(top.saturating_add(height));
        x = x.max(left);
        y = y.max(top);
        w = right.saturating_sub(x);
        h = bottom.saturating_sub(y);
    }
    if w <= 0
        || h <= 0
        || x < left
        || y < top
        || x.saturating_add(w) > left.saturating_add(width)
        || y.saturating_add(h) > top.saturating_add(height)
        || i64::from(w) * i64::from(h) > 33_554_432
    {
        return Err(invalid());
    }

    let info = BitmapInfo {
        size: 40,
        width: w,
        height: -h,
        planes: 1,
        depth: 32,
        ..Default::default()
    };
    unsafe {
        let source = GetDC(0);
        if source == 0 {
            return Err(io::Error::other("Could not access the desktop"));
        }
        let dc = CreateCompatibleDC(source);
        let mut pixels = null_mut();
        let bitmap = CreateDIBSection(source, &info, 0, &mut pixels, 0, 0);
        let previous = if dc != 0 && bitmap != 0 {
            SelectObject(dc, bitmap)
        } else {
            0
        };
        let result = if previous != 0
            && previous != -1
            && BitBlt(dc, 0, 0, w, h, source, x, y, 0x40cc0020) != 0
            && GdiFlush() != 0
        {
            let pixels =
                std::slice::from_raw_parts_mut(pixels.cast::<u8>(), w as usize * h as usize * 4);
            for pixel in pixels.as_chunks_mut::<4>().0 {
                pixel[3] = 255;
            }
            [x, y, w, h]
                .into_iter()
                .try_for_each(|value| out.write_all(&value.to_le_bytes()))
                .and_then(|()| out.write_all(pixels))
        } else {
            Err(io::Error::other(
                "Windows could not capture this desktop area",
            ))
        };
        if previous != 0 && previous != -1 {
            SelectObject(dc, previous);
        }
        if bitmap != 0 {
            DeleteObject(bitmap);
        }
        if dc != 0 {
            DeleteDC(dc);
        }
        ReleaseDC(0, source);
        result
    }
}

fn main() -> io::Result<()> {
    unsafe {
        SetThreadDpiAwarenessContext(-4);
    } // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut out = io::stdout().lock();
    match args.first().map(String::as_str) {
        Some("windows") => {
            let mut windows: Vec<String> = Vec::new();
            if unsafe { EnumWindows(collect_window, &mut windows as *mut _ as isize) } == 0 {
                return Err(io::Error::other("Could not enumerate windows"));
            }
            write!(out, "[{}]", windows.join(","))
        }
        Some("window") => {
            let window = args
                .get(1)
                .and_then(|id| id.parse().ok())
                .and_then(window_info);
            write!(out, "{}", window.as_deref().unwrap_or("null"))
        }
        Some("restore") => {
            let window = args
                .get(1)
                .and_then(|id| id.parse::<Handle>().ok())
                .unwrap_or(0);
            let expected_pid = args
                .get(2)
                .and_then(|pid| pid.parse::<u32>().ok())
                .unwrap_or(0);
            let mut pid = 0;
            unsafe {
                GetWindowThreadProcessId(window, &mut pid);
                if pid == 0 || pid != expected_pid || ShowWindowAsync(window, 9) == 0 {
                    return Err(io::Error::other("Could not restore the selected window"));
                }
            }
            Ok(())
        }
        Some("capture") => capture(&args[1..], false, &mut out),
        Some("preview") => capture(&args[1..], true, &mut out),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Unknown native helper command",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::json_string;

    #[test]
    fn escapes_window_titles_for_json() {
        assert_eq!(
            json_string("Fixture \"α\"\\\n"),
            r#""Fixture \"α\"\\\u000a""#
        );
    }
}
